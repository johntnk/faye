import { realpathSync, statSync, lstatSync, mkdtempSync, writeFileSync, rmSync, openSync, readSync, closeSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { NativeDiscoveryAdapter, NativeDiscoveryError } from './discovery.mjs';

const fail = (code, status = 409) => {
  throw new NativeDiscoveryError(code, status);
};
const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
const fingerprint = (file) => {
  const info = lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) fail('native_source_changed');
  return { path: realpathSync(file), dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs };
};
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/**
 * A transcript line showing the owner started a turn somewhere other than Faye. Only the
 * start of a turn counts: replies and tool results of Faye's own turn can reach the file a
 * moment after Faye saw the turn end, and must not look like PC use.
 * Claude marks who wrote a prompt: Faye's SDK turns are "sdk-ts", the PC CLI is "cli",
 * the IDE extensions have their own names.
 */
export function conversationTurn(provider, entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (provider === 'claude') {
    if (entry.type !== 'user' || entry.isMeta || entry.isSidechain) return false;
    const content = entry.message?.content;
    // Tool results are written as "user" lines but belong to the running turn.
    if (Array.isArray(content) && content.length && content.every((part) => part?.type === 'tool_result'))
      return false;
    return entry.entrypoint !== 'sdk-ts';
  }
  const payload = entry.payload ?? {};
  return (
    (entry.type === 'event_msg' && ['user_message', 'task_started'].includes(payload.type)) ||
    (entry.type === 'response_item' && payload.type === 'message' && payload.role === 'user')
  );
}

/** Explicit target-machine environment; never copy or expose credential files. */
export function nativeEnvironment(config, provider, parent = process.env) {
  const allowed = new Set([
    'path',
    'systemroot',
    'windir',
    'comspec',
    'pathext',
    'programfiles',
    'programfiles(x86)',
    'programw6432',
    'homedrive',
    'homepath',
    'username',
    'userdomain',
    'os',
    'processor_architecture',
    'number_of_processors',
    'lang',
    'lc_all',
    'temp',
    'tmp',
    'appdata',
    'localappdata',
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'no_proxy',
    'claude_code_git_bash_path',
  ]);
  const providerKeys =
    provider === 'claude'
      ? new Set([
          'anthropic_api_key',
          'anthropic_auth_token',
          'anthropic_base_url',
          'claude_code_oauth_token',
        ])
      : new Set(['openai_api_key', 'openai_base_url']);
  const env = Object.fromEntries(
    Object.entries(parent).filter(
      ([key, value]) =>
        value !== undefined && (allowed.has(key.toLowerCase()) || providerKeys.has(key.toLowerCase())),
    ),
  );
  // Codex goes through Faye's local egress proxy when one is running (see egress-proxy.mjs).
  const proxy = provider === 'codex' ? config.codexProxy?.url : undefined;
  if (proxy) {
    for (const key of Object.keys(env)) if (/_proxy$/i.test(key)) delete env[key];
    Object.assign(env, {
      HTTPS_PROXY: proxy,
      HTTP_PROXY: proxy,
      ALL_PROXY: proxy,
      NO_PROXY: 'localhost,127.0.0.1,::1',
    });
  }
  return {
    ...env,
    USERPROFILE: config.ownerProfile,
    HOME: config.ownerProfile,
    CLAUDE_CONFIG_DIR: config.discovery.claudeHome,
    CODEX_HOME: config.discovery.codexHome,
  };
}
async function defaultStart(provider, options) {
  if (provider === 'claude') return (await import('./providers/claude.mjs')).startClaudeTurn(options);
  if (provider === 'codex') {
    const { resolveNativeRuntime } = await import('./providers/runtime.mjs');
    let executable;
    try {
      executable = resolveNativeRuntime().codexExecutable;
    } catch {
      fail('native_runtime_unavailable', 503);
    }
    return (await import('./providers/codex.mjs')).startCodexTurn({ ...options, executable });
  }
  fail('native_provider_invalid', 400);
}

