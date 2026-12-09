import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { generateKeyPair, SignJWT } from 'jose';
import { ControlAuthError, createOwnerGate, createOwnerTokenProvider } from '../access.mjs';

const clock = Date.parse('2026-12-01T03:00:00Z');
const keys = await generateKeyPair('RS256');
const config = {
  localOrigin: 'http://127.0.0.1:18980',
  publicOrigin: 'https://work.example.test',
  access: {
    issuer: 'https://synthetic.cloudflareaccess.com',
    audience: 'synthetic-app',
    email: 'owner@example.test',
  },
};
const claims = {
  iss: config.access.issuer,
  aud: config.access.audience,
  email: config.access.email,
  sub: 'synthetic-owner',
  iat: clock / 1000 - 10,
  exp: clock / 1000 + 3600,
};
const sign = (overrides = {}, key = keys.privateKey, alg = 'RS256') =>
  new SignJWT({ ...claims, ...overrides }).setProtectedHeader({ alg }).sign(key);
function request(headers = {}, remoteAddress = '127.0.0.1') {
  return { headers: { host: '127.0.0.1:18980', ...headers }, socket: { remoteAddress } };
}
function response() {
  const headers = new Map();
  return { setHeader: (key, value) => headers.set(key, value), getHeader: (key) => headers.get(key) };
}
const publicRequest = (token, headers = {}) =>
  request({ host: 'work.example.test', 'cf-access-jwt-assertion': token, ...headers });
const cookieOf = (res) => res.getHeader('Set-Cookie').split(';')[0];
const rejectsCode = (run, code, status) =>
  assert.rejects(
    run,
    (error) => error instanceof ControlAuthError && error.code === code && error.status === status,
  );
const throwsCode = (run, code, status) =>
  assert.throws(
    run,
    (error) => error instanceof ControlAuthError && error.code === code && error.status === status,
  );
const gate = (hooks = {}) =>
  createOwnerGate(config, { now: () => clock, accessKey: keys.publicKey, ...hooks });

