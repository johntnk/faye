import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

export class ControlError extends Error {
  constructor(code, status = 409) {
    super(code);
    this.code = code;
    this.status = status;
  }
}
const encode = JSON.stringify;
const decode = (value) => JSON.parse(value);
const hash = (value) => createHash('sha256').update(value).digest('hex');
const pathKey = (host, value) =>
  host.platform === 'win32'
    ? value.replace(/\\/g, '/').toLowerCase().replace(/\/$/, '')
    : value.replace(/\/$/, '');
const requireText = (value, name) => {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096)
    throw new ControlError('invalid_' + name, 400);
  return value;
};

/** Persistent directory only. It never opens or mutates an executor's native database. */
export class SessionDirectory extends EventEmitter {
  constructor(file, { now = Date.now, leaseMs = 60000 } = {}) {
    super();
    this.now = now;
    this.leaseMs = leaseMs;
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS hosts (id TEXT PRIMARY KEY,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS executors (id TEXT PRIMARY KEY,host_id TEXT NOT NULL,epoch INTEGER NOT NULL,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY,host_id TEXT NOT NULL,path_key TEXT NOT NULL,body TEXT NOT NULL,UNIQUE(host_id,path_key));
      CREATE TABLE IF NOT EXISTS project_bindings (executor_id TEXT NOT NULL,local_id TEXT NOT NULL,project_id TEXT NOT NULL REFERENCES projects(id),PRIMARY KEY(executor_id,local_id));
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY,executor_id TEXT NOT NULL,local_id TEXT NOT NULL,project_id TEXT NOT NULL REFERENCES projects(id),body TEXT NOT NULL,UNIQUE(executor_id,local_id));
      CREATE TABLE IF NOT EXISTS native_claims (key TEXT PRIMARY KEY,session_id TEXT NOT NULL REFERENCES sessions(id));
      CREATE TABLE IF NOT EXISTS leases (session_id TEXT PRIMARY KEY REFERENCES sessions(id),client_id TEXT NOT NULL,label TEXT NOT NULL,token_hash TEXT NOT NULL,epoch INTEGER NOT NULL,expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY,client_id TEXT NOT NULL,request_id TEXT NOT NULL,scope TEXT NOT NULL,digest TEXT NOT NULL,status TEXT NOT NULL,body TEXT NOT NULL,UNIQUE(client_id,request_id));`);
    this.db.prepare("INSERT OR IGNORE INTO meta VALUES ('schema','1')").run();
    if (this.db.prepare("SELECT value FROM meta WHERE key='schema'").get().value !== '1')
      throw new Error('Unsupported control directory schema');
    // A prior process cannot prove whether its last write reached the executor.
    for (const row of this.db.prepare("SELECT id,body FROM operations WHERE status='dispatching'").all()) {
      const op = {
        ...decode(row.body),
        status: 'unknown',
        detail: 'Gateway restarted; inspect original session before resending.',
      };
      this.db.prepare('UPDATE operations SET status=?,body=? WHERE id=?').run(op.status, encode(op), row.id);
    }
  }
  atomic(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  identity(key) {
    return this.atomic(() => {
      const row = this.db.prepare('SELECT value FROM meta WHERE key=?').get('identity:' + key);
      if (row) return row.value;
      const id = randomUUID();
      this.db.prepare('INSERT INTO meta VALUES (?,?)').run('identity:' + key, id);
      return id;
    });
  }
  beginExecutor(executor) {
    requireText(executor.id, 'executor_id');
    requireText(executor.hostId, 'host_id');
    this.atomic(() => {
      const old = this.db.prepare('SELECT * FROM executors WHERE id=?').get(executor.id);
      if (old && old.host_id !== executor.hostId) throw new ControlError('executor_host_changed');
      const epoch = (old?.epoch ?? 0) + 1;
      this.db
        .prepare(
          'INSERT INTO executors VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET epoch=excluded.epoch,body=excluded.body',
        )
        .run(executor.id, executor.hostId, epoch, encode({ ...executor, epoch, availability: 'offline' }));
      this.db
        .prepare('DELETE FROM leases WHERE session_id IN (SELECT id FROM sessions WHERE executor_id=?)')
        .run(executor.id);
    });
  }
  sync(snapshot) {
    const { host, executor, projects, sessions } = snapshot;
    requireText(host.id, 'host_id');
    requireText(executor.id, 'executor_id');
    this.atomic(() => {
      const storedExecutor = this.db.prepare('SELECT * FROM executors WHERE id=?').get(executor.id);
      if (!storedExecutor || storedExecutor.host_id !== host.id)
        throw new ControlError('executor_not_registered');
      const epoch = storedExecutor.epoch;
      const observedAt = new Date(this.now()).toISOString();
      this.db
        .prepare('INSERT INTO hosts VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
        .run(host.id, encode({ ...host, availability: executor.availability, observedAt }));
      this.db
        .prepare('UPDATE executors SET body=? WHERE id=?')
        .run(encode({ ...executor, hostId: host.id, epoch, observedAt }), executor.id);
      const projectIds = new Map();
      for (const project of projects) {
        requireText(project.localId, 'project_id');
        requireText(project.path, 'project_path');
        const key = pathKey(host, project.path);
        const bound = this.db
          .prepare(
            'SELECT p.* FROM projects p JOIN project_bindings b ON b.project_id=p.id WHERE b.executor_id=? AND b.local_id=?',
          )
          .get(executor.id, project.localId);
        const byPath = this.db
          .prepare('SELECT * FROM projects WHERE host_id=? AND path_key=?')
          .get(host.id, key);
        if (bound && byPath && bound.id !== byPath.id) throw new ControlError('project_path_conflict');
        const row = bound ?? byPath;
        const id = row?.id ?? randomUUID();
        const prior = row ? decode(row.body) : null;
        const body = {
          ...prior,
          id,
          hostId: host.id,
          executorId: !project.readOnly || !prior ? executor.id : prior.executorId,
          name: project.name,
          path: project.path,
          readOnly: Boolean(project.readOnly && (prior?.readOnly ?? true)),
          observedAt,
        };
        this.db
          .prepare(
            'INSERT INTO projects VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET path_key=excluded.path_key,body=excluded.body',
          )
          .run(id, host.id, key, encode(body));
        this.db
          .prepare(
            'INSERT INTO project_bindings VALUES (?,?,?) ON CONFLICT(executor_id,local_id) DO UPDATE SET project_id=excluded.project_id',
          )
          .run(executor.id, project.localId, id);
        projectIds.set(project.localId, id);
      }
      const seen = new Set();
      for (const session of sessions) {
        requireText(session.localId, 'session_id');
        if (!['claude', 'codex'].includes(session.provider)) continue;
        const projectId = projectIds.get(session.projectLocalId);
        if (!projectId) continue;
        const old = this.db
          .prepare('SELECT * FROM sessions WHERE executor_id=? AND local_id=?')
          .get(executor.id, session.localId);
        const id = old?.id ?? randomUUID();
        seen.add(id);
        const prior = old ? decode(old.body) : null;
        const body = {
          ...session,
          id,
          localSessionId: session.localId,
          hostId: host.id,
          projectId,
          executorId: executor.id,
          executorEpoch: epoch,
          availability: executor.availability === 'online' ? (session.availability ?? 'online') : 'offline',
          canControl: Boolean(session.canControl && executor.writable),
          conflict: prior?.conflict ?? null,
          updatedAt: session.updatedAt ?? observedAt,
          observedAt,
        };
        delete body.localId;
        delete body.projectLocalId;
        if (body.conflict) body.canControl = false;
        this.db
          .prepare(
            'INSERT INTO sessions VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id,body=excluded.body',
          )
          .run(id, executor.id, session.localId, projectId, encode(body));
        const native =
          session.provider === 'codex'
            ? session.nativeThreadId || session.nativeSessionId
            : session.nativeSessionId;
        if (native) {
          const key = (session.realm ?? 'real') + ':' + session.provider + ':' + native;
          const owner = this.db.prepare('SELECT session_id FROM native_claims WHERE key=?').get(key);
          if (!owner) this.db.prepare('INSERT INTO native_claims VALUES (?,?)').run(key, id);
          else if (owner.session_id !== id) {
            for (const conflictId of [id, owner.session_id]) {
              const row = this.db.prepare('SELECT body FROM sessions WHERE id=?').get(conflictId);
              if (row) {
                const value = {
                  ...decode(row.body),
                  conflict: 'native_session_owned_by_multiple_executors',
                  canControl: false,
                  state: 'needs-reconcile',
                };
                this.db.prepare('UPDATE sessions SET body=? WHERE id=?').run(encode(value), conflictId);
                this.db.prepare('DELETE FROM leases WHERE session_id=?').run(conflictId);
              }
            }
          }
        }
      }
      for (const row of this.db
        .prepare('SELECT id,body FROM sessions WHERE executor_id=?')
        .all(executor.id)) {
        if (!seen.has(row.id))
          this.db
            .prepare('UPDATE sessions SET body=? WHERE id=?')
            .run(
              encode({
                ...decode(row.body),
                availability: 'offline',
                canControl: false,
                state: 'needs-reconcile',
              }),
              row.id,
            );
      }
    });
    this.emit('change');
  }
  offline(executorId) {
    this.atomic(() => {
      const row = this.db.prepare('SELECT body FROM executors WHERE id=?').get(executorId);
      if (!row) return;
      this.db
        .prepare('UPDATE executors SET body=? WHERE id=?')
        .run(encode({ ...decode(row.body), availability: 'offline' }), executorId);
      for (const session of this.db
        .prepare('SELECT id,body FROM sessions WHERE executor_id=?')
        .all(executorId)) {
        this.db
          .prepare('UPDATE sessions SET body=? WHERE id=?')
          .run(encode({ ...decode(session.body), availability: 'offline', canControl: false }), session.id);
      }
      // Native ownership is deliberately retained on disconnect.
      this.db
        .prepare('DELETE FROM leases WHERE session_id IN (SELECT id FROM sessions WHERE executor_id=?)')
        .run(executorId);
    });
    this.emit('change');
  }
  localSession(executorId, localId) {
    return this.db
      .prepare('SELECT id FROM sessions WHERE executor_id=? AND local_id=?')
      .get(executorId, localId)?.id;
  }
  projectBinding(id, executorId) {
    return this.db
      .prepare('SELECT local_id FROM project_bindings WHERE project_id=? AND executor_id=?')
      .get(id, executorId)?.local_id;
  }
  session(id) {
    const row = this.db.prepare('SELECT body FROM sessions WHERE id=?').get(id);
    if (!row) throw new ControlError('session_not_found', 404);
    const session = decode(row.body);
    const lease = this.db
      .prepare('SELECT * FROM leases WHERE session_id=? AND expires_at>?')
      .get(id, this.now());
    const external = session.controller;
    session.controller = lease
      ? { clientId: lease.client_id, label: lease.label, expiresAt: lease.expires_at }
      : external?.expiresAt > this.now()
        ? { ...external, label: external.label ?? '原执行器的控制端', external: true }
        : null;
    return session;
  }
  snapshot() {
    const rows = (name) =>
      this.db
        .prepare('SELECT body FROM ' + name)
        .all()
        .map((row) => decode(row.body));
    const executors = rows('executors');
    return {
      hosts: rows('hosts').map((h) => ({
        ...h,
        availability: executors.some((e) => e.hostId === h.id && e.availability === 'online')
          ? 'online'
          : 'offline',
      })),
      executors,
      projects: rows('projects'),
      sessions: this.db
        .prepare('SELECT id FROM sessions')
        .all()
        .map((row) => this.session(row.id)),
    };
  }
  mutableSession(id, epoch) {
    const session = this.session(id);
    if (session.executorEpoch !== epoch) throw new ControlError('stale_executor_epoch');
    if (session.conflict) throw new ControlError('native_session_conflict');
    if (!session.canControl || session.availability !== 'online' || session.archived)
      throw new ControlError('session_not_controllable');
    return session;
  }
  acquire(id, client, epoch) {
    const lease = this.atomic(() => {
      this.mutableSession(id, epoch);
      const current = this.db
        .prepare('SELECT * FROM leases WHERE session_id=? AND expires_at>?')
        .get(id, this.now());
      if (current && current.client_id !== client.clientId)
        throw new ControlError('controlled_by_another_client');
      const token = randomBytes(32).toString('base64url');
      const expiresAt = this.now() + this.leaseMs;
      this.db
        .prepare(
          'INSERT INTO leases VALUES (?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET client_id=excluded.client_id,label=excluded.label,token_hash=excluded.token_hash,epoch=excluded.epoch,expires_at=excluded.expires_at',
        )
        .run(id, client.clientId, (client.label ?? '浏览器').slice(0, 80), hash(token), epoch, expiresAt);
      return { token, epoch, expiresAt, clientId: client.clientId };
    });
    this.emit('change');
    return lease;
  }
  validateLease(id, client, token, epoch) {
    const session = this.mutableSession(id, epoch);
    const lease = this.db.prepare('SELECT * FROM leases WHERE session_id=?').get(id);
    if (
      typeof token !== 'string' ||
      !lease ||
      lease.client_id !== client.clientId ||
      lease.token_hash !== hash(token) ||
      lease.epoch !== epoch ||
      lease.expires_at <= this.now()
    )
      throw new ControlError('input_control_required');
    return session;
  }
  renew(id, client, token, epoch) {
    const expiresAt = this.atomic(() => {
      this.validateLease(id, client, token, epoch);
      const time = this.now() + this.leaseMs;
      this.db.prepare('UPDATE leases SET expires_at=? WHERE session_id=?').run(time, id);
      return time;
    });
    this.emit('change');
    return { expiresAt };
  }
  release(id, client, token, epoch) {
    this.atomic(() => {
      this.validateLease(id, client, token, epoch);
      this.db.prepare('DELETE FROM leases WHERE session_id=?').run(id);
    });
    this.emit('change');
  }
  beginOperation(scope, client, requestId, payload, validate = () => {}) {
    requireText(requestId, 'request_id');
    if (requestId.length > 128) throw new ControlError('invalid_request_id', 400);
    return this.atomic(() => {
      const digest = hash(encode(payload));
      const old = this.db
        .prepare('SELECT * FROM operations WHERE client_id=? AND request_id=?')
        .get(client.clientId, requestId);
      if (old) {
        if (old.scope !== scope || old.digest !== digest)
          throw new ControlError('request_id_reused_with_different_input');
        return { duplicate: true, operation: decode(old.body) };
      }
      validate();
      const op = {
        id: randomUUID(),
        requestId,
        scope,
        status: 'dispatching',
        createdAt: new Date(this.now()).toISOString(),
      };
      this.db
        .prepare('INSERT INTO operations VALUES (?,?,?,?,?,?,?)')
        .run(op.id, client.clientId, requestId, scope, digest, op.status, encode(op));
      return { duplicate: false, operation: op };
    });
  }
  finishOperation(id, status, result = {}) {
    if (!['submitted', 'unknown', 'failed'].includes(status)) throw new Error('Invalid operation result');
    const row = this.db.prepare('SELECT body FROM operations WHERE id=?').get(id);
    if (!row) throw new ControlError('operation_not_found', 404);
    const op = { ...decode(row.body), ...result, status, updatedAt: new Date(this.now()).toISOString() };
    this.db.prepare('UPDATE operations SET status=?,body=? WHERE id=?').run(status, encode(op), id);
    return op;
  }
  patchSession(id, patch) {
    const row = this.db.prepare('SELECT body FROM sessions WHERE id=?').get(id);
    if (!row) return;
    const permitted = {};
    for (const key of ['state', 'rawStatus']) if (typeof patch[key] === 'string') permitted[key] = patch[key];
    this.db
      .prepare('UPDATE sessions SET body=? WHERE id=?')
      .run(encode({ ...decode(row.body), ...permitted }), id);
    this.emit('change');
  }
  close() {
    this.db.close();
  }
}
