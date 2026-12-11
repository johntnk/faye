import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, appendFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { SessionDirectory } from '../registry.mjs';
import { NativeControlAdapter, nativeEnvironment } from '../native-control.mjs';
import { defaultConfig, initializeConfig } from '../../portable/configure.mjs';
import { startDiscoveryWorkbench } from '../../portable/launch.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'native-control-fixture-'));
  const env = {
    USERPROFILE: join(root, 'target user'),
    LOCALAPPDATA: join(root, 'local'),
    COMPUTERNAME: 'Synthetic Windows',
  };
  mkdirSync(env.USERPROFILE, { recursive: true });
  const config = { ...defaultConfig(env), execution: { enabled: true } };
  const cwd = join(root, 'existing project');
  mkdirSync(cwd);
  const files = {};
  for (const provider of ['claude', 'codex']) {
    const dir = join(
      config.discovery[provider + 'Home'],
      provider === 'claude' ? 'projects' : 'sessions',
      'fixture',
    );
    mkdirSync(dir, { recursive: true });
    const file = join(dir, provider === 'claude' ? 'existing-claude.jsonl' : 'rollout-existing-codex.jsonl');
    const metadata =
      provider === 'claude'
        ? {
            type: 'user',
            sessionId: 'existing-claude',
            cwd,
            timestamp: '2026-12-01T01:00:00Z',
            message: { role: 'user', content: 'Earlier question' },
          }
        : {
            type: 'session_meta',
            timestamp: '2026-12-01T01:00:00Z',
            payload: { id: 'existing-codex', cwd, source: 'cli' },
          };
    writeFileSync(file, JSON.stringify(metadata) + '\n');
    files[provider] = file;
  }
  const calls = [],
    active = new Map();
  const startTurn = async (provider, options) => {
    options.assertControl();
    calls.push({ type: 'send', provider, options });
    let resolveDone;
    const done = new Promise((done) => {
      resolveDone = done;
    });
    const finish = (aborted = false) => {
      options.onEvent({ kind: 'completed', data: { success: !aborted, aborted } });
      resolveDone();
    };
    const handle = {
      done,
      async interrupt({ assertControl }) {
        assertControl();
        calls.push({ type: 'interrupt', provider });
        finish(true);
      },
      async approve(requestId, allow, { assertControl }) {
        assertControl();
        calls.push({ type: 'approval', provider, requestId, allow });
      },
      async steer(text, { assertControl }) {
        assertControl();
        calls.push({ type: 'steer', provider, text });
        return { status: 'submitted' };
      },
      async close() {
        finish(true);
      },
      finish,
      event: options.onEvent,
    };
    active.set(provider, handle);
    options.onEvent({ kind: 'state', data: { state: 'running' } });
    return handle;
  };
  const directory = new SessionDirectory(':memory:');
  const adapter = new NativeControlAdapter(
    {
      id: 'native-executor',
      host: { id: 'host', name: 'Synthetic', platform: 'win32' },
      ...config.discovery,
      database: directory.db,
      runtimeConfig: config,
    },
    { startTurn, env },
  );
  t.after(async () => {
    await adapter.close();
    directory.close();
  });
  return { root, env, config, cwd, files, calls, active, adapter, directory, startTurn };
}
const id = (provider) => `${provider}:existing-${provider}`;
const turn = (content = 'Continue the existing task') => ({
  type: 'send',
  content,
  permissionMode: 'default',
});
const tick = () => new Promise((done) => setImmediate(done));

