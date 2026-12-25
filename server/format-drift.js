// Claude Code の画面・状態ファイルの形式が、ブリッジの想定とずれたことを検知して知らせる。
//
// パーサのテストは「ある時点の Claude Code の出力」を写した画面テキストで書かれているので、
// 本体の描き方が変わってもテストは通り続ける（v2.1.340 で AskUserQuestion の質問文が
// 空になったのに気づけなかった）。そこで、実際に使っている画面で「画面とは別の手がかり」と
// 食い違ったときだけ、ずれとして記録し画面に通知する。
//
// 検知器は「独立した 2 つ目の手がかり」を持つものだけにしている（誤検知で通知を狼少年にしない）:
//   - choice_prompt: ステータスファイルの waitingFor（待ちの種類）× 画面のパース結果
//   - unknown_status: ステータスファイルの status / waitingFor が既知の値か
//   - choice_key: 単一選択の数字キーを送った前後で、画面のパース結果が変わったか
//   - vim_insert: vim の NORMAL から `i` を送った後に `-- INSERT --` が出たか
//
// 記録（createDriftReporter）は check + Claude Code のバージョン + signature で重複を除き、
// 画面のサンプルを <dataDir>/format-drift/<id>.txt（0600）に残す。サンプルは会話の本文を
// 含み得るので、通知の文言（message）には画面テキストを入れない。
import { randomUUID } from 'crypto';
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile, chmod } from 'fs/promises';
import { join } from 'path';
import { hasInsertIndicator, hasUpdateNotice } from './vim-mode.js';

export const DRIFT_CHECK_LABELS = {
  choice_prompt: '選択肢の画面',
  unknown_status: '状態ファイルの値',
  choice_key: '選択肢のキー操作',
  vim_insert: 'vim の INSERT 復帰',
};

export const KNOWN_STATUSES = ['idle', 'busy', 'waiting', 'shell'];
// "dialog open" は TUI がモーダル（/model 等）を開いている状態。画面に選択肢が出ないのが正常
export const KNOWN_WAITING_FOR = ['input needed', 'permission prompt', 'dialog open'];

// 値として信用しない文字列を message / signature に入れるときの整形（制御文字を落として 60 文字）
function clip(value) {
  return (
    String(value)
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .slice(0, 60)
  );
}

/**
 * ステータスファイルの status / waitingFor が既知の値か。
 * 戻り値は field ごとのずれ（無ければ drift: null）。null（ファイルが無い・待っていない）は正常。
 */
export function checkStatusValues({ status, waitingFor }) {
  const result = [];
  const statusDrift =
    status != null && !KNOWN_STATUSES.includes(status)
      ? {
          check: 'unknown_status',
          signature: `status:${clip(status)}`,
          message: `status に未知の値 "${clip(status)}" が来ました（既知: ${KNOWN_STATUSES.join(' / ')}）`,
        }
      : null;
  result.push({ field: 'status', drift: statusDrift });
  const waitingDrift =
    waitingFor != null && !KNOWN_WAITING_FOR.includes(waitingFor)
      ? {
          check: 'unknown_status',
          signature: `waitingFor:${clip(waitingFor)}`,
          message: `waitingFor に未知の値 "${clip(waitingFor)}" が来ました（既知: ${KNOWN_WAITING_FOR.join(' / ')}）`,
        }
      : null;
  result.push({ field: 'waitingFor', drift: waitingDrift });
  return result;
}

/**
 * unknown_status の判定に使う値。ステータスファイルから読んだ生の値（session.rawStatus）だけを返す。
 * session.status はブリッジ自身が 'starting' / 'failed' を入れるので使わない。claudePid が
 * 分からない（ステータスファイルを読んでいない）セッションは null（判定しない）。
 */
export function statusValuesForDrift(session) {
  if (!session || session.claudePid == null || !session.rawStatus) return null;
  return { status: session.rawStatus.status ?? null, waitingFor: session.rawStatus.waitingFor ?? null };
}

/**
 * 待ちの種類（waitingFor）と画面のパース結果が食い違っていないか。
 * read は { ok: true, prompt } | { ok: false }（画面を読めなかった）。読めなかったときは判定しない
 * （tmux の一時的な失敗をずれと取り違えないため）。
 * "input needed" は AskUserQuestion 以外（plan の承認・trust 確認）でも立ち、それらは kind が
 * other になるのが正当なので kind は見ない。見るのは「パースできない」「質問が空」だけ。
 */
