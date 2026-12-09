// Opt-in real binary protocol check. Never starts a model turn or uses a real profile.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const executable = resolve(
  process.argv[2] ??
    'node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe',
);
const root = mkdtempSync(join(tmpdir(), 'codex-real-protocol-fixture-'));
const cwd = join(root, 'synthetic-project');
const codexHome = join(root, 'codex');
const sessions = join(codexHome, 'sessions', '2026', '12', '02');
mkdirSync(cwd);
mkdirSync(sessions, { recursive: true });
const nativeId = '019b1100-0000-7000-8000-000000000001';
const missingId = '019b1100-0000-7000-8000-000000000002';
const timestamp = '2026-12-02T00:00:00.000Z';
writeFileSync(
  join(sessions, `rollout-2026-12-02T00-00-00-${nativeId}.jsonl`),
  JSON.stringify({
    timestamp,
    type: 'session_meta',
    payload: {
      id: nativeId,
      timestamp,
      cwd,
      originator: 'codex_cli_rs',
      cli_version: '0.166.0',
      source: 'cli',
      model_provider: 'openai',
    },
  }) + '\n',
);
const env = Object.fromEntries(
  Object.entries({
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    PATH: dirname(process.execPath),
    HOME: root,
    USERPROFILE: root,
    CODEX_HOME: codexHome,
    // Fresh Codex profiles can start a bundled public-plugin Git sync. This
    // no-model smoke is offline: disallow network Git transports and prompts.
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_TERMINAL_PROMPT: '0',
    TEMP: root,
    TMP: root,
  }).filter(([, value]) => typeof value === 'string'),
);
const result = {
  kind: 'real_binary_no_model_protocol_smoke',
  isolatedProfile: true,
  realCredentialsRead: false,
  modelTurnsStarted: 0,
  requests: [],
  syntheticRead: null,
  processExitCode: null,
  cleanup: false,
  pipeDrainTimedOut: false,
};
let child;
const pending = new Map();
let nextId = 1;
let closed;
let exited;
let closeObserved = false;
try {
  const version = spawnSync(executable, ['--version'], {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(version.status, 0, 'Pinned binary version must run');
  assert.match(version.stdout.trim(), /^codex-cli 0\.166\.0$/);
  result.version = version.stdout.trim();
  child = spawn(executable, ['app-server', '--stdio'], {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  closed = new Promise((done) =>
    child.once('close', (code) => {
      result.processExitCode = code;
      closeObserved = true;
      done();
    }),
  );
  exited = new Promise((done) =>
    child.once('exit', (code) => {
      result.processExitCode = code;
      done();
    }),
  );
  child.stderr.resume();
  child.on('error', () => {
    for (const waiter of pending.values()) waiter.reject(new Error('Real protocol process failed'));
  });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      return;
    }
    const waiter = pending.get(frame.id);
    if (waiter) {
      pending.delete(frame.id);
      clearTimeout(waiter.timer);
      waiter.resolve(frame);
    }
  });
  const request = (method, params) =>
    new Promise((resolveRequest, reject) => {
      assert.ok(['initialize', 'thread/read'].includes(method));
      const id = nextId++;
      result.requests.push(method);
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Real protocol request timed out'));
      }, 15000);
      pending.set(id, { resolve: resolveRequest, reject, timer });
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  const init = await request('initialize', {
    clientInfo: { name: 'synthetic_protocol_check', version: '1.0.0' },
    capabilities: { experimentalApi: false, explicitGatewayOauth: true },
  });
  assert.equal(init.error, undefined, 'initialize must succeed');
  child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
  const missing = await request('thread/read', { threadId: missingId, includeTurns: false });
  assert.ok(
    missing.error && typeof missing.error.code === 'number',
    'Missing synthetic thread must return a structured error',
  );
  result.missingRead = { structuredError: true, code: missing.error.code };
  const read = await request('thread/read', { threadId: nativeId, includeTurns: false });
  if (read.error) {
    result.syntheticRead = { accepted: false, structuredError: true, code: read.error.code };
  } else {
    assert.equal(read.result?.thread?.id, nativeId);
    assert.equal(
      realpathSync.native(read.result.thread.cwd).toLowerCase(),
      realpathSync.native(cwd).toLowerCase(),
    );
    result.syntheticRead = {
      accepted: true,
      threadIdMatches: true,
      cwdMatches: true,
      sessionIdPresent: typeof read.result.thread.sessionId === 'string',
      status: read.result.thread.status?.type ?? null,
    };
  }
} finally {
  for (const waiter of pending.values()) clearTimeout(waiter.timer);
  if (child) {
    const waitWithin = async (promise, ms) => {
      let timer;
      try {
        return await Promise.race([
          promise.then(() => true),
          new Promise((done) => {
            timer = setTimeout(() => done(false), ms);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end();
      if (!(await waitWithin(exited, 1500))) {
        child.kill();
        assert.ok(await waitWithin(exited, 1500), 'Owned app server must exit within the cleanup deadline');
      }
    }
    // Windows descendant Git helpers may inherit a pipe after Codex exits.
    // A process exit and complete stdio closure are distinct lifecycle events.
    if (!closeObserved && !(await waitWithin(closed, 500))) {
      result.pipeDrainTimedOut = true;
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      assert.ok(await waitWithin(closed, 500), 'Owned stdio must close within the cleanup deadline');
    }
  }
  assert.equal(dirname(root), tmpdir());
  assert.ok(root.includes('codex-real-protocol-fixture-'));
  rmSync(root, { recursive: true, force: true });
  result.cleanup = true;
}
assert.equal(result.processExitCode, 0, 'App server must stop cleanly');
console.log(JSON.stringify(result, null, 2));
