// 形式のずれ（server/format-drift.js）の通知の整形。純粋関数だけを置く。
import { formatResetAt } from './usageMeter.js';

// サーバーの DRIFT_CHECK_LABELS と同じ。クライアントはサーバーのモジュールを読めないので写しを持つ
export const DRIFT_CHECK_LABELS = {
  choice_prompt: '選択肢の画面',
  unknown_status: '状態ファイルの値',
  choice_key: '選択肢のキー操作',
  vim_insert: 'vim の INSERT 復帰',
};

export function driftCheckLabel(check) {
  return DRIFT_CHECK_LABELS[check] ?? check ?? '不明';
}

// 件数の表記。トップバーの枠の幅を超えないよう 9 件を超えたら "9+"
export function driftCountLabel(entries) {
  const n = Array.isArray(entries) ? entries.length : 0;
  if (n === 0) return '';
  return n > 9 ? '9+' : String(n);
}

// 1 件分の表示用の値。共有モードでは保存先パスとタブ名を出さない（パスやタイトルに機微な名前が入り得るため）
export function driftEntryView(entry, { shareMode = false, now = new Date() } = {}) {
  return {
    id: entry.id,
    label: driftCheckLabel(entry.check),
    message: entry.message ?? '',
    version: entry.version ? `v${entry.version}` : 'バージョン不明',
    count: Number.isFinite(entry.count) ? entry.count : 1,
    lastSeen: formatResetAt(entry.lastSeenAt, now) ?? '',
    savedPath: shareMode ? null : (entry.savedPath ?? null),
    sessionLabel: shareMode ? null : (entry.sessionLabel ?? null),
  };
}

// トリガーの title。件数と、何が起きたか（検知器名）を並べる
export function driftTriggerTitle(entries) {
  const n = Array.isArray(entries) ? entries.length : 0;
  const labels = [...new Set((entries ?? []).map((e) => driftCheckLabel(e.check)))];
  return `Claude Code の画面・状態が想定と違います（${n} 件: ${labels.join(' / ')}）。クリックで詳細`;
}
