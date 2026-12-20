// 再開待ち（open-tabs.js の pending）を tmux で起こすときに、落ちる前に同じ tmux window にいたペインを
// 同じ window に分割で戻す。サイドバーの Fork（child-session.js）で親のペインを割って起こした親子が、
// 復元後も 1 つの window に並ぶのが主目的（手で割っていたペインにも同じく効く）。
//
// - グループのキーはスナップショットの (tmuxSession, windowIndex)。どちらかが無いものは単独（従来どおり新しい window）
// - グループの 1 本目は従来どおり window ごと作り（元の tmux セッション名・window 名）、残りはそのペインを割る。
//   Fork の親子なら親を 1 本目にする（名前の規則 `<親8>/…`。child-name.js）
// - 「元の (tmuxSession, windowIndex) → 戻した後のペイン」をメモリに持ち（再起動で消えてよい）、
//   1 件だけの「再開」でも、同じグループのペインがこのブリッジの起動中にすでに戻されて生きていればそこを割る
// - 割れなかったら（no space for new pane 等。ペインを作る前の失敗だけ）その 1 本は新しい window で起こす。
//   ペインを作った後の失敗（起動確認のタイムアウト等）で window に倒すと claude が 2 本立つので倒さない
import { parseChildName } from './child-name.js';

// グループのキー。どちらかが無ければ null（グループにしない）
export function windowKeyOf(entry) {
  if (!entry || typeof entry.tmuxSession !== 'string' || !entry.tmuxSession) return null;
  if (!Number.isInteger(entry.windowIndex)) return null;
  return `${entry.tmuxSession}:${entry.windowIndex}`;
}

// グループの中で i 番目の親（同じグループ内で claudeSessionId が `<親8>` に前方一致するものがちょうど 1 件）
function parentIndexOf(group, i, rawNameOf) {
  const parsed = parseChildName(rawNameOf(group[i]));
  if (!parsed) return -1;
  const matches = [];
  group.forEach((e, j) => {
    if (j !== i && String(e.claudeSessionId).startsWith(parsed.parentPrefix)) matches.push(j);
  });
  return matches.length === 1 ? matches[0] : -1;
}

// 親子がいれば、最初の子から親を辿った一番上を先頭に出す。残りは元の順
function leadFirst(group, rawNameOf) {
  const parentOf = group.map((_, i) => parentIndexOf(group, i, rawNameOf));
  const firstChild = parentOf.findIndex((p) => p >= 0);
  if (firstChild < 0) return group;
  let lead = parentOf[firstChild];
  const seen = new Set([firstChild, lead]);
  while (parentOf[lead] >= 0 && !seen.has(parentOf[lead])) {
    lead = parentOf[lead];
    seen.add(lead);
  }
  return [group[lead], ...group.filter((_, i) => i !== lead)];
}

// 起こす順に並べ直す（純粋関数）。グループは最初に現れた位置にまとめ、グループの中は親を先頭に、残りは元の順。
// rawNameOf(entry) は Claude 側の生の名前（`<親8>/<タイトル>`）
export function orderForResume(entries, rawNameOf = (e) => e?.claudeName ?? null) {
  const groups = new Map();
  const order = [];
  for (const e of entries) {
    const key = windowKeyOf(e);
    if (key == null) {
      order.push([e]);
      continue;
    }
    if (!groups.has(key)) {
      const g = [];
      groups.set(key, g);
      order.push(g);
    }
    groups.get(key).push(e);
  }
  return order.flatMap((g) => (g.length > 1 ? leadFirst(g, rawNameOf) : g));
}

function labelOf(entry) {
  return entry.tab?.name || entry.windowName || String(entry.claudeSessionId).slice(0, 8);
}

