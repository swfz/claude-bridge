// Codex のログのレコードを、チャットが描くメッセージ（claude-sessions.js の parseHistoryLines と同じ形）に変換する。
// 読むのは確定した発言・ツール実行を表す `item_completed` だけ。同じ内容が response_item にも書かれるが、
// そちらには人の目に触れない指示（developer・環境情報）も混ざる。

// 重い JSON.parse の前に行を絞る（画像を含む数 MB の response_item を読み飛ばす）
export function isCodexMessageLine(line) {
  const head = line.slice(0, 300);
  return /"type":"(item_completed|token_count|turn_context|task_started|task_complete|turn_aborted)"/.test(head);
}

const FILES_HEADER = '# Files mentioned by the user:';
const REQUEST_HEADING_RE = /^## My request[^\n]*\n/m;

// Desktop が添付ファイルの一覧を前置きした発言から、人が打った部分だけを取り出す
export function stripCodexFilesHeader(text) {
  if (!text.startsWith(FILES_HEADER)) return text;
  const m = REQUEST_HEADING_RE.exec(text);
  return m ? text.slice(m.index + m[0].length) : text;
}

function humanContent(item) {
  const parts = [];
  for (const c of Array.isArray(item.content) ? item.content : []) {
    if (c?.type === 'text' && typeof c.text === 'string') parts.push(stripCodexFilesHeader(c.text).trim());
    else if (c?.type === 'local_image' && typeof c.path === 'string') parts.push(`添付: \`${c.path}\``);
    else if (c?.type === 'image') parts.push('（画像）');
  }
  return parts.filter(Boolean).join('\n\n');
}

// `<heartbeat>`（自動化の定期実行）などタグで始まるものは人が打ったものではない
const isInjectedText = (text) => text.startsWith('<');

const agentText = (item) =>
  (Array.isArray(item.content) ? item.content : [])
    .map((c) => (typeof c?.text === 'string' ? c.text : ''))
    .filter(Boolean)
    .join('\n\n');

// `/bin/zsh -lc <本体>` の形なら本体だけを出す
function commandText(command) {
  if (typeof command === 'string') return command;
  if (!Array.isArray(command)) return '';
  return /^-l?c$/.test(command[1] || '') && command.length === 3 ? command[2] : command.join(' ');
}

// unified diff を Edit の入力（置換前後の文字列）に直す。差分行数の表示に使う
export function splitUnifiedDiff(diff) {
  const before = [];
  const after = [];
  let inHunk = false;
  for (const line of String(diff || '').split('\n')) {
    if (line.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (!inHunk || line === '') continue;
    const body = line.slice(1);
    if (line[0] !== '+' && line[0] !== '\\') before.push(body);
    if (line[0] !== '-' && line[0] !== '\\') after.push(body);
  }
  return { old_string: before.join('\n'), new_string: after.join('\n') };
}

const fileName = (path) => String(path).split('/').pop();

function fileChangeTools(item) {
  return Object.entries(item.changes || {}).map(([path, change], i) => {
    const id = `${item.id}:${i}`;
    if (change?.type === 'add') {
      return { id, name: 'Write', input: { file_path: path, content: change.content || '' }, summary: fileName(path) };
    }
    if (change?.type === 'delete') return { id, name: 'Delete', input: { path }, summary: fileName(path) };
    return {
      id,
      name: 'Edit',
      input: { file_path: change?.move_path || path, ...splitUnifiedDiff(change?.unified_diff) },
      summary: fileName(change?.move_path || path),
    };
  });
}

// ツール実行の item → チャットのツール行。Claude のツール名に寄せて、ファイル一覧やプレビューをそのまま使う
export function codexToolUses(item) {
  switch (item?.type) {
    case 'CommandExecution': {
      const command = commandText(item.command);
      return [{ id: item.id, name: 'Bash', input: { command }, summary: command.slice(0, 120) || 'Bash' }];
    }
    case 'FileChange':
      return fileChangeTools(item);
    case 'McpToolCall': {
      const name = `mcp__${item.server}__${item.tool}`;
      return [{ id: item.id, name, input: item.arguments || {}, summary: name }];
    }
    case 'ImageView':
      return [{ id: item.id, name: 'Read', input: { file_path: item.path }, summary: fileName(item.path) }];
    case 'Extension': {
      if (item.kind !== 'web.search') return []; // clock.sleep など、会話として読む意味の無いもの
      const url = item.action?.url;
      return url
        ? [{ id: item.id, name: 'WebFetch', input: { url }, summary: url }]
        : [{ id: item.id, name: 'WebSearch', input: { query: item.query }, summary: item.query || 'WebSearch' }];
    }
    default:
      return [];
  }
}

const isFailed = (item) => item.status === 'failed' || (Number.isInteger(item.exit_code) && item.exit_code !== 0);

// token_count → コンテキスト使用量（jsonl-utils.js の extractContextUsage と同じ形）。
// Codex の input_tokens はキャッシュ分を含むので、内訳は引いて出す
export function codexContextUsage(info, model) {
  const last = info?.last_token_usage;
  const window = info?.model_context_window;
  if (!last || !(last.input_tokens > 0) || !(window > 0)) return null;
  const cacheReadTokens = last.cached_input_tokens || 0;
  const cacheCreationTokens = last.cache_write_input_tokens || 0;
  return {
    inputTokens: Math.max(0, last.input_tokens - cacheReadTokens - cacheCreationTokens),
    cacheCreationTokens,
    cacheReadTokens,
    outputTokens: last.output_tokens || 0,
    contextTokens: last.input_tokens,
    contextWindow: window,
    model: model || '',
  };
}

// レコードを順に渡すとメッセージを返す。モデル名と使用量は別のレコードに書かれるので覚えておく
export function createCodexParser() {
  let model = '';
  let contextUsage = null;

  const itemMessages = (item, timestamp) => {
    const at = { uuid: item.id, timestamp };
    const assistant = (fields) => ({
      role: 'assistant',
      content: '',
      ...fields,
      contextUsage: contextUsage || undefined,
      ...at,
    });
    if (item.type === 'UserMessage') {
      const content = humanContent(item);
      if (!content) return [];
      return [{ role: 'human', content, ...(isInjectedText(content) ? { sender: { kind: 'system' } } : {}), ...at }];
    }
    if (item.type === 'AgentMessage') {
      const content = agentText(item);
      return content ? [assistant({ content })] : [];
    }
    if (item.type === 'Reasoning') {
      const content = (item.summary_text || []).join('\n\n').trim();
      return content ? [{ role: 'thinking', content, ...at }] : [];
    }
    const toolUses = codexToolUses(item);
    if (toolUses.length === 0) return [];
    const messages = [assistant({ toolUses })];
    if (isFailed(item)) {
      const results = toolUses.map(({ id }) => ({ id, error: true }));
      messages.push({ role: 'toolresult', content: '', results, uuid: `${item.id}:result`, timestamp });
    }
    return messages;
  };

  return {
    push(record) {
      const payload = record?.payload;
      if (!payload) return [];
      if (record.type === 'turn_context') {
        if (typeof payload.model === 'string') model = payload.model;
        return [];
      }
      if (record.type !== 'event_msg') return [];
      if (payload.type === 'token_count') {
        contextUsage = codexContextUsage(payload.info, model) || contextUsage;
        return [];
      }
      if (payload.type !== 'item_completed' || !payload.item) return [];
      return itemMessages(payload.item, record.timestamp || '');
    },
    contextUsage: () => contextUsage,
  };
}
