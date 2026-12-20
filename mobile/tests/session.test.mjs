import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionManager, SessionError } from '../src/features/auth/session.ts';

const user = { id: 'user-1', name: 'Test Person', email: 'person@example.test', role: 'CUSTOMER', organizationId: 'org-1', organization: { id: 'org-1', name: 'Example ISP', slug: 'example-isp' } };
const bundle = (suffix = '1', role = 'CUSTOMER') => ({ accessToken: 'access-' + suffix, refreshToken: 'refresh-' + suffix, user: { ...user, organization: { ...user.organization }, role } });
const unauthorized = () => Object.assign(new Error('Unauthorized'), { status: 401 });
const offline = () => Object.assign(new Error('Offline'), { status: 0 });
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function storage(initial = null) {
  return { value: initial, async get() { return this.value; }, async set(token) { this.value = token; }, async remove() { this.value = null; } };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('login uses the backend role and persists only the refresh token', async () => {
  const secure = storage();
  const calls = [];
  const manager = new SessionManager(async (path, options) => { calls.push([path, options]); return bundle('1', 'OWNER'); }, secure);
  await manager.login('example-isp', 'person@example.test', 'long passphrase');
  assert.equal(manager.getSnapshot().user.role, 'OWNER');
  assert.equal(secure.value, 'refresh-1');
  assert.deepEqual(calls[0][1].body, { organizationSlug: 'example-isp', email: 'person@example.test', password: 'long passphrase' });
  assert.equal(JSON.stringify(manager.getSnapshot()).includes('access-1'), false);
});


test('phone login accepts a customer without email and keeps the tenant', async () => {
  const secure = storage(); let submitted;
  const manager = new SessionManager(async (path, options) => { submitted = options.body; return { ...bundle(), user: { ...user, email: null } }; }, secure);
  await manager.login('example-isp', '+923001234567', 'long passphrase', 'phone');
  assert.deepEqual(submitted, { organizationSlug: 'example-isp', phone: '+923001234567', password: 'long passphrase' });
  assert.equal(manager.getSnapshot().user.email, null);
  assert.equal(manager.getSnapshot().user.organizationId, 'org-1');
  assert.equal(secure.value, 'refresh-1');
});

test('protected action requests password verification and retries once', async () => {
  const secure = storage(); let attempts = 0, verifications = 0;
  const manager = new SessionManager(async (path) => { if (path === '/auth/login') return bundle(); if (++attempts === 1) throw Object.assign(new Error('Fresh password required'), { status: 403, code: 'PASSWORD_REAUTH_REQUIRED' }); return { success: true }; }, secure);
  await manager.login('example-isp', 'person@example.test', 'password');
  manager.requestPasswordVerification = async () => { verifications++; };
  assert.deepEqual(await manager.authenticated('/auth/customers/1/block', { body: { reason: 'Test reason' } }), { success: true });
  assert.equal(verifications, 1); assert.equal(attempts, 2);
});

test('parallel protected requests share one refresh and persist before retry', async () => {
  const secure = storage();
  const refresh = deferred();
  let rotations = 0;
  const manager = new SessionManager(async (path, options) => {
    if (path === '/auth/login') return bundle();
    if (path === '/auth/refresh') { rotations++; return refresh.promise; }
    if (options.accessToken === 'access-1') throw unauthorized();
    assert.equal(secure.value, 'refresh-2');
    return { ok: true };
  }, secure);
  await manager.login('example-isp', 'person@example.test', 'password');
  const requests = Array.from({ length: 8 }, () => manager.authenticated('/protected'));
  await tick();
  assert.equal(rotations, 1);
  refresh.resolve(bundle('2'));
  assert.deepEqual(await Promise.all(requests), Array(8).fill({ ok: true }));
  assert.equal(rotations, 1);
});

test('a late 401 from the old access token reuses the completed rotation', async () => {
  const secure = storage();
  const late = deferred();
  let rotations = 0, reads = 0;
  const manager = new SessionManager(async (path, options) => {
    if (path === '/auth/login') return bundle();
    if (path === '/auth/refresh') { rotations++; return bundle('2'); }
    if (options.accessToken === 'access-1') { if (++reads === 2) return late.promise; throw unauthorized(); }
    return 'ok';
  }, secure);
  await manager.login('example-isp', 'person@example.test', 'password');
  const first = manager.authenticated('/protected');
  const second = manager.authenticated('/protected');
  assert.equal(await first, 'ok');
  late.reject(unauthorized());
  assert.equal(await second, 'ok');
  assert.equal(rotations, 1);
});

test('logout prevents an in-flight refresh from resurrecting a session', async () => {
  const secure = storage();
  const refresh = deferred();
  const manager = new SessionManager(async (path, options) => {
    if (path === '/auth/login') return bundle();
    if (path === '/auth/refresh') return refresh.promise;
    if (path === '/auth/logout') return undefined;
    throw unauthorized();
  }, secure);
  await manager.login('example-isp', 'person@example.test', 'password');
  const request = manager.authenticated('/protected').catch((e) => e);
  await tick();
  await manager.logout();
  refresh.resolve(bundle('2'));
  assert.ok(await request instanceof SessionError);
  assert.equal(secure.value, null);
  assert.equal(manager.getSnapshot().status, 'unauthenticated');
});

test('logout prevents a delayed login from signing a user back in', async () => {
  const secure = storage();
  const login = deferred();
  const manager = new SessionManager(async (path) => path === '/auth/login' ? login.promise : undefined, secure);
  const pending = manager.login('example-isp', 'person@example.test', 'password').catch((e) => e);
  await manager.logout();
  login.resolve(bundle());
  assert.ok(await pending instanceof SessionError);
  assert.equal(secure.value, null);
  assert.equal(manager.getSnapshot().user, null);
});

test('serialized storage deletes a token written by a stale in-flight save', async () => {
  const secure = storage();
  const write = deferred();
  secure.set = async (token) => { await write.promise; secure.value = token; };
  const manager = new SessionManager(async (path) => path === '/auth/login' ? bundle() : undefined, secure);
  const pending = manager.login('example-isp', 'person@example.test', 'password').catch((e) => e);
  await tick();
  const logout = manager.logout();
  write.resolve();
  await Promise.all([pending, logout]);
  assert.equal(secure.value, null);
  assert.equal(manager.getSnapshot().status, 'unauthenticated');
});

test('offline restoration keeps the encrypted refresh token for retry', async () => {
  const secure = storage('refresh-saved');
  const manager = new SessionManager(async () => { throw offline(); }, secure);
  await manager.restore();
  assert.equal(manager.getSnapshot().status, 'offline');
  assert.equal(secure.value, 'refresh-saved');
});

test('temporary server failure during restore preserves the saved session', async () => {
  const secure = storage('refresh-saved');
  const manager = new SessionManager(async () => { throw Object.assign(new Error('Unavailable'), { status: 503 }); }, secure);
  await manager.restore();
  assert.equal(manager.getSnapshot().status, 'offline');
  assert.equal(secure.value, 'refresh-saved');
});

test('revoked refresh token clears local credentials and expires the session', async () => {
  const secure = storage('refresh-revoked');
  const manager = new SessionManager(async () => { throw unauthorized(); }, secure);
  await manager.restore();
  assert.equal(manager.getSnapshot().status, 'unauthenticated');
  assert.equal(secure.value, null);
});

test('secure storage write failure blocks sign-in and revokes the issued token', async () => {
  const secure = storage();
  secure.set = async () => { throw new Error('Secure storage locked'); };
  const revoked = [];
  const manager = new SessionManager(async (path, options) => {
    if (path === '/auth/logout') { revoked.push(options.body.refreshToken); return; }
    return bundle();
  }, secure);
  await assert.rejects(manager.login('example-isp', 'person@example.test', 'password'), { code: 'STORAGE' });
  assert.equal(manager.getSnapshot().status, 'storage-error');
  assert.equal(manager.getSnapshot().user, null);
  assert.deepEqual(revoked, ['refresh-1']);
});

test('logout-all calls the authenticated server endpoint and clears storage', async () => {
  const secure = storage();
  const calls = [];
  const manager = new SessionManager(async (path, options) => {
    calls.push([path, options]);
    return path === '/auth/login' ? bundle() : undefined;
  }, secure);
  await manager.login('example-isp', 'person@example.test', 'password');
  await manager.logout(true);
  assert.ok(calls.some(([path, options]) => path === '/auth/logout-all' && options.accessToken === 'access-1'));
  assert.equal(secure.value, null);
  assert.equal(manager.getSnapshot().status, 'unauthenticated');
});

test('logout storage failure is visible and never presented as successful cleanup', async () => {
  const secure = storage();
  const manager = new SessionManager(async (path) => path === '/auth/login' ? bundle() : undefined, secure);
  await manager.login('example-isp', 'person@example.test', 'password');
  secure.remove = async () => { throw new Error('Locked'); };
  await assert.rejects(manager.logout(), { code: 'STORAGE' });
  assert.equal(manager.getSnapshot().status, 'storage-error');
  assert.equal(manager.getSnapshot().user, null);
});

test('MFA challenge never grants an unrestricted local session', async () => {
  const secure = storage();
  const manager = new SessionManager(async () => ({ mfaRequired: true, challengeToken: 'challenge', enrollmentRequired: true }), secure);
  const response = await manager.login('example-isp', 'person@example.test', 'password');
  assert.equal(response.mfaRequired, true);
  assert.equal(manager.getSnapshot().user, null);
  assert.equal(secure.value, null);
});

test('inconsistent organization is rejected before saving credentials', async () => {
  const secure = storage();
  const result = bundle();
  result.user.organization.id = 'other-org';
  const manager = new SessionManager(async () => result, secure);
  await assert.rejects(manager.login('example-isp', 'person@example.test', 'password'), { code: 'EXPIRED' });
  assert.equal(secure.value, null);
});


test('stale completed login revokes the newly issued server refresh token', async () => {
  const secure = storage();
  const login = deferred();
  const revoked = [];
  const manager = new SessionManager(async (path, options) => {
    if (path === '/auth/login') return login.promise;
    if (path === '/auth/logout') revoked.push(options.body.refreshToken);
  }, secure);
  const pending = manager.login('example-isp', 'person@example.test', 'password').catch((e) => e);
  await manager.logout();
  login.resolve(bundle('late'));
  assert.ok(await pending instanceof SessionError);
  assert.deepEqual(revoked, ['refresh-late']);
});

test('stale save revokes its server session after logout wins the storage race', async () => {
  const secure = storage();
  const write = deferred();
  const revoked = [];
  secure.set = async (token) => { await write.promise; secure.value = token; };
  const manager = new SessionManager(async (path, options) => {
    if (path === '/auth/login') return bundle('late');
    if (path === '/auth/logout') revoked.push(options.body.refreshToken);
  }, secure);
  const pending = manager.login('example-isp', 'person@example.test', 'password').catch((e) => e);
  await tick();
  const logout = manager.logout();
  write.resolve();
  await Promise.all([pending, logout]);
  assert.deepEqual(revoked, ['refresh-late']);
  assert.equal(secure.value, null);
});

test('logout-all refreshes expired access without persisting replacement tokens', async () => {
  const secure = storage();
  const writes = [];
  const originalSet = secure.set.bind(secure);
  secure.set = async (token) => { writes.push(token); await originalSet(token); };
  const revoked = [];
  const manager = new SessionManager(async (path, options) => {
    if (path === '/auth/login') return structuredClone({ ...bundle('1'), user });
    if (path === '/auth/refresh') return structuredClone({ ...bundle('2'), user });
    if (path === '/auth/logout-all') {
      if (options.accessToken === 'access-1') throw unauthorized();
      assert.equal(options.accessToken, 'access-2');
      return;
    }
    if (path === '/auth/logout') revoked.push(options.body.refreshToken);
  }, secure);
  await manager.login('example-isp', 'person@example.test', 'password');
  await manager.logout(true);
  assert.deepEqual(writes, ['refresh-1']);
  assert.deepEqual(revoked, ['refresh-2']);
  assert.equal(secure.value, null);
});

test('logout remote failure still clears local credentials and reports the limitation', async () => {
  const secure = storage();
  const manager = new SessionManager(async (path) => {
    if (path === '/auth/login') return bundle('1');
    throw offline();
  }, secure);
  await manager.login('example-isp', 'person@example.test', 'password');
  await assert.rejects(manager.logout(true), { code: 'REMOTE' });
  assert.equal(secure.value, null);
  assert.equal(manager.getSnapshot().status, 'unauthenticated');
  assert.match(manager.getSnapshot().message, /Other sessions could not be revoked/);
});

test('unknown server roles fail closed before session persistence', async () => {
  const secure = storage();
  const manager = new SessionManager(async () => bundle('1', 'ADMIN'), secure);
  await assert.rejects(manager.login('example-isp', 'person@example.test', 'password'), { code: 'EXPIRED' });
  assert.equal(secure.value, null);
});


test('cancellation while a secure-storage write is queued revokes the issued session', async () => {
  const secure = storage();
  const deletion = deferred();
  let deletes = 0;
  secure.remove = async () => { if (++deletes === 1) await deletion.promise; secure.value = null; };
  const revoked = [];
  const manager = new SessionManager(async (path, options) => {
    if (path === '/auth/login') return bundle('queued');
    if (path === '/auth/logout') revoked.push(options.body.refreshToken);
  }, secure);
  const firstLogout = manager.logout();
  const login = manager.login('example-isp', 'person@example.test', 'password').catch((e) => e);
  await tick();
  const finalLogout = manager.logout();
  deletion.resolve();
  await Promise.all([firstLogout, login, finalLogout]);
  assert.deepEqual(revoked, ['refresh-queued']);
  assert.equal(secure.value, null);
  assert.equal(manager.getSnapshot().status, 'unauthenticated');
});

test('unexpected service response during restore cannot leave an indefinite loading state', async () => {
  const secure = storage('refresh-saved');
  const manager = new SessionManager(async () => { throw Object.assign(new Error('Wrong API path'), { status: 404 }); }, secure);
  await manager.restore();
  assert.equal(manager.getSnapshot().status, 'offline');
  assert.equal(secure.value, 'refresh-saved');
});


test('MFA re-verification retries the original action once without rotating credentials', async () => {
  const secure = storage();
  const calls = [];
  const manager = new SessionManager(async (path, options) => {
    calls.push([path, options]);
    if (path === '/auth/login') return bundle('1', 'OWNER');
    if (path === '/auth/mfa/challenge') return { challengeToken: 'test-challenge' };
    if (path === '/auth/mfa/step-up/verify') return;
    if (calls.length === 2) throw Object.assign(new Error('Fresh MFA required'), { status: 403, code: 'MFA_REAUTH_REQUIRED' });
    return { ok: true };
  }, secure);
  await manager.login('example-isp', 'person@example.test', 'passphrase');
  manager.requestMfaVerification = async () => {
    const { challengeToken } = await manager.authenticated('/auth/mfa/challenge', { body: {} });
    await manager.authenticated('/auth/mfa/step-up/verify', { body: { challengeToken, code: '123456' } });
  };
  const options = { body: { identityConfirmed: true } };
  assert.deepEqual(await manager.authenticated('/auth/customers/1/phone-recovery', options), { ok: true });
  assert.deepEqual(calls[1], calls[4]);
  assert.equal(secure.value, 'refresh-1');
});