export function checkChoicePrompt({ waitingFor, read }) {
  if (!waitingFor || !read?.ok) return null;
  const { prompt } = read;
  if (waitingFor === 'input needed') {
    if (!prompt) {
      return {
        check: 'choice_prompt',
        signature: 'input-needed:unparsed',
        message: '回答待ち（input needed）なのに、画面から選択肢を読み取れませんでした',
      };
    }
    if (!prompt.question) {
      return {
        check: 'choice_prompt',
        signature: 'input-needed:no-question',
        message: '回答待ち（input needed）の選択肢は読めましたが、質問文が空でした',
      };
    }
    return null;
  }
  if (waitingFor === 'permission prompt' && !prompt) {
    return {
      check: 'choice_prompt',
      signature: 'permission:unparsed',
      message: '許可待ち（permission prompt）なのに、画面から選択肢を読み取れませんでした',
    };
  }
  return null;
}

/**
 * 単一選択への回答か（キーが効いたかを確かめる対象か）。
 * 通常は数字キー 1 つで即確定、preview 付きは「数字キー → Enter」で確定する。
 * 複数選択のトグル・自由入力（text あり）・矢印・Tab・Escape は対象外。
 */
export function isSingleSelectAnswer({ keys, text, prompt }) {
  // ツールの許可プロンプトは、並列のツール呼び出しで同じ内容のものが続けて出る（キーが効いても
  // 前後の画面が同じになる）ので対象外。AskUserQuestion（kind: question）だけを見る
  if (!prompt || prompt.kind !== 'question' || prompt.multiSelect || text) return false;
  if (!Array.isArray(keys)) return false;
  const digit = (k) => typeof k === 'string' && /^[1-9]$/.test(k);
  if (prompt.preview) return keys.length === 2 && digit(keys[0]) && keys[1] === 'Enter';
  return keys.length === 1 && digit(keys[0]);
}

/**
 * 単一選択の数字キーを送った前後で、画面のパース結果が全く同じなら「キーが効いていない」。
 * 確定すれば待ちが解けるか次の質問へ進み、preview でもカーソルが動くので、同じままにはならない。
 * observedStatuses は送った後に読んだステータスファイルの status（生の値）。
 */
export function checkChoiceKeyEffect({ keys, text, before, after, observedStatuses = [] }) {
  if (!isSingleSelectAnswer({ keys, text, prompt: before })) return null;
  if (!after) return null;
  // 送った後に一度でも待ち以外（busy 等）を観測していれば、キーは効いて同じ形の次の待ちに進んだ
  if (observedStatuses.some((s) => s != null && s !== 'waiting')) return null;
  if (JSON.stringify(after) !== JSON.stringify(before)) return null;
  return {
    check: 'choice_key',
    signature: before.preview ? 'single-select-preview:no-effect' : 'single-select:no-effect',
    message: `単一選択${before.preview ? '（preview 付き）' : ''}に「${keys.join(' → ')}」を送っても画面が変わりませんでした`,
  };
}

/**
 * vim の NORMAL から `i` を送った後の画面に `-- INSERT --` が出ていなければずれ。
 * 更新のお知らせがその行を一時的に置き換えているだけなら、ずれではない
 */
export function checkVimInsert(screen) {
  if (hasInsertIndicator(screen) || hasUpdateNotice(screen)) return null;
  return {
    check: 'vim_insert',
    signature: 'no-insert-after-i',
    message: 'vim の NORMAL モードで `i` を送った後も、画面に -- INSERT -- が出ませんでした',
  };
}

/**
 * 同じずれが threshold 回続いたときに 1 回だけ真を返す（ポーリングのたびに報告しない）。
 * observe(key, signature) の signature が null なら正常に戻ったとみなして数え直す。
 */
export function createMismatchTracker({ threshold = 2 } = {}) {
  const state = new Map();
  return {
    observe(key, signature) {
      if (!signature) {
        state.delete(key);
        return false;
      }
      const prev = state.get(key);
      const count = prev && prev.signature === signature ? prev.count + 1 : 1;
      state.set(key, { signature, count });
      return count === threshold;
    },
    clear(key) {
      state.delete(key);
    },
  };
}

const MAX_ENTRIES = 20;
const MAX_SAMPLES = 20;
// id はサンプルのファイル名になるので、保存済みの一覧から読んだものも必ずこれで確かめる
const ID_RE = /^[\w-]{1,64}$/;

