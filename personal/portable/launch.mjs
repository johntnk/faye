import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { SessionDirectory } from '../control/registry.mjs';
import { createOwnerGate } from '../control/access.mjs';
import { startControlServer } from '../control/server.mjs';
import { NativeDiscoveryAdapter } from '../control/discovery.mjs';
import { configPath, validateConfig } from './configure.mjs';
import { acquireInstance, assertPortAvailable, assertRegistryFiles } from './instance.mjs';

export async function startDiscoveryWorkbench(input, { env = process.env, startTurn } = {}) {
  const config = validateConfig(input, env);
  const release = acquireInstance(config.dataDirectory);
  let directory, adapter, proxy;
  try {
    if (config.codexProxy?.enabled) {
      const { startEgressProxy } = await import('../control/egress-proxy.mjs');
      proxy = await startEgressProxy({ port: config.codexProxy.port ?? 0, dnsServers: config.codexProxy.dnsServers ?? [] });
      config.codexProxy = { ...config.codexProxy, url: proxy.url };
    }
    await assertPortAvailable(config.port);
    assertRegistryFiles(config.dataDirectory);
    directory = new SessionDirectory(join(config.dataDirectory, 'directory.sqlite3'));
    const host = { id: directory.identity('local-computer'), name: config.machineName, platform: 'win32' };
    const Adapter = config.execution?.enabled
      ? (await import('../control/native-control.mjs')).NativeControlAdapter
      : NativeDiscoveryAdapter;
    adapter = new Adapter(
      {
        id: directory.identity('native-discovery-executor'),
        host,
        ...config.discovery,
        database: directory.db,
        runtimeConfig: config,
      },
      { startTurn, env },
    );
    await adapter.startWatching?.();
    const gateway = await startControlServer({
      directory,
      gate: createOwnerGate({
        localOrigin: `http://127.0.0.1:${config.port}`,
        publicOrigin: config.publicOrigin,
        access: config.access,
      }),
      adapters: [adapter],
      port: config.port,
    });
    // Close the scan/watch startup window without a periodic polling loop.
    await gateway.refresh();
    return {
      ...gateway,
      directory,
      async close() {
        try {
          await gateway.close();
          directory.close();
        } finally {
          await proxy?.close();
          release();
        }
      },
    };
  } catch (error) {
    await adapter?.close?.();
    directory?.close();
    await proxy?.close();
    release();
    throw error;
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.platform !== 'win32') throw Error('This launcher is for Windows');
  const file = configPath();
  const app = await startDiscoveryWorkbench(JSON.parse(readFileSync(file, 'utf8')));
  const snapshot = app.directory.snapshot();
  console.log(
    JSON.stringify(
      {
        url: app.origin,
        mode: JSON.parse(readFileSync(file, 'utf8')).execution?.enabled
          ? 'native-control'
          : 'native-discovery',
        projects: snapshot.projects.length,
        sessions: snapshot.sessions.length,
        configuration: file,
        message: 'Open a session to view history or attach supported native control. Press Ctrl+C to stop.',
      },
      null,
      2,
    ),
  );
  if (process.argv.includes('--open')) {
    const browser = spawn('explorer.exe', [app.origin], { windowsHide: true, stdio: 'ignore' });
    browser.on('error', () => console.log('Open the URL above in your browser.'));
    browser.unref();
  }
  let closing = false;
  for (const signal of ['SIGINT', 'SIGTERM'])
    process.on(signal, async () => {
      if (closing) return;
      closing = true;
      await app.close();
    });
}
