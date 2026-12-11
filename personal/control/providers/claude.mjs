import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const CLAUDE_SDK_VERSION = '0.3.332';

export class ClaudeDriverError extends Error {
  constructor(code, { status = 409, safeBeforeDispatch = true } = {}) {
    super(code);
    this.code = code;
    this.status = status;
    this.safeBeforeDispatch = safeBeforeDispatch;
  }
}
const fail = (code, options) => {
  throw new ClaudeDriverError(code, options);
};
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
function assertNow(check) {
  if (typeof check !== 'function') fail('claude_control_check_required', { status: 403 });
  try {
    const value = check();
    if (value && typeof value.then === 'function') {
      Promise.resolve(value).catch(() => {});
      fail('claude_control_check_must_be_synchronous', { status: 500 });
    }
  } catch (error) {
    if (error instanceof ClaudeDriverError) throw error;
    fail('claude_control_revoked', { status: 403 });
  }
}
async function loadQuery() {
  try {
    const entry = createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk');
    const manifest = JSON.parse(readFileSync(join(dirname(entry), 'package.json'), 'utf8'));
    if (manifest.name !== '@anthropic-ai/claude-agent-sdk' || manifest.version !== CLAUDE_SDK_VERSION)
      fail('claude_sdk_version_mismatch', { status: 503 });
    const sdk = await import(pathToFileURL(entry).href);
    if (typeof sdk.query !== 'function') fail('claude_sdk_unavailable', { status: 503 });
    return sdk.query;
  } catch (error) {
    if (error instanceof ClaudeDriverError) throw error;
    fail('claude_sdk_unavailable', { status: 503 });
  }
}
function validate(input) {
  if (
    !input ||
    typeof input.nativeId !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(input.nativeId)
  )
    fail('claude_native_id_invalid', { status: 400 });
  if (typeof input.cwd !== 'string' || !isAbsolute(input.cwd) || /[\x00-\x1f]/.test(input.cwd))
    fail('claude_cwd_invalid', { status: 400 });
  if (typeof input.content !== 'string' || !input.content.trim() || input.content.length > 100000)
    fail('claude_content_invalid', { status: 400 });
  if (
    input.images !== undefined &&
    (!Array.isArray(input.images) ||
      input.images.length > 4 ||
      input.images.some(
        (image) =>
          !['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(image?.mediaType) ||
          typeof image.data !== 'string' ||
          !image.data,
      ))
  )
    fail('claude_images_invalid', { status: 400 });
  const permissionMode = input.permissionMode ?? 'default';
  if (!['default', 'plan', 'acceptEdits', 'auto'].includes(permissionMode))
    fail('claude_permission_mode_invalid', { status: 400 });
  if (
    !input.env ||
    typeof input.env !== 'object' ||
    Array.isArray(input.env) ||
    Object.values(input.env).some((value) => value !== undefined && typeof value !== 'string')
  )
    fail('claude_explicit_environment_required', { status: 400 });
  if (typeof input.onEvent !== 'function') fail('claude_event_handler_required', { status: 400 });
  assertNow(input.assertControl);
  return permissionMode;
}

/**
 * One resumed turn, never a new/forked conversation. The caller owns cwd/history
 * validation, cross-process exclusion, and the explicit destination environment.
 * No credentials, history, or provider errors are logged or returned here.
 * hooks.query / hooks.spawn are for synthetic tests; neither is browser input.
 */
export async function startClaudeTurn(input, hooks = {}) {
  const requestedMode = validate(input);
  // "auto": the SDK runs in acceptEdits and every other permission request is approved by
  // Faye itself, as long as this phone still holds control. Questions still go to the owner.
  const autoApprove = requestedMode === 'auto';
  const permissionMode = autoApprove ? 'acceptEdits' : requestedMode;
  const { nativeId, cwd, content, assertControl, onEvent } = input;
  const environment = { ...input.env };
  const query = hooks.query ?? (await loadQuery());
  if (typeof query !== 'function') fail('claude_sdk_unavailable', { status: 503 });
  assertNow(assertControl);
  const abortController = new AbortController();
  const inputClosed = deferred();
  const completion = deferred();
  const pending = new Map();
  let run;
  let child;
  let finished = false;
  let dispatched = false;
  let stopRequested = false;
  let emittedText = false;
  let currentMessageId;
  // Mid-turn messages: queued for the input stream. `assistantSeq` counts assistant frames so a
  // message sent after the model's last output (not yet seen) keeps the turn open for its answer.
  const steerQueue = [];
  let steerWake = null;
  let assistantSeq = 0;
  let unseenSteerAfter = -1;
  let lateSteerTimer = null;
  let unidentifiedStream = false;
  const streamedMessages = new Set();
  const assistantFrames = new Set();
  const emit = (kind, data) => {
    try {
      onEvent({ kind, data });
      return true;
    } catch {
      return false;
    }
  };
  const state = (value, extra = {}) => emit('state', { state: value, ...extra });
  const deny = (message = 'This operation was not approved.') => ({ behavior: 'deny', message });
  const denyPending = () => {
    for (const item of pending.values()) item.settle({ allow: false, internal: true });
  };
  function finish(result) {
    if (finished) return;
    finished = true;
    denyPending();
    inputClosed.resolve();
    try {
      run?.close();
    } catch {
      /* Completion remains explicit even if SDK cleanup fails. */
    }
    abortController.abort();
    state(
      result.aborted
        ? 'interrupted'
        : result.unknown
          ? 'needs-reconcile'
          : result.success
            ? 'completed'
            : 'failed',
    );
    emit('completed', result);
    completion.resolve(result);
  }
  const unsuccessful = (code, unknown = dispatched) => ({
    success: false,
    aborted: false,
    exitCode: 1,
    unknown,
    errorCode: code,
  });
  const chunk = (text) => {
    if (!finished && typeof text === 'string' && text) {
      emittedText = true;
      if (!emit('chunk', { text })) finish(unsuccessful('claude_event_delivery_failed'));
    }
  };

  async function canUseTool(toolName, toolInput, options = {}) {
    if (finished || stopRequested || options.signal?.aborted) return deny();
    const requestId =
      typeof options.requestId === 'string' && options.requestId ? options.requestId : randomUUID();
    if (pending.has(requestId)) return deny('Duplicate permission request was rejected.');
    let original;
    try {
      original = structuredClone(toolInput);
    } catch {
      return deny();
    }
    // Full auto was authorised when the turn was sent under a valid lease. The turn keeps
    // running after the phone leaves (lease lapses); the owner stops it with "停止".
    if (autoApprove && toolName !== 'AskUserQuestion') return { behavior: 'allow', updatedInput: original };
    const decision = deferred();
    const item = { requestId, deciding: false, settle: decision.resolve };
    pending.set(requestId, item);
    const aborted = () => item.settle({ allow: false, internal: true });
    options.signal?.addEventListener('abort', aborted, { once: true });
    if (options.signal?.aborted) aborted();
    if (
      !state('waiting-for-approval') ||
      !emit('approval', {
        requestId,
        toolName: String(toolName),
        input: structuredClone(original),
      })
    )
      item.settle({ allow: false, internal: true });
    let answer;
    try {
      answer = await decision.promise;
    } finally {
      options.signal?.removeEventListener('abort', aborted);
      pending.delete(requestId);
      if (!finished)
        state(pending.size ? 'waiting-for-approval' : 'running', {
          detail: 'permission_resolved',
          approvalId: requestId,
        });
    }
    if (finished || stopRequested || options.signal?.aborted) return deny();
    if (!answer.internal) {
      // Recheck after all callbacks/cleanup, immediately before handing the
      // response back to the SDK's control transport.
      try {
        assertNow(answer.check);
      } catch {
        return deny('Control expired before this approval was delivered.');
      }
    }
    return answer.allow ? { behavior: 'allow', updatedInput: original } : deny();
  }

  async function* prompt() {
    if (finished) return;
    assertNow(assertControl);
    dispatched = true;
    if (!state('running')) fail('claude_event_delivery_failed');
    // No await between the final control check and yielding the actual prompt.
    assertNow(assertControl);
    yield {
      type: 'user',
      session_id: nativeId,
      uuid: randomUUID(),
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: input.images?.length
          ? [
              ...input.images.map((image) => ({
                type: 'image',
                source: { type: 'base64', media_type: image.mediaType, data: image.data },
              })),
              { type: 'text', text: content },
            ]
          : content,
      },
    };
    // Keep streaming input alive for interrupt / canUseTool until this turn ends, and pass on
    // messages the owner adds while the turn runs (Claude merges them into the same turn).
    while (!finished) {
      while (steerQueue.length && !finished) yield steerQueue.shift();
      if (finished) break;
      await Promise.race([inputClosed.promise, new Promise((resolve) => (steerWake = resolve))]);
      steerWake = null;
    }
  }

  try {
    run = query({
      prompt: prompt(),
      options: {
        resume: nativeId,
        forkSession: false,
        cwd,
        env: environment,
        permissionMode,
        allowDangerouslySkipPermissions: false,
        permissionPrompts: 'host',
        includePartialMessages: true,
        persistSession: true,
        abortController,
        canUseTool,
        spawnClaudeCodeProcess(options) {
          assertNow(assertControl);
          child = (hooks.spawn ?? spawn)(options.command, options.args, {
            cwd: options.cwd,
            env: options.env,
            signal: options.signal,
            stdio: ['pipe', 'pipe', 'pipe'],
            shell: false,
            windowsHide: true,
          });
          // The custom transport must drain stderr without exposing its contents.
          child.stderr?.on('data', () => {});
          child.stderr?.on('error', () => {});
          return child;
        },
      },
    });
    if (
      !run ||
      typeof run[Symbol.asyncIterator] !== 'function' ||
      typeof run.close !== 'function' ||
      typeof run.interrupt !== 'function'
    )
      fail('claude_query_contract_invalid', { status: 503 });
  } catch {
    inputClosed.resolve();
    try {
      run?.close();
    } catch {
      /* Keep provider errors private. */
    }
    abortController.abort();
    fail('claude_start_failed', { status: 503, safeBeforeDispatch: !dispatched });
  }

  async function consume() {
    try {
      for await (const message of run) {
        if (finished) break;
        // Subagent output belongs to its own tool/session and is not top-level chat.
        if (!message || message.parent_tool_use_id) continue;
        if (message.session_id !== undefined && message.session_id !== nativeId) {
          finish(unsuccessful('claude_session_identity_mismatch'));
          break;
        }
        if (message.type === 'system' && message.subtype === 'init') {
          if (message.session_id !== nativeId) finish(unsuccessful('claude_session_identity_missing'));
          else if (message.permissionMode !== undefined && message.permissionMode !== permissionMode)
            finish(unsuccessful('claude_permission_mode_mismatch'));
          continue;
        }
        if (message.type === 'stream_event') {
          const event = message.event;
          if (event?.type === 'message_start') currentMessageId = event.message?.id;
          const text =
            event?.type === 'content_block_delta' && event.delta?.type === 'text_delta'
              ? event.delta.text
              : event?.type === 'content_block_start' && event.content_block?.type === 'text'
                ? event.content_block.text
                : '';
          if (text) {
            if (currentMessageId) streamedMessages.add(currentMessageId);
            else unidentifiedStream = true;
            chunk(text);
          }
        } else if (message.type === 'assistant') {
          if (message.error) continue;
          assistantSeq++;
          if (lateSteerTimer) {
            clearTimeout(lateSteerTimer);
            lateSteerTimer = null;
          }
          const text = (message.message?.content ?? [])
            .filter((part) => part.type === 'text' && typeof part.text === 'string')
            .map((part) => part.text)
            .join('');
          const frame = message.uuid ?? `${message.message?.id}:${text}`;
          if (
            !assistantFrames.has(frame) &&
            !streamedMessages.has(message.message?.id) &&
            !unidentifiedStream
          )
            chunk(text);
          assistantFrames.add(frame);
          unidentifiedStream = false;
        } else if (message.type === 'result') {
          if (message.session_id !== nativeId) finish(unsuccessful('claude_session_identity_missing'));
          else if (unseenSteerAfter >= 0 && unseenSteerAfter >= assistantSeq && !stopRequested) {
            // A message arrived after the model's last output: Claude answers it in a follow-up
            // run of the same session. Keep going; if nothing follows, end with this result.
            unseenSteerAfter = -1;
            const pending = message;
            lateSteerTimer = setTimeout(() => {
              if (!finished) {
                const ok = pending.subtype === 'success' && pending.is_error === false;
                finish({ success: ok, aborted: false, exitCode: ok ? 0 : 1, ...(ok ? {} : { errorCode: 'claude_provider_failed' }) });
              }
            }, 30000);
            continue;
          } else {
            if (lateSteerTimer) clearTimeout(lateSteerTimer);
            const success = message.subtype === 'success' && message.is_error === false && !stopRequested;
            if (success && !emittedText) chunk(message.result);
            finish({
              success,
              aborted: stopRequested,
              exitCode: stopRequested ? 130 : success ? 0 : 1,
              ...(!success && !stopRequested ? { errorCode: 'claude_provider_failed' } : {}),
            });
          }
          break;
        }
      }
      if (!finished) finish(unsuccessful('claude_result_missing'));
    } catch (error) {
      if (!finished)
        finish(unsuccessful(error instanceof ClaudeDriverError ? error.code : 'claude_transport_failed'));
    }
  }
  if (!state('starting')) finish(unsuccessful('claude_event_delivery_failed', false));
  void consume();
  return {
    done: completion.promise,
    get pid() {
      return child?.pid;
    },
    async interrupt({ assertControl: check = assertControl } = {}) {
      if (finished) fail('claude_turn_not_running');
      assertNow(check);
      stopRequested = true;
      try {
        await run.interrupt();
        denyPending();
        return { status: 'submitted' };
      } catch {
        stopRequested = false;
        if (!finished) state('needs-reconcile');
        return { status: 'unknown' };
      }
    },
    steer(text, { assertControl: check = assertControl } = {}) {
      if (finished || !dispatched) fail('claude_turn_not_running');
      if (typeof text !== 'string' || !text.trim()) fail('claude_steer_invalid', { status: 400 });
      assertNow(check);
      unseenSteerAfter = assistantSeq;
      steerQueue.push({
        type: 'user',
        session_id: nativeId,
        uuid: randomUUID(),
        parent_tool_use_id: null,
        message: { role: 'user', content: text },
      });
      steerWake?.();
      return { status: 'submitted' };
    },
    approve(requestId, allow, { assertControl: check = assertControl } = {}) {
      const item = pending.get(requestId);
      if (finished || !item || item.deciding || typeof allow !== 'boolean')
        fail('claude_approval_not_pending');
      assertNow(check);
      item.deciding = true;
      item.settle({ allow, check });
      return { status: 'submitted' };
    },
    close() {
      finish({ success: false, aborted: true, exitCode: 130, errorCode: 'claude_closed' });
      return completion.promise;
    },
  };
}
