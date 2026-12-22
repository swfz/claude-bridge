import { isAbsolute } from 'path';
import { createIncrementalReader } from './jsonl-incremental.js';
import { extractArtifactPublish } from './jsonl-utils.js';

// セッション JSONL の「どこにでも現れ得る」レコードを 1 回の差分走査でまとめて集める。
// 使うのは session-artifacts.js（Artifact・タイトル）と session-completion.js（編集・push・PR）。
// 用途ごとに reader を分けると、数十 MB の JSONL を用途の数だけ読むことになる。
//
// 集める条件や値の形を変えたら SCAN_VERSION を上げる（保存済みの結果を捨てて先頭から読み直す）
const SCAN_VERSION = 1;

const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

// コマンドの先頭か、&& || ; | ( の直後にある `git [グローバルオプション] push`。
// オプションの値は - で始まらないものに限る（理由は session-turns.js の parseCommitSubjects と同じ）
const GIT_PUSH_RE = /(?:^|&&|\|\||[;|(])\s*git\s+(?:-\S+\s+(?:[^-\s]\S*\s+)?)*push(?![\w-])/g;
// push の引数の範囲（次のコマンド区切りまで）
const NEXT_COMMAND_RE = /&&|\|\||[;|)]/;

// Bash のコマンド文字列に（dry-run ではない）git push が含まれるか。
// session-turns.js の parseCommitSubjects() と同じ流儀で、行ごとにコマンドの位置にある
// git push だけを数え、ヒアドキュメントの本文・コメント・引用符で囲んだ文字列の中は拾わない。
export function hasGitPush(command) {
  if (typeof command !== 'string') return false;
  const lines = command.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const heredoc = line.match(/<<-?\s*['"]?(\w+)['"]?/);
    // 引用符の中（echo "git push" やコミットメッセージ）を消してから探す
    const code = line.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""');
    if (!/^\s*#/.test(code)) {
      for (const match of code.matchAll(GIT_PUSH_RE)) {
        const rest = code.slice(match.index + match[0].length);
        const args = rest.split(NEXT_COMMAND_RE)[0];
        if (!/(?:^|\s)(?:--dry-run|-n)(?=\s|$)/.test(args)) return true;
      }
    }
    if (heredoc) {
      // 本文を読み飛ばす（スクリプトやファイルの書き出しの中の文字列を拾わない）
      let j = i + 1;
      while (j < lines.length && lines[j].trim() !== heredoc[1]) j++;
      i = j;
    }
  }
  return false;
}

const contentBlocks = (record) => (Array.isArray(record.message?.content) ? record.message.content : []);

// JSON.parse は重いので、matches(line) を通った行だけ parse し、通したものの collect だけを呼ぶ
const COLLECTORS = [
  {
    // Artifact の publish（claude.ai に公開したページ）
    matches: (line) => line.includes('"toolUseResult"') && line.includes('claude.ai'),
    collect: (record, value) => {
      const publish = extractArtifactPublish(record);
      if (publish) value.artifacts.push({ ...publish, timestamp: record.timestamp || '' });
    },
  },
  {
    // `/rename` のタイトル。何度でも打てるので最後のものを使う
    matches: (line) => line.includes('"custom-title"'),
    collect: (record, value) => {
      if (record.type === 'custom-title' && typeof record.customTitle === 'string') {
        value.customTitle = record.customTitle.trim();
      }
    },
  },
  {
    // 自動のタイトル。最初の応答の後に書かれ、実測では 38〜41 行目と先頭 40 行の境目に来る
    matches: (line) => line.includes('"ai-title"'),
    collect: (record, value) => {
      if (record.type === 'ai-title' && typeof record.aiTitle === 'string' && record.aiTitle.trim()) {
        value.aiTitle = record.aiTitle.trim();
      }
    },
  },
  {
    // Edit 系の tool_use が触ったファイル
    matches: (line) =>
      line.includes('"tool_use"') && (line.includes('"file_path"') || line.includes('"notebook_path"')),
    collect: (record, value) => {
      if (record.type !== 'assistant') return;
      for (const block of contentBlocks(record)) {
        if (block?.type !== 'tool_use' || !EDIT_TOOLS.has(block.name)) continue;
        const path = block.input?.file_path || block.input?.notebook_path;
        if (typeof path === 'string' && isAbsolute(path)) value.editedFiles.add(path);
      }
    },
  },
  {
    // git push を含み得る Bash の tool_use、エラーになった tool_result、PR 作成の記録
    matches: (line) =>
      (line.includes('"Bash"') && line.includes('push')) ||
      line.includes('"pr-link"') ||
      line.includes('"is_error":true'),
    collect: (record, value) => {
      if (record.type === 'pr-link') {
        if (typeof record.prUrl === 'string' && record.prUrl) value.prUrls.add(record.prUrl);
        return;
      }
      for (const block of contentBlocks(record)) {
        if (record.type === 'assistant' && block?.type === 'tool_use' && block.name === 'Bash') {
          if (block.id && hasGitPush(block.input?.command)) value.pushIds.add(block.id);
        } else if (record.type === 'user' && block?.type === 'tool_result' && block.is_error === true) {
          if (block.tool_use_id) value.errorIds.add(block.tool_use_id);
        }
      }
    },
  },
];

const SET_FIELDS = ['editedFiles', 'pushIds', 'errorIds', 'prUrls'];

const reader = createIncrementalReader({
  prefilter: (line) => COLLECTORS.some((c) => c.matches(line)),
  createValue: () => ({
    artifacts: [],
    customTitle: '',
    aiTitle: '',
    editedFiles: new Set(),
    pushIds: new Set(),
    errorIds: new Set(),
    prUrls: new Set(),
  }),
  collect: (record, value, line) => {
    for (const c of COLLECTORS) if (c.matches(line)) c.collect(record, value);
  },
  persist: {
    kind: 'session',
    version: SCAN_VERSION,
    // Set は JSON にできないので配列で保存する
    serialize: (value) => ({ ...value, ...Object.fromEntries(SET_FIELDS.map((k) => [k, [...value[k]]])) }),
    deserialize: (saved) => ({ ...saved, ...Object.fromEntries(SET_FIELDS.map((k) => [k, new Set(saved[k])])) }),
  },
});

// → {artifacts, customTitle, aiTitle, editedFiles, pushIds, errorIds, prUrls}。読めなければ null。
// 返り値はキャッシュの実体なので書き換えないこと。fileStat を渡せば stat を省ける
export const readSessionScan = (filePath, fileStat) => reader.read(filePath, fileStat);

// テスト用（同じパスに別内容を書くケースがあるので、保存済みの結果ごと捨てられるようにする）
export const clearSessionScanCache = () => reader.clear();
