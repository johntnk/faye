import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename, resolve } from 'node:path';
import { SessionDirectory } from '../registry.mjs';
const host = { id: 'computer-a', name: 'Computer A', platform: 'win32' };
const executor = {
  id: 'cloudcli-a',
  hostId: host.id,
  name: 'CloudCLI',
  type: 'cloudcli',
  writable: true,
  availability: 'online',
};
const sample = (overrides = {}) => ({
  host,
  executor,
  projects: [{ localId: 'project-1', name: 'Demo', path: 'C:/Work/Demo', readOnly: false }],
  sessions: [
    {
      localId: 'app-1',
      projectLocalId: 'project-1',
      title: 'Test',
      provider: 'codex',
      nativeSessionId: null,
      cwd: 'C:/Work/Demo',
      state: 'idle',
      canControl: true,
    },
  ],
  ...overrides,
});
function setup(t, options = {}) {
  const dir = new SessionDirectory(':memory:', options);
  dir.beginExecutor(executor);
  dir.sync(sample());
  t.after(() => dir.close());
  return dir;
}
const owner = { clientId: 'phone', label: '手机' };

test('global session stays stable when native ID is assigned or project renamed', (t) => {
  const d = setup(t),
    before = d.snapshot();
  const changed = sample();
  changed.projects[0].name = 'Renamed';
  changed.sessions[0].nativeSessionId = 'native-123';
  changed.sessions[0].title = 'New title';
  d.sync(changed);
  assert.equal(d.snapshot().sessions[0].id, before.sessions[0].id);
  assert.equal(d.snapshot().projects[0].id, before.projects[0].id);
  assert.equal(d.snapshot().sessions[0].nativeSessionId, 'native-123');
});
test('only one browser controls a session and copied clientId without token does not authorize', (t) => {
  const d = setup(t),
    s = d.snapshot().sessions[0],
    lease = d.acquire(s.id, owner, s.executorEpoch);
  assert.throws(
    () => d.acquire(s.id, { clientId: 'desktop' }, s.executorEpoch),
    /controlled_by_another_client/,
  );
  assert.throws(() => d.validateLease(s.id, owner, 'wrong', s.executorEpoch), /input_control_required/);
  assert.equal(d.validateLease(s.id, owner, lease.token, lease.epoch).id, s.id);
  assert.equal(d.session(s.id).controller.label, '手机');
  assert.equal(d.session(s.id).controller.token, undefined);
});
test('expired lease rejects input and new controller fences the old browser', (t) => {
  let now = 1000;
  const d = setup(t, { now: () => now, leaseMs: 100 }),
    s = d.snapshot().sessions[0],
    a = d.acquire(s.id, owner, s.executorEpoch);
  now = 1101;
  assert.throws(() => d.validateLease(s.id, owner, a.token, a.epoch), /input_control_required/);
  const b = d.acquire(s.id, { clientId: 'desktop' }, s.executorEpoch);
  assert.ok(b.token);
  assert.throws(() => d.validateLease(s.id, owner, a.token, a.epoch), /input_control_required/);
});
test('executor restart preserves global IDs and invalidates stale epoch and lease', (t) => {
  const d = setup(t),
    s = d.snapshot().sessions[0],
    lease = d.acquire(s.id, owner, s.executorEpoch);
  d.beginExecutor(executor);
  d.sync(sample());
  const next = d.snapshot().sessions[0];
  assert.equal(next.id, s.id);
  assert.ok(next.executorEpoch > s.executorEpoch);
  assert.throws(() => d.validateLease(s.id, owner, lease.token, lease.epoch), /stale_executor_epoch/);
  assert.equal(next.controller, null);
});
test('native claims conflict across executors even on another computer', (t) => {
  const d = setup(t);
  const a = sample();
  a.sessions[0].nativeSessionId = 'shared';
  d.sync(a);
  const second = sample({
    host: { ...host, id: 'computer-b' },
    executor: { ...executor, id: 'cloudcli-b', hostId: 'computer-b' },
  });
  second.sessions[0].nativeSessionId = 'shared';
  d.beginExecutor(second.executor);
  d.sync(second);
  const sessions = d.snapshot().sessions;
  assert.equal(sessions.length, 2);
  for (const s of sessions) {
    assert.equal(s.canControl, false);
    assert.equal(s.conflict, 'native_session_owned_by_multiple_executors');
  }
});
test('native ownership survives disconnect and cannot be claimed by another executor', (t) => {
  const d = setup(t);
  const a = sample();
  a.sessions[0].nativeSessionId = 'shared';
  d.sync(a);
  d.offline(executor.id);
  const b = sample({ executor: { ...executor, id: 'other' } });
  b.sessions[0].nativeSessionId = 'shared';
  d.beginExecutor(b.executor);
  d.sync(b);
  assert.ok(d.snapshot().sessions.every((s) => s.conflict));
});
test('Codex native thread ID is the cross-executor claim key', (t) => {
  const d = setup(t);
  const a = sample();
  Object.assign(a.sessions[0], { nativeSessionId: 'job-a', nativeThreadId: 'thread-shared' });
  d.sync(a);
  const b = sample({ executor: { ...executor, id: 'other' } });
  Object.assign(b.sessions[0], { nativeSessionId: 'job-b', nativeThreadId: 'thread-shared' });
  d.beginExecutor(b.executor);
  d.sync(b);
  assert.ok(d.snapshot().sessions.every((s) => s.conflict));
});
test('mock native identity does not collide with a real provider identity', (t) => {
  const d = setup(t);
  const a = sample();
  a.sessions[0].nativeSessionId = 'shared';
  d.sync(a);
  const b = sample({ executor: { ...executor, id: 'fixture' } });
  Object.assign(b.sessions[0], { nativeSessionId: 'shared', realm: 'mock' });
  d.beginExecutor(b.executor);
  d.sync(b);
  assert.ok(d.snapshot().sessions.every((s) => !s.conflict));
});
test('same computer and canonical path have one project across executors', (t) => {
  const d = setup(t);
  const b = sample({ executor: { ...executor, id: 'legacy', writable: false } });
  b.projects[0].path = 'c:\\work\\DEMO';
  b.projects[0].readOnly = true;
  d.beginExecutor(b.executor);
  d.sync(b);
  assert.equal(d.snapshot().projects.length, 1);
  assert.equal(d.snapshot().sessions.length, 2);
  assert.equal(d.snapshot().projects[0].readOnly, false);
});
test('readonly legacy sessions retain external control metadata without granting a lease', (t) => {
  const d = setup(t);
  const a = sample();
  a.executor = { ...executor, writable: false };
  a.sessions[0].controller = { clientId: 'old-browser', expiresAt: Date.now() + 100000 };
  d.sync(a);
  const s = d.snapshot().sessions[0];
  assert.equal(s.controller.external, true);
  assert.throws(() => d.acquire(s.id, owner, s.executorEpoch), /session_not_controllable/);
});
test('request IDs deduplicate delivery and changed content is rejected', (t) => {
  const d = setup(t),
    s = d.snapshot().sessions[0],
    lease = d.acquire(s.id, owner, s.executorEpoch);
  const validate = () => d.validateLease(s.id, owner, lease.token, lease.epoch);
  const a = d.beginOperation(s.id, owner, 'request-1', { type: 'send', content: 'hello' }, validate);
  assert.equal(a.duplicate, false);
  d.finishOperation(a.operation.id, 'unknown');
  const again = d.beginOperation(s.id, owner, 'request-1', { type: 'send', content: 'hello' }, () => {
    throw Error('must not dispatch twice');
  });
  assert.equal(again.duplicate, true);
  assert.equal(again.operation.status, 'unknown');
  assert.throws(
    () => d.beginOperation(s.id, owner, 'request-1', { type: 'send', content: 'changed' }, validate),
    /request_id_reused/,
  );
});
test('uncertain in-flight operation survives process restart without being retried', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'control-registry-'));
  const file = join(root, 'directory.sqlite');
  t.after(() => {
    assert.equal(resolve(dirname(root)), resolve(tmpdir()));
    assert.ok(basename(root).startsWith('control-registry-'));
    rmSync(root, { recursive: true, force: true });
  });
  let d = new SessionDirectory(file);
  const identity = d.identity('computer');
  d.beginExecutor(executor);
  d.sync(sample());
  const id = d.snapshot().sessions[0].id;
  d.beginOperation(id, owner, 'request-1', { type: 'send' });
  d.close();
  d = new SessionDirectory(file);
  assert.equal(d.identity('computer'), identity);
  assert.equal(d.snapshot().sessions[0].id, id);
  assert.equal(d.beginOperation(id, owner, 'request-1', { type: 'send' }).operation.status, 'unknown');
  d.close();
});
test('failed operation validation is atomic and does not reserve a request ID', (t) => {
  const d = setup(t);
  assert.throws(
    () =>
      d.beginOperation('scope', owner, 'request-1', {}, () => {
        throw Error('denied');
      }),
    /denied/,
  );
  assert.equal(d.beginOperation('scope', owner, 'request-1', {}).duplicate, false);
});
test('missing and offline sessions remain in history but cannot receive new input', (t) => {
  const d = setup(t),
    id = d.snapshot().sessions[0].id;
  d.sync(sample({ sessions: [] }));
  const s = d.session(id);
  assert.equal(s.availability, 'offline');
  assert.equal(s.state, 'needs-reconcile');
  assert.throws(() => d.acquire(s.id, owner, s.executorEpoch), /session_not_controllable/);
  d.offline(executor.id);
  assert.equal(d.snapshot().hosts[0].availability, 'offline');
});
test('lease renew and release require the current controller secret', (t) => {
  let now = 1000;
  const d = setup(t, { now: () => now }),
    s = d.snapshot().sessions[0],
    lease = d.acquire(s.id, owner, s.executorEpoch);
  now += 100;
  assert.ok(d.renew(s.id, owner, lease.token, lease.epoch).expiresAt > lease.expiresAt);
  assert.throws(
    () => d.release(s.id, { clientId: 'other' }, lease.token, lease.epoch),
    /input_control_required/,
  );
  d.release(s.id, owner, lease.token, lease.epoch);
  assert.equal(d.session(s.id).controller, null);
});
