import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { agentLabelOf } from '../client/src/utils/agentLabel.js';

describe('agentLabelOf', () => {
  it('codex だけ Codex、何も付いていなければ Claude', () => {
    assert.equal(agentLabelOf('codex'), 'Codex');
    assert.equal(agentLabelOf(undefined), 'Claude');
    assert.equal(agentLabelOf(null), 'Claude');
  });
});
