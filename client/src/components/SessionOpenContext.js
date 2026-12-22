import { createContext } from 'react';

// 本文中の session ID のクリックから、そのセッションを tmux で開く口（App の openSessionById）。
// DiffJumpContext と同じ理由で props ではなく context で渡す。値は App で安定させる
export const SessionOpenContext = createContext(null);
