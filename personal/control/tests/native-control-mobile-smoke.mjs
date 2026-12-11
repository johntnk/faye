import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { defaultConfig } from '../../portable/configure.mjs';
import { startDiscoveryWorkbench } from '../../portable/launch.mjs';
import { checkControlMobile } from './mobile-check.mjs';

const root = mkdtempSync(join(tmpdir(), 'native-control-mobile-'));
const env = {
  USERPROFILE: join(root, 'target user'),
  LOCALAPPDATA: join(root, 'local data'),
  COMPUTERNAME: 'Native control fixture',
};
mkdirSync(env.USERPROFILE, { recursive: true });
const config = { ...defaultConfig(env), execution: { enabled: true } };
const probe = createServer();
await new Promise((done) => probe.listen(0, '127.0.0.1', done));
config.port = probe.address().port;
await new Promise((done) => probe.close(done));
const cwd = join(root, 'existing project');
mkdirSync(cwd);
const dir = join(config.discovery.claudeHome, 'projects', 'fixture');
mkdirSync(dir, { recursive: true });
const source = join(dir, 'native-mobile.jsonl');
const append = (role, content) =>
  appendFileSync(
    source,
    JSON.stringify({
      type: role,
      sessionId: 'native-mobile',
      cwd,
      timestamp: new Date().toISOString(),
      message: { role, content },
    }) + '\n',
  );
append('user', 'SYNTHETIC original question');
append('assistant', 'SYNTHETIC report from the existing native session');
let turns = 0,
  approvals = 0,
  interrupts = 0,
  steers = 0;
const app = await startDiscoveryWorkbench(config, {
  env,
  startTurn: async (provider, options) => {
    assert.equal(provider, 'claude');
    assert.equal(options.nativeId, 'native-mobile');
    assert.equal(options.cwd, cwd);
    options.assertControl();
    turns++;
    const turnNumber = turns;
    append('user', options.content);
    let resolveDone;
    const done = new Promise((resolve) => {
      resolveDone = resolve;
    });
    const finish = (aborted = false) => {
      options.onEvent({ kind: 'completed', data: { success: !aborted, aborted } });
      resolveDone();
    };
    options.onEvent({ kind: 'state', data: { state: 'running' } });
    if (turnNumber === 1)
      options.onEvent({
        kind: 'approval',
        data: { requestId: 'native-approval', toolName: 'Write', input: { file: 'synthetic.txt' } },
      });
    return {
      done,
      async approve(requestId, allow, { assertControl }) {
        assertControl();
        assert.equal(requestId, 'native-approval');
        assert.equal(allow, true);
        approvals++;
        append('assistant', 'SYNTHETIC native completed');
        finish();
        return { status: 'submitted' };
      },
      async steer(text, { assertControl }) {
        assertControl();
        assert.equal(text, 'native steer fixture');
        steers++;
        return { status: 'submitted' };
      },
      async interrupt({ assertControl }) {
        assertControl();
        interrupts++;
        finish(true);
        return { status: 'submitted' };
      },
      async close() {
        finish(true);
      },
    };
  },
});
try {
  const session = app.directory.snapshot().sessions[0];
  await checkControlMobile({ origin: app.origin, data: root, sessionId: session.id, nativeControl: true });
  assert.equal(turns, 2);
  assert.equal(approvals, 1);
  assert.equal(interrupts, 1);
  assert.equal(steers, 1, 'one message inserted into the running turn');
  assert.equal(turns, 2, 'inserting did not start a new turn');
  writeFileSync(
    join(root, 'result.json'),
    JSON.stringify(
      {
        nativeId: 'native-mobile',
        globalId: session.id,
        turns,
        approvals,
        interrupts,
        modelCalls: 0,
        mobile: '390x844',
        scope: 'Real gateway and browser with synthetic native provider',
      },
      null,
      2,
    ),
  );
  console.log('Native mobile control passed: ' + root);
} finally {
  await app.close();
}
