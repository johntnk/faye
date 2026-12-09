import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { startEgressProxy, createIpv4Lookup } from '../egress-proxy.mjs';
import { nativeEnvironment } from '../native-control.mjs';
import { validateConfig, defaultConfig } from '../../portable/configure.mjs';

function connect(proxyPort, authority) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, '127.0.0.1', () =>
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`),
    );
    let data = '';
    socket.on('data', (chunk) => {
      data += chunk;
      if (data.includes('\r\n\r\n')) resolve({ socket, head: data });
    });
    socket.on('error', reject);
  });
}

test('CONNECT tunnels to the name resolved by the proxy (IPv4) and carries bytes both ways', async (t) => {
  const echo = net.createServer((socket) => socket.pipe(socket));
  await new Promise((done) => echo.listen(0, '127.0.0.1', done));
  const echoPort = echo.address().port;
  const asked = [];
  const proxy = await startEgressProxy({
    allowedPorts: new Set([echoPort]),
    lookup: async (host) => {
      asked.push(host);
      return '127.0.0.1';
    },
  });
  t.after(async () => {
    await proxy.close();
    echo.close();
  });
  const { socket, head } = await connect(proxy.port, `chatgpt.example:${echoPort}`);
  assert.match(head, /^HTTP\/1\.1 200/);
  assert.deepEqual(asked, ['chatgpt.example']);
  const reply = await new Promise((resolve) => {
    socket.once('data', (chunk) => resolve(String(chunk)));
    socket.write('ping');
  });
  assert.equal(reply, 'ping');
  socket.destroy();
});

test('CONNECT to a port other than 80/443 is refused', async (t) => {
  const proxy = await startEgressProxy({ lookup: async () => '127.0.0.1' });
  t.after(() => proxy.close());
  const { socket, head } = await connect(proxy.port, 'example.com:22');
  assert.match(head, /^HTTP\/1\.1 403/);
  socket.destroy();
});

test('the lookup keeps IPv4 literals and never routes IPv6', async () => {
  const lookup = createIpv4Lookup([]);
  assert.equal(await lookup('203.0.113.10'), '203.0.113.10');
  await assert.rejects(lookup('2a03:2880::1'), { code: 'EIPV6' });
});

test('only Codex turns get the proxy, and an inherited proxy is replaced', () => {
  const config = {
    ownerProfile: 'C:\\Users\\owner',
    discovery: { claudeHome: 'C:\\Users\\owner\\.claude', codexHome: 'C:\\Users\\owner\\.codex' },
    codexProxy: { enabled: true, url: 'http://127.0.0.1:8795' },
  };
  const parent = { Path: 'C:\\Windows', https_proxy: 'http://127.0.0.1:7890' };
  const codex = nativeEnvironment(config, 'codex', parent);
  assert.equal(codex.HTTPS_PROXY, 'http://127.0.0.1:8795');
  assert.equal(codex.ALL_PROXY, 'http://127.0.0.1:8795');
  assert.equal(codex.https_proxy, undefined);
  const claude = nativeEnvironment(config, 'claude', parent);
  assert.equal(claude.HTTPS_PROXY, undefined);
  assert.equal(claude.https_proxy, 'http://127.0.0.1:7890');
});

test('configuration accepts a codexProxy with IPv4 DNS servers and rejects bad ones', () => {
  const env = { USERPROFILE: process.env.USERPROFILE ?? 'C:\\Users\\owner', LOCALAPPDATA: process.env.LOCALAPPDATA ?? 'C:\\Users\\owner\\AppData\\Local', COMPUTERNAME: 'X' };
  const base = defaultConfig(env);
  assert.doesNotThrow(() => validateConfig({ ...base, codexProxy: { enabled: true, port: 8795, dnsServers: ['10.0.0.53'] } }, env));
  assert.throws(() => validateConfig({ ...base, codexProxy: { enabled: 'yes' } }, env));
  assert.throws(() => validateConfig({ ...base, codexProxy: { enabled: true, dnsServers: ['dns.example'] } }, env));
});
