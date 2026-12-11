import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import { startClaudeTurn, CLAUDE_SDK_VERSION } from '../providers/claude.mjs';

const nativeId = '71cce181-df37-4591-a51d-ce8852ec2b12';
const cwd = resolve('synthetic-claude-project');
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const success = (extra = {}) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  session_id: nativeId,
  result: 'done',
  ...extra,
});
const frame = (event) => ({ type: 'stream_event', session_id: nativeId, parent_tool_use_id: null, event });
function fixture(scenario, extras = {}) {
  const events = [];
  const prompts = [];
  const capture = { calls: 0, closes: 0, interrupts: 0 };
  const input = {
    nativeId,
    cwd,
    content: 'Continue the existing synthetic conversation.',
    permissionMode: 'default',
    env: { USERPROFILE: resolve('synthetic-owner'), FIXTURE: 'only-explicit-env' },
    assertControl() {},
    onEvent(event) {
      events.push(event);
    },
    ...extras,
  };
  function query(request) {
    capture.calls++;
    capture.request = request;
    const stream = request.prompt[Symbol.asyncIterator]();
    capture.stream = stream;
    return {
      async *[Symbol.asyncIterator]() {
        if (capture.beforePrompt) await capture.beforePrompt();
        const first = await stream.next();
        if (!first.done) prompts.push(first.value);
        yield* scenario({ options: request.options, capture, prompts });
      },
      async interrupt() {
        capture.interrupts++;
        return capture.onInterrupt?.();
      },
      close() {
        capture.closes++;
        capture.onClose?.();
      },
    };
  }
  return { events, prompts, capture, input, query };
}
async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Synthetic test timed out')), 2000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test('resumes exactly the original session with one streamed prompt and explicit environment', async () => {
  const f = fixture(async function* () {
    yield success();
  });
  const environmentBefore = { ...f.input.env };
  const handle = await startClaudeTurn(f.input, { query: f.query });
  assert.equal((await bounded(handle.done)).success, true);
  assert.equal(CLAUDE_SDK_VERSION, '0.3.332');
  assert.equal(f.capture.calls, 1);
  assert.equal(f.prompts.length, 1);
  assert.equal(f.prompts[0].session_id, nativeId);
  assert.equal(f.prompts[0].message.content, f.input.content);
  const options = f.capture.request.options;
  assert.equal(options.resume, nativeId);
  assert.equal(options.forkSession, false);
  assert.equal(options.cwd, cwd);
  assert.equal(options.permissionMode, 'default');
  assert.equal(options.permissionPrompts, 'host');
  assert.equal(options.allowDangerouslySkipPermissions, false);
  assert.equal(options.includePartialMessages, true);
  assert.equal(options.persistSession, true);
  assert.ok(!('sessionId' in options));
  assert.ok(!('continue' in options));
  assert.deepEqual(options.env, environmentBefore);
  assert.notEqual(options.env, f.input.env);
  assert.equal(f.events.filter((event) => event.kind === 'completed').length, 1);
  assert.equal(f.capture.closes, 1);
});

test('streams text once across partial, complete assistant and result frames, excluding thinking/subagents', async () => {
  const f = fixture(async function* () {
    yield frame({ type: 'message_start', message: { id: 'message-a' } });
    yield frame({
      type: 'content_block_delta',
      delta: { type: 'thinking_delta', thinking: 'hidden reasoning' },
    });
    yield frame({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello ' } });
    yield {
      ...frame({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'child output' } }),
      parent_tool_use_id: 'tool-child',
      session_id: 'child-session',
    };
    yield frame({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'world' } });
    yield {
      type: 'assistant',
      session_id: nativeId,
      uuid: 'assistant-a',
      message: { id: 'message-a', content: [{ type: 'text', text: 'Hello world' }] },
    };
    const fallback = {
      type: 'assistant',
      session_id: nativeId,
      uuid: 'assistant-b',
      message: { id: 'message-b', content: [{ type: 'text', text: '!' }] },
    };
    yield fallback;
    yield fallback;
    yield success({ result: 'Hello world!' });
  });
  const handle = await startClaudeTurn(f.input, { query: f.query });
  await bounded(handle.done);
  assert.equal(
    f.events
      .filter((event) => event.kind === 'chunk')
      .map((event) => event.data.text)
      .join(''),
    'Hello world!',
  );
  assert.ok(!JSON.stringify(f.events).includes('hidden reasoning'));
});

