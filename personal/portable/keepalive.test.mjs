import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureService, probeService } from './keepalive.mjs';
import { createServer } from 'node:http';
import { createOwnerGate } from '../control/access.mjs';

test('health polling reuses an owner session beyond the browser-session limit', async () => {
  let gate;
  const server = createServer(async (req, res) => {
    try {
      await gate.authenticate(req, res);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ mode: 'single-owner-control' }));
    } catch (error) {
      res.writeHead(error.status ?? 500).end();
    }
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  gate = createOwnerGate({ localOrigin: origin });
  const service = { healthUrl: origin + '/health', healthMode: 'single-owner-control' };
  try {
    for (let i = 0; i < 140; i++) assert.equal(await probeService(service), true);
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

function fixture(overrides = {}) {
  let starts = 0;
  return {
    hooks: {
      healthy: async () => false,
      alive: () => false,
      portAvailable: async () => true,
      now: () => 1000,
      start: async () => {
        starts++;
      },
      ...overrides,
    },
    starts: () => starts,
  };
}
test('adopts a healthy existing workbench without spawning another process', async () => {
  const f = fixture({ healthy: async () => true });
  assert.equal(await ensureService({}, f.hooks), 'ready');
  assert.equal(f.starts(), 0);
});
test('allows a live disconnected connector to reconnect without duplicating it', async () => {
  const f = fixture({ alive: () => true });
  assert.equal(await ensureService({}, f.hooks), 'recovering');
  assert.equal(f.starts(), 0);
});
test('leaves an occupied port untouched even if the recorded process has exited', async () => {
  const f = fixture({ portAvailable: async () => false });
  assert.equal(await ensureService({}, f.hooks), 'port-occupied');
  assert.equal(f.starts(), 0);
});
test('restarts a dead process with a delay, then resets the delay once healthy', async () => {
  const f = fixture();
  const state = {};
  assert.equal(await ensureService(state, f.hooks), 'starting');
  assert.equal(await ensureService(state, f.hooks), 'backoff');
  f.hooks.now = () => 6001;
  assert.equal(await ensureService(state, f.hooks), 'starting');
  assert.equal(f.starts(), 2);
  f.hooks.healthy = async () => true;
  assert.equal(await ensureService(state, f.hooks), 'ready');
  assert.equal(state.failures, 0);
});
test('a failed launch also backs off instead of continuously spawning', async () => {
  const f = fixture({
    start: async () => {
      throw Error('missing executable');
    },
  });
  const state = {};
  await assert.rejects(ensureService(state, f.hooks), /missing executable/);
  assert.equal(await ensureService(state, f.hooks), 'backoff');
});
