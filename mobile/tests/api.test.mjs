import test from 'node:test';
import assert from 'node:assert/strict';

process.env.EXPO_PUBLIC_API_URL = 'http://localhost:4000/api';
globalThis.__DEV__ = true;
const { request, ApiError } = await import('../src/services/api.ts');
const originalFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = originalFetch; globalThis.__DEV__ = true; });

test('API transport sends the tenant-aware JSON login contract', async () => {
  const input = { organizationSlug: 'example-isp', email: 'user@example.test', password: 'synthetic passphrase' };
  globalThis.fetch = async (url, options) => {
    assert.equal(url, 'http://localhost:4000/api/auth/login');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(options.body), input);
    assert.ok(options.signal instanceof AbortSignal);
    return Response.json({ mfaRequired: true, challengeToken: 'synthetic' });
  };
  assert.equal((await request('/auth/login', { body: input })).mfaRequired, true);
});

test('API transport sends memory access tokens in authorization headers', async () => {
  globalThis.fetch = async (url, options) => {
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, 'Bearer synthetic-access');
    assert.equal(options.body, undefined);
    assert.equal(options.headers['Content-Type'], undefined);
    return Response.json({ id: 'synthetic-user' });
  };
  assert.deepEqual(await request('/auth/me', { accessToken: 'synthetic-access' }), { id: 'synthetic-user' });
});

test('API transport accepts an empty 204 logout response', async () => {
  globalThis.fetch = async () => new Response(null, { status: 204 });
  assert.equal(await request('/auth/logout', { body: { refreshToken: 'synthetic' } }), undefined);
});

test('API transport gives generic 401 feedback without exposing raw server data', async () => {
  globalThis.fetch = async () => Response.json({ error: 'raw internal diagnostic with sensitive fields' }, { status: 401 });
  await assert.rejects(request('/auth/login', { body: {} }), (error) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 401);
    assert.equal(error.message.includes('raw internal'), false);
    return true;
  });
});

test('API transport distinguishes authentication rate limits', async () => {
  globalThis.fetch = async () => new Response(null, { status: 429 });
  await assert.rejects(request('/auth/login', { body: {} }), (error) => error.status === 429 && error.message.includes('Too many attempts'));
});

test('package errors use known recovery guidance and ignore raw server diagnostics', async () => {
  globalThis.fetch = async () => Response.json({ code: 'PACKAGE_UNAVAILABLE', error: 'internal diagnostic' }, { status: 404 });
  await assert.rejects(request('/auth/customers', { body: {} }), (error) => {
    assert.equal(error.code, 'PACKAGE_UNAVAILABLE');
    assert.match(error.message, /Choose an active package/);
    assert.doesNotMatch(error.message, /internal diagnostic/);
    return true;
  });
});

test('API transport distinguishes network failure from session rejection', async () => {
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
  await assert.rejects(request('/auth/me'), (error) => error.status === 0 && error.code === 'NETWORK');
});

test('non-development builds reject cleartext API configuration before sending credentials', async () => {
  globalThis.__DEV__ = false;
  let sent = false;
  globalThis.fetch = async () => { sent = true; return Response.json({}); };
  await assert.rejects(request('/auth/login', { body: {} }), (error) => error.code === 'CONFIGURATION');
  assert.equal(sent, false);
});

test('Expo web uses its explicitly configured API on loopback without changing the native endpoint', async () => {
  const previousWebUrl = process.env.EXPO_PUBLIC_WEB_API_URL;
  try {
    process.env.EXPO_PUBLIC_WEB_API_URL = 'http://127.0.0.1:4010/api';
    globalThis.window = { document: {}, location: { hostname: 'localhost' } };
    const web = await import('../src/services/api.ts?platform=web');
    delete globalThis.window;
    const native = await import('../src/services/api.ts?platform=native');
    const urls = [];
    globalThis.fetch = async (url) => { urls.push(url); return Response.json({}); };
    await web.request('/auth/me');
    await native.request('/auth/me');
    assert.deepEqual(urls, ['http://127.0.0.1:4010/api/auth/me', 'http://localhost:4000/api/auth/me']);
  } finally {
    delete globalThis.window;
    if (previousWebUrl === undefined) delete process.env.EXPO_PUBLIC_WEB_API_URL;
    else process.env.EXPO_PUBLIC_WEB_API_URL = previousWebUrl;
  }
});


test('MFA re-verification reaches the classroom session manager', async () => {
  globalThis.fetch = async () => Response.json({ code: 'MFA_REAUTH_REQUIRED' }, { status: 403 });
  await assert.rejects(request('/auth/packages/list', { body: {} }), error => error.code === 'MFA_REAUTH_REQUIRED');
});

test('the classroom APK and Expo Go use only the configured HTTPS API', async () => {
  const oldUrl = process.env.EXPO_PUBLIC_API_URL;
  process.env.EXPO_PUBLIC_CLASSROOM_DEMO = 'true';
  try {
    process.env.EXPO_PUBLIC_API_URL = 'https://classroom.example.test/api';
    const demo = await import('../src/services/api.ts?classroom=https');
    globalThis.fetch = async url => {
      assert.equal(url, 'https://classroom.example.test/api/auth/me');
      return Response.json({ ok: true });
    };
    assert.deepEqual(await demo.request('/auth/me'), { ok: true });
    process.env.EXPO_PUBLIC_API_URL = 'http://classroom.example.test/api';
    const cleartext = await import('../src/services/api.ts?classroom=http');
    await assert.rejects(cleartext.request('/auth/me'), error => error.code === 'CONFIGURATION');
  } finally {
    delete process.env.EXPO_PUBLIC_CLASSROOM_DEMO;
    process.env.EXPO_PUBLIC_API_URL = oldUrl;
  }
});