test('rejects unsafe permission modes, missing explicit env and async control guards before SDK start', async () => {
  // Faye's own 'auto' is mapped to acceptEdits + self-approval; SDK-level bypass modes stay forbidden.
  for (const mode of ['bypassPermissions', 'dontAsk', '']) {
    const f = fixture(
      async function* () {
        yield success();
      },
      { permissionMode: mode },
    );
    await assert.rejects(startClaudeTurn(f.input, { query: f.query }), {
      code: 'claude_permission_mode_invalid',
      safeBeforeDispatch: true,
    });
    assert.equal(f.capture.calls, 0);
  }
  const f = fixture(async function* () {
    yield success();
  });
  await assert.rejects(startClaudeTurn({ ...f.input, env: undefined }, { query: f.query }), {
    code: 'claude_explicit_environment_required',
  });
  await assert.rejects(startClaudeTurn({ ...f.input, assertControl: async () => {} }, { query: f.query }), {
    code: 'claude_control_check_must_be_synchronous',
  });
  assert.equal(f.capture.calls, 0);
});

test('plan and acceptEdits are passed only when explicitly requested', async () => {
  for (const permissionMode of ['plan', 'acceptEdits']) {
    const f = fixture(
      async function* () {
        yield success();
      },
      { permissionMode },
    );
    const handle = await startClaudeTurn(f.input, { query: f.query });
    await bounded(handle.done);
    assert.equal(f.capture.request.options.permissionMode, permissionMode);
    assert.equal(f.capture.request.options.allowDangerouslySkipPermissions, false);
  }
});

test('revocation after SDK setup but before prompt delivery prevents the model prompt', async () => {
  let held = true;
  const f = fixture(
    async function* () {
      yield success();
    },
    {
      assertControl() {
        if (!held) throw Error('private lease details');
      },
    },
  );
  f.capture.beforePrompt = () => {
    held = false;
  };
  const handle = await startClaudeTurn(f.input, { query: f.query });
  const result = await bounded(handle.done);
  assert.equal(f.prompts.length, 0);
  assert.equal(result.success, false);
  assert.equal(result.unknown, false);
  assert.equal(result.errorCode, 'claude_control_revoked');
  assert.ok(!JSON.stringify(f.events).includes('private lease details'));
});