/** Same discovery identity, with explicitly attached sessions layered over native records. */
export class NativeControlAdapter extends NativeDiscoveryAdapter {
  constructor(config, hooks = {}) {
    super(config);
    this.writable = true;
    this.name = '本机 Claude / Codex';
    this.runtimeConfig = config.runtimeConfig;
    this.db = config.database;
    this.startTurn = hooks.startTurn ?? defaultStart;
    this.parentEnv = hooks.env ?? process.env;
    this.runs = new Map();
    this.preparing = new Set();
    this.inflight = new Set();
    this.settling = new Map();
    this.settleQuietMs = hooks.settleQuietMs ?? 1500;
    this.settleMaxMs = hooks.settleMaxMs ?? 10000;
    this.closing = false;
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS native_managed (executor_id TEXT NOT NULL, local_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(executor_id,local_id))',
    );
    for (const row of this.db
      .prepare('SELECT local_id,body FROM native_managed WHERE executor_id=?')
      .all(this.id)) {
      const record = JSON.parse(row.body);
      if (['starting', 'running', 'waiting-for-approval'].includes(record.state))
        this.save(row.local_id, {
          ...record,
          attached: false,
          state: 'needs-reconcile',
          reason: 'previous_run_unknown',
        });
    }
  }
  record(id) {
    const row = this.db
      .prepare('SELECT body FROM native_managed WHERE executor_id=? AND local_id=?')
      .get(this.id, id);
    return row ? JSON.parse(row.body) : null;
  }
  save(id, record) {
    this.db
      .prepare(
        'INSERT INTO native_managed VALUES (?,?,?) ON CONFLICT(executor_id,local_id) DO UPDATE SET body=excluded.body',
      )
      .run(this.id, id, JSON.stringify(record));
  }
  inspect(id) {
    const item = this.sources.get(id);
    if (!item) fail('native_session_not_discovered', 404);
    if (
      item.conflict ||
      item.metadata.mixedIds ||
      item.metadata.subagent ||
      item.duplicateSources.length !== 1
    )
      fail('native_source_ambiguous');
    const cwd = item.metadata.cwd;
    if (typeof cwd !== 'string' || !isAbsolute(cwd) || /^\\\\/.test(cwd) || item.cwd.status !== 'present')
      fail('native_project_unavailable');
    const canonicalCwd = realpathSync(cwd);
    if (!statSync(canonicalCwd).isDirectory()) fail('native_project_unavailable');
    const source = fingerprint(item.source.file);
    return {
      provider: item.source.provider,
      nativeId: item.metadata.nativeId,
      cwd: canonicalCwd,
      home: item.source.homeReal,
      root: item.source.root,
      source: source.path,
      fingerprint: source,
    };
  }
  mismatch(record, identity, { allowWrites = false } = {}) {
    if (
      record.provider !== identity.provider ||
      record.nativeId !== identity.nativeId ||
      !samePath(record.cwd, identity.cwd) ||
      !samePath(record.home, identity.home) ||
      !samePath(record.root, identity.root) ||
      !samePath(record.source, identity.source)
    )
      return true;
    if (
      record.fingerprint.dev !== identity.fingerprint.dev ||
      record.fingerprint.ino !== identity.fingerprint.ino
    )
      return true;
    if (allowWrites || equal(record.fingerprint, identity.fingerprint)) return false;
    return this.foreignWrites(record, identity);
  }
  /**
   * The phone keeps the session until the PC actually takes a turn in it. Appended lines are
   * read and only a new conversation turn counts as "the PC used it"; the CLI's own
   * bookkeeping (titles, modes, costs, resume settings) does not.
   */
  foreignWrites(record, identity) {
    const from = record.fingerprint.size,
      to = identity.fingerprint.size;
    if (!(to > from) || to - from > 64 * 1024 * 1024) return true;
    let text;
    try {
      const fd = openSync(identity.source, 'r');
      try {
        const buffer = Buffer.alloc(to - from);
        const read = readSync(fd, buffer, 0, buffer.length, from);
        text = buffer.subarray(0, read).toString('utf8');
      } finally {
        closeSync(fd);
      }
    } catch {
      return true;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue; // a line still being written; it is checked again on the next look
      }
      if (conversationTurn(record.provider, entry)) {
        // Kept with the record so a surprising hand-over can be explained later.
        this.handoverEvidence = {
          type: entry.type,
          payloadType: entry.payload?.type,
          entrypoint: entry.entrypoint,
          at: entry.timestamp ?? null,
          seenAt: new Date().toISOString(),
        };
        return true;
      }
    }
    return false;
  }
  /** Wait until the transcript stops changing after a Faye turn, then adopt its final state. */
  async settleSource(id) {
    const record = this.record(id);
    if (!record?.attached || !record.source || !record.fingerprint) return;
    const started = Date.now();
    let last = null;
    let stableSince = started;
    while (!this.closed && !this.closing && Date.now() - started < this.settleMaxMs) {
      let current;
      try {
        current = fingerprint(record.source);
      } catch {
        return;
      }
      if (current.dev !== record.fingerprint.dev || current.ino !== record.fingerprint.ino) return;
      if (!last || !equal(current, last)) {
        last = current;
        stableSince = Date.now();
      } else if (Date.now() - stableSince >= this.settleQuietMs) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(250, this.settleQuietMs || 1)));
    }
    const latest = this.record(id);
    if (latest?.attached && last && !this.runs.has(id)) this.save(id, { ...latest, fingerprint: last });
  }
  async snapshot() {
    const result = await super.snapshot();
    for (const [id, run] of this.runs) {
      if (!result.sessions.some((session) => session.localId === id) && run.session) {
        result.sessions.push({ ...run.session });
        if (!result.projects.some((project) => project.localId === run.project?.localId) && run.project)
          result.projects.push({ ...run.project });
      }
    }
    result.executor = { ...result.executor, name: this.name, writable: true, createsProjects: false };
    for (const session of result.sessions) {
      const record = this.record(session.localId),
        run = this.runs.get(session.localId);
      let identity,
        reason = null;
      try {
        identity = this.inspect(session.localId);
      } catch (error) {
        reason = error.code ?? 'native_source_unavailable';
      }
      const invalidSource = Boolean(reason);
      const ownWrites = Boolean(run) || this.settling.has(session.localId);
      if (record?.attached && (reason || this.mismatch(record, identity, { allowWrites: ownWrites }))) {
        // Same file, only new turns appended: the owner simply continued on the PC. That is a
        // normal hand-over (no reconcile warning); the phone takes it back with one tap.
        const pcUsed = !reason && !this.mismatch(record, identity, { allowWrites: true });
        this.save(session.localId, {
          ...record,
          attached: false,
          reason: pcUsed ? 'pc_used' : 'source_changed',
          state: pcUsed ? 'idle' : 'needs-reconcile',
          ...(pcUsed ? { handover: this.handoverEvidence ?? null } : {}),
        });
        reason ??= pcUsed ? 'pc_used' : 'source_changed';
      } else if (record?.attached && !ownWrites && !equal(record.fingerprint, identity.fingerprint)) {
        // Only bookkeeping was appended: keep the phone attached and remember the new end.
        this.save(session.localId, { ...record, fingerprint: identity.fingerprint });
      }
      const current = this.record(session.localId);
      const attached = Boolean(current?.attached && !reason);
      session.execution = {
        enabled: true,
        attached,
        canAttach: !invalidSource && !run,
        ownedRun: Boolean(run),
        reason: reason ?? current?.reason ?? null,
      };
      session.supportedPermissionModes = ['default', 'plan', 'acceptEdits', 'auto'];
      session.capabilities = { approvals: true, images: true, steer: true };
      session.canControl = attached || Boolean(run);
      session.availability = session.canControl ? 'online' : 'unknown';
      session.state =
        run?.state ??
        (attached
          ? (current.state ?? 'idle')
          : current?.state === 'needs-reconcile'
            ? 'needs-reconcile'
            : session.state);
      session.rawStatus = run ? 'owned_native_turn' : attached ? 'attached_idle' : 'history_only';
      session.pendingApprovals = run ? [...run.approvals.values()] : [];
      // Discovery conflicts must never be erased by the global directory overlay.
      session.conflict = session.discovery.conflict ?? null;
    }
    return result;
  }
  beginPreparation(id) {
    if (this.closed || this.closing) fail('native_discovery_closed', 503);
    if (this.preparing.has(id) || this.runs.has(id)) fail('native_owned_run_active');
    this.preparing.add(id);
    let done;
    const ticket = new Promise((resolve) => {
      done = resolve;
    });
    this.inflight.add(ticket);
    return () => {
      this.preparing.delete(id);
      this.inflight.delete(ticket);
      done();
    };
  }
  async claim(id, data, { assertCurrent = () => {} } = {}) {
    if (data.externalReleased !== true) fail('external_release_confirmation_required', 400);
    const release = this.beginPreparation(id);
    try {
      await super.snapshot();
      await super.history(id, { limit: 1 });
      const identity = this.inspect(id);
      const old = this.record(id);
      if (old?.state === 'needs-reconcile' && old.reason === 'previous_run_unknown' && old.pid) {
        try {
          process.kill(old.pid, 0);
          fail('previous_native_process_still_exists');
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
      }
      assertCurrent();
      if (this.closed || this.closing || this.runs.has(id)) fail('native_owned_run_changed');
      this.save(id, {
        ...identity,
        attached: true,
        state: 'idle',
        reason: null,
        pid: null,
        claimedAt: new Date().toISOString(),
      });
      this.notifyChanged();
      return { attached: true };
    } finally {
      release();
    }
  }
  event(id, run, event) {
    if (this.closed || this.runs.get(id) !== run) return;
    if (event.kind === 'chunk' && event.data?.role === 'tool') {
      this.emit('session_event', { localId: id, kind: 'history_changed', data: {} });
      return;
    }
    if (event.kind === 'state' && event.data?.state) run.state = event.data.state;
    const resolvedApproval =
      event.data?.resolvedApprovalId ??
      (event.data?.detail === 'permission_resolved' ? event.data.approvalId : null);
    if (event.kind === 'state' && resolvedApproval) {
      run.approvals.delete(resolvedApproval);
      event = {
        ...event,
        data: { ...event.data, detail: 'permission_resolved', approvalId: resolvedApproval },
      };
    }
    if (event.kind === 'approval') {
      if (!event.data?.requestId) return;
      run.approvals.set(event.data.requestId, event.data);
      run.state = 'waiting-for-approval';
    }
    if (event.kind === 'completed') {
      run.completed = true;
      run.state = event.data?.unknown
        ? 'needs-reconcile'
        : event.data?.aborted
          ? 'interrupted'
          : event.data?.success === false
            ? 'failed'
            : 'completed';
      run.approvals.clear();
      const record = this.record(id);
      if (event.data?.unknown) {
        this.save(id, {
          ...record,
          attached: false,
          state: 'needs-reconcile',
          reason: 'previous_run_unknown',
        });
      } else {
        try {
          if (!record.attached) fail('native_source_changed');
          const source = fingerprint(record.source);
          if (source.dev !== record.fingerprint.dev || source.ino !== record.fingerprint.ino)
            fail('native_source_changed');
          this.save(id, { ...record, state: run.state, pid: null, fingerprint: source });
        } catch {
          this.save(id, { ...record, attached: false, state: 'needs-reconcile', reason: 'source_changed' });
        }
      }
    }
    this.emit('session_event', { localId: id, ...event });
    this.notifyChanged();
  }
  async dispatch(id, command, { assertControl = () => {} } = {}) {
    if (this.closed || this.closing) fail('native_discovery_closed', 503);
    if (command.type === 'send') {
      if (this.preparing.has(id) || this.runs.has(id)) fail('native_owned_run_active');
      // A reply sent right after the previous turn: let its trailing writes settle first.
      if (this.settling.has(id)) await this.settling.get(id);
      if (this.preparing.has(id) || this.runs.has(id)) fail('native_owned_run_active');
      if (
        !['default', 'plan', 'acceptEdits', 'auto'].includes(command.permissionMode) ||
        typeof command.content !== 'string' ||
        !command.content.trim()
      )
        fail('native_command_invalid', 400);
      const release = this.beginPreparation(id);
      let run;
      // Photos from the phone: written to a private temp folder for this turn only
      // (Codex reads a local path; Claude receives the bytes) and removed afterwards.
      let imageDirectory = null;
      const cleanupImages = () => {
        if (imageDirectory) rmSync(imageDirectory, { recursive: true, force: true });
        imageDirectory = null;
      };
      const extensions = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
      let images = [];
      try {
        images = (Array.isArray(command.images) ? command.images : []).map((image, index) => {
          if (!extensions[image?.mediaType] || typeof image.data !== 'string') fail('native_command_invalid', 400);
          imageDirectory ??= mkdtempSync(join(tmpdir(), 'faye-images-'));
          const path = join(imageDirectory, `image-${index + 1}.${extensions[image.mediaType]}`);
          writeFileSync(path, Buffer.from(image.data, 'base64'));
          return { mediaType: image.mediaType, data: image.data, path };
        });
        const initial = await super.snapshot();
        await super.history(id, { limit: 1 });
        const identity = this.inspect(id),
          record = this.record(id);
        if (!record?.attached) fail('native_session_requires_attachment');
        if (this.mismatch(record, identity)) {
          const pcUsed = !this.mismatch(record, identity, { allowWrites: true });
          this.save(id, {
            ...record,
            attached: false,
            state: pcUsed ? 'idle' : 'needs-reconcile',
            reason: pcUsed ? 'pc_used' : 'source_changed',
            ...(pcUsed ? { handover: this.handoverEvidence ?? null } : {}),
          });
          fail('native_session_requires_attachment');
        }
        assertControl();
        if (this.closed || this.closing) fail('native_discovery_closed', 503);
        run = { id: randomUUID(), state: 'starting', approvals: new Map(), handle: null, completed: false };
        run.session = initial.sessions.find((session) => session.localId === id);
        run.project = initial.projects.find((project) => project.localId === run.session?.projectLocalId);
        this.runs.set(id, run);
        this.save(id, { ...record, state: 'starting', runId: run.id, pid: null });
        this.emit('session_event', { localId: id, kind: 'history_changed', data: { resetLive: true } });
        const assertOwned = () => {
          if (this.closed || this.closing || this.runs.get(id) !== run) fail('native_owned_run_changed');
          assertControl();
        };
        const handle = await this.startTurn(identity.provider, {
          nativeId: identity.nativeId,
          cwd: identity.cwd,
          content: command.content,
          ...(images.length ? { images } : {}),
          permissionMode: command.permissionMode,
          env: nativeEnvironment(this.runtimeConfig, identity.provider, this.parentEnv),
          assertControl: assertOwned,
          onEvent: (event) => this.event(id, run, event),
        });
        run.handle = handle;
        if (this.closing) await handle.close();
        if (!run.completed) {
          run.state = run.approvals.size ? 'waiting-for-approval' : 'running';
          this.save(id, { ...this.record(id), state: run.state, pid: handle.pid ?? null });
          this.event(id, run, { kind: 'state', data: { state: run.state } });
        }
        run.finished = Promise.resolve(handle.done)
          .then((result) => {
            if (result?.cleanupIncomplete || result?.processExitUnknown) {
              this.save(id, {
                ...this.record(id),
                attached: false,
                state: 'needs-reconcile',
                reason: 'previous_run_unknown',
                pid: result.pid ?? handle.pid ?? null,
              });
              this.event(id, run, {
                kind: 'state',
                data: { state: 'needs-reconcile', detail: 'native_cleanup_incomplete' },
              });
            }
          })
          .catch(() => {
            if (!run.completed)
              this.event(id, run, { kind: 'completed', data: { success: false, unknown: true } });
          })
          .finally(async () => {
            cleanupImages();
            if (!run.completed)
              this.event(id, run, { kind: 'completed', data: { success: false, unknown: true } });
            // The CLI keeps appending its own metadata (last prompt, title, mode) while it shuts
            // down. Those are this turn's writes, not the PC touching the session, so the
            // attachment must survive them instead of asking the owner to attach again.
            const settled = this.settleSource(id);
            this.settling.set(id, settled);
            if (this.runs.get(id) === run) this.runs.delete(id);
            await settled;
            if (this.settling.get(id) === settled) this.settling.delete(id);
            this.notifyChanged();
          });
        return { status: 'submitted', runId: run.id };
      } catch (error) {
        cleanupImages();
        if (run && this.runs.get(id) === run) {
          const record = this.record(id);
          this.save(id, {
            ...record,
            state: error.safeBeforeDispatch ? 'failed' : 'needs-reconcile',
            attached: Boolean(error.safeBeforeDispatch),
            reason: error.safeBeforeDispatch ? null : 'delivery_unknown',
          });
          this.runs.delete(id);
        }
        this.notifyChanged();
        throw error;
      } finally {
        release();
      }
    }
    const run = this.runs.get(id);
    if (!run?.handle || run.completed) fail('no_owned_run');
    if (command.type === 'interrupt') {
      return (await run.handle.interrupt({ assertControl })) ?? { status: 'submitted' };
    }
    if (command.type === 'steer') {
      if (typeof command.content !== 'string' || !command.content.trim()) fail('native_command_invalid', 400);
      if (typeof run.handle.steer !== 'function') fail('native_steer_unsupported', 400);
      const receipt = await run.handle.steer(command.content, { assertControl });
      this.emit('session_event', { localId: id, kind: 'history_changed', data: {} });
      return receipt ?? { status: 'submitted' };
    }
    if (command.type === 'approval') {
      if (!run.approvals.has(command.approvalId) || typeof command.allow !== 'boolean')
        fail('native_approval_not_pending');
      await super.snapshot();
      const identity = this.inspect(id);
      const record = this.record(id);
      if (!record?.attached || this.mismatch(record, identity, { allowWrites: true }))
        fail('native_source_changed');
      const receipt = await run.handle.approve(command.approvalId, command.allow, { assertControl });
      if (receipt?.status === 'unknown') return receipt;
      run.approvals.delete(command.approvalId);
      run.state = run.approvals.size ? 'waiting-for-approval' : 'running';
      this.event(id, run, {
        kind: 'state',
        data: { state: run.state, detail: 'permission_resolved', approvalId: command.approvalId },
      });
      return { status: 'submitted' };
    }
    fail('native_action_invalid', 400);
  }
  async close() {
    if (this.closeTask) return this.closeTask;
    this.closing = true;
    this.closeTask = (async () => {
      await Promise.allSettled([...this.inflight]);
      const runs = [...this.runs.values()];
      await Promise.allSettled(runs.map((run) => run.handle?.close()));
      await Promise.allSettled(runs.map((run) => run.finished));
      await Promise.allSettled([...this.settling.values()]);
      super.close();
    })();
    return this.closeTask;
  }
}
