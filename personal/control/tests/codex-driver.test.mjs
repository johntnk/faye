import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { startCodexTurn } from '../providers/codex.mjs';

// A real, fully synthetic JSONL subprocess. It does not import a provider SDK,
// read account data, access the network, or execute any requested model/tool work.
const fakeProgram = String.raw`
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
const mode=process.env.FAKE_MODE, threadId='existing-thread', turnId='new-turn';
const send=frame=>process.stdout.write(JSON.stringify(frame)+'\n');
const reply=(id,result)=>send({id,result});
const note=(method,params)=>send({method,params:{threadId,...params}});
const thread=(status='idle')=>({id:threadId,sessionId:'existing-session-tree',cwd:process.env.FAKE_CWD,status:{type:status},turns:[]});
const terminal=(status='completed')=>note('turn/completed',{turn:{id:turnId,status,items:[]}});
const approval=()=>{
 send({id:17,method:'item/commandExecution/requestApproval',params:{threadId,turnId,itemId:'command-1',command:'synthetic no-op',cwd:process.env.FAKE_CWD,startedAtMs:1}});
 if(mode==='approvals')send({id:'17',method:'item/fileChange/requestApproval',params:{threadId,turnId,itemId:'file-1',reason:'synthetic file change',startedAtMs:1}});
 if(mode==='resolved')setTimeout(()=>note('serverRequest/resolved',{requestId:17}),15);
};
let approvals=0;
const input=createInterface({input:process.stdin});
input.on('line',line=>{
 const frame=JSON.parse(line);appendFileSync(process.env.FAKE_LOG,JSON.stringify(frame)+'\n');
 if(frame.method==='initialize'){process.stderr.write('synthetic-auth-debug-value\n');reply(frame.id,{userAgent:'synthetic codex 0.166.0'});}
 else if(frame.method==='thread/read'){
  if(mode==='exit-before'){process.exit(9);return;}
  const value=thread(mode==='active'?'active':'notLoaded');
  if(mode==='read-id')value.id='another-thread';
  if(mode==='read-cwd')value.cwd=process.env.FAKE_OTHER_CWD;
  reply(frame.id,{thread:value});
 }else if(frame.method==='thread/resume'){
  const resume=()=>{const value=thread();if(mode==='resume-id')value.id='another-thread';if(mode==='resume-cwd')value.cwd=process.env.FAKE_OTHER_CWD;
   reply(frame.id,{thread:value,cwd:value.cwd,approvalPolicy:frame.params.approvalPolicy,approvalsReviewer:mode==='reviewer'?'auto_review':'user',sandbox:{type:mode==='sandbox'||frame.params.sandbox==='danger-full-access'?'dangerFullAccess':frame.params.sandbox==='workspace-write'?'workspaceWrite':'readOnly',networkAccess:false}});
  };if(mode==='resume-gate')process.once('message',resume);else resume();
 }else if(frame.method==='turn/start'){
  if(mode==='exit-after'){process.exit(9);return;}
  if(mode==='lost-receipt')return;
  if(mode==='completed-receipt'){terminal();return;}
  if(mode!=='event-receipt')reply(frame.id,{turn:{id:turnId,status:'inProgress',items:[]}});
  note('turn/started',{turn:{id:turnId,status:'inProgress',items:[]}});
  if(mode.startsWith('inherited-')){
   const helper=spawn(process.execPath,['-e','setTimeout(()=>process.exit(0),600)'],{env:process.env,shell:false,windowsHide:true,detached:true,stdio:['ignore','inherit','inherit']});
   helper.unref();process.send({fixtureHelperPid:helper.pid});
   if(mode==='inherited-completed')terminal();
   setTimeout(()=>process.exit(0),10);return;
  }
  if(mode==='invalid'){process.stdout.write('INVALID_SYNTHETIC_PRIVATE_FRAME\n');return;}
  if(mode==='oversized'){process.stdout.write('x'.repeat(140000));return;}
  if(['approvals','plan-approval','resolved','approval-gate'].includes(mode)){approval();return;}
  if(mode==='unsupported'){send({id:30,method:'item/permissions/requestApproval',params:{threadId,turnId,itemId:'permission-1',permissions:{network:{enabled:true}}}});return;}
  note('item/agentMessage/delta',{turnId,itemId:'assistant-1',delta:'Synthetic assistant answer'});
  note('item/reasoning/textDelta',{turnId,itemId:'reasoning-1',delta:'NOT A PUBLIC ANSWER'});
  note('item/commandExecution/outputDelta',{turnId,itemId:'command-1',delta:'Synthetic tool output'});
  send({method:'item/agentMessage/delta',params:{threadId:'wrong-thread',turnId,itemId:'foreign',delta:'FOREIGN'}});
  note('item/agentMessage/delta',{turnId:'old-turn',itemId:'old',delta:'OLD TURN'});
  if(!['hold','interrupt-timeout'].includes(mode))setTimeout(()=>{terminal();terminal();},10);
 }else if(frame.method==='turn/steer'){
  if(frame.params.expectedTurnId!==turnId){send({id:frame.id,error:{code:-32600,message:'no active turn'}});return;}
  reply(frame.id,{turnId});note('item/agentMessage/delta',{turnId,itemId:'assistant-2',delta:'Steered answer'});setTimeout(()=>terminal(),10);
 }else if(frame.method==='turn/interrupt'){
  if(mode==='interrupt-timeout')return;
  reply(frame.id,{});terminal('interrupted');
 }else if(frame.id!==undefined&&!frame.method){
  if(mode==='unsupported'){terminal();return;}
  approvals++;if(mode==='approvals'?approvals===2:mode==='plan-approval')terminal();
 }
});
input.once('close',()=>{if(mode!=='ignore-eof')process.exit(0);else setInterval(()=>{},100);});
`;

