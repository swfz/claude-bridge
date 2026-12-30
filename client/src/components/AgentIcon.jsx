import { RiClaudeFill, RiOpenaiFill } from 'react-icons/ri';
import { agentLabelOf } from '../utils/agentLabel.js';
import './AgentIcon.css';

// 会話がどのエージェントのものか（Claude / Codex）。ロゴの形で見分け、色は付けない。
// Tabler には Claude のロゴが無いので、2 つとも同じ Remix Icon から取って太さを揃える
export default function AgentIcon({ agent, className = '' }) {
  const label = agentLabelOf(agent);
  const Icon = agent === 'codex' ? RiOpenaiFill : RiClaudeFill;
  return (
    <span className={`agent-icon ${className}`} role="img" aria-label={label} title={label}>
      <Icon aria-hidden="true" />
    </span>
  );
}
