import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function resolveNativeRuntime({
  require = createRequire(import.meta.url),
  platform = process.platform,
  arch = process.arch,
} = {}) {
  if (platform !== 'win32' || !['x64', 'arm64'].includes(arch))
    throw Error('This portable executor supports Windows x64/arm64');
  const manifest = (name) => {
    const file = require.resolve(name + '/package.json');
    return { root: dirname(file), value: JSON.parse(readFileSync(file, 'utf8')) };
  };
  const codex = manifest('@openai/codex');
  if (codex.value.version !== '0.166.0') throw Error('Codex runtime version mismatch; run Setup');
  const binary = manifest('@openai/codex-win32-' + arch);
  if (binary.value.version !== '0.166.0-win32-' + arch)
    throw Error('Codex platform version mismatch; run Setup');
  const target = arch === 'x64' ? 'x86_64-pc-windows-msvc' : 'aarch64-pc-windows-msvc';
  const codexExecutable = join(binary.root, 'vendor', target, 'bin', 'codex.exe');
  if (!existsSync(codexExecutable))
    throw Error('Codex native executable is missing; run Setup with optional dependencies');
  const sdkEntry = require.resolve('@anthropic-ai/claude-agent-sdk');
  const sdk = JSON.parse(readFileSync(join(dirname(sdkEntry), 'package.json'), 'utf8'));
  if (sdk.version !== '0.3.332') throw Error('Claude SDK version mismatch; run Setup');
  const claude = manifest('@anthropic-ai/claude-agent-sdk-win32-' + arch);
  if (claude.value.version !== '0.3.332' || !existsSync(join(claude.root, 'claude.exe')))
    throw Error('Claude native executable is missing; run Setup with optional dependencies');
  return { codexExecutable, codexVersion: codex.value.version, claudeSdkVersion: sdk.version };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const runtime = resolveNativeRuntime();
  console.log(
    JSON.stringify({
      codex: runtime.codexVersion,
      claudeSdk: runtime.claudeSdkVersion,
      nativeExecutables: 'present',
      modelCalls: 0,
    }),
  );
}
