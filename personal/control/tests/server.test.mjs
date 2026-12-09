import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { SessionDirectory } from '../registry.mjs';
import { startControlServer } from '../server.mjs';
import { ControlError } from '../registry.mjs';

class FakeAdapter extends EventEmitter {
  constructor() {
    super();
    this.id = 'executor';
    this.host = { id: 'host', name: 'Computer', platform: 'win32' };
    this.calls = [];
    this.projects = [{ localId: 'p', name: 'Demo', path: 'C:/Owned/Demo', readOnly: false }];
    this.sessions = [
      {
        localId: 's',
        projectLocalId: 'p',
        title: 'Test',
        provider: 'codex',
        nativeSessionId: 'native',
        cwd: 'C:/Owned/Demo',
        state: 'idle',
        canControl: true,
      },
    ];
  }
  async snapshot() {
    return {
      host: this.host,
      executor: {
        id: this.id,
        hostId: this.host.id,
        name: 'Fake',
        type: 'cloudcli',
        availability: 'online',
        writable: true,
      },
      projects: this.projects,
      sessions: this.sessions,
    };
  }
  async history(id, page) {
    this.historyRequest = { id, ...page };
    return {
      messages: [
        {
          id: 'message-' + page.offset,
          role: 'assistant',
          text: 'history',
          timestamp: '2026-12-01T00:00:00Z',
        },
      ],
      nextOffset: page.offset < 200 ? page.offset + 100 : null,
    };
  }
  async dispatch(id, command, { assertControl } = {}) {
    if (this.beforeWrite) await this.beforeWrite;
    assertControl?.();
    this.calls.push({ id, command });
    if (this.uncertain) throw Error('lost response');
    return { status: 'submitted' };
  }
  async createProject({ name, directoryName }) {
    const localId = 'project-new';
    this.projects.push({ localId, name, path: 'C:/Owned/' + directoryName });
    return { localId };
  }
  async createSession({ projectLocalId, provider, title }) {
    const localId = 'new-' + this.sessions.length;
    this.sessions.push({
      localId,
      projectLocalId,
      provider,
      title,
      cwd: 'C:/Owned/Demo',
      state: 'idle',
      canControl: true,
    });
    return { localId };
  }
  close() {}
}
async function fixture(t) {
  const directory = new SessionDirectory(':memory:'),
    adapter = new FakeAdapter();
  const gate = {
    async authenticate(req) {
      if (req.headers['x-test-auth'] !== 'owner') throw new ControlError('owner_required', 401);
      return {
        clientId: req.headers['x-test-client'] ?? 'phone',
        csrf: 'csrf',
        expiresAt: Date.now() + 60000,
      };
    },
    requireWrite(req) {
      if (req.headers['x-control-csrf'] !== 'csrf' || req.headers.origin !== 'http://' + req.headers.host)
        throw new ControlError('csrf_invalid', 403);
    },
  };
  const gateway = await startControlServer({ directory, gate, adapters: [adapter] });
  t.after(async () => {
    await gateway.close();
    directory.close();
  });
  const request = async (path, body, client = 'phone', headers = {}) => {
    const response = await fetch(gateway.origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'x-test-auth': 'owner',
        'x-test-client': client,
        ...(body === undefined
          ? {}
          : { 'Content-Type': 'application/json', 'X-Control-CSRF': 'csrf', Origin: gateway.origin }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
    return { status: response.status, data };
  };
  const session = directory.snapshot().sessions[0];
  const acquire = async (client = 'phone') =>
    (
      await request(
        `/api/control/sessions/${session.id}/control/acquire`,
        { expectedEpoch: session.executorEpoch },
        client,
      )
    ).data.lease;
  return { directory, adapter, gateway, request, session, acquire };
}
test('a discovery refresh finishing after shutdown does not access the closed registry', async () => {
  for (const rejectSnapshot of [false, true]) {
    const directory = new SessionDirectory(':memory:');
    const adapter = new FakeAdapter();
    const gateway = await startControlServer({ directory, adapters: [adapter], gate: {} });
    const snapshot = await adapter.snapshot();
    let finish;
    adapter.snapshot = () =>
      new Promise((resolve, reject) => {
        finish = () => (rejectSnapshot ? reject(Error('Source closed')) : resolve(snapshot));
      });
    const pending = gateway.refresh();
    await gateway.close();
    directory.close();
    finish();
    await assert.doesNotReject(pending);
  }
});

test('HTTP bootstrap exposes global IDs and no account/password endpoints', async (t) => {
  const f = await fixture(t),
    boot = await f.request('/api/control/bootstrap');
  assert.equal(boot.status, 200);
  assert.equal(boot.data.csrf, 'csrf');
  assert.notEqual(boot.data.snapshot.sessions[0].id, 's');
  assert.equal((await f.request('/api/auth/login', {})).status, 404);
  assert.equal((await f.request('/api/providers/codex/sessions/s/chat', {})).status, 404);
  assert.equal(
    (await f.request('/api/control/bootstrap', undefined, 'phone', { 'x-test-auth': 'bad' })).status,
    401,
  );
});
test('previous CloudCLI session links redirect to their stable global identity', async (t) => {
  const f = await fixture(t);
  const response = await fetch(f.gateway.origin + '/session/s', {
    headers: { 'x-test-auth': 'owner' },
    redirect: 'manual',
  });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/?session=' + f.session.id);
  await response.body.cancel();
  assert.equal((await f.request('/session/missing')).status, 404);
});
test('HTTP writes require CSRF and server derives client identity instead of body.clientId', async (t) => {
  const f = await fixture(t),
    path = `/api/control/sessions/${f.session.id}/control/acquire`;
  assert.equal(
    (await f.request(path, { expectedEpoch: f.session.executorEpoch }, 'phone', { 'x-control-csrf': '' }))
      .status,
    403,
  );
  await f.acquire('phone');
  const other = await f.request(
    path,
    { expectedEpoch: f.session.executorEpoch, clientId: 'phone' },
    'desktop',
  );
  assert.equal(other.status, 409);
});
test('sending requires a lease, exact epoch and explicit Codex editing mode', async (t) => {
  const f = await fixture(t),
    path = `/api/control/sessions/${f.session.id}/actions`;
  const base = {
    type: 'send',
    requestId: 'req-1',
    expectedEpoch: f.session.executorEpoch,
    content: 'hello',
    permissionMode: 'acceptEdits',
  };
  assert.equal((await f.request(path, base)).status, 409);
  const lease = await f.acquire();
  assert.equal(
    (await f.request(path, { ...base, leaseToken: lease.token, permissionMode: 'default' })).status,
    400,
  );
  const sent = await f.request(path, { ...base, leaseToken: lease.token });
  assert.equal(sent.data.operation.status, 'submitted');
  assert.equal(f.adapter.calls.length, 1);
  await f.request(path, { ...base, leaseToken: lease.token });
  assert.equal(f.adapter.calls.length, 1);
  assert.equal((await f.request(path, { ...base, leaseToken: lease.token, content: 'changed' })).status, 409);
});
test('lost action receipt is unknown and exact retry never sends another input', async (t) => {
  const f = await fixture(t);
  f.adapter.uncertain = true;
  const lease = await f.acquire();
  const body = {
      type: 'send',
      requestId: 'lost',
      expectedEpoch: f.session.executorEpoch,
      leaseToken: lease.token,
      content: 'hello',
      permissionMode: 'acceptEdits',
    },
    path = `/api/control/sessions/${f.session.id}/actions`;
  assert.equal((await f.request(path, body)).data.operation.status, 'unknown');
  assert.equal((await f.request(path, body)).data.operation.status, 'unknown');
  assert.equal(f.adapter.calls.length, 1);
});
test('control handoff during an awaited dispatch fences the old request at the actual write', async (t) => {
  const f = await fixture(t),
    lease = await f.acquire();
  let resume;
  f.adapter.beforeWrite = new Promise((done) => {
    resume = done;
  });
  const pending = f.request(`/api/control/sessions/${f.session.id}/actions`, {
    type: 'send',
    requestId: 'racing',
    expectedEpoch: f.session.executorEpoch,
    leaseToken: lease.token,
    content: 'old input',
    permissionMode: 'acceptEdits',
  });
  while (!f.directory.db.prepare('SELECT id FROM operations WHERE request_id=?').get('racing'))
    await new Promise((done) => setTimeout(done, 5));
  f.directory.release(f.session.id, { clientId: 'phone' }, lease.token, lease.epoch);
  f.directory.acquire(f.session.id, { clientId: 'desktop' }, lease.epoch);
  resume();
  assert.equal((await pending).data.operation.status, 'failed');
  assert.equal(f.adapter.calls.length, 0);
});
test('interrupt and approval cannot bypass control ownership', async (t) => {
  const f = await fixture(t),
    lease = await f.acquire(),
    path = `/api/control/sessions/${f.session.id}/actions`;
  assert.equal(
    (
      await f.request(
        path,
        {
          type: 'interrupt',
          expectedEpoch: f.session.executorEpoch,
          leaseToken: lease.token,
          requestId: 'stop',
        },
        'desktop',
      )
    ).status,
    409,
  );
  assert.equal(
    (
      await f.request(path, {
        type: 'approval',
        allow: true,
        approvalId: 'approval',
        expectedEpoch: f.session.executorEpoch,
        leaseToken: lease.token,
        requestId: 'approval',
      })
    ).status,
    400,
  );
  assert.equal(f.adapter.calls.length, 0);
});
test('history supports bounded pages and readonly sessions without acquiring control', async (t) => {
  const f = await fixture(t),
    path = `/api/control/sessions/${f.session.id}/history`;
  const page = await f.request(path + '?offset=100&limit=100');
  assert.equal(page.data.nextOffset, 200);
  assert.deepEqual(f.adapter.historyRequest, { id: 's', offset: 100, limit: 100 });
  assert.equal((await f.request(path + '?limit=101')).status, 400);
  assert.equal((await f.request(path + '?offset=-1')).status, 400);
});
test('project/session creation is durable-deduplicated and does not execute a model', async (t) => {
  const f = await fixture(t),
    input = {
      executorId: f.adapter.id,
      name: 'Another',
      directoryName: 'another',
      requestId: 'project-create',
    };
  const first = await f.request('/api/control/projects', input),
    again = await f.request('/api/control/projects', input);
  assert.ok(first.data.projectId);
  assert.equal(again.data.projectId, first.data.projectId);
  assert.equal(f.adapter.projects.length, 2);
  assert.equal(
    (await f.request('/api/control/projects', { ...input, directoryName: '../escape', requestId: 'bad' }))
      .status,
    400,
  );
  const created = await f.request('/api/control/sessions', {
    projectId: first.data.projectId,
    provider: 'claude',
    title: 'Claude',
    requestId: 'session-create',
  });
  assert.ok(created.data.sessionId);
  assert.equal(f.adapter.calls.length, 0);
});
test('SSE sends events with global session identity and live state without polling messages', async (t) => {
  const f = await fixture(t),
    abort = new AbortController();
  const response = await fetch(f.gateway.origin + '/api/control/events', {
    headers: { 'x-test-auth': 'owner' },
    signal: abort.signal,
  });
  const reader = response.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: snapshot/);
  f.adapter.emit('session_event', { localId: 's', kind: 'chunk', data: { text: 'output' } });
  const result = new TextDecoder().decode((await reader.read()).value);
  assert.match(result, /event: session_event/);
  assert.ok(result.includes(f.session.id));
  assert.ok(!result.includes('"sessionId":"s"'));
  abort.abort();
});
