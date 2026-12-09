import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRemoteJWKSet, decodeJwt, jwtVerify } from 'jose';

export class ControlAuthError extends Error {
  constructor(code, status = 401) {
    super(code);
    this.name = 'ControlAuthError';
    this.code = code;
    this.status = status;
  }
}

const fail = (code, status) => {
  throw new ControlAuthError(code, status);
};
const randomToken = () => randomBytes(32).toString('base64url');
const sameSecret = (left, right) => {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
};

function readOrigin(value, kind) {
  try {
    const url = new URL(value);
    if (
      url.origin !== value ||
      url.username ||
      url.password ||
      (kind === 'local' && (url.protocol !== 'http:' || url.hostname !== '127.0.0.1')) ||
      (kind === 'public' && (url.protocol !== 'https:' || !url.hostname.includes('.')))
    ) {
      throw new Error('origin');
    }
    return url;
  } catch {
    fail('control_origin_config_invalid', 500);
  }
}

function readCookie(header, name) {
  if (header === undefined) return null;
  if (typeof header !== 'string') fail('control_cookie_invalid', 401);
  const matches = header
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`));
  if (matches.length > 1) fail('control_cookie_invalid', 401);
  return matches[0]?.slice(name.length + 1) ?? null;
}

/**
 * Cloudflare proves the owner on EVERY public request. The opaque cookie only
 * binds one browser to its clientId and CSRF secret; it is not an Access token.
 * accessKey/now are injectable for synthetic-key tests, never browser input.
 */
export function createOwnerGate(config, hooks = {}) {
  const now = hooks.now ?? Date.now;
  const local = readOrigin(config?.localOrigin, 'local');
  const publicUrl = config.publicOrigin ? readOrigin(config.publicOrigin, 'public') : null;
  let access;
  let key;
  if (publicUrl) {
    try {
      const issuer = new URL(config.access?.issuer);
      const audience = config.access?.audience;
      const email = config.access?.email;
      if (
        issuer.protocol !== 'https:' ||
        !issuer.hostname.endsWith('.cloudflareaccess.com') ||
        issuer.port ||
        issuer.username ||
        issuer.password ||
        issuer.pathname !== '/' ||
        issuer.search ||
        issuer.hash ||
        typeof audience !== 'string' ||
        !audience.trim() ||
        typeof email !== 'string' ||
        !email.trim().includes('@')
      ) {
        throw new Error('access config');
      }
      access = { issuer: issuer.origin, audience, email: email.trim().toLowerCase() };
      key = hooks.accessKey ?? createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer));
    } catch {
      fail('control_access_config_invalid', 500);
    }
  }
  const sessions = new Map();
  const authenticatedRequests = new WeakMap();
  const lifetimeMs = 12 * 60 * 60 * 1000;

  function route(req) {
    const host = req.headers?.host;
    if (typeof host !== 'string') fail('control_host_invalid', 403);
    if (publicUrl && host === publicUrl.host) return { origin: publicUrl.origin, public: true };
    if (host === local.host && ['127.0.0.1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress)) {
      // A tunnel accidentally configured to rewrite Host must not become a
      // password-free local request. Public forwarding must preserve public Host.
      if (
        publicUrl &&
        [
          'cf-access-jwt-assertion',
          'cf-ray',
          'cf-connecting-ip',
          'x-forwarded-for',
          'x-forwarded-host',
          'x-forwarded-proto',
        ].some((name) => req.headers[name] !== undefined)
      ) {
        fail('control_public_host_required', 403);
      }
      return { origin: local.origin, public: false };
    }
    fail('control_host_invalid', 403);
  }

  async function accessIdentity(req, timestamp) {
    const token = req.headers['cf-access-jwt-assertion'];
    if (typeof token !== 'string' || !token) fail('control_access_required', 401);
    try {
      const { payload } = await jwtVerify(token, key, {
        issuer: access.issuer,
        audience: access.audience,
        algorithms: ['RS256'],
        currentDate: new Date(timestamp),
        requiredClaims: ['exp', 'iat', 'sub', 'email'],
      });
      if (
        typeof payload.email !== 'string' ||
        payload.email.trim().toLowerCase() !== access.email ||
        typeof payload.sub !== 'string' ||
        !payload.sub ||
        typeof payload.iat !== 'number' ||
        payload.iat > timestamp / 1000 ||
        payload.exp <= payload.iat
      ) {
        throw new Error('identity');
      }
      return { identity: `${payload.sub}:${access.email}`, expiresAt: payload.exp * 1000 };
    } catch {
      fail('control_access_invalid', 401);
    }
  }

  return {
    async authenticate(req, res) {
      const destination = route(req);
      // SSE/fetch from another origin must not become an authenticated reader.
      if (req.headers.origin !== undefined && req.headers.origin !== destination.origin) {
        fail('control_origin_invalid', 403);
      }
      const timestamp = now();
      const identity = destination.public
        ? await accessIdentity(req, timestamp)
        : { identity: 'loopback-owner', expiresAt: timestamp + lifetimeMs };
      for (const [id, session] of sessions) {
        if (session.expiresAt <= timestamp) sessions.delete(id);
      }
      const cookieName = destination.public ? '__Host-pa-control' : 'pa-control-local';
      const cookie = readCookie(req.headers.cookie, cookieName);
      let session = cookie && sessions.get(cookie);
      if (session && (session.identity !== identity.identity || session.origin !== destination.origin)) {
        fail('control_browser_identity_changed', 401);
      }
      if (!session) {
        if (sessions.size >= 128) fail('control_browser_limit', 429);
        session = {
          id: randomToken(),
          clientId: randomUUID(),
          csrf: randomToken(),
          identity: identity.identity,
          origin: destination.origin,
          expiresAt: Math.min(timestamp + lifetimeMs, identity.expiresAt),
        };
        sessions.set(session.id, session);
        const value = `${cookieName}=${session.id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.max(0, Math.floor((session.expiresAt - timestamp) / 1000))}${destination.public ? '; Secure' : ''}`;
        const existing = res.getHeader?.('Set-Cookie');
        res.setHeader(
          'Set-Cookie',
          existing ? [...(Array.isArray(existing) ? existing : [existing]), value] : value,
        );
      }
      session.expiresAt = Math.min(session.expiresAt, identity.expiresAt);
      const client = Object.freeze({
        clientId: session.clientId,
        csrf: session.csrf,
        expiresAt: session.expiresAt,
      });
      authenticatedRequests.set(req, { client, session });
      res.setHeader('Cache-Control', 'no-store');
      return client;
    },

    requireWrite(req, client) {
      const authentication = authenticatedRequests.get(req);
      if (!authentication || authentication.client !== client) fail('control_auth_required', 401);
      const { session } = authentication;
      if (session.expiresAt <= now() || !sessions.has(session.id)) fail('control_browser_expired', 401);
      if (req.headers.origin !== session.origin) fail('control_origin_invalid', 403);
      if (!sameSecret(req.headers['x-control-csrf'], session.csrf)) fail('control_csrf_invalid', 403);
    },
  };
}

async function loadOwnerModules(runtimeRoot) {
  const [database, auth] = await Promise.all([
    import(pathToFileURL(join(runtimeRoot, 'modules/database/connection.js')).href),
    import(pathToFileURL(join(runtimeRoot, 'modules/auth/auth.middleware.js')).href),
  ]);
  return { getConnection: database.getConnection, generateToken: auth.generateToken };
}

/**
 * Call only in the existing CloudCLI process, after initializeDatabase().
 * runtimeRoot is its dist-server/server directory. No profile is opened here.
 * The returned closure is SERVER ONLY: never serialize its result to a client.
 */
export function createOwnerTokenProvider(runtimeRoot, hooks = {}) {
  if (typeof runtimeRoot !== 'string' || !isAbsolute(runtimeRoot)) {
    fail('control_runtime_root_invalid', 500);
  }
  const now = hooks.now ?? Date.now;
  const loadModules = hooks.loadModules ?? loadOwnerModules;
  let modulesPromise;
  let cached;
  let pending;
  return async function getOwnerToken() {
    try {
      modulesPromise ??= Promise.resolve().then(() => loadModules(runtimeRoot));
      const { getConnection, generateToken } = await modulesPromise;
      // Deliberately select only public identity columns, never password_hash.
      const owners = getConnection()
        .prepare('SELECT id, username FROM users WHERE is_active = 1 LIMIT 2')
        .all();
      if (owners.length !== 1 || !owners[0].username || owners[0].id === undefined) {
        cached = undefined;
        fail('control_unique_owner_required', 503);
      }
      const owner = owners[0];
      const ownerKey = `${owner.id}:${owner.username}`;
      const timestamp = now();
      if (cached?.ownerKey === ownerKey && cached.refreshAt > timestamp) return cached.token;
      if (pending?.ownerKey === ownerKey) return await pending.promise;
      const next = { ownerKey, promise: null };
      next.promise = (async () => {
        const token = await generateToken(owner);
        const payload = decodeJwt(token);
        if (!Number.isFinite(payload.exp) || payload.exp * 1000 <= timestamp + 60_000) {
          fail('control_owner_token_invalid', 503);
        }
        cached = {
          ownerKey,
          token,
          refreshAt: Math.min(timestamp + 5 * 60_000, payload.exp * 1000 - 60_000),
        };
        return token;
      })();
      pending = next;
      try {
        return await next.promise;
      } finally {
        if (pending === next) pending = undefined;
      }
    } catch (error) {
      if (error instanceof ControlAuthError) throw error;
      // Upstream errors may include installation details; do not expose them.
      fail('control_owner_token_unavailable', 503);
    }
  };
}