const delay = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await delay(5);
  }
  throw new Error('Synthetic protocol condition timed out');
}
function fixture(t, mode = 'normal', extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'codex-driver-fixture-'));
  mkdirSync(join(root, 'project'));
  const cwd = realpathSync.native(join(root, 'project'));
  const other = join(root, 'other');
  mkdirSync(other);
  const script = join(root, 'fake.mjs');
  writeFileSync(script, fakeProgram);
  const log = join(root, 'frames.jsonl');
  writeFileSync(log, '');
  const env = Object.fromEntries(
    Object.entries({
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      PATH: dirname(process.execPath),
      HOME: root,
      USERPROFILE: root,
      CODEX_HOME: join(root, 'profile'),
      TEMP: root,
      TMP: root,
      FAKE_MODE: mode,
      FAKE_CWD: cwd,
      FAKE_OTHER_CWD: other,
      FAKE_LOG: log,
    }).filter(([, value]) => typeof value === 'string'),
  );
  const events = [],
    children = [],
    helperPids = [],
    launches = [];
  const options = {
    nativeId: 'existing-thread',
    cwd,
    content: 'Synthetic requested turn',
    permissionMode: 'default',
    env,
    executable: 'synthetic-codex.exe',
    onEvent: (event) => events.push(event),
    ...extra,
  };
  const hooks = {
    timeoutMs: 400,
    shutdownTimeoutMs: 200,
    drainTimeoutMs: 40,
    killWaitMs: 100,
    maxFrameBytes: 128 * 1024,
    spawn: (file, args, opts) => {
      launches.push({ file, args, options: opts });
      const child = spawn(process.execPath, [script], { ...opts, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
      child.on('message', (message) => {
        if (message.fixtureHelperPid) helperPids.push(message.fixtureHelperPid);
      });
      children.push(child);
      return child;
    },
  };
  t.after(async () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.all(
      children.map((child) =>
        child.exitCode !== null || child.signalCode !== null
          ? Promise.resolve()
          : new Promise((done) => child.once('close', done)),
      ),
    );
    for (const pid of helperPids)
      await until(() => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      });
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(root.includes('codex-driver-fixture-'));
    rmSync(root, { recursive: true, force: true });
  });
  const frames = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  return { options, hooks, frames, events, children, launches, root, cwd, other };
}