test('attachment preserves native/global identities and requires explicit external release without starting a model', async (t) => {
  const f = fixture(t);
  const before = await f.adapter.snapshot();
  assert.equal(before.sessions[0].canControl, false);
  await assert.rejects(() => f.adapter.claim(id('claude'), {}), {
    code: 'external_release_confirmation_required',
  });
  await f.adapter.claim(id('claude'), { externalReleased: true });
  const after = await f.adapter.snapshot();
  const session = after.sessions.find((s) => s.provider === 'claude');
  assert.equal(session.canControl, true);
  assert.equal(session.execution.attached, true);
  assert.equal(session.nativeSessionId, 'existing-claude');
  assert.equal(f.calls.length, 0);
  assert.equal(after.executor.createsProjects, false);
});
test('source changes and cwd changes require fresh attachment; duplicate transcripts cannot be attached', async (t) => {
  const f = fixture(t);
  await f.adapter.claim(id('claude'), { externalReleased: true });
  // CLI bookkeeping alone (opening the session on the PC) keeps the phone attached.
  appendFileSync(
    f.files.claude,
    JSON.stringify({ type: 'last-prompt', sessionId: 'existing-claude', lastPrompt: 'Opened on the PC' }) + '\n',
  );
  const opened = (await f.adapter.snapshot()).sessions.find((s) => s.provider === 'claude');
  assert.equal(opened.canControl, true);
  assert.equal(opened.execution.attached, true);
  // Late lines of Faye's own turn: the final reply, a tool result, a Faye (sdk-ts) prompt.
  for (const line of [
    { type: 'assistant', sessionId: 'existing-claude', message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } },
    { type: 'user', sessionId: 'existing-claude', entrypoint: 'cli', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } },
    { type: 'user', sessionId: 'existing-claude', entrypoint: 'sdk-ts', message: { role: 'user', content: 'From the phone' } },
  ])
    appendFileSync(f.files.claude, JSON.stringify(line) + '\n');
  const late = (await f.adapter.snapshot()).sessions.find((s) => s.provider === 'claude');
  assert.equal(late.execution.attached, true, 'own late writes never look like PC use');
  // A turn taken on the PC hands the session back to the PC.
  appendFileSync(
    f.files.claude,
    JSON.stringify({
      type: 'user',
      sessionId: 'existing-claude',
      cwd: f.cwd,
      entrypoint: 'cli',
      message: { role: 'user', content: 'Typed on the PC' },
    }) + '\n',
  );
  const changed = (await f.adapter.snapshot()).sessions.find((s) => s.provider === 'claude');
  assert.equal(changed.canControl, false);
  assert.equal(changed.execution.canAttach, true);
  assert.equal(changed.execution.reason, 'pc_used');
  assert.notEqual(changed.state, 'needs-reconcile');
  await assert.rejects(() => f.adapter.dispatch(id('claude'), turn()), {
    code: 'native_session_requires_attachment',
  });
  await f.adapter.claim(id('claude'), { externalReleased: true });
  const nextCwd = join(f.root, 'different project');
  mkdirSync(nextCwd);
  appendFileSync(
    f.files.claude,
    JSON.stringify({
      type: 'user',
      sessionId: 'existing-claude',
      cwd: nextCwd,
      message: { role: 'user', content: 'Moved' },
    }) + '\n',
  );
  await assert.rejects(() => f.adapter.dispatch(id('claude'), turn()), {
    code: 'native_session_requires_attachment',
  });
  writeFileSync(
    join(f.config.discovery.claudeHome, 'projects', 'fixture', 'duplicate.jsonl'),
    readFileSync(f.files.claude),
  );
  await assert.rejects(() => f.adapter.claim(id('claude'), { externalReleased: true }), {
    code: 'native_source_ambiguous',
  });
  assert.equal(f.calls.length, 0);
});
test('two native sessions resume their own IDs and cwd; approvals and interrupt are isolated', async (t) => {
  const f = fixture(t);
  for (const provider of ['claude', 'codex']) {
    await f.adapter.claim(id(provider), { externalReleased: true });
    await f.adapter.dispatch(id(provider), turn());
    const sent = f.calls.find((c) => c.provider === provider);
    assert.equal(sent.options.nativeId, 'existing-' + provider);
    assert.equal(sent.options.cwd, f.cwd);
    f.active
      .get(provider)
      .event({
        kind: 'approval',
        data: { requestId: 'approval-' + provider, toolName: 'Write', input: { file: 'test.txt' } },
      });
  }
  const pending = await f.adapter.snapshot();
  assert.ok(pending.sessions.every((s) => s.pendingApprovals.length === 1));
  await assert.rejects(
    () => f.adapter.dispatch(id('codex'), { type: 'approval', approvalId: 'approval-claude', allow: true }),
    { code: 'native_approval_not_pending' },
  );
  await f.adapter.dispatch(id('codex'), { type: 'approval', approvalId: 'approval-codex', allow: false });
  assert.equal(f.calls.at(-1).provider, 'codex');
  await f.adapter.dispatch(id('claude'), { type: 'interrupt' });
  await tick();
  assert.equal(f.adapter.runs.has(id('claude')), false);
  assert.equal(f.adapter.runs.has(id('codex')), true);
  await assert.rejects(() => f.adapter.dispatch(id('claude'), { type: 'interrupt' }), {
    code: 'no_owned_run',
  });
});
test('Codex stays with the phone when the PC only reopens the thread, and moves to the PC after a PC turn', async (t) => {
  const f = fixture(t);
  await f.adapter.claim(id('codex'), { externalReleased: true });
  appendFileSync(
    f.files.codex,
    JSON.stringify({ type: 'event_msg', payload: { type: 'thread_settings_applied', thread_settings: { cwd: f.cwd } } }) + '\n',
  );
  let codex = (await f.adapter.snapshot()).sessions.find((s) => s.provider === 'codex');
  assert.equal(codex.execution.attached, true);
  appendFileSync(f.files.codex, JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'From VS Code' } }) + '\n');
  codex = (await f.adapter.snapshot()).sessions.find((s) => s.provider === 'codex');
  assert.equal(codex.execution.attached, false);
  assert.equal(codex.execution.reason, 'pc_used');
  // One tap on the phone takes it back.
  await f.adapter.claim(id('codex'), { externalReleased: true });
  codex = (await f.adapter.snapshot()).sessions.find((s) => s.provider === 'codex');
  assert.equal(codex.execution.attached, true);
});
test('metadata the CLI writes while a Faye turn shuts down keeps the session attached', async (t) => {
  const f = fixture(t);
  f.adapter.settleQuietMs = 60;
  f.adapter.settleMaxMs = 3000;
  await f.adapter.claim(id('claude'), { externalReleased: true });
  await f.adapter.dispatch(id('claude'), turn());
  f.active.get('claude').finish();
  await tick();
  // Claude Code appends these after the result, while its process exits.
  for (const line of [
    { type: 'last-prompt', sessionId: 'existing-claude', lastPrompt: 'Continue the existing task' },
    { type: 'ai-title', sessionId: 'existing-claude', aiTitle: 'Existing task' },
  ]) {
    appendFileSync(f.files.claude, JSON.stringify(line) + '\n');
    const during = (await f.adapter.snapshot()).sessions.find((s) => s.provider === 'claude');
    assert.equal(during.execution.attached, true, 'own trailing writes do not detach');
    await new Promise((done) => setTimeout(done, 20));
  }
  while (f.adapter.settling.has(id('claude'))) await new Promise((done) => setTimeout(done, 20));
  const after = (await f.adapter.snapshot()).sessions.find((s) => s.provider === 'claude');
  assert.equal(after.execution.attached, true);
  assert.equal(after.canControl, true);
  // The next message from the phone needs no new attachment.
  await f.adapter.dispatch(id('claude'), turn('Next step'));
  f.active.get('claude').finish();
  await tick();
  while (f.adapter.settling.has(id('claude'))) await new Promise((done) => setTimeout(done, 20));
  // A real change on the PC afterwards still requires attaching again.
  appendFileSync(
    f.files.claude,
    JSON.stringify({ type: 'user', sessionId: 'existing-claude', cwd: f.cwd, message: { role: 'user', content: 'Typed on the PC' } }) + '\n',
  );
  const external = (await f.adapter.snapshot()).sessions.find((s) => s.provider === 'claude');
  assert.equal(external.execution.attached, false);
});
test('lease is checked again after asynchronous preparation and before approval/interrupt', async (t) => {
  const f = fixture(t);
  await f.adapter.claim(id('claude'), { externalReleased: true });
  let checks = 0;
  const error = Object.assign(Error('revoked'), { safeBeforeDispatch: true });
  await assert.rejects(
    () =>
      f.adapter.dispatch(id('claude'), turn(), {
        assertControl() {
          if (++checks > 1) throw error;
        },
      }),
    /revoked/,
  );
  assert.equal(f.calls.length, 0);
  await f.adapter.dispatch(id('claude'), turn());
  f.active.get('claude').event({ kind: 'approval', data: { requestId: 'approval', toolName: 'Write' } });
  for (const command of [{ type: 'interrupt' }, { type: 'approval', approvalId: 'approval', allow: true }])
    await assert.rejects(
      () =>
        f.adapter.dispatch(id('claude'), command, {
          assertControl() {
            throw error;
          },
        }),
      /revoked/,
    );
  assert.equal(f.calls.length, 1);
});
test('restart retains attachment but uncertain prior runs require reconciliation and never replay', async (t) => {
  const f = fixture(t);
  await f.adapter.claim(id('codex'), { externalReleased: true });
  const record = f.adapter.record(id('codex'));
  f.adapter.save(id('codex'), { ...record, state: 'running', pid: null });
  const next = new NativeControlAdapter(
    {
      id: f.adapter.id,
      host: f.adapter.host,
      ...f.config.discovery,
      database: f.directory.db,
      runtimeConfig: f.config,
    },
    { startTurn: f.startTurn, env: f.env },
  );
  t.after(() => next.close());
  const snapshot = await next.snapshot();
  assert.equal(snapshot.sessions.find((s) => s.provider === 'codex').execution.attached, false);
  assert.equal(
    snapshot.sessions.find((s) => s.provider === 'codex').execution.reason,
    'previous_run_unknown',
  );
  assert.equal(f.calls.length, 0);
});
test('native process environment uses destination homes and only the selected provider credentials', () => {
  const config = {
    ownerProfile: 'C:\\Target',
    discovery: { claudeHome: 'D:\\Claude', codexHome: 'D:\\Codex' },
  };
  const env = nativeEnvironment(config, 'claude', {
    OPENAI_API_KEY: 'codex-key',
    ANTHROPIC_API_KEY: 'claude-key',
    CLOUDFLARE_API_TOKEN: 'unrelated',
    USERPROFILE: 'C:\\Source',
    PATH: 'bin',
  });
  assert.equal(env.USERPROFILE, 'C:\\Target');
  assert.equal(env.CLAUDE_CONFIG_DIR, 'D:\\Claude');
  assert.equal(env.ANTHROPIC_API_KEY, 'claude-key');
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.CLOUDFLARE_API_TOKEN, undefined);
});
test('setup enables native execution explicitly while preserving existing registry/configuration', (t) => {
  const f = fixture(t);
  const original = initializeConfig(f.env);
  original.config.port = 18794;
  writeFileSync(original.file, JSON.stringify(original.config));
  const upgraded = initializeConfig(f.env, { enableExecution: true });
  assert.equal(upgraded.config.execution.enabled, true);
  assert.equal(upgraded.config.port, 18794);
});
test('HTTP attachment checks epoch/fields/CSRF; send is leased and deduplicated for the same native session', async (t) => {
  const f = fixture(t);
  const probe = createServer();
  await new Promise((done) => probe.listen(0, '127.0.0.1', done));
  f.config.port = probe.address().port;
  await new Promise((done) => probe.close(done));
  const app = await startDiscoveryWorkbench(f.config, { env: f.env, startTurn: f.startTurn });
  t.after(() => app.close());
  const response = await fetch(app.origin + '/api/control/bootstrap');
  const cookie = response.headers.get('set-cookie').split(';')[0],
    initial = await response.json();
  const post = async (path, value, csrf = initial.csrf) => {
    const response = await fetch(app.origin + path, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: app.origin,
        'X-Control-CSRF': csrf,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(value),
    });
    return { status: response.status, data: await response.json() };
  };
  const session = initial.snapshot.sessions.find((s) => s.provider === 'codex');
  const path = `/api/control/sessions/${session.id}`;
  const claim = { expectedEpoch: session.executorEpoch, requestId: randomUUID(), externalReleased: true };
  assert.equal((await post(path + '/claim', claim, 'wrong')).status, 403);
  assert.equal((await post(path + '/claim', { ...claim, cwd: f.root })).status, 400);
  assert.equal(
    (await post(path + '/claim', { ...claim, expectedEpoch: session.executorEpoch - 1 })).status,
    409,
  );
  const attached = await post(path + '/claim', claim);
  assert.equal(attached.data.operation.status, 'submitted');
  assert.equal(attached.data.snapshot.sessions.find((s) => s.id === session.id).execution.attached, true);
  assert.equal(f.calls.length, 0);
  const leased = await post(path + '/control/acquire', { expectedEpoch: session.executorEpoch });
  const command = {
    ...turn(),
    expectedEpoch: session.executorEpoch,
    requestId: randomUUID(),
    leaseToken: leased.data.lease.token,
  };
  assert.equal((await post(path + '/actions', command)).data.operation.status, 'submitted');
  assert.equal((await post(path + '/actions', command)).data.operation.status, 'submitted');
  assert.equal(f.calls.filter((c) => c.type === 'send').length, 1);
  f.active.get('codex').event({ kind: 'approval', data: { requestId: 'codex-approval', toolName: 'Write' } });
  const approval = {
    type: 'approval',
    approvalId: 'codex-approval',
    allow: false,
    requestId: randomUUID(),
    expectedEpoch: session.executorEpoch,
    leaseToken: leased.data.lease.token,
  };
  assert.equal((await post(path + '/actions', approval)).data.operation.status, 'submitted');
  assert.equal(f.calls.at(-1).type, 'approval');
  console.log('Native control fixture: ' + f.root);
});

