// Exercise the shipped PowerShell setup and Node entry outside the repository,
// with synthetic destination homes and no inherited npm/provider credentials.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, createWriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { buildWindowsPackage } from '../../portable/build.mjs';

const root = mkdtempSync(join(tmpdir(), 'portable-package-smoke-'));
const distribution = buildWindowsPackage(join(root, 'extracted package'));
const profile = join(root, 'destination user');
const local = join(root, 'local data');
const temporary = join(root, 'tmp');
for (const path of [profile, local, temporary]) mkdirSync(path, { recursive: true });
const allowed = new Set([
  'path',
  'systemroot',
  'windir',
  'comspec',
  'pathext',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'processor_architecture',
]);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.has(key.toLowerCase())));
Object.assign(env, {
  USERPROFILE: profile,
  HOME: profile,
  LOCALAPPDATA: local,
  APPDATA: join(local, 'Roaming'),
  TEMP: temporary,
  TMP: temporary,
  COMPUTERNAME: 'SYNTHETIC-DESTINATION',
  CODEX_HOME: join(profile, '.codex'),
  CLAUDE_CONFIG_DIR: join(profile, '.claude'),
  npm_config_userconfig: join(root, 'empty.npmrc'),
  npm_config_cache: process.env.PORTABLE_TEST_NPM_CACHE || join(root, 'npm-cache'),
});
writeFileSync(env.npm_config_userconfig, '');
const project = join(root, 'existing project');
const transcripts = join(env.CLAUDE_CONFIG_DIR, 'projects', 'fixture');
mkdirSync(project);
mkdirSync(transcripts, { recursive: true });
writeFileSync(
  join(transcripts, 'fixture-session.jsonl'),
  [
    {
      type: 'user',
      sessionId: 'fixture-session',
      cwd: project,
      timestamp: '2026-12-01T01:00:00Z',
      message: { role: 'user', content: 'SYNTHETIC packaged source' },
    },
    {
      type: 'assistant',
      sessionId: 'fixture-session',
      timestamp: '2026-12-01T01:00:01Z',
      message: { role: 'assistant', content: 'SYNTHETIC packaged reply' },
    },
  ]
    .map(JSON.stringify)
    .join('\n') + '\n',
);
const setupLog = createWriteStream(join(root, 'setup.log'));
const setup = spawn(
  'powershell.exe',
  [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    join(distribution.directory, 'personal', 'portable', 'windows.ps1'),
    '-Mode',
    'Setup',
  ],
  { env, cwd: distribution.directory, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
);
setup.stdout.pipe(setupLog);
setup.stderr.pipe(setupLog);
assert.equal(
  await new Promise((done, reject) => {
    setup.once('exit', done);
    setup.once('error', reject);
  }),
  0,
  'Packaged PowerShell Setup must succeed',
);
const { configPath } = await import('../../portable/configure.mjs');
const file = configPath(env);
const config = JSON.parse(readFileSync(file, 'utf8'));
const probe = createServer();
await new Promise((done) => probe.listen(0, '127.0.0.1', done));
config.port = probe.address().port;
await new Promise((done) => probe.close(done));
writeFileSync(file, JSON.stringify(config, null, 2));
assert.equal(
  JSON.parse(readFileSync(join(distribution.directory, 'node_modules', 'jose', 'package.json'), 'utf8'))
    .version,
  '6.2.18',
);
const launcherLog = createWriteStream(join(root, 'launch.log'));
const child = spawn(process.execPath, [join(distribution.directory, 'personal', 'portable', 'launch.mjs')], {
  env,
  cwd: distribution.directory,
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.pipe(launcherLog);
child.stderr.pipe(launcherLog);
let ended = false;
child.on('exit', () => {
  ended = true;
});
const origin = `http://127.0.0.1:${config.port}`;
try {
  let bootstrap;
  for (let i = 0; i < 100; i++) {
    if (ended) throw Error('Packaged launcher exited. See ' + root);
    try {
      const response = await fetch(origin + '/api/control/bootstrap');
      if (response.ok) {
        bootstrap = await response.json();
        break;
      }
    } catch {}
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.ok(bootstrap, 'Packaged gateway must become ready');
  assert.equal(bootstrap.snapshot.sessions.length, 1);
  assert.equal(bootstrap.snapshot.sessions[0].nativeSessionId, 'fixture-session');
  assert.equal(bootstrap.snapshot.sessions[0].canControl, false);
  assert.equal(bootstrap.snapshot.hosts[0].name, 'SYNTHETIC-DESTINATION');
  const history = await (
    await fetch(origin + `/api/control/sessions/${bootstrap.snapshot.sessions[0].id}/history`)
  ).json();
  assert.ok(history.messages.some((m) => m.text === 'SYNTHETIC packaged reply'));
  writeFileSync(
    join(root, 'result.json'),
    JSON.stringify(
      {
        setup: 'passed',
        isolatedPackageStartup: 'passed',
        discoveredSessions: 1,
        originalProfilesRead: false,
        modelCalls: 0,
        files: distribution.files,
      },
      null,
      2,
    ),
  );
  console.log('Packaged Windows setup/start passed: ' + root);
} finally {
  child.kill();
  if (!ended) await new Promise((done) => child.once('exit', done));
  setupLog.end();
  launcherLog.end();
}