test('custom SDK process spawn uses argv, shell false, hidden Windows window and supplied env', async () => {
  const child = new EventEmitter();
  child.pid = 12345;
  child.stderr = new EventEmitter();
  const f = fixture(async function* ({ options }) {
    const sdkEnvironment = { ...options.env, CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' };
    options.spawnClaudeCodeProcess({
      command: 'synthetic-cli.exe',
      args: ['space in argument', '$(not-a-shell)'],
      cwd,
      env: sdkEnvironment,
      signal: options.abortController.signal,
    });
    yield success();
  });
  let actual;
  const handle = await startClaudeTurn(f.input, {
    query: f.query,
    spawn(command, args, options) {
      actual = { command, args, options };
      return child;
    },
  });
  await bounded(handle.done);
  assert.equal(handle.pid, 12345);
  assert.equal(actual.options.shell, false);
  assert.equal(actual.options.windowsHide, true);
  assert.deepEqual(actual.args, ['space in argument', '$(not-a-shell)']);
  assert.deepEqual(actual.options.env, { ...f.input.env, CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' });
  assert.deepEqual(actual.options.stdio, ['pipe', 'pipe', 'pipe']);
  child.stderr.emit('data', Buffer.from('private provider error'));
  assert.ok(!JSON.stringify(f.events).includes('private provider error'));
});

for (const allow of [true, false])
  test(`permission request stays pending until explicit ${allow ? 'approval' : 'denial'}, without persistent permission updates`, async () => {
    const requested = deferred();
    let response;
    const f = fixture(async function* ({ options }) {
      response = await options.canUseTool(
        'Bash',
        { command: 'synthetic command' },
        {
          requestId: 'permission-one',
          toolUseID: 'tool-one',
          signal: new AbortController().signal,
          suggestions: [{ type: 'setMode', mode: 'bypassPermissions', destination: 'session' }],
        },
      );
      yield success();
    });
    f.input.onEvent = (event) => {
      f.events.push(event);
      if (event.kind === 'approval') {
        event.data.input.command = 'observer mutation';
        requested.resolve(event);
      }
    };
    const handle = await startClaudeTurn(f.input, { query: f.query });
    await bounded(requested.promise);
    assert.equal(response, undefined);
    assert.deepEqual(handle.approve('permission-one', allow, { assertControl() {} }), {
      status: 'submitted',
    });
    assert.throws(() => handle.approve('permission-one', allow), { code: 'claude_approval_not_pending' });
    await bounded(handle.done);
    assert.equal(response.behavior, allow ? 'allow' : 'deny');
    if (allow) assert.deepEqual(response.updatedInput, { command: 'synthetic command' });
    assert.ok(!('updatedPermissions' in response));
    assert.ok(
      f.events.some((event) => event.kind === 'state' && event.data.state === 'waiting-for-approval'),
    );
    assert.ok(f.events.some((event) => event.kind === 'state' && event.data.approvalId === 'permission-one'));
  });

test('approval is checked again when the SDK callback resumes, so a revoked lease cannot allow a tool', async () => {
  const requested = deferred();
  let held = true;
  let answer;
  const f = fixture(async function* ({ options }) {
    answer = await options.canUseTool(
      'Write',
      { path: 'synthetic.txt' },
      { requestId: 'revocable', signal: new AbortController().signal },
    );
    yield success();
  });
  f.input.onEvent = (event) => {
    f.events.push(event);
    if (event.kind === 'approval') requested.resolve();
  };
  const handle = await startClaudeTurn(f.input, { query: f.query });
  await bounded(requested.promise);
  handle.approve('revocable', true, {
    assertControl() {
      if (!held) throw Error('expired');
    },
  });
  held = false;
  await bounded(handle.done);
  assert.equal(answer.behavior, 'deny');
});

test('SDK permission cancellation denies the tool and removes its pending approval', async () => {
  const signal = new AbortController();
  const requested = deferred();
  let answer;
  const f = fixture(async function* ({ options }) {
    answer = await options.canUseTool('Bash', {}, { requestId: 'aborted-approval', signal: signal.signal });
    yield success();
  });
  f.input.onEvent = (event) => {
    f.events.push(event);
    if (event.kind === 'approval') requested.resolve();
  };
  const handle = await startClaudeTurn(f.input, { query: f.query });
  await bounded(requested.promise);
  signal.abort();
  await bounded(handle.done);
  assert.equal(answer.behavior, 'deny');
  assert.throws(() => handle.approve('aborted-approval', true), { code: 'claude_approval_not_pending' });
});

test('permission state observer cannot revoke control between the final check and approval delivery', async () => {
  const requested = deferred();
  let held = true;
  let answer;
  const f = fixture(
    async function* ({ options }) {
      answer = await options.canUseTool(
        'Write',
        {},
        { requestId: 'observer-revocation', signal: new AbortController().signal },
      );
      yield success();
    },
    {
      assertControl() {
        if (!held) throw Error('expired');
      },
    },
  );
  f.input.onEvent = (event) => {
    f.events.push(event);
    if (event.kind === 'approval') requested.resolve();
    if (event.kind === 'state' && event.data.detail === 'permission_resolved') held = false;
  };
  const handle = await startClaudeTurn(f.input, { query: f.query });
  await bounded(requested.promise);
  handle.approve('observer-revocation', true);
  await bounded(handle.done);
  assert.equal(answer.behavior, 'deny');
});

test('interrupt requires current control, writes once and reports an interrupted completion', async () => {
  const ready = deferred();
  const stopped = deferred();
  const f = fixture(async function* () {
    ready.resolve();
    await stopped.promise;
    yield success();
  });
  f.capture.onInterrupt = () => {
    stopped.resolve();
  };
  const handle = await startClaudeTurn(f.input, { query: f.query });
  await bounded(ready.promise);
  await assert.rejects(
    handle.interrupt({
      assertControl() {
        throw Error('expired');
      },
    }),
    { code: 'claude_control_revoked' },
  );
  assert.equal(f.capture.interrupts, 0);
  assert.equal((await handle.interrupt({ assertControl() {} })).status, 'submitted');
  const result = await bounded(handle.done);
  assert.equal(result.success, false);
  assert.equal(result.aborted, true);
  assert.equal(result.exitCode, 130);
  assert.equal(f.capture.interrupts, 1);
});

test('transport failure and missing completion remain unknown without retrying or exposing errors', async () => {
  for (const throws of [true, false]) {
    const f = fixture(async function* () {
      if (throws) throw Error('secret bearer token from SDK');
    });
    const handle = await startClaudeTurn(f.input, { query: f.query });
    const result = await bounded(handle.done);
    assert.equal(result.success, false);
    assert.equal(result.unknown, true);
    assert.equal(f.capture.calls, 1);
    assert.equal(f.prompts.length, 1);
    assert.ok(!JSON.stringify(f.events).includes('secret bearer'));
  }
});

test('foreign session identity, missing result identity and elevated init mode fail closed', async () => {
  for (const message of [
    success({ session_id: 'different-session' }),
    success({ session_id: undefined }),
    { type: 'system', subtype: 'init', session_id: nativeId, permissionMode: 'bypassPermissions' },
  ]) {
    const f = fixture(async function* () {
      yield message;
      yield success();
    });
    const handle = await startClaudeTurn(f.input, { query: f.query });
    const result = await bounded(handle.done);
    assert.equal(result.success, false);
    assert.equal(result.unknown, true);
    assert.equal(f.events.filter((event) => event.kind === 'completed').length, 1);
    assert.equal(f.capture.calls, 1);
  }
});

test('provider error result is failed even with subtype success, without showing raw error text', async () => {
  const f = fixture(async function* () {
    yield success({ is_error: true, result: 'private provider stack' });
  });
  const handle = await startClaudeTurn(f.input, { query: f.query });
  const result = await bounded(handle.done);
  assert.equal(result.success, false);
  assert.equal(result.errorCode, 'claude_provider_failed');
  assert.equal(f.events.filter((event) => event.kind === 'chunk').length, 0);
});

test('close resolves once and denies pending approval without a model retry', async () => {
  const requested = deferred();
  let answer;
  const f = fixture(async function* ({ options }) {
    answer = await options.canUseTool(
      'Write',
      {},
      { requestId: 'closing', signal: new AbortController().signal },
    );
    yield success();
  });
  f.input.onEvent = (event) => {
    f.events.push(event);
    if (event.kind === 'approval') requested.resolve();
  };
  const handle = await startClaudeTurn(f.input, { query: f.query });
  await bounded(requested.promise);
  await handle.close();
  await handle.close();
  assert.equal((await bounded(handle.done)).aborted, true);
  await Promise.resolve();
  assert.equal(answer.behavior, 'deny');
  assert.equal(f.capture.closes, 1);
  assert.equal(f.events.filter((event) => event.kind === 'completed').length, 1);
  assert.equal(f.capture.calls, 1);
});

test('phone photos are sent as image blocks ahead of the text', async () => {
  const images = [{ mediaType: 'image/jpeg', data: Buffer.from('synthetic-jpeg').toString('base64') }];
  const f = fixture(
    async function* () {
      yield success();
    },
    { images },
  );
  const handle = await startClaudeTurn(f.input, { query: f.query });
  assert.equal((await bounded(handle.done)).success, true);
  assert.deepEqual(f.prompts[0].message.content, [
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: images[0].data } },
    { type: 'text', text: f.input.content },
  ]);
  for (const bad of [[{ mediaType: 'text/html', data: 'x' }], new Array(5).fill(images[0]), 'nope'])
    await assert.rejects(startClaudeTurn({ ...f.input, images: bad }, { query: f.query }));
});

test('full auto approves tool requests itself, and keeps running after the phone leaves', async () => {
  const answers = [];
  let controlled = true;
  const f = fixture(
    async function* ({ options }) {
      const signal = new AbortController().signal;
      answers.push(await options.canUseTool('Bash', { command: 'npm test' }, { requestId: 'auto-1', signal }));
      answers.push(await options.canUseTool('Write', { file_path: 'a.txt' }, { requestId: 'auto-2', signal }));
      controlled = false;
      answers.push(await options.canUseTool('Bash', { command: 'ls' }, { requestId: 'auto-3', signal }));
      yield success();
    },
    {
      permissionMode: 'auto',
      assertControl() {
        if (!controlled) throw new Error('lease lost');
      },
    },
  );
  const handle = await startClaudeTurn(f.input, { query: f.query });
  await bounded(handle.done);
  assert.equal(f.capture.request.options.permissionMode, 'acceptEdits');
  assert.equal(f.capture.request.options.allowDangerouslySkipPermissions, false);
  assert.deepEqual(answers[0], { behavior: 'allow', updatedInput: { command: 'npm test' } });
  assert.deepEqual(answers[1], { behavior: 'allow', updatedInput: { file_path: 'a.txt' } });
  // Leaving the phone (lease lapses) must not break a full-auto turn already sent.
  assert.deepEqual(answers[2], { behavior: 'allow', updatedInput: { command: 'ls' } });
  assert.equal(f.events.filter((e) => e.kind === 'approval').length, 0, 'no approval card in full auto');
});

test('full auto still asks the owner for interactive questions', async () => {
  const f = fixture(
    async function* ({ options }) {
      await options.canUseTool('AskUserQuestion', { questions: [] }, { requestId: 'q-1', signal: new AbortController().signal });
      yield success();
    },
    { permissionMode: 'auto' },
  );
  f.input.onEvent = (event) => {
    f.events.push(event);
    if (event.kind === 'approval') handle.approve('q-1', true, { assertControl() {} });
  };
  const handle = await startClaudeTurn(f.input, { query: f.query });
  await bounded(handle.done);
  assert.equal(f.events.filter((e) => e.kind === 'approval').length, 1);
});

const assistantText = (text, id) => ({
  type: 'assistant',
  session_id: nativeId,
  parent_tool_use_id: null,
  uuid: id,
  message: { id, role: 'assistant', content: [{ type: 'text', text }] },
});

test('a message added mid-turn goes into the same Claude turn through the input stream', async () => {
  const seen = deferred();
  const f = fixture(async function* ({ capture, prompts }) {
    yield assistantText('Working on it.', 'a1');
    const next = await capture.stream.next();
    prompts.push(next.value);
    seen.resolve();
    yield assistantText('Also done: the extra request.', 'a2');
    yield success();
  });
  const handle = await startClaudeTurn(f.input, { query: f.query });
  await new Promise((done) => setTimeout(done, 20));
  assert.throws(() => handle.steer('  '), { code: 'claude_steer_invalid' });
  assert.equal(handle.steer('Please also update the README.').status, 'submitted');
  await bounded(seen.promise);
  const result = await bounded(handle.done);
  assert.equal(result.success, true);
  assert.equal(f.prompts.length, 2);
  assert.equal(f.prompts[1].message.content, 'Please also update the README.');
  assert.equal(f.prompts[1].session_id, nativeId);
  assert.throws(() => handle.steer('too late'), { code: 'claude_turn_not_running' });
});

test('a message sent after the final output keeps the turn open until Claude answers it', async () => {
  const steered = deferred();
  const f = fixture(async function* ({ capture, prompts }) {
    yield assistantText('First answer.', 'b1');
    await steered.promise;
    yield success({ result: 'First answer.' });
    const next = await capture.stream.next();
    prompts.push(next.value);
    yield assistantText('Answer to the late message.', 'b2');
    yield success({ result: 'Answer to the late message.' });
  });
  const handle = await startClaudeTurn(f.input, { query: f.query });
  await new Promise((done) => setTimeout(done, 20));
  handle.steer('One more thing.');
  steered.resolve();
  const result = await bounded(handle.done);
  assert.equal(result.success, true);
  assert.equal(f.prompts[1].message.content, 'One more thing.');
  const text = f.events.filter((e) => e.kind === 'chunk').map((e) => e.data.text).join('');
  assert.match(text, /Answer to the late message./);
  assert.equal(f.events.filter((e) => e.kind === 'completed').length, 1);
});
