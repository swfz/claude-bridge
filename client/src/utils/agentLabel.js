// サーバーは Codex の会話にだけ agent: 'codex' を付ける（Claude には何も付けない）
export const agentLabelOf = (agent) => (agent === 'codex' ? 'Codex' : 'Claude');
