import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { SessionDirectory } from '../registry.mjs';
import { NativeDiscoveryAdapter } from '../discovery.mjs';
import { NativeControlAdapter } from '../native-control.mjs';

const localId = 'claude:regression-session';
const command = { type: 'send', content: 'Synthetic continuation', permissionMode: 'default' };
const tick = () => new Promise((done) => setImmediate(done));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};

test('unconfirmed process cleanup preserves PID and blocks another attachment after a completed turn', async (t) => {
  const f = fixture(t);
  f.driverPid = process.pid;
  await f.attach();
  await f.adapter.dispatch(localId, command);
  f.handles[0].finish({ success: true, cleanupIncomplete: true, processExitUnknown: true, pid: process.pid });
  await tick();
  const record = f.adapter.record(localId);
  assert.equal(record.attached, false);
  assert.equal(record.state, 'needs-reconcile');
  assert.equal(record.pid, process.pid);
  await assert.rejects(() => f.attach(), { code: 'previous_native_process_still_exists' });
});

function fixture(t) {
  const temporaryRoot = resolve(tmpdir());
  const root = mkdtempSync(join(temporaryRoot, 'native-control-regression-'));
  const ownerProfile = join(root, 'synthetic owner');
  const cwd = join(root, 'synthetic project');
  const claudeHome = join(ownerProfile, '.claude');
  const codexHome = join(ownerProfile, '.codex');
  const transcriptDirectory = join(claudeHome, 'projects', 'synthetic');
  mkdirSync(transcriptDirectory, { recursive: true });
  mkdirSync(cwd);
  const source = join(transcriptDirectory, 'regression-session.jsonl');
  const transcript =
    JSON.stringify({
      type: 'user',
      sessionId: 'regression-session',
      cwd,
      timestamp: '2026-01-01T00:00:00Z',
      message: { role: 'user', content: 'Synthetic earlier turn' },
    }) + '\n';
  writeFileSync(source, transcript);
  const directory = new SessionDirectory(join(root, 'workbench', 'directory.sqlite3'));
  const runtimeConfig = { ownerProfile, discovery: { claudeHome, codexHome } };
  const f = {
    root,
    cwd,
    source,
    transcript,
    directory,
    runtimeConfig,
    calls: [],
    handles: [],
    adapters: [],
    barriers: [],
    interruptReceipt: { status: 'submitted' },
    approvalReceipt: { status: 'submitted' },
    startBarrier: null,
  };
  f.barrier = () => {
    const value = deferred();
    f.barriers.push(value);
    return value;
  };
  f.started = f.barrier();
  f.startTurn = async (provider, options) => {
    options.assertControl();
    f.calls.push({ type: 'start', provider, nativeId: options.nativeId });
    f.started.resolve();
    if (f.startBarrier) await f.startBarrier.promise;
    const completion = deferred();
    let settled = false;
    const handle = {
      done: completion.promise,
      pid: f.driverPid,
      closeCalls: 0,
      event: options.onEvent,
      finish(data = { success: true, aborted: false }) {
        if (settled) return;
        settled = true;
        options.onEvent({ kind: 'completed', data });
        completion.resolve(data);
      },
      doneWithoutEvent(reject = false) {
        if (settled) return;
        settled = true;
        if (reject) completion.reject(new Error('synthetic transport failure'));
        else completion.resolve();
      },
      async interrupt({ assertControl }) {
        assertControl();
        f.calls.push({ type: 'interrupt', provider });
        if (f.interruptReceipt.status !== 'unknown') handle.finish({ success: false, aborted: true });
        return f.interruptReceipt;
      },
      async approve(requestId, allow, { assertControl }) {
        assertControl();
        f.calls.push({ type: 'approval', provider, requestId, allow });
        return f.approvalReceipt;
      },
      async close() {
        handle.closeCalls++;
        handle.finish({ success: false, aborted: true });
        return handle.done;
      },
    };
    f.handles.push(handle);
    options.onEvent({ kind: 'state', data: { state: 'running' } });
    return handle;
  };
  f.createAdapter = (config = runtimeConfig) => {
    const adapter = new NativeControlAdapter(
      {
        id: 'synthetic-native-executor',
        host: { id: 'synthetic-host', name: 'Synthetic host', platform: process.platform },
        ...config.discovery,
        database: directory.db,
        runtimeConfig: config,
      },
      { startTurn: f.startTurn, env: {} },
    );
    f.adapters.push(adapter);
    return adapter;
  };
  f.adapter = f.createAdapter();
  f.attach = () => f.adapter.claim(localId, { externalReleased: true });
  f.start = async () => {
    await f.attach();
    await f.adapter.dispatch(localId, command);
    return f.handles.at(-1);
  };
  f.session = async (adapter = f.adapter) =>
    (await adapter.snapshot()).sessions.find((session) => session.localId === localId);
  t.after(async () => {
    for (const barrier of f.barriers) barrier.resolve();
    for (const adapter of f.adapters) await adapter.close();
    directory.close();
    // Only remove the exact mkdtemp fixture under the intended temporary root.
    assert.equal(dirname(resolve(root)), temporaryRoot);
    assert.ok(basename(root).startsWith('native-control-regression-'));
    rmSync(root, { recursive: true, force: true });
  });
  return f;
}