// 再開待ちを起こす本体。外との出入りは deps で受ける（テストで差し替える）:
//   resolveCwd(entry) → {cwd, notice?}（resolveResumeCwd を通した cwd と、移したときの知らせ）
//   resumeWindow({entry, cwd, onWindowCreated}) → pane（{paneId, target, windowName}。resumeInTmuxWindow）
//   resumeSplit({entry, cwd, parentPaneId, onPaneCreated}) → pane（{paneId, target}。resumeInSplitPane）
//   readRawName(entry) → 生の名前 | null（スナップショットに名前が無いときの JSONL の custom-title。省略可）
//   openTab(entry, pane, cwd) → tab | null（ブリッジのタブだったものだけ開く）
//   onResumed(entry, pane, cwd)（再開待ちから外す・スナップショットに入れる）/ onChange() / log(message)
// 対応表（anchors）はこのインスタンスが持つ。ブリッジを再起動すれば消える
export function createPendingResumer(deps) {
  const log = deps.log || ((m) => console.error(m));
  const onChange = deps.onChange || (() => {});
  // キー → [{paneId, claudeSessionId, windowName}]（先頭ほど優先して割る）
  const anchors = new Map();

  // 割ってよいペインを探す。今回の実行で作ったものはそのまま使い、それ以前のものは、
  // 起こす前に読んだ生きている claude ペインに同じ paneId で（メタが分かっていれば同じセッションで）いるものだけ使う。
  // paneId は tmux サーバーを立て直すと振り直されるので、paneId が残っているだけでは信じない
  function findAnchor(key, livePanes, createdNow) {
    const list = anchors.get(key);
    if (!list) return null;
    const alive = list.filter((a) => {
      if (createdNow.has(a.paneId)) return true;
      const p = livePanes.find((lp) => lp.paneId === a.paneId);
      return Boolean(p) && (p.claudeSessionId == null || p.claudeSessionId === a.claudeSessionId);
    });
    if (alive.length) anchors.set(key, alive);
    else anchors.delete(key);
    return alive[0] ?? null;
  }

  function addAnchor(key, anchor, { prefer }) {
    const list = (anchors.get(key) || []).filter((a) => a.paneId !== anchor.paneId);
    anchors.set(key, prefer ? [anchor, ...list] : [...list, anchor]);
  }

  async function rawNames(entries) {
    const names = new Map();
    const counts = new Map();
    for (const e of entries) {
      const key = windowKeyOf(e);
      if (key != null) counts.set(key, (counts.get(key) || 0) + 1);
    }
    for (const e of entries) {
      const key = windowKeyOf(e);
      if (key == null || counts.get(key) < 2) continue;
      let name = e.claudeName || null;
      if (!name && deps.readRawName) {
        try {
          name = (await deps.readRawName(e)) || null;
        } catch {
          name = null;
        }
      }
      names.set(e.claudeSessionId, name);
    }
    return names;
  }

  // entries を直列で起こす。livePanes は起こす直前に読んだ生きている claude ペイン（enrich 済み）。
  // 戻り値: errors（起こせなかったもの）/ notices（cwd を移した知らせ）/ fallbacks（割れずに新しい window で起こしたもの）
  async function resume(entries, { livePanes = [] } = {}) {
    const errors = [];
    const notices = [];
    const fallbacks = [];
    const createdNow = new Set();
    const names = await rawNames(entries);
    const ordered = orderForResume(entries, (e) => names.get(e.claudeSessionId) ?? e.claudeName ?? null);

    for (const entry of ordered) {
      const sid = entry.claudeSessionId;
      const key = windowKeyOf(entry);
      let tab = null;
      const failTab = () => {
        if (tab && tab.claudePid == null) {
          tab.status = 'failed';
          onChange();
        }
      };
      let cwd;
      try {
        const resolved = await deps.resolveCwd(entry);
        cwd = resolved.cwd;
        if (resolved.notice) notices.push(resolved.notice);
      } catch (e) {
        log(`resume pending session failed (${sid}): ${e.message}`);
        errors.push(`${labelOf(entry)}: ${e.message}`);
        continue;
      }

      let pane = null;
      // 割れなかった理由。window で起こせたときだけ fallbacks に積む（window も失敗したら errors だけに出す）
      let splitFailure = null;
      const anchor = key != null ? findAnchor(key, livePanes, createdNow) : null;
      if (anchor) {
        let created = false;
        try {
          const split = await deps.resumeSplit({
            entry,
            cwd,
            parentPaneId: anchor.paneId,
            onPaneCreated: (p) => {
              created = true;
              tab = deps.openTab(entry, { ...p, windowName: anchor.windowName }, cwd);
            },
          });
          pane = { ...split, windowName: anchor.windowName };
          createdNow.add(pane.paneId);
          addAnchor(
            key,
            { paneId: pane.paneId, claudeSessionId: sid, windowName: anchor.windowName },
            { prefer: false },
          );
        } catch (e) {
          if (created) {
            // ペインはできている。window に倒すと claude が 2 本立つので、従来どおり失敗として扱う
            log(`resume pending session failed (${sid}): ${e.message}`);
            errors.push(`${labelOf(entry)}: ${e.message}`);
            failTab();
            continue;
          }
          log(`resume pending: split ${anchor.paneId} failed, falling back to a new window (${sid}): ${e.message}`);
          splitFailure = e.message;
        }
      }

      if (!pane) {
        try {
          pane = await deps.resumeWindow({
            entry,
            cwd,
            onWindowCreated: (p) => {
              tab = deps.openTab(entry, p, cwd);
            },
          });
        } catch (e) {
          log(`resume pending session failed (${sid}): ${e.message}`);
          errors.push(`${labelOf(entry)}: ${e.message}`);
          failTab();
          continue;
        }
        if (splitFailure) fallbacks.push(`${labelOf(entry)}: ${splitFailure}`);
        createdNow.add(pane.paneId);
        // 割れずに作った window は、残りを割る先として優先する（割れなかった window にまた挑まない）
        if (key != null) {
          addAnchor(key, { paneId: pane.paneId, claudeSessionId: sid, windowName: pane.windowName }, { prefer: true });
        }
      }

      try {
        deps.onResumed(entry, pane, cwd);
      } catch (e) {
        log(`resume pending: after resume failed (${sid}): ${e.message}`);
      }
    }
    return { errors, notices, fallbacks };
  }

  return { resume, anchors };
}
