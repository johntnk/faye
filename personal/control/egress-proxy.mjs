/**
 * Local outbound proxy for the Codex turns Faye starts.
 *
 * Why: on some networks (e.g. a home ISP while a full-tunnel VPN is up) Windows races DNS over every
 * adapter and the ISP's poisoned answer wins, and IPv6 bypasses the IPv4-only VPN. This proxy
 * resolves names with the given DNS servers (the VPN's) and connects over IPv4 only, so the
 * traffic follows the VPN route. It listens on 127.0.0.1 only and forwards nothing else
 * than CONNECT/HTTP to ports 80/443.
 */
import http from 'node:http';
import net from 'node:net';
import { Resolver, promises as dns } from 'node:dns';

const ALLOWED_PORTS = new Set([80, 443]);

export function createIpv4Lookup(dnsServers = [], { timeoutMs = 2500 } = {}) {
  const resolver = dnsServers.length ? new Resolver({ timeout: timeoutMs, tries: 1 }) : null;
  if (resolver) resolver.setServers(dnsServers);
  const cache = new Map(); // host -> { address, until }
  let vpnDnsDownUntil = 0;
  return async function lookup(host) {
    if (net.isIPv4(host)) return host;
    if (net.isIP(host)) throw Object.assign(new Error('ipv6_not_routed'), { code: 'EIPV6' });
    const now = Date.now();
    const hit = cache.get(host);
    if (hit && hit.until > now) return hit.address;
    let address;
    if (resolver && vpnDnsDownUntil <= now) {
      try {
        const addresses = await new Promise((resolve, reject) =>
          resolver.resolve4(host, (error, result) => (error ? reject(error) : resolve(result))),
        );
        address = addresses[0];
      } catch (error) {
        // VPN DNS unreachable (VPN down, other network): use the system resolver for a minute
        // instead of waiting for the timeout on every connection.
        if (['ETIMEOUT', 'ECONNREFUSED', 'ESERVFAIL'].includes(error?.code)) vpnDnsDownUntil = now + 60000;
      }
    }
    address ??= (await dns.lookup(host, { family: 4 })).address;
    if (cache.size > 500) cache.clear();
    cache.set(host, { address, until: now + 60000 });
    return address;
  };
}

function target(authority, defaultPort, allowedPorts) {
  const match = /^\[?([^\]]+?)\]?(?::(\d+))?$/.exec(authority ?? '');
  if (!match) return null;
  const port = Number(match[2] ?? defaultPort);
  return Number.isInteger(port) && allowedPorts.has(port) ? { host: match[1], port } : null;
}

export function startEgressProxy({
  port = 0,
  dnsServers = [],
  lookup = createIpv4Lookup(dnsServers),
  allowedPorts = ALLOWED_PORTS,
} = {}) {
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    // Plain HTTP in absolute form (rare for Codex, but cheap to support).
    let url;
    try {
      url = new URL(req.url);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const dest = url.protocol === 'http:' ? target(url.host, 80, allowedPorts) : null;
    if (!dest) {
      res.writeHead(403).end();
      return;
    }
    try {
      const address = await lookup(dest.host);
      const upstream = http.request(
        { host: address, port: dest.port, method: req.method, path: url.pathname + url.search, headers: req.headers, servername: dest.host },
        (reply) => {
          res.writeHead(reply.statusCode ?? 502, reply.headers);
          reply.pipe(res);
        },
      );
      upstream.on('error', () => res.headersSent ? res.destroy() : res.writeHead(502).end());
      req.pipe(upstream);
    } catch {
      res.writeHead(502).end();
    }
  });
  server.on('connect', async (req, client, head) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => client.destroy());
    const dest = target(req.url, 443, allowedPorts);
    if (!dest) {
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    let address;
    try {
      address = await lookup(dest.host);
    } catch {
      client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      return;
    }
    const upstream = net.connect({ host: address, port: dest.port, family: 4 });
    sockets.add(upstream);
    upstream.setTimeout(30000, () => upstream.connecting && upstream.destroy());
    upstream.on('close', () => {
      sockets.delete(upstream);
      client.destroy();
    });
    upstream.on('error', () => {
      if (client.writable && !upstream.remoteAddress) client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      else client.destroy();
    });
    upstream.on('connect', () => {
      upstream.setTimeout(0);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    client.on('close', () => upstream.destroy());
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        port: server.address().port,
        close: () =>
          new Promise((done) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}