test('resumes the exact native thread and emits only current assistant/tool output, then closes', async (t) => {
  const f = fixture(t);
  const handle = await startCodexTurn(f.options, f.hooks);
  assert.ok(Number.isInteger(handle.pid));
  assert.equal(handle.threadId, 'existing-thread');
  const result = await handle.done;
  assert.equal(result.success, true);
  assert.equal(result.nativeThreadId, 'existing-thread');
  assert.equal(f.events.filter((event) => event.kind === 'completed').length, 1);
  assert.deepEqual(
    f.events.filter((e) => e.kind === 'chunk').map((e) => [e.data.role, e.data.text]),
    [
      ['assistant', 'Synthetic assistant answer'],
      ['tool', 'Synthetic tool output'],
    ],
  );
  assert.ok(!JSON.stringify(f.events).includes('synthetic-auth-debug-value'));
  assert.deepEqual(
    f
      .frames()
      .filter((frame) => frame.method)
      .map((frame) => frame.method),
    ['initialize', 'initialized', 'thread/read', 'thread/resume', 'turn/start'],
  );
  assert.equal(f.frames().find((frame) => frame.method === 'thread/read').params.includeTurns, false);
  assert.equal(
    f.frames().find((frame) => frame.method === 'thread/resume').params.threadId,
    f.options.nativeId,
  );
  assert.equal(f.launches[0].options.shell, false);
  assert.equal(f.launches[0].options.windowsHide, true);
  assert.deepEqual(f.launches[0].options.env, f.options.env);
  assert.notEqual(f.children[0].exitCode, null);
});

test(
  'normalizes native Windows long paths and 8.3 aliases before comparing the thread cwd',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = fixture(t);
    const handle = await startCodexTurn({ ...f.options, cwd: join(f.root, 'project') }, f.hooks);
    assert.equal((await handle.done).success, true);
    assert.equal(
      f.frames().find((frame) => frame.method === 'turn/start').params.cwd,
      realpathSync.native(f.cwd),
    );
  },
);

for (const [permissionMode, sandbox, policy, type] of [
  ['default', 'read-only', 'on-request', 'readOnly'],
  ['plan', 'read-only', 'never', 'readOnly'],
  ['acceptEdits', 'workspace-write', 'on-request', 'workspaceWrite'],
]) {
  test(`permission ${permissionMode} remains explicit at resume and turn/start`, async (t) => {
    const f = fixture(t, 'normal', { permissionMode });
    const handle = await startCodexTurn(f.options, f.hooks);
    await handle.done;
    const resumed = f.frames().find((frame) => frame.method === 'thread/resume').params;
    const turn = f.frames().find((frame) => frame.method === 'turn/start').params;
    assert.equal(resumed.sandbox, sandbox);
    assert.equal(resumed.approvalPolicy, policy);
    assert.equal(turn.approvalPolicy, policy);
    assert.equal(turn.sandboxPolicy.type, type);
    assert.equal(turn.approvalsReviewer, 'user');
    assert.equal(turn.sandboxPolicy.networkAccess, false);
    if (permissionMode === 'acceptEdits') {
      assert.deepEqual(turn.sandboxPolicy.writableRoots, [f.cwd]);
      assert.equal(turn.sandboxPolicy.excludeTmpdirEnvVar, true);
      assert.equal(turn.sandboxPolicy.excludeSlashTmp, true);
    }
    assert.ok(!JSON.stringify(f.frames()).includes('dangerFullAccess'));
  });
}

for (const [mode, code] of [
  ['read-id', 'codex_thread_identity_mismatch'],
  ['read-cwd', 'codex_thread_cwd_mismatch'],
  ['resume-id', 'codex_thread_identity_mismatch'],
  ['resume-cwd', 'codex_thread_cwd_mismatch'],
  ['active', 'codex_thread_not_idle'],
  ['sandbox', 'codex_effective_permissions_mismatch'],
  ['reviewer', 'codex_effective_permissions_mismatch'],
]) {
  test(`rejects ${mode} before any prompt is written`, async (t) => {
    const f = fixture(t, mode);
    await assert.rejects(
      () => startCodexTurn(f.options, f.hooks),
      (error) => error.code === code && error.safeBeforeDispatch === true,
    );
    assert.equal(f.frames().filter((frame) => frame.method === 'turn/start').length, 0);
    assert.notEqual(f.children[0].exitCode, null);
  });
}

