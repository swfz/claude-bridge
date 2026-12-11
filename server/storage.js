import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

export const DATA_DIR = process.env.CLAUDE_BRIDGE_DIR || join(homedir(), '.claude-bridge');
const SESSIONS_FILE = join(DATA_DIR, 'sessions.json');
const INBOX_DIR = join(DATA_DIR, 'inbox');
// ファイル名に使うキー（claudeSessionId）の形
const SESSION_KEY_RE = /^[\w-]+$/;

export class Storage {
  constructor() {
    mkdirSync(DATA_DIR, { recursive: true });
  }

  saveSessions(sessions) {
    writeFileSync(SESSIONS_FILE, JSON.stringify(sessions, null, 2));
  }

  loadSessions() {
    try {
      return JSON.parse(readFileSync(SESSIONS_FILE, 'utf-8'));
    } catch {
      return [];
    }
  }

  // ピン留めしたメッセージ（後から見返す用のしおり）。送信はせず、
  // claudeSessionId 単位で保存して再オープン/resume をまたいで参照できるようにする。
  savePins(sessionId, pins) {
    const file = join(DATA_DIR, `pins-${sessionId}.json`);
    writeFileSync(file, JSON.stringify(pins, null, 2));
  }

  loadPins(sessionId) {
    try {
      const file = join(DATA_DIR, `pins-${sessionId}.json`);
      const pins = JSON.parse(readFileSync(file, 'utf-8'));
      return Array.isArray(pins) ? pins : [];
    } catch {
      return [];
    }
  }

  // `/branch` で分岐した先（to）へ元（from）のピンを写す。分岐先の JSONL は元の会話を同じ uuid のまま
  // 複製するので、ピンはそのまま会話の位置に解決できる。分岐先に既にピンがあれば触らない（上書きしない）。
  // 元のピンは残す。写したらそのピンの配列、写さなかったら null
  copyPinsForBranch(from, to) {
    if (!SESSION_KEY_RE.test(from || '') || !SESSION_KEY_RE.test(to || '') || from === to) return null;
    if (this.loadPins(to).length > 0) return null;
    const pins = this.loadPins(from);
    if (pins.length === 0) return null;
    this.savePins(to, pins);
    return pins;
  }

  // pending review（送信前に溜めた指摘）の下書き。Submit するまで保持し、
  // リロード/再オープン後も復元できるよう claudeSessionId 単位で永続化する。
  saveReviewDraft(sessionId, draft) {
    const file = join(DATA_DIR, `review-${sessionId}.json`);
    writeFileSync(file, JSON.stringify(draft, null, 2));
  }

  loadReviewDraft(sessionId) {
    try {
      const file = join(DATA_DIR, `review-${sessionId}.json`);
      const draft = JSON.parse(readFileSync(file, 'utf-8'));
      return Array.isArray(draft?.items) ? draft : { items: [] };
    } catch {
      return { items: [] };
    }
  }

  // フックベース送信: 対象セッションの inbox に1行追記する（agent 側のフックが取り込む）。
  // sessionId はファイルパスに使うためトラバーサル対策で形式を検証する。
  appendInbox(sessionId, message) {
    if (!/^[\w-]+$/.test(sessionId || '')) {
      throw new Error(`invalid sessionId for inbox: ${sessionId}`);
    }
    mkdirSync(INBOX_DIR, { recursive: true });
    const file = join(INBOX_DIR, `${sessionId}.jsonl`);
    const line =
      JSON.stringify({
        id: message.id || `msg-${Date.now()}`,
        text: message.text || '',
        ts: message.ts || new Date().toISOString(),
      }) + '\n';
    appendFileSync(file, line, { mode: 0o600 });
  }
}
