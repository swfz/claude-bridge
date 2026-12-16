// 「ok」「merge ok」のような、承認だけの短い返事を見つける。作業の中身ではなく許可のために
// 人を待っていた箇所で、最初にどこまで任せるかを伝えておけば減らせる。
// 何の承認かは、直前に Claude が書いた本文の末尾から推定する。

// これより長い返事には追加の指示が混ざるので数えない
const REPLY_MAX = 10;
// 直前の応答のうち見る長さ。確認の問いは末尾に書かれる
const ASK_TAIL = 160;

const APPROVAL_RE =
  /^(ok|おk|おっけ|オッケ|はい|hai|うん|y$|yes|よろ|yoro|よし|お願い|おねがい|いい(よ|ね|です)|良(い|さそう)|それで|進め|すすめ|続け|つづけ|continue|やって|作って|つくって|入れて|いれて|頼|たのむ|go$|go ahead|lgtm|了解|どうぞ|大丈夫)/;
// 否定・保留・報告（「マージしないで」「まだ」「マージした」）は承認ではない
const NOT_APPROVAL_RE = /ない|やめ|待|まだ|した|済/;
const MERGE_RE = /マージ|merge/i;
const DELIVER_RE = /コミット|commit|push|プッシュ|\bPR\b|プルリク|deliver/i;

// 直前の応答の本文から、何の確認を求めていたかを決める
export function askKindOf(text) {
  const tail = String(text || '')
    .trim()
    .slice(-ASK_TAIL);
  if (MERGE_RE.test(tail)) return 'merge';
  if (DELIVER_RE.test(tail)) return 'deliver';
  return 'proceed';
}

// 承認だけの返事なら種類を返す: merge / deliver（コミット・PR）/ proceed（着手・続行）。違えば null。
// askKind は直前の応答の askKindOf()
export function approvalKindOf(prompt, askKind) {
  const text = String(prompt || '').trim();
  if (!text || text.startsWith('/') || text.length > REPLY_MAX) return null;
  const normalized = text.normalize('NFKC').toLowerCase();
  if (normalized.endsWith('?') || NOT_APPROVAL_RE.test(normalized)) return null;
  if (MERGE_RE.test(normalized)) return 'merge';
  return APPROVAL_RE.test(normalized) ? askKind || 'proceed' : null;
}