function pauseHistory(t, f) {
  const entered = f.barrier(),
    resume = f.barrier();
  const original = NativeDiscoveryAdapter.prototype.history;
  t.mock.method(NativeDiscoveryAdapter.prototype, 'history', async function (...args) {
    if (this === f.adapter) {
      entered.resolve();
      await resume.promise;
    }
    return original.apply(this, args);
  });
  return { entered, resume };
}

test(
  'unknown completion stays detached across refresh and restart, with no automatic new turn',
  { timeout: 5000 },
  async (t) => {
    const f = fixture(t);
    const handle = await f.start();
    handle.finish({ success: false, aborted: false, unknown: true });
    await tick();
    const session = await f.session();
    assert.equal(session.execution.attached, false);
    assert.equal(session.state, 'needs-reconcile');
    assert.equal(session.canControl, false);
    assert.equal(f.adapter.record(localId).state, 'needs-reconcile');
    await assert.rejects(() => f.adapter.dispatch(localId, command), {
      code: 'native_session_requires_attachment',
    });
    await f.adapter.close();
    const next = f.createAdapter();
    const restarted = await f.session(next);
    assert.equal(restarted.execution.attached, false);
    assert.equal(restarted.state, 'needs-reconcile');
    assert.equal(f.calls.filter((call) => call.type === 'start').length, 1);
  },
);

test(
  'a rejected resend preserves the unknown-run evidence needed to reject attachment while its process exists',
  { timeout: 5000 },
  async (t) => {
    const f = fixture(t);
    // This synthetic test process is the only PID probed; nothing is terminated.
    f.driverPid = process.pid;
    const handle = await f.start();
    handle.finish({ success: false, aborted: false, unknown: true });
    await tick();
    const before = f.adapter.record(localId);
    assert.equal(before.reason, 'previous_run_unknown');
    assert.equal(before.pid, process.pid);
    await assert.rejects(() => f.adapter.dispatch(localId, command), {
      code: 'native_session_requires_attachment',
    });
    const after = f.adapter.record(localId);
    assert.equal(after.reason, before.reason);
    assert.equal(after.pid, before.pid);
    await assert.rejects(() => f.attach(), { code: 'previous_native_process_still_exists' });
    assert.equal(f.calls.filter((call) => call.type === 'start').length, 1);
  },
);

for (const rejected of [false, true]) {
  test(
    `a ${rejected ? 'rejected' : 'resolved'} driver done without a terminal event requires reconciliation`,
    { timeout: 5000 },
    async (t) => {
      const f = fixture(t);
      const handle = await f.start();
      handle.doneWithoutEvent(rejected);
      await tick();
      const session = await f.session();
      assert.equal(session.execution.attached, false);
      assert.equal(session.state, 'needs-reconcile');
      assert.equal(f.adapter.runs.has(localId), false);
      assert.equal(f.calls.filter((call) => call.type === 'start').length, 1);
    },
  );
}

test(
  'an authoritative successful completion keeps its completed state and valid attachment',
  { timeout: 5000 },
  async (t) => {
    const f = fixture(t);
    const handle = await f.start();
    handle.finish();
    await tick();
    const session = await f.session();
    assert.equal(session.state, 'completed');
    assert.equal(session.execution.attached, true);
    assert.equal(session.execution.ownedRun, false);
    assert.equal(session.canControl, true);
  },
);

