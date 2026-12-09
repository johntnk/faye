// Web Push for the owner's phone: VAPID (RFC 8292) + aes128gcm payload encryption (RFC 8291),
// implemented with node:crypto only. Subscriptions live in the workbench SQLite database.
import { createECDH, createPrivateKey, generateKeyPairSync, hkdfSync, randomBytes, sign } from 'node:crypto';
import { createCipheriv } from 'node:crypto';

const b64u = (buffer) => Buffer.from(buffer).toString('base64url');
const unb64u = (value) => Buffer.from(String(value), 'base64url');

// Only real browser push services; never arbitrary URLs supplied by a page.
const PUSH_HOSTS = [
  /(^|\.)push\.apple\.com$/,
  /^fcm\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /(^|\.)notify\.windows\.com$/,
];

export class PushError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export function validateSubscription(value) {
  const endpoint = value?.endpoint;
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw new PushError('invalid_push_endpoint');
  }
  if (url.protocol !== 'https:' || !PUSH_HOSTS.some((pattern) => pattern.test(url.hostname)))
    throw new PushError('unsupported_push_service');
  const p256dh = unb64u(value?.keys?.p256dh ?? '');
  const auth = unb64u(value?.keys?.auth ?? '');
  if (p256dh.length !== 65 || p256dh[0] !== 4 || auth.length !== 16) throw new PushError('invalid_push_keys');
  return { endpoint: url.href, p256dh: b64u(p256dh), auth: b64u(auth) };
}

/** RFC 8291 single-record aes128gcm body for one subscription. */
export function encryptPayload(subscription, payload, { salt = randomBytes(16), ecdh } = {}) {
  const uaPublic = unb64u(subscription.p256dh);
  const authSecret = unb64u(subscription.auth);
  const local = ecdh ?? createECDH('prime256v1');
  if (!ecdh) local.generateKeys();
  const asPublic = local.getPublicKey();
  const shared = local.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const plaintext = Buffer.concat([Buffer.from(payload), Buffer.from([2])]);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, encrypted]);
}

export class PushService {
  constructor(db, { fetch: fetchImpl = globalThis.fetch, now = Date.now } = {}) {
    this.db = db;
    this.fetch = fetchImpl;
    this.now = now;
    db.exec(`CREATE TABLE IF NOT EXISTS push_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
        subject TEXT NOT NULL, created_at INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0)`);
    const row = db.prepare("SELECT value FROM push_settings WHERE key='vapid'").get();
    let jwk = row && JSON.parse(row.value);
    if (!jwk) {
      jwk = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' });
      db.prepare("INSERT INTO push_settings VALUES ('vapid', ?)").run(JSON.stringify(jwk));
    }
    this.privateKey = createPrivateKey({ key: jwk, format: 'jwk' });
    this.publicKey = b64u(Buffer.concat([Buffer.from([4]), unb64u(jwk.x), unb64u(jwk.y)]));
  }
  count() {
    return this.db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get().n;
  }
  subscribe(value, subject) {
    const subscription = validateSubscription(value);
    if (!/^(https:\/\/[^/\s]+|mailto:[^\s@]+@[^\s@]+)$/.test(subject ?? ''))
      throw new PushError('invalid_push_subject');
    this.db
      .prepare(
        `INSERT INTO push_subscriptions VALUES (?,?,?,?,?,0)
         ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth, subject=excluded.subject, failures=0`,
      )
      .run(subscription.endpoint, subscription.p256dh, subscription.auth, subject, this.now());
    return subscription.endpoint;
  }
  unsubscribe(endpoint) {
    this.db.prepare('DELETE FROM push_subscriptions WHERE endpoint=?').run(String(endpoint ?? ''));
  }
  vapidHeader(endpoint, subject) {
    const audience = new URL(endpoint).origin;
    const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
    const claims = b64u(
      JSON.stringify({ aud: audience, exp: Math.floor(this.now() / 1000) + 12 * 3600, sub: subject }),
    );
    const signature = sign('sha256', Buffer.from(`${head}.${claims}`), {
      key: this.privateKey,
      dsaEncoding: 'ieee-p1363',
    });
    return `vapid t=${head}.${claims}.${b64u(signature)}, k=${this.publicKey}`;
  }
  /** Best effort: delivers to every subscription, drops ones the push service says are gone. */
  async notify(message) {
    const payload = JSON.stringify({
      title: String(message.title ?? 'Faye').slice(0, 120),
      body: String(message.body ?? '').slice(0, 240),
      url: typeof message.url === 'string' && message.url.startsWith('/') ? message.url : '/',
      tag: String(message.tag ?? 'faye').slice(0, 120),
    });
    const rows = this.db.prepare('SELECT * FROM push_subscriptions').all();
    const results = await Promise.all(
      rows.map(async (row) => {
        try {
          const response = await this.fetch(row.endpoint, {
            method: 'POST',
            headers: {
              Authorization: this.vapidHeader(row.endpoint, row.subject),
              'Content-Encoding': 'aes128gcm',
              'Content-Type': 'application/octet-stream',
              TTL: '86400',
              Urgency: 'high',
            },
            body: encryptPayload(row, payload),
            signal: AbortSignal.timeout(15000),
          });
          if (response.status === 404 || response.status === 410) {
            this.unsubscribe(row.endpoint);
            return 'gone';
          }
          if (!response.ok) throw new Error('push_' + response.status);
          this.db.prepare('UPDATE push_subscriptions SET failures=0 WHERE endpoint=?').run(row.endpoint);
          return 'sent';
        } catch {
          this.db
            .prepare('UPDATE push_subscriptions SET failures=failures+1 WHERE endpoint=?')
            .run(row.endpoint);
          this.db.prepare('DELETE FROM push_subscriptions WHERE endpoint=? AND failures>=20').run(row.endpoint);
          return 'failed';
        }
      }),
    );
    return { sent: results.filter((r) => r === 'sent').length, total: rows.length };
  }
}