/**
 * ずれの記録。entries は <dataDir>/format-drift.json に保存し、再起動後も残す。
 * サンプルは <dataDir>/format-drift/<id>.txt。閉じた（dismiss）エントリのサンプルは消さず、
 * テストの画面テキストに使えるよう残す（件数の上限で古いものから消える）。
 */
export function createDriftReporter({
  dataDir,
  onChange = () => {},
  now = Date.now,
  maxEntries = MAX_ENTRIES,
  maxSamples = MAX_SAMPLES,
} = {}) {
  const indexFile = join(dataDir, 'format-drift.json');
  const sampleDir = join(dataDir, 'format-drift');
  let entries = [];
  // 書き込みは直列にする（tmp + rename が並行すると古い内容で上書きし得る）
  let chain = Promise.resolve();
  const enqueue = (fn) => {
    const next = chain.then(fn);
    chain = next.catch(() => {});
    return next;
  };

  const list = () => entries.map((e) => ({ ...e }));

  async function persist() {
    await mkdir(dataDir, { recursive: true });
    const tmp = `${indexFile}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify({ entries }, null, 2), { mode: 0o600 });
    await rename(tmp, indexFile);
  }

  async function writeSample(id, sample) {
    await mkdir(sampleDir, { recursive: true, mode: 0o700 });
    await chmod(sampleDir, 0o700).catch(() => {});
    const file = join(sampleDir, `${id}.txt`);
    await writeFile(file, sample, { mode: 0o600 });
    await pruneSamples();
    return file;
  }

  async function pruneSamples() {
    let names;
    try {
      names = (await readdir(sampleDir)).filter((n) => n.endsWith('.txt'));
    } catch {
      return;
    }
    if (names.length <= maxSamples) return;
    const withTime = await Promise.all(
      names.map(async (n) => {
        try {
          return { n, t: (await stat(join(sampleDir, n))).mtimeMs };
        } catch {
          return { n, t: 0 };
        }
      }),
    );
    withTime.sort((a, b) => a.t - b.t);
    for (const { n } of withTime.slice(0, withTime.length - maxSamples)) {
      await unlink(join(sampleDir, n)).catch(() => {});
      // 消したサンプルを指していたエントリは保存先を外す（無いファイルを案内しない）
      const removed = join(sampleDir, n);
      for (const e of entries) {
        if (e.savedPath === removed) e.savedPath = null;
      }
    }
  }

  return {
    list,

    /** 保存済みの一覧を読む（無い・壊れていれば空） */
    load() {
      return enqueue(async () => {
        try {
          const json = JSON.parse(await readFile(indexFile, 'utf-8'));
          entries = Array.isArray(json?.entries)
            ? json.entries.filter((e) => e && ID_RE.test(String(e.id)) && typeof e.check === 'string')
            : [];
        } catch {
          entries = [];
        }
        onChange(list());
      });
    },

    /**
     * ずれを記録する。同じ check + version + signature は回数と最終時刻だけ更新する。
     * @returns {Promise<object>} 記録したエントリ
     */
    report({ check, version = null, signature = '', message, sample = null, sessionLabel = null }) {
      return enqueue(async () => {
        const t = now();
        const existing = entries.find((e) => e.check === check && e.version === version && e.signature === signature);
        if (existing) {
          existing.count += 1;
          existing.lastSeenAt = t;
          if (sessionLabel) existing.sessionLabel = sessionLabel;
          if (!existing.savedPath && sample) existing.savedPath = await writeSample(existing.id, sample);
          entries.sort((a, b) => b.lastSeenAt - a.lastSeenAt);
          await persist();
          onChange(list());
          return { ...existing };
        }
        const id = randomUUID().slice(0, 8);
        const savedPath = sample ? await writeSample(id, sample) : null;
        const entry = {
          id,
          check,
          version,
          signature,
          message,
          savedPath,
          sessionLabel,
          firstSeenAt: t,
          lastSeenAt: t,
          count: 1,
        };
        entries = [...entries, entry].sort((a, b) => b.lastSeenAt - a.lastSeenAt).slice(0, maxEntries);
        await persist();
        onChange(list());
        return { ...entry };
      });
    },

    /** id のエントリを閉じる。id を省けば全件 */
    dismiss(id) {
      return enqueue(async () => {
        if (id != null && !ID_RE.test(String(id))) return;
        const before = entries.length;
        entries = id == null ? [] : entries.filter((e) => e.id !== id);
        if (entries.length === before) return;
        await persist();
        onChange(list());
      });
    },
  };
}