test('public Access owner gets only an opaque secure browser cookie and stable client identity', async () => {
  const auth = gate();
  const token = await sign();
  const res = response();
  const first = await auth.authenticate(publicRequest(token), res);
  assert.deepEqual(Object.keys(first).sort(), ['clientId', 'csrf', 'expiresAt']);
  assert.match(
    res.getHeader('Set-Cookie'),
    /^__Host-pa-control=[A-Za-z0-9_-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=3600; Secure$/,
  );
  assert.ok(!res.getHeader('Set-Cookie').includes(first.csrf));
  assert.ok(!res.getHeader('Set-Cookie').includes(token));
  assert.equal(res.getHeader('Cache-Control'), 'no-store');
  const next = await auth.authenticate(publicRequest(token, { cookie: cookieOf(res) }), response());
  assert.deepEqual(next, first);
  const other = await auth.authenticate(publicRequest(token), response());
  assert.notEqual(other.clientId, first.clientId);
  assert.notEqual(other.csrf, first.csrf);
});

test('an existing browser cookie and forged email header never replace public JWT verification', async () => {
  const auth = gate();
  const res = response();
  await auth.authenticate(publicRequest(await sign()), res);
  await rejectsCode(
    () =>
      auth.authenticate(
        publicRequest(undefined, {
          cookie: cookieOf(res),
          'cf-access-authenticated-user-email': config.access.email,
        }),
        response(),
      ),
    'control_access_required',
    401,
  );
  await rejectsCode(
    () =>
      auth.authenticate(
        publicRequest('invalid', { 'cf-access-authenticated-user-email': config.access.email }),
        response(),
      ),
    'control_access_invalid',
    401,
  );
});

for (const [label, overrides] of [
  ['wrong issuer', { iss: 'https://attacker.cloudflareaccess.com' }],
  ['wrong audience', { aud: 'another-app' }],
  ['wrong owner email', { email: 'other@example.test' }],
  ['expired token', { exp: clock / 1000 - 1 }],
  ['missing expiry', { exp: undefined }],
  ['missing subject', { sub: undefined }],
  ['missing issued-at', { iat: undefined }],
  ['future issued-at', { iat: clock / 1000 + 10 }],
  ['not yet valid', { nbf: clock / 1000 + 10 }],
]) {
  test(`public Access rejects ${label}`, async () => {
    await rejectsCode(
      () => sign(overrides).then((token) => gate().authenticate(publicRequest(token), response())),
      'control_access_invalid',
      401,
    );
  });
}

test('public Access rejects a different signing key and an HS256 token', async () => {
  const other = await generateKeyPair('RS256');
  for (const token of [
    await sign({}, other.privateKey),
    await sign({}, new Uint8Array(32).fill(1), 'HS256'),
  ]) {
    await rejectsCode(
      () => gate().authenticate(publicRequest(token), response()),
      'control_access_invalid',
      401,
    );
  }
});

test('local preview requires exact configured 127.0.0.1 Host and a loopback peer', async () => {
  const auth = gate();
  const res = response();
  await auth.authenticate(request(), res);
  assert.match(res.getHeader('Set-Cookie'), /^pa-control-local=/);
  assert.ok(!res.getHeader('Set-Cookie').includes('; Secure'));
  await auth.authenticate(request({}, '::ffff:127.0.0.1'), response());
  for (const req of [
    request({}, '192.0.2.10'),
    request({ host: 'localhost:18980' }),
    request({ host: '127.0.0.1:18981' }),
    request({ host: 'attacker.test', 'x-forwarded-host': '127.0.0.1:18980' }),
    request({ host: ['127.0.0.1:18980'] }),
  ]) {
    await rejectsCode(() => auth.authenticate(req, response()), 'control_host_invalid', 403);
  }
});

test('a tunnel with rewritten localhost Host cannot bypass public Access validation', async () => {
  for (const name of [
    'cf-access-jwt-assertion',
    'cf-ray',
    'cf-connecting-ip',
    'x-forwarded-for',
    'x-forwarded-host',
    'x-forwarded-proto',
  ]) {
    await rejectsCode(
      () => gate().authenticate(request({ [name]: 'synthetic-forwarded-value' }), response()),
      'control_public_host_required',
      403,
    );
  }
});

test('write requires this request authentication, exact Origin and this browser CSRF', async () => {
  const auth = gate();
  const initialRes = response();
  const initial = await auth.authenticate(request(), initialRes);
  const cookie = cookieOf(initialRes);
  const valid = request({ cookie, origin: config.localOrigin, 'x-control-csrf': initial.csrf });
  const client = await auth.authenticate(valid, response());
  assert.doesNotThrow(() => auth.requireWrite(valid, client));
  throwsCode(() => auth.requireWrite(request(), client), 'control_auth_required', 401);
  throwsCode(() => auth.requireWrite(valid, { ...client }), 'control_auth_required', 401);
  for (const value of [undefined, 'wrong', [initial.csrf]]) {
    const req = request({ cookie, origin: config.localOrigin, 'x-control-csrf': value });
    const current = await auth.authenticate(req, response());
    throwsCode(() => auth.requireWrite(req, current), 'control_csrf_invalid', 403);
  }
  const noOrigin = request({ cookie, 'x-control-csrf': initial.csrf });
  const noOriginClient = await auth.authenticate(noOrigin, response());
  throwsCode(() => auth.requireWrite(noOrigin, noOriginClient), 'control_origin_invalid', 403);
  const another = await auth.authenticate(request(), response());
  const mixed = request({ cookie, origin: config.localOrigin, 'x-control-csrf': another.csrf });
  const mixedClient = await auth.authenticate(mixed, response());
  throwsCode(() => auth.requireWrite(mixed, mixedClient), 'control_csrf_invalid', 403);
  await rejectsCode(
    () => auth.authenticate(request({ cookie, origin: 'https://attacker.test' }), response()),
    'control_origin_invalid',
    403,
  );
});

test('public writes bind the secure cookie to Access identity and reject duplicate cookies', async () => {
  const auth = gate();
  const token = await sign();
  const res = response();
  const first = await auth.authenticate(publicRequest(token), res);
  const cookie = cookieOf(res);
  const req = publicRequest(token, { cookie, origin: config.publicOrigin, 'x-control-csrf': first.csrf });
  auth.requireWrite(req, await auth.authenticate(req, response()));
  await rejectsCode(
    () => auth.authenticate(publicRequest(token, { cookie: `${cookie}; ${cookie}` }), response()),
    'control_cookie_invalid',
    401,
  );
  const changed = await sign({ sub: 'different-owner-subject' });
  await rejectsCode(
    () => auth.authenticate(publicRequest(changed, { cookie }), response()),
    'control_browser_identity_changed',
    401,
  );
});

test('expired browser and Access sessions cannot authorize writes or reads', async () => {
  let time = clock;
  const auth = gate({ now: () => time });
  const res = response();
  const token = await sign({ exp: clock / 1000 + 2 });
  const first = await auth.authenticate(publicRequest(token), res);
  const req = publicRequest(token, {
    cookie: cookieOf(res),
    origin: config.publicOrigin,
    'x-control-csrf': first.csrf,
  });
  const client = await auth.authenticate(req, response());
  time += 3000;
  throwsCode(() => auth.requireWrite(req, client), 'control_browser_expired', 401);
  await rejectsCode(() => auth.authenticate(req, response()), 'control_access_invalid', 401);
});

test('configuration fails closed for missing public Access details or unsafe issuer/origin', () => {
  for (const changed of [
    { ...config, access: undefined },
    { ...config, localOrigin: 'http://localhost:18980' },
    { ...config, publicOrigin: 'http://work.example.test' },
    { ...config, access: { ...config.access, issuer: 'https://attacker.test' } },
  ]) {
    assert.throws(
      () => createOwnerGate(changed),
      (error) => error instanceof ControlAuthError && error.status === 500,
    );
  }
  assert.doesNotThrow(() => createOwnerGate({ localOrigin: config.localOrigin }));
});

function tokenFixture(payload) {
  return `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.synthetic-signature`;
}

test('owner token provider uses only unique active public identity, caches and refreshes in memory', async () => {
  let time = clock;
  let calls = 0;
  let loads = 0;
  let owners = [{ id: 7, username: 'SyntheticJohn' }];
  const getToken = createOwnerTokenProvider(resolve('synthetic-runtime-not-opened'), {
    now: () => time,
    loadModules: async () => {
      loads++;
      return {
        getConnection: () => ({
          prepare(sql) {
            assert.equal(sql, 'SELECT id, username FROM users WHERE is_active = 1 LIMIT 2');
            return { all: () => owners };
          },
        }),
        generateToken: async (owner) => {
          calls++;
          assert.deepEqual(Object.keys(owner).sort(), ['id', 'username']);
          return tokenFixture({
            userId: owner.id,
            username: owner.username,
            exp: Math.floor(time / 1000) + 7 * 86400,
            nonce: calls,
          });
        },
      };
    },
  });
  assert.equal(loads, 0);
  const tokens = await Promise.all([getToken(), getToken(), getToken()]);
  assert.equal(new Set(tokens).size, 1);
  assert.equal(calls, 1);
  assert.equal(loads, 1);
  time += 5 * 60_000;
  assert.notEqual(await getToken(), tokens[0]);
  assert.equal(calls, 2);
  owners = [];
  await rejectsCode(getToken, 'control_unique_owner_required', 503);
  owners = [
    { id: 7, username: 'SyntheticJohn' },
    { id: 8, username: 'Another' },
  ];
  await rejectsCode(getToken, 'control_unique_owner_required', 503);
  owners = [{ id: 9, username: 'Replacement' }];
  await getToken();
  assert.equal(calls, 3);
});

test('owner token provider does not expose upstream errors and refuses unusable tokens', async () => {
  const root = resolve('synthetic-runtime-not-opened');
  const badLoad = createOwnerTokenProvider(root, {
    loadModules: async () => {
      throw new Error('sensitive-upstream-detail');
    },
  });
  await rejectsCode(badLoad, 'control_owner_token_unavailable', 503);
  const badExpiry = createOwnerTokenProvider(root, {
    now: () => clock,
    loadModules: async () => ({
      getConnection: () => ({ prepare: () => ({ all: () => [{ id: 7, username: 'SyntheticJohn' }] }) }),
      generateToken: () => tokenFixture({ exp: clock / 1000 + 30 }),
    }),
  });
  await rejectsCode(badExpiry, 'control_owner_token_invalid', 503);
  throwsCode(() => createOwnerTokenProvider('relative/runtime'), 'control_runtime_root_invalid', 500);
});