test('lease revoked during resume is checked immediately before turn/start', async (t) => {
  let valid = true;
  const f = fixture(t, 'resume-gate', {
    assertControl() {
      if (!valid) {
        const error = new Error('lease_revoked');
        error.code = 'lease_revoked';
        throw error;
      }
    },
  });
  const started = startCodexTurn(f.options, f.hooks);
  await until(() => f.frames().some((frame) => frame.method === 'thread/resume'));
  valid = false;
  f.children[0].send({ release: true });
  await assert.rejects(
    () => started,
    (error) => error.code === 'lease_revoked' && error.safeBeforeDispatch === true,
  );
  assert.equal(f.frames().filter((frame) => frame.method === 'turn/start').length, 0);
});

test('command and file approval IDs preserve RPC type and grant only one requested action', async (t) => {
  const f = fixture(t, 'approvals');
  const handle = await startCodexTurn(f.options, f.hooks);
  await until(() => handle.pendingApprovals.length === 2);
  const approvals = handle.pendingApprovals;
  assert.deepEqual(
    approvals.map((a) => a.requestId),
    ['codex:number:17', 'codex:string:17'],
  );
  await handle.approve(approvals[0].requestId, false);
  await assert.rejects(
    () => handle.approve(approvals[0].requestId, true),
    (error) => error.code === 'codex_approval_not_pending' && error.safeBeforeDispatch,
  );
  await handle.approve(approvals[1].requestId, true);
  await handle.done;
  assert.deepEqual(
    f
      .frames()
      .filter((frame) => frame.result?.decision)
      .map((frame) => [frame.id, frame.result.decision]),
    [
      [17, 'decline'],
      ['17', 'accept'],
    ],
  );
});

test('approval cannot be written after control revocation', async (t) => {
  const f = fixture(t, 'approval-gate');
  const handle = await startCodexTurn(f.options, f.hooks);
  await until(() => handle.pendingApprovals.length === 1);
  await assert.rejects(
    () =>
      handle.approve(handle.pendingApprovals[0].requestId, true, {
        assertControl() {
          const error = new Error('lease_revoked');
          error.code = 'lease_revoked';
          throw error;
        },
      }),
    (error) => error.code === 'lease_revoked' && error.safeBeforeDispatch,
  );
  assert.equal(f.frames().filter((frame) => frame.result?.decision).length, 0);
  await handle.close();
});

test('plan mode rejects an unexpected approval without displaying a grant card', async (t) => {
  const f = fixture(t, 'plan-approval', { permissionMode: 'plan' });
  const handle = await startCodexTurn(f.options, f.hooks);
  await handle.done;
  assert.equal(f.events.filter((event) => event.kind === 'approval').length, 0);
  assert.equal(f.frames().find((frame) => frame.result?.decision).result.decision, 'decline');
});

test('server-resolved approval becomes stale and cannot be replayed', async (t) => {
  const f = fixture(t, 'resolved');
  const handle = await startCodexTurn(f.options, f.hooks);
  await until(() => f.events.some((event) => event.data.resolvedApprovalId === 'codex:number:17'));
  assert.equal(handle.pendingApprovals.length, 0);
  await assert.rejects(() => handle.approve('codex:number:17', true), /codex_approval_not_pending/);
  await handle.interrupt();
  assert.equal((await handle.done).aborted, true);
});

test('interrupt targets the active native turn and rechecks control before writing', async (t) => {
  const f = fixture(t, 'hold');
  const handle = await startCodexTurn(f.options, f.hooks);
  await assert.rejects(
    () =>
      handle.interrupt({
        assertControl() {
          const error = new Error('revoked');
          error.code = 'revoked';
          throw error;
        },
      }),
    (error) => error.code === 'revoked' && error.safeBeforeDispatch,
  );
  assert.equal(f.frames().filter((frame) => frame.method === 'turn/interrupt').length, 0);
  assert.equal((await handle.interrupt()).status, 'submitted');
  const result = await handle.done;
  assert.equal(result.aborted, true);
  assert.equal(result.success, false);
  assert.deepEqual(f.frames().find((frame) => frame.method === 'turn/interrupt').params, {
    threadId: 'existing-thread',
    turnId: 'new-turn',
  });
});

test('an authoritative started event is a receipt even if its JSON-RPC response is lost', async (t) => {
  const f = fixture(t, 'event-receipt');
  const handle = await startCodexTurn(f.options, f.hooks);
  assert.equal((await handle.done).success, true);
  assert.equal(f.frames().filter((frame) => frame.method === 'turn/start').length, 1);
});

