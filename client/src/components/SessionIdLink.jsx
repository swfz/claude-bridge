import { useContext } from 'react';
import { SessionOpenContext } from './SessionOpenContext.js';
import './SessionIdLink.css';

// 本文中の session ID。クリックでそのセッションを tmux で開く（開いていればタブへ移る。判断はサーバー）。
// button にすると中の文字をドラッグで選択できず ID をコピーできなくなるので span にする
export default function SessionIdLink({ id, children }) {
  const onOpen = useContext(SessionOpenContext);
  if (!onOpen) return <>{children}</>;

  const handleClick = () => {
    // 文字を選択しただけのときは開かない
    if (window.getSelection()?.toString()) return;
    onOpen(id);
  };
  const handleKeyDown = (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    onOpen(id);
  };

  return (
    <span
      role="button"
      tabIndex={0}
      className="session-id-link"
      title="クリックでこのセッションを tmux で開く"
      onClick={handleClick}
      onKeyDown={handleKeyDown}
    >
      {children}
    </span>
  );
}
