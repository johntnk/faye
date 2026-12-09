import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWindowsPackage, packageFiles } from './build.mjs';

const sourceRoot = fileURLToPath(new URL('../../', import.meta.url));
const digest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

function checkPackage(root, directory) {
  const manifest = JSON.parse(readFileSync(join(directory, 'PACKAGE-MANIFEST.json'), 'utf8'));
  if (
    manifest.format !== 1 ||
    !Array.isArray(manifest.files) ||
    manifest.files.length !== packageFiles.length
  )
    throw Error('The local runtime is incomplete. Run Setup.cmd again.');
  for (const [source, target] of packageFiles) {
    const entries = manifest.files.filter((file) => file.path === target);
    if (
      entries.length !== 1 ||
      !/^[a-f0-9]{64}$/.test(entries[0].sha256) ||
      digest(join(root, source)) !== entries[0].sha256 ||
      digest(join(directory, target)) !== entries[0].sha256
    )
      throw Error('Source files or the local runtime changed. Run Setup.cmd again before Start.cmd.');
  }
}

function runWindows(directory, mode) {
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      join(directory, 'personal', 'portable', 'windows.ps1'),
      '-Mode',
      mode,
    ],
    { cwd: directory, stdio: 'inherit', shell: false, windowsHide: true },
  );
  if (result.error) throw Error('Could not run Windows PowerShell. Check that powershell.exe is available.');
  return result.status ?? 1;
}

/** Source-checkout entry only; tests inject a synthetic builder/installer. */
export async function runSourceEntry(mode, hooks = {}) {
  if (!['Setup', 'Start'].includes(mode)) throw Error('Use Setup or Start.');
  const root = hooks.root ?? sourceRoot;
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  if (manifest.name !== 'faye') throw Error('Run this entry from a Faye source checkout.');
  const runtimeRoot = join(root, 'artifacts', 'runtime', 'windows-workbench');
  const pointer = join(runtimeRoot, 'current.json');
  const run = hooks.run ?? runWindows;
  if (mode === 'Start') {
    if (!existsSync(pointer)) throw Error('Run Setup.cmd once before Start.cmd.');
    const current = JSON.parse(readFileSync(pointer, 'utf8'));
    if (
      current.format !== 1 ||
      typeof current.directory !== 'string' ||
      !/^build-[0-9a-f-]{36}$/.test(current.directory)
    )
      throw Error('The local runtime pointer is invalid. Run Setup.cmd again.');
    const directory = join(runtimeRoot, current.directory);
    checkPackage(root, directory);
    if ((await run(directory, mode)) !== 0)
      throw Error('Workbench stopped with an error; see the output above.');
    return { directory, mode };
  }
  const name = `build-${randomUUID()}`;
  const directory = join(runtimeRoot, name);
  (hooks.build ?? buildWindowsPackage)(directory);
  if ((await run(directory, mode)) !== 0)
    throw Error('Setup failed. The previously installed runtime remains selected.');
  // Do not select a mixed build if a pull changed its source during installation.
  checkPackage(root, directory);
  mkdirSync(runtimeRoot, { recursive: true });
  const temporary = join(runtimeRoot, `current-${randomUUID()}.json`);
  writeFileSync(temporary, JSON.stringify({ format: 1, directory: name }, null, 2) + '\n', { flag: 'wx' });
  renameSync(temporary, pointer);
  return { directory, mode };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.platform !== 'win32') throw Error('These Setup/Start entries are for Windows.');
    if (Number(process.versions.node.split('.')[0]) < 24)
      throw Error('Install Node.js 24 or newer, then run Setup.cmd.');
    if (process.argv.length !== 3) throw Error('Usage: node personal/portable/source.mjs Setup|Start');
    await runSourceEntry(process.argv[2]);
    if (process.argv[2] === 'Setup')
      console.log('Source checkout setup finished. Run Start.cmd from the repository root.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