test('an authoritative completion is a receipt even without a start reply or notification', async (t) => {
  const f = fixture(t, 'completed-receipt');
  const handle = await startCodexTurn(f.options, f.hooks);
  assert.equal((await handle.done).success, true);
  assert.equal(handle.nativeThreadId, 'existing-thread');
  assert.equal(f.frames().filter((frame) => frame.method === 'turn/start').length, 1);
});

test('lost interrupt receipt is uncertain and never sends the interrupt twice', async (t) => {
  const f = fixture(t, 'interrupt-timeout');
  const handle = await startCodexTurn(f.options, f.hooks);
  await assert.rejects(
    () => handle.interrupt(),
    (error) => error.safeBeforeDispatch === false && error.uncertain === true,
  );
  assert.equal(f.frames().filter((frame) => frame.method === 'turn/interrupt').length, 1);
  await handle.close();
  assert.equal((await handle.done).unknown, true);
});

for (const completed of [true, false]) {
  test(`inherited descendant pipes cannot block cleanup; native completion=${completed}`, async (t) => {
    const f = fixture(t, completed ? 'inherited-completed' : 'inherited-exit');
    let helperPid;
    const spawnFixture = f.hooks.spawn;
    f.hooks.spawn = (...args) => {
      const child = spawnFixture(...args);
      child.on('message', (message) => {
        helperPid = message.fixtureHelperPid;
      });
      return child;
    };
    t.after(async () => {
      if (helperPid)
        await until(() => {
          try {
            process.kill(helperPid, 0);
            return false;
          } catch {
            return true;
          }
        });
    });
    const handle = await startCodexTurn(f.options, f.hooks);
    let deadline;
    const result = await Promise.race([
      handle.done,
      new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error('Inherited pipes blocked owned-process cleanup')), 400);
      }),
    ]).finally(() => clearTimeout(deadline));
    assert.equal(result.success, completed);
    assert.equal(result.unknown === true, !completed);
    assert.equal(f.children[0].exitCode, 0);
    assert.ok(helperPid);
    assert.doesNotThrow(
      () => process.kill(helperPid, 0),
      'Fixture descendant still owns the pipe; driver must not wait for it',
    );
  });
}

test('a process ignoring stdin EOF is killed within the owned-process shutdown deadline', async (t) => {
  const f = fixture(t, 'ignore-eof');
  const handle = await startCodexTurn(f.options, f.hooks);
  const result = await handle.done;
  assert.equal(result.success, true);
  assert.ok(f.children[0].exitCode !== null || f.children[0].signalCode !== null);
  assert.equal(result.cleanupIncomplete, undefined);
});

test('an unacknowledged owned-process kill has a deadline and retains the uncertain PID', async (t) => {
  const f = fixture(t, 'ignore-eof');
  const originalSpawn = f.hooks.spawn;
  let restoreKill;
  f.hooks.spawn = (...args) => {
    const child = originalSpawn(...args);
    const kill = child.kill.bind(child);
    child.kill = () => false;
    restoreKill = () => {
      child.kill = kill;
      kill();
    };
    return child;
  };
  const handle = await startCodexTurn(f.options, f.hooks);
  try {
    const result = await handle.done;
    assert.equal(result.cleanupIncomplete, true);
    assert.equal(result.processExitUnknown, true);
    assert.equal(result.pid, handle.pid);
    assert.ok(
      f.events.some((event) => event.kind === 'state' && event.data.detail === 'codex_cleanup_incomplete'),
    );
  } finally {
    restoreKill();
  }
});

for (const mode of ['lost-receipt', 'exit-after']) {
  test(`${mode} after the prompt is uncertain and never automatically retried`, async (t) => {
    const f = fixture(t, mode);
    await assert.rejects(
      () => startCodexTurn(f.options, f.hooks),
      (error) => error.safeBeforeDispatch === false && error.uncertain === true,
    );
    assert.equal(f.frames().filter((frame) => frame.method === 'turn/start').length, 1);
    assert.equal(f.children.length, 1);
    assert.notEqual(f.children[0].exitCode, null);
  });
}