test('phone photos travel from the HTTP API to the native turn and are deleted afterwards', async (t) => {
  const { existsSync } = await import('node:fs');
  const f = fixture(t);
  const probe = createServer();
  await new Promise((done) => probe.listen(0, '127.0.0.1', done));
  f.config.port = probe.address().port;
  await new Promise((done) => probe.close(done));
  const app = await startDiscoveryWorkbench(f.config, { env: f.env, startTurn: f.startTurn });
  t.after(() => app.close());
  const response = await fetch(app.origin + '/api/control/bootstrap');
  const cookie = response.headers.get('set-cookie').split(';')[0],
    initial = await response.json();
  const post = async (path, value) => {
    const reply = await fetch(app.origin + path, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: app.origin, 'X-Control-CSRF': initial.csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
    });
    return { status: reply.status, data: await reply.json() };
  };
  const session = initial.snapshot.sessions.find((s) => s.provider === 'claude');
  assert.equal(session.capabilities.images, true);
  const path = `/api/control/sessions/${session.id}`;
  await post(path + '/claim', { expectedEpoch: session.executorEpoch, requestId: randomUUID(), externalReleased: true });
  const leased = await post(path + '/control/acquire', { expectedEpoch: session.executorEpoch });
  const base = { ...turn('看看这张截图'), expectedEpoch: session.executorEpoch, leaseToken: leased.data.lease.token };
  const photo = Buffer.alloc(300000, 7).toString('base64'); // larger than the old 150 KB body limit
  for (const images of [
    [{ mediaType: 'text/html', data: photo }],
    new Array(5).fill({ mediaType: 'image/jpeg', data: photo }),
    [{ mediaType: 'image/jpeg', data: 'not base64!' }],
  ])
    assert.equal((await post(path + '/actions', { ...base, requestId: randomUUID(), images })).status, 400);
  assert.equal(f.calls.length, 0, 'invalid photos never reach the model');
  const sent = await post(path + '/actions', { ...base, requestId: randomUUID(), images: [{ mediaType: 'image/jpeg', data: photo }] });
  assert.equal(sent.data.operation.status, 'submitted');
  const call = f.calls.find((c) => c.type === 'send');
  assert.equal(call.options.content, '看看这张截图');
  assert.equal(call.options.images.length, 1);
  assert.equal(call.options.images[0].data, photo);
  assert.ok(existsSync(call.options.images[0].path), 'photo written for the provider');
  assert.equal(readFileSync(call.options.images[0].path).length, 300000);
  f.active.get('claude').finish();
  for (let i = 0; i < 50 && existsSync(call.options.images[0].path); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(existsSync(call.options.images[0].path), false, 'photo removed when the turn ends');
});

test('a message added while a Faye turn runs is steered into it; without a running turn it is refused', async (t) => {
  const f = fixture(t);
  await f.adapter.claim(id('codex'), { externalReleased: true });
  await assert.rejects(() => f.adapter.dispatch(id('codex'), { type: 'steer', content: 'extra' }), { code: 'no_owned_run' });
  await f.adapter.dispatch(id('codex'), turn());
  const snapshot = (await f.adapter.snapshot()).sessions.find((s) => s.provider === 'codex');
  assert.equal(snapshot.capabilities.steer, true);
  await assert.rejects(() => f.adapter.dispatch(id('codex'), { type: 'steer', content: '  ' }), { code: 'native_command_invalid' });
  assert.equal((await f.adapter.dispatch(id('codex'), { type: 'steer', content: 'Also run the tests.' })).status, 'submitted');
  assert.deepEqual(f.calls.at(-1), { type: 'steer', provider: 'codex', text: 'Also run the tests.' });
  assert.equal(f.calls.filter((c) => c.type === 'send').length, 1, 'no second turn was started');
});
