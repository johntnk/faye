import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { packageFiles } from '../../portable/build.mjs';
import { runSourceEntry } from '../../portable/source.mjs';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'source-entry-目标 用户 '));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'faye' }));
  for (const [source] of packageFiles) {
    const file = join(root, source);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `Synthetic public source: ${source}\n`);
  }
  const calls = [];
  const pointer = join(root, 'artifacts', 'runtime', 'windows-workbench', 'current.json');
  function build(directory) {
    mkdirSync(directory, { recursive: true });
    const files = packageFiles.map(([source, target]) => {
      const file = join(directory, target);
      mkdirSync(dirname(file), { recursive: true });
      copyFileSync(join(root, source), file);
      return { path: target, sha256: createHash('sha256').update(readFileSync(file)).digest('hex') };
    });
    writeFileSync(join(directory, 'PACKAGE-MANIFEST.json'), JSON.stringify({ format: 1, files }));
  }
  const run = (directory, mode) => {
    calls.push({ directory, mode });
    return 0;
  };
  return { root, pointer, calls, hooks: { root, build, run } };
}

test('a source checkout requires Setup before Start and rejects pointer path traversal', async () => {
  const f = fixture();
  await assert.rejects(runSourceEntry('Start', f.hooks), /Setup.cmd once/);
  assert.equal(f.calls.length, 0);
  mkdirSync(dirname(f.pointer), { recursive: true });
  writeFileSync(f.pointer, JSON.stringify({ format: 1, directory: '../../outside' }));
  await assert.rejects(runSourceEntry('Start', f.hooks), /pointer is invalid/);
  assert.equal(f.calls.length, 0);
});

test('Setup publishes only an installed build and Start reuses it with Unicode and spaces in its path', async () => {
  const f = fixture();
  const first = await runSourceEntry('Setup', f.hooks);
  const pointer = JSON.parse(readFileSync(f.pointer, 'utf8'));
  assert.equal(first.directory, join(dirname(f.pointer), pointer.directory));
  assert.ok(first.directory.includes('目标 用户 '));
  assert.deepEqual(f.calls, [{ directory: first.directory, mode: 'Setup' }]);
  const before = readFileSync(f.pointer, 'utf8');
  const started = await runSourceEntry('Start', f.hooks);
  assert.equal(started.directory, first.directory);
  assert.equal(f.calls.at(-1).mode, 'Start');
  assert.equal(readFileSync(f.pointer, 'utf8'), before);
});

test('a failed upgrade preserves the previous pointer and leaves its files untouched', async () => {
  const f = fixture();
  const installed = await runSourceEntry('Setup', f.hooks);
  const before = readFileSync(f.pointer, 'utf8');
  const priorFile = join(installed.directory, 'personal', 'portable', 'windows.ps1');
  const priorBytes = readFileSync(priorFile);
  await assert.rejects(
    runSourceEntry('Setup', { ...f.hooks, run: () => 1 }),
    /previously installed runtime remains selected/,
  );
  assert.equal(readFileSync(f.pointer, 'utf8'), before);
  assert.deepEqual(readFileSync(priorFile), priorBytes);
  await runSourceEntry('Start', f.hooks);
  assert.equal(f.calls.at(-1).directory, installed.directory);
});

test('pull changes and modified packaged files are rejected before starting a process', async () => {
  for (const mutateSource of [true, false]) {
    const f = fixture();
    const installed = await runSourceEntry('Setup', f.hooks);
    const file = mutateSource
      ? join(f.root, 'personal/control/public/app.js')
      : join(installed.directory, 'personal/control/public/app.js');
    writeFileSync(file, 'Changed after Setup');
    const calls = f.calls.length;
    await assert.rejects(runSourceEntry('Start', f.hooks), /Run Setup.cmd again/);
    assert.equal(f.calls.length, calls);
  }
});

test('source changes during installation do not publish an inconsistent runtime', async () => {
  const f = fixture();
  await assert.rejects(
    runSourceEntry('Setup', {
      ...f.hooks,
      run() {
        writeFileSync(join(f.root, 'personal/control/public/app.js'), 'Concurrent pull');
        return 0;
      },
    }),
    /Run Setup.cmd again/,
  );
  assert.equal(existsSync(f.pointer), false);
});

test('successful upgrade chooses a new build and preserves the old one; Start failures propagate', async () => {
  const f = fixture();
  const first = await runSourceEntry('Setup', f.hooks);
  writeFileSync(join(f.root, 'personal/control/public/app.js'), 'Updated source');
  const second = await runSourceEntry('Setup', f.hooks);
  assert.notEqual(first.directory, second.directory);
  assert.ok(existsSync(join(first.directory, 'PACKAGE-MANIFEST.json')));
  await assert.rejects(runSourceEntry('Start', { ...f.hooks, run: () => 1 }), /stopped with an error/);
  await runSourceEntry('Start', f.hooks);
  assert.equal(f.calls.at(-1).directory, second.directory);
});