test(
  'unknown approval and interrupt receipts remain unknown and do not resolve the approval',
  { timeout: 5000 },
  async (t) => {
    const f = fixture(t);
    const handle = await f.start();
    handle.event({ kind: 'approval', data: { requestId: 'synthetic-approval', toolName: 'Write' } });
    f.approvalReceipt = { status: 'unknown' };
    const approval = await f.adapter.dispatch(localId, {
      type: 'approval',
      approvalId: 'synthetic-approval',
      allow: true,
    });
    assert.equal(approval.status, 'unknown');
    let session = await f.session();
    assert.equal(session.state, 'waiting-for-approval');
    assert.deepEqual(
      session.pendingApprovals.map((item) => item.requestId),
      ['synthetic-approval'],
    );
    f.interruptReceipt = { status: 'unknown' };
    const interrupted = await f.adapter.dispatch(localId, { type: 'interrupt' });
    assert.equal(interrupted.status, 'unknown');
    session = await f.session();
    assert.equal(session.execution.ownedRun, true);
    assert.equal(session.pendingApprovals.length, 1);
  },
);

test(
  'provider-resolved approvals clear pending state and tool output does not become assistant text',
  { timeout: 5000 },
  async (t) => {
    const f = fixture(t);
    const handle = await f.start();
    const events = [];
    f.adapter.on('session_event', (event) => events.push(event));
    handle.event({ kind: 'approval', data: { requestId: 'resolved-by-provider', toolName: 'Write' } });
    handle.event({ kind: 'state', data: { state: 'running', resolvedApprovalId: 'resolved-by-provider' } });
    assert.equal((await f.session()).pendingApprovals.length, 0);
    assert.ok(
      events.some(
        (event) =>
          event.kind === 'state' &&
          event.data.detail === 'permission_resolved' &&
          event.data.approvalId === 'resolved-by-provider',
      ),
    );
    events.length = 0;
    handle.event({ kind: 'chunk', data: { role: 'tool', text: 'Synthetic command output' } });
    assert.deepEqual(
      events.map((event) => event.kind),
      ['history_changed'],
    );
    handle.event({ kind: 'chunk', data: { role: 'assistant', text: 'Synthetic assistant response' } });
    assert.equal(events.at(-1).kind, 'chunk');
    assert.equal(events.at(-1).data.text, 'Synthetic assistant response');
  },
);

test('claim preparation excludes send until the attachment has been saved', { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  await f.attach();
  const paused = pauseHistory(t, f);
  const claim = f.attach();
  await paused.entered.promise;
  await assert.rejects(() => f.adapter.dispatch(localId, command), { code: 'native_owned_run_active' });
  paused.resume.resolve();
  await claim;
  assert.equal(f.adapter.record(localId).state, 'idle');
  assert.equal(f.calls.length, 0);
});

test(
  'send preparation excludes a concurrent claim and preserves the running record',
  { timeout: 5000 },
  async (t) => {
    const f = fixture(t);
    await f.attach();
    const paused = pauseHistory(t, f);
    const sending = f.adapter.dispatch(localId, command);
    await paused.entered.promise;
    await assert.rejects(() => f.attach(), { code: 'native_owned_run_active' });
    paused.resume.resolve();
    await sending;
    assert.equal(f.adapter.record(localId).state, 'running');
    assert.equal(f.calls.filter((call) => call.type === 'start').length, 1);
  },
);

test(
  'closing while history preparation is pending prevents a later model start',
  { timeout: 5000 },
  async (t) => {
    const f = fixture(t);
    await f.attach();
    const paused = pauseHistory(t, f);
    const sending = f.adapter.dispatch(localId, command);
    const rejected = assert.rejects(sending, { code: 'native_discovery_closed' });
    await paused.entered.promise;
    const closing = f.adapter.close();
    await assert.rejects(() => f.attach(), { code: 'native_discovery_closed' });
    paused.resume.resolve();
    await rejected;
    await closing;
    assert.equal(f.calls.length, 0);
    assert.equal(f.adapter.runs.size, 0);
    assert.equal(f.adapter.closed, true);
  },
);

