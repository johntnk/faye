import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, openSync, closeSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireInstance, assertPortAvailable } from './instance.mjs';

export async function probeService(service) {
  try {
    const response = await fetch(service.healthUrl, {
      signal: AbortSignal.timeout(2000),
      headers: service.healthCookie ? { Cookie: service.healthCookie } : {},
    });
    // The owner gate allocates a browser session even for /health. Reuse it so
    // polling cannot exhaust the workbench's browser-session limit.
    const cookies = response.headers.getSetCookie();
    if (cookies.length) service.healthCookie = cookies.map((c) => c.split(';')[0]).join('; ');
    if (service.healthMode) return response.ok && (await response.json()).mode === service.healthMode;
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

export async function ensureService(service, hooks) {
  if (await hooks.healthy()) {
    service.failures = 0;
    service.nextStart = 0;
    return 'ready';
  }
  // A live connector reconnects itself. Never replace a live process or kill a
  // process that happens to occupy the port; either may own an active session.
  if (hooks.alive()) return 'recovering';
  if (!(await hooks.portAvailable())) return 'port-occupied';
  if (hooks.now() < (service.nextStart ?? 0)) return 'backoff';
  service.failures = (service.failures ?? 0) + 1;
  service.nextStart = hooks.now() + Math.min(60_000, 5_000 * 2 ** Math.min(service.failures - 1, 4));
  await hooks.start();
  return 'starting';
}

export async function runKeepalive(config) {
  const stateDirectory = resolve(config.stateDirectory);
  const release = acquireInstance(stateDirectory);
  const states = {};
  const log = (event) => {
    console.log(JSON.stringify({ at: new Date().toISOString(), ...event }));
  };
  const services = config.services.map((s) => ({ ...s, failures: 0 }));
  let closing = false;
  let timer;
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/health') {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ mode: 'workbench-keepalive', services: states }));
  });
  try {
    await new Promise((done, reject) => {
      server.once('error', reject);
      server.listen(config.port, '127.0.0.1', done);
    });
  } catch (error) {
    release();
    throw error;
  }

  async function tick() {
    for (const service of services) {
      if (closing) break;
      try {
        const status = await ensureService(service, {
          now: Date.now,
          healthy: () => probeService(service),
          alive: () => {
            let pid = service.childPid;
            if (!pid && service.processFile) {
              try {
                pid = JSON.parse(readFileSync(service.processFile, 'utf8')).pid;
              } catch {}
            }
            if (!Number.isSafeInteger(pid) || pid <= 0) return false;
            try {
              process.kill(pid, 0);
              return true;
            } catch {
              return false;
            }
          },
          portAvailable: async () => {
            try {
              await assertPortAvailable(service.port);
              return true;
            } catch {
              return false;
            }
          },
          start: async () => {
            if (service.dependsOn && states[service.dependsOn]?.status !== 'ready') return;
            let args = service.args;
            let cwd = service.cwd;
            if (service.runtimePointer) {
              const pointer = JSON.parse(readFileSync(service.runtimePointer, 'utf8'));
              if (pointer.format !== 1 || !/^build-[0-9a-f-]{36}$/.test(pointer.directory))
                throw Error('Invalid selected runtime');
              cwd = join(dirname(service.runtimePointer), pointer.directory);
              args = [join(cwd, 'personal/portable/launch.mjs')];
            }
            const out = openSync(service.stdout, 'a');
            const err = openSync(service.stderr, 'a');
            const env = { ...process.env };
            for (const key of Object.keys(env)) if (/^TUNNEL_/i.test(key)) delete env[key];
            let child;
            try {
              child = spawn(service.executable, args, {
                cwd,
                env,
                detached: true,
                windowsHide: true,
                stdio: ['ignore', out, err],
              });
              await new Promise((done, reject) => {
                child.once('spawn', done);
                child.once('error', reject);
              });
            } finally {
              closeSync(out);
              closeSync(err);
            }
            service.childPid = child.pid;
            child.once('exit', (code) => {
              service.childPid = null;
              log({ service: service.name, event: 'exited', code });
            });
            child.unref();
            if (service.writeProcessFile)
              writeFileSync(
                service.processFile,
                JSON.stringify(
                  {
                    pid: child.pid,
                    startedAt: new Date().toISOString(),
                    executable: service.executable,
                  },
                  null,
                  2,
                ),
              );
            log({ service: service.name, event: 'started', pid: child.pid });
          },
        });
        if (states[service.name]?.status !== status) log({ service: service.name, status });
        states[service.name] = { status, checkedAt: new Date().toISOString() };
      } catch (error) {
        states[service.name] = { status: 'error', checkedAt: new Date().toISOString() };
        log({ service: service.name, error: error.message });
      }
    }
    if (!closing) timer = setTimeout(tick, 5000);
  }
  void tick();
  return async () => {
    closing = true;
    clearTimeout(timer);
    await new Promise((done) => server.close(done));
    release();
    // Workbench sessions and connector remain running when the supervisor stops.
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const close = await runKeepalive(JSON.parse(readFileSync(process.argv[2], 'utf8')));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, close);
}