test('a process failure before the prompt is a safe failure and all pending RPCs are cleaned', async (t) => {
  const f = fixture(t, 'exit-before');
  await assert.rejects(
    () => startCodexTurn(f.options, f.hooks),
    (error) => error.safeBeforeDispatch === true,
  );
  assert.equal(f.frames().filter((frame) => frame.method === 'turn/start').length, 0);
});

for (const mode of ['invalid', 'oversized']) {
  test(`${mode} protocol output fails closed without exposing raw diagnostic contents`, async (t) => {
    const f = fixture(t, mode);
    let handle;
    try {
      handle = await startCodexTurn(f.options, f.hooks);
    } catch (error) {
      assert.equal(error.safeBeforeDispatch, false);
    }
    if (handle) assert.equal((await handle.done).unknown, true);
    assert.ok(!JSON.stringify(f.events).includes('INVALID_SYNTHETIC_PRIVATE_FRAME'));
    assert.ok(!JSON.stringify(f.events).includes('synthetic-auth-debug-value'));
    assert.equal(f.children.length, 1);
  });
}

test('unsupported native permission requests receive an error rather than an invented approval', async (t) => {
  const f = fixture(t, 'unsupported');
  const handle = await startCodexTurn(f.options, f.hooks);
  await handle.done;
  const response = f.frames().find((frame) => frame.id === 30 && !frame.method);
  assert.equal(response.error.code, -32601);
  assert.equal(response.result, undefined);
  assert.equal(f.events.filter((event) => event.kind === 'approval').length, 0);
});

test('validation never spawns for a missing explicit environment or forbidden bypass mode', async (t) => {
  const f = fixture(t);
  for (const change of [
    { env: undefined },
    { permissionMode: 'bypassPermissions' },
    { executable: 'codex.cmd' },
    { content: '' },
  ]) {
    await assert.rejects(
      () => startCodexTurn({ ...f.options, ...change }, f.hooks),
      (error) => error.safeBeforeDispatch === true,
    );
  }
  assert.equal(f.children.length, 0);
});

test('phone photos reach turn/start as local image inputs', async (t) => {
  const photo = resolve('synthetic-photo.jpg');
  const f = fixture(t, 'normal', { images: [{ mediaType: 'image/jpeg', path: photo }] });
  const handle = await startCodexTurn(f.options, f.hooks);
  assert.equal((await handle.done).success, true);
  assert.deepEqual(f.frames().find((frame) => frame.method === 'turn/start').params.input, [
    { type: 'text', text: f.options.content },
    { type: 'localImage', path: photo },
  ]);
  await assert.rejects(async () => startCodexTurn({ ...f.options, images: [{ path: 'relative.jpg' }] }, f.hooks));
});

test('full auto gives Codex full access with approvals turned off, only when chosen', async (t) => {
  const f = fixture(t, 'normal', { permissionMode: 'auto' });
  const handle = await startCodexTurn(f.options, f.hooks);
  assert.equal((await handle.done).success, true);
  const resumed = f.frames().find((frame) => frame.method === 'thread/resume').params;
  const turn = f.frames().find((frame) => frame.method === 'turn/start').params;
  assert.equal(resumed.sandbox, 'danger-full-access');
  assert.equal(resumed.approvalPolicy, 'never');
  assert.equal(turn.approvalPolicy, 'never');
  assert.deepEqual(turn.sandboxPolicy, { type: 'dangerFullAccess' });
});

test('a message added mid-turn is steered into the active turn, never started as a new turn', async (t) => {
  const f = fixture(t, 'hold');
  const handle = await startCodexTurn(f.options, f.hooks);
  await assert.rejects(() => handle.steer('   '), { code: 'codex_steer_invalid' });
  assert.equal((await handle.steer('Also check the tests.')).status, 'submitted');
  const result = await handle.done;
  assert.equal(result.success, true);
  assert.deepEqual(f.frames().find((frame) => frame.method === 'turn/steer').params, {
    threadId: 'existing-thread',
    expectedTurnId: 'new-turn',
    input: [{ type: 'text', text: 'Also check the tests.' }],
  });
  assert.equal(f.frames().filter((frame) => frame.method === 'turn/start').length, 1);
  await assert.rejects(() => handle.steer('too late'), { code: 'codex_turn_not_running' });
});