test(
  'closing waits for an in-flight start and closes its late handle before returning',
  { timeout: 5000 },
  async (t) => {
    const f = fixture(t);
    await f.attach();
    f.startBarrier = f.barrier();
    const sending = f.adapter.dispatch(localId, command);
    await f.started.promise;
    let closeReturned = false;
    const closing = f.adapter.close().then(() => {
      closeReturned = true;
    });
    await tick();
    assert.equal(closeReturned, false);
    f.startBarrier.resolve();
    await sending;
    await closing;
    assert.ok(f.handles[0].closeCalls >= 1);
    assert.equal(f.adapter.runs.size, 0);
    assert.equal(f.adapter.closed, true);
    assert.equal(f.adapter.record(localId).state, 'interrupted');
  },
);

test(
  'a missing transcript does not remove the owned run or prevent its leased interrupt',
  { timeout: 5000 },
  async (t) => {
    const f = fixture(t);
    await f.start();
    const initial = await f.adapter.snapshot();
    f.directory.beginExecutor(initial.executor);
    f.directory.sync(initial);
    const original = f.directory.snapshot().sessions[0];
    renameSync(f.source, join(f.root, 'removed-transcript.jsonl'));
    const changed = await f.adapter.snapshot();
    f.directory.sync(changed);
    const retained = f.directory.session(original.id);
    assert.equal(retained.execution.attached, false);
    assert.equal(retained.execution.ownedRun, true);
    assert.equal(retained.availability, 'online');
    assert.equal(retained.canControl, true);
    assert.equal(changed.projects.length, 1);
    const client = { clientId: 'synthetic-browser', label: 'Synthetic browser' };
    const lease = f.directory.acquire(original.id, client, retained.executorEpoch);
    await f.adapter.dispatch(
      localId,
      { type: 'interrupt' },
      {
        assertControl: () => f.directory.validateLease(original.id, client, lease.token, lease.epoch),
      },
    );
    await tick();
    assert.equal(f.calls.at(-1).type, 'interrupt');
    assert.equal(f.adapter.runs.has(localId), false);
  },
);

for (const observeBeforeFinish of [false, true]) {
  test(
    `source replacement cannot be accepted as ordinary output ${observeBeforeFinish ? 'after a scan' : 'at completion'}`,
    { timeout: 5000 },
    async (t) => {
      const f = fixture(t);
      const handle = await f.start();
      const prior = f.adapter.record(localId).fingerprint;
      renameSync(f.source, join(f.root, 'original-transcript.jsonl'));
      writeFileSync(f.source, f.transcript);
      if (observeBeforeFinish) {
        const during = await f.session();
        assert.equal(during.execution.attached, false);
        assert.equal(during.execution.ownedRun, true);
      }
      handle.finish();
      await tick();
      const record = f.adapter.record(localId);
      assert.equal(record.attached, false);
      assert.equal(record.state, 'needs-reconcile');
      assert.deepEqual(record.fingerprint, prior);
      const after = await f.session();
      assert.equal(after.execution.attached, false);
      assert.equal(after.execution.canAttach, true);
    },
  );
}

test(
  'a configured source home change invalidates a persisted attachment even for the same native ID and cwd',
  { timeout: 5000 },
  async (t) => {
    const f = fixture(t);
    await f.attach();
    const original = f.adapter.record(localId);
    await f.adapter.close();
    const alternateHome = join(f.root, 'alternate-home');
    const alternateHistory = join(alternateHome, 'projects', 'synthetic');
    mkdirSync(alternateHistory, { recursive: true });
    writeFileSync(join(alternateHistory, 'regression-session.jsonl'), readFileSync(f.source));
    const next = f.createAdapter({
      ...f.runtimeConfig,
      discovery: { ...f.runtimeConfig.discovery, claudeHome: alternateHome },
    });
    const session = await f.session(next);
    assert.equal(session.nativeSessionId, original.nativeId);
    assert.equal(session.execution.attached, false);
    assert.equal(session.execution.reason, 'source_changed');
    assert.equal(session.state, 'needs-reconcile');
    assert.equal(next.record(localId).home, original.home);
    assert.equal(f.calls.length, 0);
  },
);
