import { readFileSync, openSync, closeSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const configPath = resolve(process.argv[2]);
const config = JSON.parse(readFileSync(configPath, 'utf8'));
let running = false;
try {
  const response = await fetch(`http://127.0.0.1:${config.port}/health`, {
    signal: AbortSignal.timeout(1500),
  });
  running = response.ok && (await response.json()).mode === 'workbench-keepalive';
} catch {}
if (running) {
  console.log('Workbench keepalive is already running.');
} else {
  const log = openSync(join(config.stateDirectory, 'keepalive.log'), 'a');
  try {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL('./keepalive.mjs', import.meta.url)), configPath],
      { detached: true, windowsHide: true, stdio: ['ignore', log, log] },
    );
    await new Promise((done, reject) => {
      child.once('spawn', done);
      child.once('error', reject);
    });
    child.unref();
    console.log(JSON.stringify({ started: true, pid: child.pid }));
  } finally {
    closeSync(log);
  }
}
