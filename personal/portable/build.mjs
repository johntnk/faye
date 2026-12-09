import { mkdirSync, copyFileSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const root = fileURLToPath(new URL('../../', import.meta.url));
// Explicit allowlist: never recursively copy a repo, profile, private folder, or dependencies.
export const packageFiles = [
  ['personal/portable/package.json', 'package.json'],
  ['personal/portable/package-lock.json', 'package-lock.json'],
  ['personal/portable/Setup.cmd', 'Setup.cmd'],
  ['personal/portable/Start.cmd', 'Start.cmd'],
  ['personal/portable/README.md', 'README.md'],
  ['LICENSE', 'LICENSE'],
  ...['configure.mjs', 'launch.mjs', 'instance.mjs', 'windows.ps1'].map((name) => [
    `personal/portable/${name}`,
    `personal/portable/${name}`,
  ]),
  ...[
    'registry.mjs',
    'server.mjs',
    'push.mjs',
    'egress-proxy.mjs',
    'access.mjs',
    'discovery.mjs',
    'native-control.mjs',
    'providers/runtime.mjs',
    'providers/claude.mjs',
    'providers/codex.mjs',
    'public/index.html',
    'public/app.js',
    'public/style.css',
    'public/faye.css',
    'public/manifest.webmanifest',
    'public/sw.js',
    'public/assets/faye-mark.svg',
    'public/assets/faye-icon-180.png',
    'public/assets/faye-icon-192.png',
    'public/assets/faye-icon-512.png',
    'public/assets/bodoni-moda-italic.woff2',
    'public/assets/space-mono.woff2',
    'public/assets/space-mono-bold.woff2',
    'public/assets/bodonimoda-OFL.txt',
    'public/assets/spacemono-OFL.txt',
    'public/assets/ASSET_SOURCES.md',
  ].map((name) => [`personal/control/${name}`, `personal/control/${name}`]),
  // Optional background image supplied by the user (see ASSET_SOURCES.md).
  ...(existsSync(fileURLToPath(new URL('../control/public/assets/backdrop.jpg', import.meta.url)))
    ? [['personal/control/public/assets/backdrop.jpg', 'personal/control/public/assets/backdrop.jpg']]
    : []),
];
export function buildWindowsPackage(destination) {
  const directory = resolve(destination);
  if (existsSync(directory))
    throw Error('Use a fresh package directory; existing output is never overwritten');
  mkdirSync(directory, { recursive: true });
  const files = [];
  for (const [source, target] of packageFiles) {
    const file = join(directory, target);
    mkdirSync(dirname(file), { recursive: true });
    copyFileSync(join(root, source), file);
    const contents = readFileSync(file);
    files.push({
      path: target,
      bytes: contents.length,
      sha256: createHash('sha256').update(contents).digest('hex'),
    });
  }
  const manifest = { format: 1, mode: 'native-control', builtAt: new Date().toISOString(), files };
  writeFileSync(join(directory, 'PACKAGE-MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n');
  return { directory, files: files.length + 1, bytes: files.reduce((sum, file) => sum + file.bytes, 0) };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3)
    throw Error('Usage: node personal/portable/build.mjs FRESH_OUTPUT_DIRECTORY');
  console.log(JSON.stringify(buildWindowsPackage(process.argv[2]), null, 2));
}
