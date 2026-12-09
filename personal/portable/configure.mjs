import { existsSync, mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

function absolute(value, name) {
  if (typeof value !== 'string' || !isAbsolute(value) || !value.trim())
    throw Error(`An absolute ${name} is required`);
  return resolve(value);
}
function canonical(value) {
  if (existsSync(value)) return realpathSync(value);
  const parent = dirname(value);
  return parent === value ? value : join(canonical(parent), relative(parent, value));
}
function contains(parent, child) {
  const part = relative(canonical(parent), canonical(child));
  return !part || (!part.startsWith('..') && !isAbsolute(part));
}

/** Called on the destination computer. No source-machine defaults are embedded. */
export function defaultConfig(env = process.env) {
  const ownerProfile = absolute(env.USERPROFILE, 'USERPROFILE');
  const localData = absolute(env.LOCALAPPDATA, 'LOCALAPPDATA');
  return {
    schemaVersion: 1,
    mode: 'native-discovery',
    host: '127.0.0.1',
    port: 8794,
    ownerProfile,
    machineName: env.COMPUTERNAME || 'Windows computer',
    dataDirectory: join(localData, 'PersonalAgentWork', 'native-discovery'),
    discovery: {
      claudeHome: absolute(env.CLAUDE_CONFIG_DIR || join(ownerProfile, '.claude'), 'CLAUDE_CONFIG_DIR'),
      codexHome: absolute(env.CODEX_HOME || join(ownerProfile, '.codex'), 'CODEX_HOME'),
    },
  };
}
export function validateConfig(value, env = process.env) {
  if (value?.schemaVersion !== 1 || value.mode !== 'native-discovery' || value.host !== '127.0.0.1')
    throw Error('Expected a local native-discovery configuration');
  if (!Number.isInteger(value.port) || value.port < 1024 || value.port > 65535)
    throw Error('Use a port between 1024 and 65535');
  const targetProfile = absolute(env.USERPROFILE, 'USERPROFILE');
  if (
    canonical(absolute(value.ownerProfile, 'ownerProfile')).toLowerCase() !==
    canonical(targetProfile).toLowerCase()
  )
    throw Error('This configuration belongs to a different Windows profile. Run Setup on this computer.');
  const dataDirectory = absolute(value.dataDirectory, 'dataDirectory');
  const discovery = Object.fromEntries(
    ['claudeHome', 'codexHome'].map((key) => [key, absolute(value.discovery?.[key], key)]),
  );
  for (const source of Object.values(discovery)) {
    if (contains(source, dataDirectory) || contains(dataDirectory, source))
      throw Error('The workbench data directory must not overlap native Claude/Codex profiles');
  }
  if (typeof value.machineName !== 'string' || !value.machineName.trim() || value.machineName.length > 200)
    throw Error('Invalid machineName');
  if (
    value.execution !== undefined &&
    (typeof value.execution !== 'object' || typeof value.execution?.enabled !== 'boolean')
  )
    throw Error('execution.enabled must be an explicit boolean');
  if (value.codexProxy !== undefined) {
    const proxy = value.codexProxy;
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
    if (
      typeof proxy !== 'object' ||
      typeof proxy.enabled !== 'boolean' ||
      (proxy.port !== undefined && (!Number.isInteger(proxy.port) || proxy.port < 1024 || proxy.port > 65535)) ||
      !Array.isArray(proxy.dnsServers ?? []) ||
      (proxy.dnsServers ?? []).some((server) => typeof server !== 'string' || !ipv4.test(server))
    )
      throw Error('codexProxy needs enabled (boolean), an optional port and IPv4 dnsServers');
  }
  return { ...value, dataDirectory, discovery };
}
export function configPath(env = process.env) {
  return join(
    absolute(env.LOCALAPPDATA, 'LOCALAPPDATA'),
    'PersonalAgentWork',
    'native-discovery',
    'config.json',
  );
}
export function initializeConfig(env = process.env, { enableExecution = false } = {}) {
  const file = configPath(env);
  if (existsSync(file)) {
    const config = validateConfig(JSON.parse(readFileSync(file, 'utf8')), env);
    if (enableExecution && !config.execution?.enabled) {
      config.execution = { enabled: true };
      writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
    }
    return { file, config, created: false };
  }
  const config = validateConfig(defaultConfig(env), env);
  if (enableExecution) config.execution = { enabled: true };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
  return { file, config, created: true };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.platform !== 'win32') throw Error('This setup is for Windows');
  const { file, config, created } = initializeConfig(process.env, {
    enableExecution: process.argv.includes('--enable-execution'),
  });
  console.log(JSON.stringify({ configuration: file, created, discovery: config.discovery }, null, 2));
}
