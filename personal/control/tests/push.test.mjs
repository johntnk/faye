import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import { PushService, encryptPayload, validateSubscription } from '../push.mjs';

const b64u = (value) => Buffer.from(value).toString('base64url');

function browserKeys() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return { ecdh, auth, subscription: { p256dh: b64u(ecdh.getPublicKey()), auth: b64u(auth) } };
}

// What the phone's browser does on receipt (RFC 8291).
function decrypt(body, { ecdh, auth }) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const serverPublic = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);
  const shared = ecdh.computeSecret(serverPublic);
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), serverPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', shared, auth, info, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(-16));
  const plain = Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]);
  assert.equal(plain.at(-1), 2, 'single final record delimiter');
  return plain.subarray(0, -1).toString('utf8');
}

test('payload encryption round-trips the way a browser decrypts it', () => {
  const keys = browserKeys();
  const body = encryptPayload(keys.subscription, '{"title":"Faye"}');
  assert.equal(body.readUInt32BE(16), 4096);
  assert.equal(decrypt(body, keys), '{"title":"Faye"}');
});

test('only real push services are accepted as endpoints', () => {
  const { subscription } = browserKeys();
  const ok = validateSubscription({ endpoint: 'https://web.push.apple.com/abc', keys: subscription });
  assert.equal(ok.endpoint, 'https://web.push.apple.com/abc');
  for (const endpoint of ['http://web.push.apple.com/x', 'https://evil.example/x', 'https://127.0.0.1/x', 'nope'])
    assert.throws(() => validateSubscription({ endpoint, keys: subscription }));
  assert.throws(() => validateSubscription({ endpoint: 'https://web.push.apple.com/x', keys: { p256dh: 'AA', auth: 'AA' } }));
});

test('notify sends signed, encrypted pushes and drops expired subscriptions', async () => {
  const db = new DatabaseSync(':memory:');
  const calls = [];
  let status = 201;
  const service = new PushService(db, {
    fetch: async (url, init) => {
      calls.push({ url, init });
      return { ok: status < 300, status };
    },
  });
  const again = new PushService(db);
  assert.equal(again.publicKey, service.publicKey, 'VAPID key persists');
  const keys = browserKeys();
  service.subscribe({ endpoint: 'https://web.push.apple.com/device', keys: keys.subscription }, 'https://work.example');
  assert.throws(() => service.subscribe({ endpoint: 'https://web.push.apple.com/d2', keys: keys.subscription }, 'javascript:x'));

  const result = await service.notify({ title: '✓ 会话', body: '本轮完成', url: '/?session=s1', tag: 's1:done' });
  assert.deepEqual(result, { sent: 1, total: 1 });
  const { url, init } = calls[0];
  assert.equal(url, 'https://web.push.apple.com/device');
  assert.equal(init.headers['Content-Encoding'], 'aes128gcm');
  const message = JSON.parse(decrypt(init.body, keys));
  assert.deepEqual(message, { title: '✓ 会话', body: '本轮完成', url: '/?session=s1', tag: 's1:done' });

  const [, token, publicKey] = init.headers.Authorization.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.equal(publicKey, service.publicKey);
  const [head, claims, signature] = token.split('.');
  const payload = JSON.parse(Buffer.from(claims, 'base64url'));
  assert.equal(payload.aud, 'https://web.push.apple.com');
  assert.equal(payload.sub, 'https://work.example');
  const raw = Buffer.from(publicKey, 'base64url');
  const key = createPublicKey({
    key: { kty: 'EC', crv: 'P-256', x: b64u(raw.subarray(1, 33)), y: b64u(raw.subarray(33)) },
    format: 'jwk',
  });
  assert.ok(
    verify('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')),
  );

  const unsafe = await service.notify({ title: 'x', url: 'https://evil.example' });
  assert.equal(unsafe.sent, 1);
  assert.equal(JSON.parse(decrypt(calls[1].init.body, keys)).url, '/', 'only same-site paths are opened');

  status = 410;
  await service.notify({ title: 'gone' });
  assert.equal(service.count(), 0, 'expired subscriptions are removed');
});

test('server notifies the phone when a run completes or needs approval', async () => {
  const { EventEmitter } = await import('node:events');
  const { SessionDirectory } = await import('../registry.mjs');
  const { startControlServer } = await import('../server.mjs');
  class Adapter extends EventEmitter {
    id = 'synthetic';
    host = { id: 'pc', name: 'PC', platform: 'win32' };
    async snapshot() {
      return {
        host: this.host,
        executor: { id: this.id, hostId: 'pc', name: 'Claude', availability: 'online', writable: true },
        projects: [{ localId: 'p', name: 'Project', path: 'C:/p' }],
        sessions: [{ localId: 's', projectLocalId: 'p', title: '整理首页', provider: 'claude', state: 'idle' }],
      };
    }
    async history() {
      return { messages: [{ id: '1', role: 'assistant', text: '**改好了**，```js\nx\n``` 请刷新。' }], nextOffset: null };
    }
    close() {}
  }
  const sent = [];
  const fakePush = { publicKey: 'k', count: () => 1, notify: async (message) => sent.push(message) };
  const adapter = new Adapter();
  const directory = new SessionDirectory(':memory:');
  const app = await startControlServer({
    directory,
    adapters: [adapter],
    push: fakePush,
    gate: { async authenticate() { return { clientId: 'c', csrf: 'x', expiresAt: Date.now() + 60000 }; }, requireWrite() {} },
  });
  try {
    await app.refresh();
    const id = directory.localSession('synthetic', 's');
    const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
    adapter.emit('session_event', { localId: 's', kind: 'approval', data: { requestId: 'r1', toolName: 'Write' } });
    adapter.emit('session_event', { localId: 's', kind: 'approval', data: { requestId: 'r1', toolName: 'Write' } });
    adapter.emit('session_event', { localId: 's', kind: 'completed', data: { aborted: true } });
    adapter.emit('session_event', { localId: 's', kind: 'completed', data: { success: true } });
    adapter.emit('session_event', { localId: 's', kind: 'completed', data: { success: false } });
    await settle();
    assert.deepEqual(
      sent.map((m) => [m.title, m.body, m.url]).sort((a, b) => a[0].localeCompare(b[0])),
      [
        ['⚠ 整理首页', '执行失败，点开查看', '/?session=' + encodeURIComponent(id)],
        ['✓ 整理首页', '改好了， [代码] 请刷新。', '/?session=' + encodeURIComponent(id)],
        ['整理首页', '等你审批：Write', '/?session=' + encodeURIComponent(id)],
      ],
    );
  } finally {
    await app.close?.();
  }
});
