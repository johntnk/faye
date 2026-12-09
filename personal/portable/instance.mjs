import {
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  lstatSync,
  realpathSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';

/** Prevent a second process (even on another port) from mutating the same registry. */
export function acquireInstance(dataDirectory) {
  mkdirSync(dataDirectory, { recursive: true });
  const file = join(dataDirectory, 'running.lock');
  const value = JSON.stringify({ pid: process.pid, token: randomUUID() });
  for (let attempt = 0; attempt < 2; attempt++) {
    let descriptor;
    try {
      descriptor = openSync(file, 'wx', 0o600);
      writeFileSync(descriptor, value);
      closeSync(descriptor);
      return () => {
        try {
          if (readFileSync(file, 'utf8') === value) unlinkSync(file);
        } catch {}
      };
    } catch (error) {
      if (descriptor !== undefined) closeSync(descriptor);
      if (error.code !== 'EEXIST') throw error;
      const previous = readFileSync(file, 'utf8');
      let lock;
      try {
        lock = JSON.parse(previous);
      } catch {
        throw Error('Invalid running.lock; check that the old workbench has stopped before removing it.');
      }
      if (!Number.isSafeInteger(lock.pid) || lock.pid <= 0 || typeof lock.token !== 'string')
        throw Error('Invalid running.lock; check that the old workbench has stopped before removing it.');
      let active = true;
      try {
        process.kill(lock.pid, 0);
      } catch (probe) {
        if (probe.code === 'ESRCH') active = false;
        else throw probe;
      }
      if (active)
        throw Error('This discovery workbench is already running. Open its existing browser window.');
      if (readFileSync(file, 'utf8') === previous) unlinkSync(file);
    }
  }
  throw Error('Could not acquire the workbench instance lock');
}

export async function assertPortAvailable(port) {
  const probe = createServer();
  await new Promise((done, reject) => {
    probe.once('error', reject);
    probe.listen({ host: '127.0.0.1', port, exclusive: true }, done);
  });
  await new Promise((done) => probe.close(done));
}

export function assertRegistryFiles(dataDirectory) {
  const root = realpathSync(dataDirectory);
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const file = join(root, 'directory.sqlite3' + suffix);
    let info;
    try {
      info = lstatSync(file);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.nlink !== 1 ||
      realpathSync(file).toLowerCase() !== file.toLowerCase()
    )
      throw Error('Refusing linked or non-file workbench registry: ' + file);
  }
}
