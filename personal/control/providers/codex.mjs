// Protocol verified against codex-cli 0.166.0's generated JSON schemas.
// This module neither reads provider credentials nor discovers a user home.
import { spawn as nodeSpawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export class CodexDriverError extends Error {
  constructor(code, safeBeforeDispatch = true) {
    super(code);
    this.name = 'CodexDriverError';
    this.code = code;
    this.status = 409;
    this.safeBeforeDispatch = safeBeforeDispatch;
    this.uncertain = !safeBeforeDispatch;
  }
}

export const CODEX_PERMISSION_MODES = Object.freeze({
  default: Object.freeze({ sandbox: 'read-only', sandboxType: 'readOnly', approvalPolicy: 'on-request' }),
  plan: Object.freeze({ sandbox: 'read-only', sandboxType: 'readOnly', approvalPolicy: 'never' }),
  acceptEdits: Object.freeze({
    sandbox: 'workspace-write',
    sandboxType: 'workspaceWrite',
    approvalPolicy: 'on-request',
  }),
  // Full auto, chosen explicitly by the owner: no sandbox, never asks (same reach as Claude's auto).
  auto: Object.freeze({
    sandbox: 'danger-full-access',
    sandboxType: 'dangerFullAccess',
    approvalPolicy: 'never',
  }),
});

const validId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 512;
const approvalKey = (value) => `codex:${typeof value}:${value}`;
const canonical = (value) => {
  if (typeof value !== 'string' || !isAbsolute(value)) throw new CodexDriverError('codex_cwd_invalid');
  const actual = realpathSync.native(value);
  if (!statSync(actual).isDirectory()) throw new CodexDriverError('codex_cwd_invalid');
  return actual;
};
const pathKey = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
const synchronousControl = (check) => {
  try {
    const result = check?.();
    if (result && typeof result.then === 'function') {
      Promise.resolve(result).catch(() => {});
      throw new CodexDriverError('codex_control_check_must_be_synchronous');
    }
  } catch (error) {
    if (error && typeof error === 'object') {
      error.safeBeforeDispatch = true;
      throw error;
    }
    throw new CodexDriverError('codex_control_revoked');
  }
};

class CodexTurn {
  constructor(input, hooks) {
    this.input = input;
    this.mode = CODEX_PERMISSION_MODES[input.permissionMode ?? 'default'];
    if (!this.mode) throw new CodexDriverError('codex_permission_mode_invalid');
    if (!validId(input.nativeId)) throw new CodexDriverError('codex_thread_id_required');
    if (typeof input.content !== 'string' || !input.content.trim() || input.content.length > 100000)
      throw new CodexDriverError('codex_content_invalid');
    if (
      input.images !== undefined &&
      (!Array.isArray(input.images) ||
        input.images.length > 4 ||
        input.images.some((image) => typeof image?.path !== 'string' || !isAbsolute(image.path)))
    )
      throw new CodexDriverError('codex_images_invalid');
    if (
      !input.env ||
      typeof input.env !== 'object' ||
      Array.isArray(input.env) ||
      Object.values(input.env).some((value) => typeof value !== 'string')
    )
      throw new CodexDriverError('codex_explicit_environment_required');
    this.cwd = canonical(input.cwd);
    this.executable = input.executable ?? (process.platform === 'win32' ? 'codex.exe' : 'codex');
    if (
      typeof this.executable !== 'string' ||
      !this.executable.trim() ||
      /\.(cmd|bat|ps1)$/i.test(this.executable)
    )
      throw new CodexDriverError('codex_native_executable_required');
    this.spawn = hooks.spawn ?? nodeSpawn;
    this.timeoutMs = hooks.timeoutMs ?? 30000;
    this.shutdownTimeoutMs = hooks.shutdownTimeoutMs ?? 1500;
    this.drainTimeoutMs = hooks.drainTimeoutMs ?? 400;
    this.killWaitMs = hooks.killWaitMs ?? 1500;
    this.maxFrameBytes = hooks.maxFrameBytes ?? 2 * 1024 * 1024;
    this.pending = new Map();
    this.approvals = new Map();
    this.nextId = 1;
    this.promptWritten = false;
    this.turnId = null;
    this.threadId = input.nativeId;
    this.nativeSessionId = null;
    this.terminal = null;
    this.closing = false;
    this.closed = false;
    this.closeTask = null;
    this.stdoutBuffer = '';
    this.earlyEvents = [];
    this.earlyBytes = 0;
    this.done = new Promise((resolve) => {
      this.resolveDone = resolve;
    });
    this.exited = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  emit(kind, data) {
    try {
      this.input.onEvent?.({ kind, data });
    } catch {
      /* Presentation callbacks must not throw into the JSON-RPC parser. */
    }
  }
  state(value, extra = {}) {
    this.emit('state', {
      state: value,
      nativeThreadId: this.threadId,
      nativeSessionId: this.nativeSessionId,
      turnId: this.turnId,
      pendingApprovals: this.pendingApprovals,
      ...extra,
    });
  }
  get pendingApprovals() {
    return [...this.approvals.values()].map((approval) => approval.public);
  }
  get pid() {
    return this.child?.pid ?? null;
  }
  get nativeThreadId() {
    return this.threadId;
  }

  write(frame, { assertControl, prompt = false } = {}) {
    if (this.closed || this.closing || !this.child?.stdin.writable)
      throw new CodexDriverError('codex_disconnected', !prompt);
    const encoded = JSON.stringify(frame) + '\n';
    if (Buffer.byteLength(encoded) > this.maxFrameBytes)
      throw new CodexDriverError('codex_request_too_large');
    // No await or external work is allowed between this check and the write.
    synchronousControl(assertControl);
    if (prompt) this.promptWritten = true;
    try {
      this.child.stdin.write(encoded);
    } catch {
      throw new CodexDriverError('codex_write_uncertain', false);
    }
  }

  request(method, params, options = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const error = new CodexDriverError('codex_response_timeout', !options.mutating);
        error.rpcMethod = method;
        reject(error);
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method, mutating: Boolean(options.mutating) });
      try {
        this.write({ id, method, params }, options);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }
  resolve(id, result, error) {
    const pending = this.pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(id);
    if (error) {
      const failure = new CodexDriverError('codex_rpc_rejected', !pending.mutating);
      failure.rpcMethod = pending.method;
      failure.rpcCode = typeof error.code === 'number' ? error.code : null;
      pending.reject(failure);
    } else pending.resolve(result);
  }
  acceptStartEvent(turn) {
    // A matching authoritative turn/started or turn/completed is itself a receipt.
    // This avoids retrying a turn merely because its RPC response was lost.
    for (const [id, pending] of this.pending) if (pending.method === 'turn/start') this.resolve(id, { turn });
  }

  finish(data) {
    if (this.terminal) return;
    this.terminal = { ...data, turnId: this.turnId, nativeThreadId: this.threadId };
    this.approvals.clear();
    this.state(
      data.unknown ? 'unknown' : data.aborted ? 'interrupted' : data.success ? 'completed' : 'failed',
    );
    this.emit('completed', this.terminal);
    queueMicrotask(() => {
      void this.close();
    });
  }
  failProtocol(code) {
    if (this.closed) return;
    const error = new CodexDriverError(code, !this.promptWritten);
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(error);
    }
    this.finish({
      success: false,
      aborted: false,
      unknown: this.promptWritten,
      exitCode: null,
      detail: code,
    });
  }
  destroyPipes() {
    for (const stream of [this.child?.stdin, this.child?.stdout, this.child?.stderr]) {
      try {
        stream?.destroy();
      } catch {}
    }
  }
  processExited(code) {
    this.exitObserved = true;
    this.observedExitCode = code;
    if (this.closed) return;
    // A descendant can inherit stdout/stderr after the owned Codex process exits.
    // Give buffered native frames a short drain window; never await pipes forever.
    this.drainTimer = setTimeout(() => {
      this.destroyPipes();
      this.processClosed(code);
    }, this.drainTimeoutMs);
  }
  processClosed(code, cleanupIncomplete = false) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.killTimer);
    clearTimeout(this.drainTimer);
    clearTimeout(this.forceCloseTimer);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new CodexDriverError('codex_process_exited', !pending.mutating));
    }
    this.pending.clear();
    this.approvals.clear();
    this.earlyEvents = [];
    this.stdoutBuffer = '';
    if (!this.terminal)
      this.finish({
        success: false,
        aborted: false,
        unknown: this.promptWritten,
        exitCode: typeof code === 'number' ? code : null,
        detail: 'codex_process_exited',
      });
    if (cleanupIncomplete) {
      this.terminal = { ...this.terminal, cleanupIncomplete: true, processExitUnknown: true, pid: this.pid };
      this.state('unknown', { detail: 'codex_cleanup_incomplete', pid: this.pid });
    }
    this.resolveExit();
    this.resolveDone(this.terminal);
  }

  consume(chunk) {
    this.stdoutBuffer += chunk;
    while (true) {
      const end = this.stdoutBuffer.indexOf('\n');
      if (end === -1) break;
      const line = this.stdoutBuffer.slice(0, end).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(end + 1);
      if (!line) continue;
      if (Buffer.byteLength(line) > this.maxFrameBytes) {
        this.failProtocol('codex_frame_limit');
        return;
      }
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        this.failProtocol('codex_invalid_frame');
        return;
      }
      this.frame(frame);
    }
    if (Buffer.byteLength(this.stdoutBuffer) > this.maxFrameBytes) this.failProtocol('codex_frame_limit');
  }
  frame(frame) {
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
      this.failProtocol('codex_invalid_frame');
      return;
    }
    if (frame.id !== undefined && frame.method === undefined) {
      this.resolve(frame.id, frame.result, frame.error);
      return;
    }
    if (typeof frame.method !== 'string' || this.terminal || this.closed) return;
    const params = frame.params ?? {};
    if (frame.id !== undefined) {
      if (!['string', 'number'].includes(typeof frame.id) || String(frame.id).length > 200) {
        this.failProtocol('codex_request_id_invalid');
        return;
      }
      if (
        !['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(frame.method)
      ) {
        this.write({
          id: frame.id,
          error: {
            code: -32601,
            message: 'This controller supports only command and file-change approvals.',
          },
        });
        this.state(this.approvals.size ? 'waiting-for-approval' : this.turnId ? 'running' : 'starting', {
          detail: 'unsupported_native_request',
          method: frame.method,
        });
        return;
      }
      if (!this.promptWritten || params.threadId !== this.threadId || !validId(params.turnId)) {
        this.write({
          id: frame.id,
          error: { code: -32602, message: 'Approval does not belong to the controlled turn.' },
        });
        return;
      }
    } else if (params.threadId !== this.threadId || !this.promptWritten) return;
    if (!this.turnId && frame.method === 'turn/completed') {
      // A short turn can finish before its start reply reaches the consumer.
      if (!this.setTurn(params.turn?.id)) return;
      this.flushEarly();
    }
    if (!this.turnId && frame.method !== 'turn/started') {
      this.earlyBytes += Buffer.byteLength(JSON.stringify(frame));
      if (this.earlyEvents.length >= 1000 || this.earlyBytes > this.maxFrameBytes) {
        this.failProtocol('codex_early_event_limit');
        return;
      }
      this.earlyEvents.push(frame);
      return;
    }
    if (frame.method === 'turn/started') {
      if (!this.setTurn(params.turn?.id)) return;
      this.state('running');
      this.acceptStartEvent(params.turn);
      this.flushEarly();
      return;
    }
    const incomingTurn = params.turnId ?? params.turn?.id;
    if (incomingTurn && incomingTurn !== this.turnId) {
      if (frame.id !== undefined)
        this.write({ id: frame.id, error: { code: -32602, message: 'Approval turn is no longer current.' } });
      return;
    }
    if (frame.id !== undefined) {
      const key = approvalKey(frame.id);
      if (this.approvals.has(key)) {
        this.failProtocol('codex_duplicate_approval_id');
        return;
      }
      if (this.input.permissionMode === 'plan') {
        this.write({ id: frame.id, result: { decision: 'decline' } });
        this.state('running', { resolvedApprovalId: key, detail: 'plan_mode_read_only' });
        return;
      }
      const approval = {
        id: frame.id,
        turnId: this.turnId,
        public: {
          requestId: key,
          toolName: frame.method.includes('commandExecution') ? 'Command execution' : 'File change',
          input: {
            itemId: params.itemId,
            command: params.command ?? null,
            cwd: params.cwd ?? null,
            reason: params.reason ?? null,
            grantRoot: params.grantRoot ?? null,
          },
          method: frame.method,
        },
      };
      this.approvals.set(key, approval);
      this.state('waiting-for-approval');
      this.emit('approval', approval.public);
    } else if (frame.method === 'turn/completed') {
      const status = params.turn?.status;
      if (!['completed', 'interrupted', 'failed'].includes(status)) {
        this.failProtocol('codex_turn_status_invalid');
        return;
      }
      this.acceptStartEvent(params.turn);
      this.finish({
        success: status === 'completed',
        aborted: status === 'interrupted',
        exitCode: status === 'failed' ? 1 : 0,
      });
    } else if (frame.method === 'serverRequest/resolved') {
      const key = approvalKey(params.requestId);
      if (this.approvals.delete(key))
        this.state(this.approvals.size ? 'waiting-for-approval' : 'running', { resolvedApprovalId: key });
    } else if (
      ['item/agentMessage/delta', 'item/commandExecution/outputDelta'].includes(frame.method) &&
      typeof params.delta === 'string'
    ) {
      this.emit('chunk', {
        text: params.delta,
        role: frame.method === 'item/agentMessage/delta' ? 'assistant' : 'tool',
        itemId: params.itemId ?? null,
        turnId: this.turnId,
      });
    } else if (frame.method === 'error' && params.willRetry !== true) {
      // A nonterminal error notification is not proof of turn completion.
      this.state('running', { detail: 'codex_reported_error' });
    }
  }
  setTurn(id) {
    if (!validId(id) || (this.turnId && this.turnId !== id)) {
      this.failProtocol('codex_turn_identity_mismatch');
      return false;
    }
    this.turnId = id;
    return true;
  }
  flushEarly() {
    const events = this.earlyEvents;
    this.earlyEvents = [];
    this.earlyBytes = 0;
    for (const frame of events) this.frame(frame);
  }

  verifyThread(thread) {
    if (!thread || thread.id !== this.threadId || !validId(thread.sessionId))
      throw new CodexDriverError('codex_thread_identity_mismatch');
    let actual;
    try {
      actual = canonical(thread.cwd);
    } catch {
      throw new CodexDriverError('codex_thread_cwd_mismatch');
    }
    if (pathKey(actual) !== pathKey(this.cwd)) throw new CodexDriverError('codex_thread_cwd_mismatch');
    if (!['notLoaded', 'idle'].includes(thread.status?.type))
      throw new CodexDriverError('codex_thread_not_idle');
    if (Array.isArray(thread.turns) && thread.turns.some((turn) => turn.status === 'inProgress'))
      throw new CodexDriverError('codex_thread_not_idle');
    this.nativeSessionId = thread.sessionId;
  }

  async start() {
    synchronousControl(this.input.assertControl);
    this.child = this.spawn(this.executable, ['app-server', '--stdio'], {
      cwd: this.cwd,
      env: { ...this.input.env },
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => {
      try {
        this.consume(chunk);
      } catch {
        this.failProtocol('codex_protocol_failure');
      }
    });
    this.child.stderr.resume(); // Never publish authentication/debug stderr.
    this.child.stdin.on('error', () => {
      if (!this.closing) this.failProtocol('codex_stdin_error');
    });
    this.child.stdout.on('error', () => {
      if (!this.closing) this.failProtocol('codex_stdout_error');
    });
    this.child.once('error', () => {
      if (!this.child.pid) {
        this.failProtocol('codex_spawn_failed');
        this.processClosed(null);
      } else this.failProtocol('codex_process_error');
    });
    this.child.once('close', (code) => this.processClosed(code));
    this.child.once('exit', (code) => this.processExited(code));
    this.state('starting');
    await this.request('initialize', {
      clientInfo: { name: 'personal_native_control', version: '1.0.0' },
      capabilities: { experimentalApi: false, explicitGatewayOauth: true },
    });
    this.write({ method: 'initialized' });
    const read = await this.request('thread/read', { threadId: this.threadId, includeTurns: false });
    this.verifyThread(read.thread);
    const resumed = await this.request(
      'thread/resume',
      {
        threadId: this.threadId,
        excludeTurns: true,
        approvalPolicy: this.mode.approvalPolicy,
        approvalsReviewer: 'user',
        sandbox: this.mode.sandbox,
      },
      { assertControl: this.input.assertControl },
    );
    this.verifyThread(resumed.thread);
    if (
      pathKey(canonical(resumed.cwd)) !== pathKey(this.cwd) ||
      resumed.sandbox?.type !== this.mode.sandboxType ||
      (this.mode.sandboxType !== 'dangerFullAccess' && resumed.sandbox.networkAccess === true) ||
      resumed.approvalPolicy !== this.mode.approvalPolicy ||
      resumed.approvalsReviewer !== 'user'
    )
      throw new CodexDriverError('codex_effective_permissions_mismatch');
    const sandboxPolicy =
      this.mode.sandboxType === 'dangerFullAccess'
        ? { type: 'dangerFullAccess' }
        : this.mode.sandboxType === 'readOnly'
        ? { type: 'readOnly', networkAccess: false }
        : {
            type: 'workspaceWrite',
            writableRoots: [this.cwd],
            networkAccess: false,
            excludeTmpdirEnvVar: true,
            excludeSlashTmp: true,
          };
    const started = await this.request(
      'turn/start',
      {
        threadId: this.threadId,
        cwd: this.cwd,
        input: [
          { type: 'text', text: this.input.content },
          ...(this.input.images ?? []).map((image) => ({ type: 'localImage', path: image.path })),
        ],
        approvalPolicy: this.mode.approvalPolicy,
        approvalsReviewer: 'user',
        sandboxPolicy,
      },
      { mutating: true, prompt: true, assertControl: this.input.assertControl },
    );
    if (!this.setTurn(started.turn?.id)) throw new CodexDriverError('codex_turn_identity_mismatch', false);
    this.flushEarly();
    if (['completed', 'interrupted', 'failed'].includes(started.turn?.status) && !this.terminal)
      this.finish({
        success: started.turn.status === 'completed',
        aborted: started.turn.status === 'interrupted',
        exitCode: started.turn.status === 'failed' ? 1 : 0,
      });
    return this;
  }

  async interrupt({ assertControl } = {}) {
    if (this.terminal || !this.turnId) throw new CodexDriverError('codex_turn_not_running');
    await this.request(
      'turn/interrupt',
      { threadId: this.threadId, turnId: this.turnId },
      { mutating: true, assertControl },
    );
    return { status: 'submitted' };
  }
  /** Add a message to the running turn (Codex merges it at its next step). */
  async steer(text, { assertControl } = {}) {
    if (this.terminal || !this.turnId) throw new CodexDriverError('codex_turn_not_running');
    if (typeof text !== 'string' || !text.trim()) throw new CodexDriverError('codex_steer_invalid');
    const result = await this.request(
      'turn/steer',
      { threadId: this.threadId, expectedTurnId: this.turnId, input: [{ type: 'text', text }] },
      { mutating: true, assertControl },
    );
    if (result?.turnId && result.turnId !== this.turnId) throw new CodexDriverError('codex_turn_identity_mismatch');
    return { status: 'submitted' };
  }
  async approve(requestId, allow, { assertControl } = {}) {
    const approval = this.approvals.get(requestId);
    if (typeof allow !== 'boolean' || !approval || approval.turnId !== this.turnId || this.terminal)
      throw new CodexDriverError('codex_approval_not_pending');
    this.write({ id: approval.id, result: { decision: allow ? 'accept' : 'decline' } }, { assertControl });
    this.approvals.delete(requestId);
    this.state(this.approvals.size ? 'waiting-for-approval' : 'running', { resolvedApprovalId: requestId });
    return { status: 'submitted' };
  }
  async close() {
    if (this.closeTask) return this.closeTask;
    this.closing = true;
    this.closeTask = (async () => {
      if (!this.child || this.closed) {
        if (!this.closed) this.processClosed(null);
        return;
      }
      this.killTimer = setTimeout(() => {
        try {
          if (!this.exitObserved) this.child.kill();
        } catch {}
        this.forceCloseTimer = setTimeout(() => {
          this.destroyPipes();
          this.processClosed(this.observedExitCode ?? null, !this.exitObserved);
          // If the OS did not acknowledge termination, the PID remains explicit
          // and uncertain; no broad process-tree kill or automatic restart occurs.
          if (!this.exitObserved) this.child.unref?.();
        }, this.killWaitMs);
      }, this.shutdownTimeoutMs);
      try {
        this.child.stdin.end();
      } catch {
        try {
          this.child.kill();
        } catch {}
      }
      await this.exited;
    })();
    return this.closeTask;
  }
}

/** Resume exactly one discovered thread and start exactly one explicitly requested turn. */
export async function startCodexTurn(input, hooks = {}) {
  let turn;
  try {
    turn = new CodexTurn(input, hooks);
    await turn.start();
    return turn;
  } catch (error) {
    const safe = !turn?.promptWritten;
    if (turn) {
      if (turn.promptWritten && !turn.terminal)
        turn.finish({
          success: false,
          aborted: false,
          unknown: true,
          exitCode: null,
          detail: 'codex_start_uncertain',
        });
      await turn.close();
    }
    if (error instanceof CodexDriverError) {
      error.safeBeforeDispatch = safe;
      error.uncertain = !safe;
      throw error;
    }
    if (error && typeof error === 'object' && error.safeBeforeDispatch === true && safe) throw error;
    throw new CodexDriverError(safe ? 'codex_start_failed' : 'codex_start_uncertain', safe);
  }
}
