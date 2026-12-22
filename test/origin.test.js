import { afterEach, describe, it } from 'vitest';
import assert from 'node:assert';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { isAllowedHost, isCrossOrigin } from '../server/origin.js';

describe('isCrossOrigin', () => {
  const host = 'localhost:3000';
  it('同じホストなら名前を問わず通し、Origin の無い要求（ブラウザ以外）も通す', () => {
    assert.equal(isCrossOrigin({ host, origin: 'http://localhost:3000' }), false);
    assert.equal(isCrossOrigin({ host: 'mybox:3000', origin: 'http://mybox:3000' }), false);
    assert.equal(isCrossOrigin({ host: 'box.example', origin: 'https://box.example' }), false);
    assert.equal(isCrossOrigin({ host }), false);
    assert.equal(isCrossOrigin(), false);
  });

  it('別のホスト・別のポート・null・壊れた値は弾く', () => {
    for (const origin of ['https://evil.example', 'http://localhost:5173', 'http://localhost', 'null', 'x']) {
      assert.equal(isCrossOrigin({ host, origin }), true, origin);
    }
    assert.equal(isCrossOrigin({ origin: 'http://localhost:3000' }), true);
  });
});

describe('isAllowedHost', () => {
  it('localhost と IP アドレスを通す（ポートは問わない）', () => {
    for (const host of ['localhost:3000', 'LOCALHOST', '127.0.0.1:3000', '[::1]:3000', '192.168.0.5:5173']) {
      assert.equal(isAllowedHost(host), true, host);
    }
  });

  it('ほかの名前・紛らわしい名前・無い Host は断る', () => {
    const bad = ['evil.example:3000', 'localhost.evil.example', '127.0.0.1.evil.example', 'mybox', '', undefined];
    for (const host of bad) assert.equal(isAllowedHost(host, '127.0.0.1'), false, String(host));
  });

  it('待ち受けに指定した名前は通す', () => {
    assert.equal(isAllowedHost('mybox:3000', 'MyBox'), true);
    assert.equal(isAllowedHost('other:3000', 'MyBox'), false);
  });
});

describe('WebSocket の接続元の確認', () => {
  let wss;
  afterEach(() => wss?.close());

  const connect = async (originOf) => {
    wss = new WebSocketServer({ port: 0, verifyClient: ({ req }) => !isCrossOrigin(req.headers) });
    await once(wss, 'listening');
    const { port } = wss.address();
    const ws = new WebSocket(`ws://localhost:${port}`, { origin: originOf(port) });
    return new Promise((resolve) => {
      ws.on('open', () => {
        ws.close();
        resolve('open');
      });
      ws.on('error', (err) => resolve(err.message));
    });
  };

  it('同じホストのページからはつながり、別のサイトからは握手で断る', async () => {
    assert.equal(await connect((port) => `http://localhost:${port}`), 'open');
    wss.close();
    assert.match(await connect(() => 'https://evil.example'), /401/);
  });
});
