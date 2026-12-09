import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  appendFileSync,
  linkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { defaultConfig, validateConfig, initializeConfig } from '../../portable/configure.mjs';
import { startDiscoveryWorkbench } from '../../portable/launch.mjs';
import { buildWindowsPackage, packageFiles } from '../../portable/build.mjs';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'portable-native-test-'));
  const env = {
    USERPROFILE: join(root, '目标 用户'),
    LOCALAPPDATA: join(root, 'local data'),
    COMPUTERNAME: 'Destination-Windows',
  };
  mkdirSync(env.USERPROFILE, { recursive: true });
  return { root, env };
}
async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const port = server.address().port;
  await new Promise((done) => server.close(done));
  return port;
}
test('destination defaults derive both native homes from the destination profile; credentials are not serialized', () => {
  const f = fixture();
  const config = defaultConfig({
    ...f.env,
    OPENAI_API_KEY: 'credential-trap',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth-trap',
  });
  assert.equal(config.discovery.codexHome, join(f.env.USERPROFILE, '.codex'));
  assert.equal(config.discovery.claudeHome, join(f.env.USERPROFILE, '.claude'));
  assert.ok(!JSON.stringify(config).includes('trap'));
  assert.deepEqual(validateConfig(config, f.env), config);
});
test('explicit custom native homes are honored, relative paths are rejected', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CODEX_HOME: join(f.root, 'custom-codex'),
    CLAUDE_CONFIG_DIR: join(f.root, 'custom-claude'),
  };
  assert.equal(defaultConfig(env).discovery.codexHome, env.CODEX_HOME);
  assert.equal(defaultConfig(env).discovery.claudeHome, env.CLAUDE_CONFIG_DIR);
  assert.throws(() => defaultConfig({ ...env, CODEX_HOME: './relative' }), /absolute/);
});
test('setup is idempotent and preserves manual target configuration', () => {
  const f = fixture();
  const first = initializeConfig(f.env);
  first.config.port = 18794;
  writeFileSync(first.file, JSON.stringify(first.config));
  const second = initializeConfig(f.env);
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.config.port, 18794);
});
test('configuration rejects another user profile, public binding, and overlapping state/source directories', () => {
  const f = fixture();
  const config = defaultConfig(f.env);
  assert.throws(
    () => validateConfig({ ...config, ownerProfile: join(f.root, 'someone-else') }, f.env),
    /different Windows profile/,
  );
  assert.throws(() => validateConfig({ ...config, host: '0.0.0.0' }, f.env), /local/);
  assert.throws(
    () => validateConfig({ ...config, dataDirectory: join(config.discovery.codexHome, 'state') }, f.env),
    /overlap/,
  );
  assert.throws(() => validateConfig({ ...config, dataDirectory: f.env.USERPROFILE }, f.env), /overlap/);
});
test('linked registry and SQLite sidecars cannot overwrite native profile files', async () => {
  const f = fixture();
  const config = defaultConfig(f.env);
  config.port = await freePort();
  mkdirSync(config.discovery.codexHome, { recursive: true });
  const original = join(config.discovery.codexHome, 'synthetic-native.sqlite');
  writeFileSync(original, 'synthetic native data must remain unchanged');
  for (const [index, suffix] of ['', '-wal', '-shm', '-journal'].entries()) {
    const dataDirectory = join(f.root, 'linked-state-' + index);
    mkdirSync(dataDirectory);
    linkSync(original, join(dataDirectory, 'directory.sqlite3' + suffix));
    await assert.rejects(
      () => startDiscoveryWorkbench({ ...config, dataDirectory }, { env: f.env }),
      /Refusing linked/,
    );
    assert.equal(readFileSync(original, 'utf8'), 'synthetic native data must remain unchanged');
  }
});
test('packaging copies only the explicit public allowlist with verified checksums', () => {
  const f = fixture();
  const result = buildWindowsPackage(join(f.root, 'distribution'));
  const manifest = JSON.parse(readFileSync(join(result.directory, 'PACKAGE-MANIFEST.json'), 'utf8'));
  assert.deepEqual(
    manifest.files.map((file) => file.path),
    packageFiles.map(([, target]) => target),
  );
  for (const file of manifest.files) {
    assert.ok(
      !/(?:^|\/)(?:private|node_modules|\.git|\.env)|auth\.json|credentials|\.sqlite|\.db$/i.test(file.path),
      file.path,
    );
    assert.equal(
      createHash('sha256')
        .update(readFileSync(join(result.directory, file.path)))
        .digest('hex'),
      file.sha256,
    );
  }
  assert.deepEqual(
    Object.keys(JSON.parse(readFileSync(join(result.directory, 'package.json'), 'utf8')).dependencies),
    ['jose', '@anthropic-ai/claude-agent-sdk', '@openai/codex'],
  );
  assert.throws(() => buildWindowsPackage(result.directory), /never overwritten/);
});
test('first startup discovers both providers without accounts, blocks control, preserves IDs after restart and leaves original files intact', async (t) => {
  const f = fixture();
  const config = defaultConfig(f.env);
  config.port = await freePort();
  const project = join(f.root, '已有 项目');
  mkdirSync(project);
  const claudeRoot = join(config.discovery.claudeHome, 'projects', 'encoded-project');
  const codexRoot = join(config.discovery.codexHome, 'sessions', '2026', '12', '01');
  mkdirSync(claudeRoot, { recursive: true });
  mkdirSync(codexRoot, { recursive: true });
  const claudeFile = join(claudeRoot, 'fixture-claude.jsonl');
  writeFileSync(
    claudeFile,
    [
      {
        type: 'user',
        sessionId: 'fixture-claude',
        cwd: project,
        timestamp: '2026-12-01T01:00:00Z',
        message: { role: 'user', content: 'Synthetic question' },
      },
      {
        type: 'assistant',
        sessionId: 'fixture-claude',
        timestamp: '2026-12-01T01:00:01Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'SYNTHETIC report from existing Claude history' }],
        },
      },
    ]
      .map(JSON.stringify)
      .join('\n') + '\n',
  );
  const codexFile = join(codexRoot, 'rollout-fixture-codex.jsonl');
  writeFileSync(
    codexFile,
    [
      {
        type: 'session_meta',
        timestamp: '2026-12-01T01:00:00Z',
        payload: { id: 'fixture-codex', cwd: project, source: 'cli' },
      },
      {
        type: 'event_msg',
        timestamp: '2026-12-01T01:00:01Z',
        payload: { type: 'user_message', message: 'Synthetic Codex question' },
      },
      {
        type: 'response_item',
        timestamp: '2026-12-01T01:00:02Z',
        payload: {
          type: 'message',
          role: 'assistant',
          channel: 'final',
          content: [{ type: 'output_text', text: 'SYNTHETIC report from existing Codex history' }],
        },
      },
    ]
      .map(JSON.stringify)
      .join('\n') + '\n',
  );
  const originals = [claudeFile, codexFile].map((file) => readFileSync(file, 'utf8'));
  let app = await startDiscoveryWorkbench(config, { env: f.env });
  t.after(async () => {
    if (app) await app.close();
  });
  const response = await fetch(app.origin + '/api/control/bootstrap');
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const { snapshot, csrf } = await response.json();
  assert.equal(snapshot.hosts.length, 1);
  assert.equal(snapshot.projects.length, 1);
  assert.equal(snapshot.sessions.length, 2);
  assert.equal(snapshot.executors[0].type, 'native-discovery');
  assert.equal(snapshot.executors[0].writable, false);
  const registryBefore = readFileSync(join(config.dataDirectory, 'directory.sqlite3'));
  await assert.rejects(() => startDiscoveryWorkbench(config, { env: f.env }), /already running/);
  assert.deepEqual(readFileSync(join(config.dataDirectory, 'directory.sqlite3')), registryBefore);
  for (const session of snapshot.sessions) {
    assert.equal(session.canControl, false);
    assert.equal(session.state, 'unknown');
    const history = await (
      await fetch(app.origin + `/api/control/sessions/${session.id}/history`, { headers: { Cookie: cookie } })
    ).json();
    assert.ok(history.messages.some((m) => m.role === 'assistant' && m.text.includes('SYNTHETIC report')));
    const denied = await fetch(app.origin + `/api/control/sessions/${session.id}/control/acquire`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: app.origin,
        'X-Control-CSRF': csrf,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ expectedEpoch: session.executorEpoch }),
    });
    assert.equal(denied.status, 409);
  }
  assert.equal((await fetch(app.origin + '/api/auth/register')).status, 404);
  if (process.env.PORTABLE_TEST_MOBILE === '1') {
    const { checkControlMobile } = await import('./mobile-check.mjs');
    await checkControlMobile({
      origin: app.origin,
      data: f.root,
      sessionId: snapshot.sessions.find((s) => s.provider === 'claude').id,
      readOnly: true,
    });
  }
  assert.deepEqual(
    [claudeFile, codexFile].map((file) => readFileSync(file, 'utf8')),
    originals,
  );
  const eventsAbort = new AbortController();
  const eventDeadline = setTimeout(() => eventsAbort.abort(), 5000);
  const eventsResponse = await fetch(app.origin + '/api/control/events', {
    headers: { Cookie: cookie },
    signal: eventsAbort.signal,
  });
  const reader = eventsResponse.body.getReader();
  try {
    const incoming = (async () => {
      let events = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) throw Error('SSE closed before the file event');
        events += Buffer.from(value).toString('utf8');
        if (events.includes('"kind":"history_changed"')) return;
      }
    })();
    appendFileSync(
      claudeFile,
      JSON.stringify({
        type: 'assistant',
        sessionId: 'fixture-claude',
        timestamp: '2026-12-01T01:00:03Z',
        message: { role: 'assistant', content: 'SYNTHETIC new report from an external file event' },
      }) + '\n',
    );
    await incoming;
    const session = snapshot.sessions.find((s) => s.provider === 'claude');
    const updated = await (
      await fetch(app.origin + `/api/control/sessions/${session.id}/history`, { headers: { Cookie: cookie } })
    ).json();
    assert.ok(updated.messages.some((m) => m.text.includes('external file event')));
  } finally {
    clearTimeout(eventDeadline);
    eventsAbort.abort();
    await reader.cancel().catch(() => {});
  }
  const afterExternalWrite = [claudeFile, codexFile].map((file) => readFileSync(file, 'utf8'));
  await app.close();
  app = null;
  const occupied = createServer();
  await new Promise((done) => occupied.listen(config.port, '127.0.0.1', done));
  const beforePortConflict = readFileSync(join(config.dataDirectory, 'directory.sqlite3'));
  try {
    await assert.rejects(() => startDiscoveryWorkbench(config, { env: f.env }), { code: 'EADDRINUSE' });
    assert.deepEqual(readFileSync(join(config.dataDirectory, 'directory.sqlite3')), beforePortConflict);
  } finally {
    await new Promise((done) => occupied.close(done));
  }
  app = await startDiscoveryWorkbench(config, { env: f.env });
  const restarted = app.directory.snapshot();
  assert.deepEqual(restarted.sessions.map((s) => s.id).sort(), snapshot.sessions.map((s) => s.id).sort());
  assert.equal(restarted.hosts[0].id, snapshot.hosts[0].id);
  assert.deepEqual(
    [claudeFile, codexFile].map((file) => readFileSync(file, 'utf8')),
    afterExternalWrite,
  );
  assert.ok(!readdirSync(config.dataDirectory).includes('auth.db'));
  writeFileSync(
    join(f.root, 'result.json'),
    JSON.stringify(
      {
        checks: [
          'two providers',
          'single owner without accounts',
          'read-only enforcement',
          'stable identity after restart',
          'native files unchanged',
          'file event to SSE and history',
        ],
        modelCalls: 0,
        mobile: process.env.PORTABLE_TEST_MOBILE === '1',
      },
      null,
      2,
    ),
  );
  console.log('Portable fixture evidence: ' + f.root);
});
