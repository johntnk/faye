import { createServer } from 'node:http';
import { existsSync, readFileSync, watch } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { ControlError } from './registry.mjs';
import { PushService } from './push.mjs';

const publicRoot = fileURLToPath(new URL('./public/', import.meta.url));
const json = (res, status, value) => {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(value));
};
async function body(req, limit = 150000) {
  let size = 0;
  const parts = [];
  for await (const part of req) {
    size += part.length;
    if (size > limit) throw new ControlError('request_too_large', 413);
    parts.push(part);
  }
  try {
    const value = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error();
    return value;
  } catch {
    throw new ControlError('invalid_json', 400);
  }
}
const text = (value, name, max = 4096) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new ControlError('invalid_' + name, 400);
  return value.trim();
};
const pageNumber = (value, fallback, max) => {
  if (value === null) return fallback;
  if (!/^\d+$/.test(value)) throw new ControlError('invalid_page', 400);
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n > max) throw new ControlError('invalid_page', 400);
  return n;
};

export async function startControlServer({
  directory,
  gate,
  adapters,
  host = '127.0.0.1',
  port = 0,
  watchPaths = [],
  staticDirectory = publicRoot,
  push = directory.db ? new PushService(directory.db) : null,
}) {
  if (host !== '127.0.0.1') throw Error('Control gateway must bind loopback');
  const byId = new Map(adapters.map((adapter) => [adapter.id, adapter]));
  // Phone notifications for runs that finish or wait for approval.
  const notifiedApprovals = new Set();
  const latestReply = async (adapter, localId) => {
    try {
      const page = await adapter.history(localId, { offset: 0, limit: 20 });
      const reply = [...(page?.messages ?? [])].reverse().find((message) => message.role === 'assistant');
      return String(reply?.text ?? '')
        .replace(/```[\s\S]*?```/g, ' [代码] ')
        .replace(/[*_`#>]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 140);
    } catch {
      return '';
    }
  };
  const notifyPhone = async (adapter, id, value) => {
    if (!push || !push.count()) return;
    let session;
    try {
      session = directory.session(id);
    } catch {
      return;
    }
    const title = session.title || 'Faye';
    const url = '/?session=' + encodeURIComponent(id);
    if (value.kind === 'approval') {
      const key = id + ':' + (value.data?.requestId ?? '');
      if (notifiedApprovals.has(key)) return;
      notifiedApprovals.add(key);
      if (notifiedApprovals.size > 500) notifiedApprovals.delete(notifiedApprovals.values().next().value);
      const tool = value.data?.toolName || value.data?.tool || '操作';
      await push.notify({ title, body: `等你审批：${tool}`, url, tag: id + ':approval' });
      return;
    }
    const data = value.data ?? {};
    if (data.aborted) return; // The owner stopped it; no need to tell them.
    let body;
    if (data.unknown) body = '本轮结果需要核对，点开查看';
    else if (data.success === false || (typeof data.exitCode === 'number' && data.exitCode !== 0))
      body = '执行失败，点开查看';
    else body = (await latestReply(adapter, value.localId)) || '本轮完成';
    await push.notify({ title: (body.startsWith('执行失败') ? '⚠ ' : '✓ ') + title, body, url, tag: id + ':done' });
  };
  if (byId.size !== adapters.length) throw Error('Duplicate executor IDs');
  const streams = new Set(),
    pending = new Map(),
    timers = new Map(),
    watchers = [];
  let closed = false;
  const emit = (name, data) => {
    const encoded = `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const stream of streams) {
      if (stream.res.writableLength > 1000000) {
        stream.res.destroy();
        continue;
      }
      stream.res.write(encoded);
    }
  };
  const snapshot = () => directory.snapshot();
  const refresh = async (adapter) => {
    if (closed) return;
    if (pending.has(adapter.id)) {
      pending.get(adapter.id).again = true;
      return pending.get(adapter.id).promise;
    }
    const work = { again: false };
    work.promise = (async () => {
      do {
        work.again = false;
        try {
          const next = await adapter.snapshot();
          if (!closed) directory.sync(next);
        } catch {
          if (!closed) directory.offline(adapter.id);
        }
      } while (work.again && !closed);
    })().finally(() => pending.delete(adapter.id));
    pending.set(adapter.id, work);
    return work.promise;
  };
  const schedule = (adapter) => {
    clearTimeout(timers.get(adapter.id));
    timers.set(
      adapter.id,
      setTimeout(() => {
        timers.delete(adapter.id);
        void refresh(adapter);
      }, 100),
    );
  };
  const onDirectoryChange = () => emit('snapshot', snapshot());
  directory.on('change', onDirectoryChange);
  const adapterListeners = [];
  for (const adapter of adapters) {
    directory.beginExecutor({
      id: adapter.id,
      hostId: adapter.host.id,
      name: adapter.name ?? adapter.id,
      type: adapter.type ?? 'cloudcli',
      writable: adapter.writable !== false,
    });
    const change = () => schedule(adapter);
    const event = (value) => {
      const id = directory.localSession(adapter.id, value.localId);
      if (!id) {
        schedule(adapter);
        return;
      }
      if (value.kind === 'state' && value.data?.state)
        directory.patchSession(id, {
          state: value.data.state,
          rawStatus: value.data.rawStatus ?? value.data.state,
        });
      emit('session_event', { sessionId: id, kind: value.kind, data: value.data });
      if (value.kind === 'completed' || value.kind === 'approval')
        void notifyPhone(adapter, id, value).catch(() => {});
      if (['completed', 'history_changed'].includes(value.kind)) schedule(adapter);
    };
    adapter.on('change', change);
    adapter.on('session_event', event);
    adapterListeners.push({ adapter, change, event });
    await refresh(adapter);
  }
  for (const item of watchPaths) {
    const adapter = byId.get(item.executorId);
    if (!adapter) continue;
    try {
      watchers.push(
        watch(item.path, { persistent: false }, (_kind, name) => {
          if (!name || !item.filenames || item.filenames.includes(String(name))) {
            adapter.notifyChanged?.();
            schedule(adapter);
          }
        }),
      );
    } catch {
      /* Availability remains observable through explicit refresh and executor events. */
    }
  }
  const runOperation = async (scope, client, requestId, payload, validate, dispatch) => {
    const started = directory.beginOperation(scope, client, requestId, payload, validate);
    if (started.duplicate) return started.operation;
    try {
      const result = await dispatch();
      return directory.finishOperation(
        started.operation.id,
        result?.status === 'unknown' ? 'unknown' : 'submitted',
        result ?? {},
      );
    } catch (error) {
      return directory.finishOperation(
        started.operation.id,
        error.safeBeforeDispatch ? 'failed' : 'unknown',
        {
          detail: error.safeBeforeDispatch
            ? 'Request was rejected before dispatch.'
            : 'Delivery is uncertain. Refresh the original session; do not automatically resend.',
        },
      );
    }
  };
  const server = createServer(async (req, res) => {
    try {
      const client = await gate.authenticate(req, res);
      const principal = {
        clientId: client.clientId,
        label: /android|iphone|mobile/i.test(req.headers['user-agent'] ?? '') ? '手机浏览器' : '电脑浏览器',
      };
      const url = new URL(req.url, 'http://control.invalid');
      const path = url.pathname;
      if (!['GET', 'POST'].includes(req.method)) throw new ControlError('method_not_allowed', 405);
      if (req.method === 'POST') gate.requireWrite(req, client);
      const previousLink = path.match(/^\/session\/([^/]+)\/?$/);
      if (req.method === 'GET' && previousLink) {
        const localId = decodeURIComponent(previousLink[1]);
        const directoryView = snapshot();
        const target = directoryView.sessions.find(
          (session) =>
            session.localSessionId === localId &&
            directoryView.executors.some(
              (executor) => executor.id === session.executorId && executor.type === 'cloudcli',
            ),
        );
        if (!target) throw new ControlError('session_not_found', 404);
        res.writeHead(302, {
          Location: '/?session=' + encodeURIComponent(target.id),
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }
      if (req.method === 'GET' && path === '/health')
        return json(res, 200, { status: 'ok', mode: 'single-owner-control' });
      if (req.method === 'GET' && path === '/api/control/bootstrap')
        return json(res, 200, {
          client: { id: client.clientId, label: principal.label },
          csrf: client.csrf,
          snapshot: snapshot(),
        });
      if (req.method === 'GET' && path === '/api/control/snapshot') return json(res, 200, snapshot());
      if (path.startsWith('/api/control/push')) {
        if (!push) throw new ControlError('push_unavailable', 503);
        if (req.method === 'GET' && path === '/api/control/push')
          return json(res, 200, { publicKey: push.publicKey, subscriptions: push.count() });
        if (req.method !== 'POST') throw new ControlError('method_not_allowed', 405);
        const data = await body(req);
        if (path === '/api/control/push/subscribe') {
          const origin = String(req.headers.origin ?? '');
          const subject = /^https:\/\/[^/\s]+$/.test(origin) ? origin : 'mailto:faye@localhost.invalid';
          push.subscribe(data.subscription, subject);
          return json(res, 200, { subscribed: true });
        }
        if (path === '/api/control/push/unsubscribe') {
          push.unsubscribe(data.endpoint);
          return json(res, 200, { subscribed: false });
        }
        if (path === '/api/control/push/test') {
          const result = await push.notify({ title: 'Faye', body: '通知已开启。本轮完成或需要审批时会提醒你。', tag: 'test' });
          return json(res, 200, result);
        }
        throw new ControlError('not_found', 404);
      }
      if (req.method === 'GET' && path === '/api/control/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        const stream = { res };
        streams.add(stream);
        res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot())}\n\n`);
        const timer = setTimeout(
          () => res.end(),
          Math.max(1, Math.min(2147483647, client.expiresAt - Date.now())),
        );
        const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 15000);
        res.on('close', () => {
          clearTimeout(timer);
          clearInterval(heartbeat);
          streams.delete(stream);
        });
        return;
      }
      if (req.method === 'POST' && path === '/api/control/refresh') {
        await Promise.all(adapters.map(refresh));
        return json(res, 200, { snapshot: snapshot() });
      }
      if (req.method === 'POST' && path === '/api/control/projects') {
        const data = await body(req),
          adapter = byId.get(data.executorId);
        const executor = snapshot().executors.find((e) => e.id === data.executorId);
        if (!adapter || !executor?.writable || executor.availability !== 'online')
          throw new ControlError('executor_not_writable');
        const name = text(data.name, 'project_name', 80),
          directoryName = text(data.directoryName, 'directory_name', 80);
        if (
          !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(directoryName) ||
          /[. ]$/.test(directoryName) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(directoryName)
        )
          throw new ControlError('invalid_directory_name', 400);
        const operation = await runOperation(
          'project:' + adapter.id,
          principal,
          data.requestId,
          { name, directoryName },
          () => {},
          async () => {
            const created = await adapter.createProject({ name, directoryName });
            await refresh(adapter);
            const project = snapshot().projects.find(
              (p) => directory.projectBinding(p.id, adapter.id) === created.localId,
            );
            return { projectId: project?.id ?? null };
          },
        );
        return json(res, 200, { operation, projectId: operation.projectId ?? null, snapshot: snapshot() });
      }
      if (req.method === 'POST' && path === '/api/control/sessions') {
        const data = await body(req),
          project = snapshot().projects.find((p) => p.id === data.projectId);
        if (!project || project.readOnly) throw new ControlError('project_not_writable');
        const adapter = byId.get(project.executorId),
          executor = snapshot().executors.find((e) => e.id === project.executorId);
        if (!adapter || !executor?.writable || executor.availability !== 'online')
          throw new ControlError('executor_not_writable');
        if (!['claude', 'codex'].includes(data.provider)) throw new ControlError('invalid_provider', 400);
        const title = data.title ? text(data.title, 'title', 120) : '';
        const operation = await runOperation(
          'create-session:' + project.id,
          principal,
          data.requestId,
          { provider: data.provider, title },
          () => {},
          async () => {
            const created = await adapter.createSession({
              projectLocalId: directory.projectBinding(project.id, adapter.id),
              provider: data.provider,
              title,
            });
            await refresh(adapter);
            return { sessionId: directory.localSession(adapter.id, created.localId) ?? null };
          },
        );
        return json(res, 200, { operation, sessionId: operation.sessionId ?? null, snapshot: snapshot() });
      }
      const matched = path.match(
        /^\/api\/control\/sessions\/([^/]+)\/(history|claim|control\/(?:acquire|renew|release)|actions)$/,
      );
      if (matched) {
        const id = decodeURIComponent(matched[1]),
          action = matched[2],
          session = directory.session(id),
          adapter = byId.get(session.executorId);
        if (!adapter) throw new ControlError('executor_unavailable', 503);
        if (req.method === 'GET' && action === 'history')
          return json(
            res,
            200,
            await adapter.history(session.localSessionId, {
              offset: pageNumber(url.searchParams.get('offset'), 0, 10000000),
              limit: Math.max(1, pageNumber(url.searchParams.get('limit'), 100, 100)),
            }),
          );
        if (req.method !== 'POST') throw new ControlError('method_not_allowed', 405);
        const data = await body(req, action === 'actions' ? 12000000 : 150000);
        if (!Number.isInteger(data.expectedEpoch)) throw new ControlError('invalid_executor_epoch', 400);
        if (action === 'claim') {
          if (typeof adapter.claim !== 'function') throw new ControlError('native_attachment_unavailable');
          if (
            Object.keys(data).some((key) => !['requestId', 'expectedEpoch', 'externalReleased'].includes(key))
          )
            throw new ControlError('invalid_attachment_fields', 400);
          if (data.externalReleased !== true)
            throw new ControlError('external_release_confirmation_required', 400);
          const assertCurrent = () => {
            const current = directory.session(id);
            if (current.executorEpoch !== data.expectedEpoch) throw new ControlError('stale_executor_epoch');
            if (current.conflict) throw new ControlError('native_session_conflict');
            if (current.controller && current.controller.clientId !== principal.clientId)
              throw new ControlError('controlled_by_another_client');
          };
          const operation = await runOperation(
            'claim:' + id,
            principal,
            data.requestId,
            { expectedEpoch: data.expectedEpoch, externalReleased: true },
            assertCurrent,
            () => adapter.claim(session.localSessionId, { externalReleased: true }, { assertCurrent }),
          );
          await refresh(adapter);
          return json(res, 200, { operation, snapshot: snapshot() });
        }
        if (action === 'control/acquire')
          return json(res, 200, {
            lease: directory.acquire(id, principal, data.expectedEpoch),
            snapshot: snapshot(),
          });
        if (action === 'control/renew')
          return json(res, 200, {
            lease: directory.renew(id, principal, data.leaseToken, data.expectedEpoch),
            snapshot: snapshot(),
          });
        if (action === 'control/release') {
          directory.release(id, principal, data.leaseToken, data.expectedEpoch);
          return json(res, 200, { snapshot: snapshot() });
        }
        if (action === 'actions') {
          const command = { type: data.type };
          if (data.type === 'send') {
            command.content = text(data.content, 'content', 100000);
            const allowed =
              session.supportedPermissionModes ??
              (session.provider === 'codex' ? ['acceptEdits'] : ['default', 'plan', 'acceptEdits']);
            if (!allowed.includes(data.permissionMode))
              throw new ControlError('explicit_permission_mode_required', 400);
            command.permissionMode = data.permissionMode;
            if (data.images !== undefined) {
              // Phone photos: at most 4, common image types, ~2 MB each after base64.
              if (session.capabilities?.images !== true) throw new ControlError('images_not_supported', 400);
              if (!Array.isArray(data.images) || data.images.length > 4)
                throw new ControlError('invalid_images', 400);
              const types = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
              const images = data.images.map((image) => {
                if (
                  !types.includes(image?.mediaType) ||
                  typeof image.data !== 'string' ||
                  image.data.length < 16 ||
                  image.data.length > 2800000 ||
                  !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)
                )
                  throw new ControlError('invalid_images', 400);
                return { mediaType: image.mediaType, data: image.data };
              });
              if (images.length) command.images = images;
            }
          } else if (data.type === 'approval') {
            if (
              (session.provider !== 'claude' && session.capabilities?.approvals !== true) ||
              typeof data.allow !== 'boolean'
            )
              throw new ControlError('invalid_approval', 400);
            command.approvalId = text(data.approvalId, 'approval_id', 300);
            command.allow = data.allow;
          } else if (data.type === 'steer') {
            // A message added to the turn that is already running (text only).
            if (session.capabilities?.steer !== true) throw new ControlError('steer_not_supported', 400);
            command.content = text(data.content, 'content', 100000);
          } else if (data.type !== 'interrupt') throw new ControlError('invalid_action', 400);
          const assertControl = () => {
            try {
              directory.validateLease(id, principal, data.leaseToken, data.expectedEpoch);
            } catch (error) {
              error.safeBeforeDispatch = true;
              throw error;
            }
          };
          const operation = await runOperation(
            id,
            principal,
            data.requestId,
            { ...command, expectedEpoch: data.expectedEpoch },
            assertControl,
            () => adapter.dispatch(session.localSessionId, command, { assertControl }),
          );
          return json(res, 200, { operation });
        }
      }
      const staticFiles = {
        '/': ['index.html', 'text/html; charset=utf-8'],
        '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
        '/style.css': ['style.css', 'text/css; charset=utf-8'],
        '/faye.css': ['faye.css', 'text/css; charset=utf-8'],
        '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
        '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
        '/assets/faye-mark.svg': ['assets/faye-mark.svg', 'image/svg+xml'],
        '/assets/backdrop.jpg': ['assets/backdrop.jpg', 'image/jpeg'],
        '/assets/faye-icon-180.png': ['assets/faye-icon-180.png', 'image/png'],
        '/assets/faye-icon-192.png': ['assets/faye-icon-192.png', 'image/png'],
        '/assets/faye-icon-512.png': ['assets/faye-icon-512.png', 'image/png'],
        '/assets/bodoni-moda-italic.woff2': ['assets/bodoni-moda-italic.woff2', 'font/woff2'],
        '/assets/space-mono.woff2': ['assets/space-mono.woff2', 'font/woff2'],
        '/assets/space-mono-bold.woff2': ['assets/space-mono-bold.woff2', 'font/woff2'],
      };
      if (req.method === 'GET' && staticFiles[path]) {
        const [file, type] = staticFiles[path];
        // backdrop.jpg is optional (bring your own image); a missing file is a plain 404.
        if (!existsSync(join(staticDirectory, file))) throw new ControlError('not_found', 404);
        const data = readFileSync(join(staticDirectory, file));
        res.writeHead(200, {
          'Content-Type': type,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'same-origin',
          ...(path === '/sw.js' ? { 'Service-Worker-Allowed': '/' } : {}),
          'Content-Security-Policy':
            "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        });
        res.end(data);
        return;
      }
      // Never forward arbitrary upstream endpoints: all model mutations must pass the lease gate above.
      throw new ControlError('not_found', 404);
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      json(res, Number.isInteger(error.status) ? error.status : 500, {
        error: error.code ?? 'control_request_failed',
      });
    }
  });
  server.on('upgrade', (_req, socket) => {
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
  });
  server.headersTimeout = 15000;
  server.requestTimeout = 30000;
  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(port, host, done);
  });
  return {
    server,
    origin: `http://${host}:${server.address().port}`,
    refresh: () => Promise.all(adapters.map(refresh)),
    async close() {
      closed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      for (const watcher of watchers) watcher.close();
      directory.off('change', onDirectoryChange);
      for (const s of streams) s.res.end();
      for (const { adapter, change, event } of adapterListeners) {
        adapter.off('change', change);
        adapter.off('session_event', event);
        await adapter.close?.();
      }
      await new Promise((done) => server.close(done));
    },
  };
}
