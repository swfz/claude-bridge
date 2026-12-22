import { DiffJumpContext } from './DiffJumpContext.js';
import { SessionOpenContext } from './SessionOpenContext.js';

// 本文中のリンク（`path:行`・session ID）を押したときの口をまとめて渡す。値は App で安定させる
export default function ChatLinkProvider({ onJumpToDiff, onOpenSession, children }) {
  return (
    <DiffJumpContext.Provider value={onJumpToDiff}>
      <SessionOpenContext.Provider value={onOpenSession}>{children}</SessionOpenContext.Provider>
    </DiffJumpContext.Provider>
  );
}
