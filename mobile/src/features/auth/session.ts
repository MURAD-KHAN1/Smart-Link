import type { ApiRequest, LoginResponse, RequestOptions, SessionBundle, SessionState, TokenStorage } from './types';

export class SessionError extends Error {
  readonly code: 'STALE' | 'STORAGE' | 'EXPIRED' | 'REMOTE';
  constructor(message: string, code: 'STALE' | 'STORAGE' | 'EXPIRED' | 'REMOTE') {
    super(message);
    this.name = 'SessionError';
    this.code = code;
  }
}
function statusOf(error: unknown): number | undefined {
  return typeof error === 'object' && error !== null && 'status' in error ? Number(error.status) : undefined;
}
function validBundle(value: SessionBundle): boolean {
  const u = value?.user;
  return typeof value?.accessToken === 'string' && value.accessToken.length > 0
    && typeof value.refreshToken === 'string' && value.refreshToken.length > 0
    && typeof u?.id === 'string' && typeof u?.name === 'string' && (typeof u?.email === 'string' || u?.email === null)
    && (u.role === 'OWNER' || u.role === 'CUSTOMER')
    && typeof u.organizationId === 'string' && u.organizationId === u.organization?.id
    && typeof u.organization.name === 'string' && typeof u.organization.slug === 'string';
}
/** Access tokens live only in memory. Storage is injected for native encryption and isolated tests. */
export class SessionManager {
  private state: SessionState = { status: 'loading', user: null };
  private listeners = new Set<() => void>();
  private accessToken: string | null = null;
  private refreshToken: string | null = null;
  private generation = 0;
  private pendingRefresh: { generation: number; promise: Promise<void> } | null = null;
  private storageQueue: Promise<void> = Promise.resolve();
  private restorePromise: Promise<void> | null = null;
  requestPasswordVerification: (() => Promise<void>) | null = null;
  requestMfaVerification: (() => Promise<void>) | null = null;
  private reauthentication(error: unknown, path: string) {
    if (statusOf(error) !== 403 || typeof error !== 'object' || !error || !('code' in error)) return null;
    if (error.code === 'PASSWORD_REAUTH_REQUIRED' && path !== '/auth/verify-password') return this.requestPasswordVerification;
    if (error.code === 'MFA_REAUTH_REQUIRED' && !path.startsWith('/auth/mfa/')) return this.requestMfaVerification;
    return null;
  }
  private readonly api: ApiRequest;
  private readonly storage: TokenStorage;

  constructor(api: ApiRequest, storage: TokenStorage) { this.api = api; this.storage = storage; }
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private publish(state: SessionState) {
    this.state = state;
    this.listeners.forEach((listener) => listener());
  }
  private serializeStorage(action: () => Promise<void>) {
    const task = this.storageQueue.then(action, action);
    this.storageQueue = task.catch(() => undefined);
    return task;
  }
  private assertCurrent(generation: number) {
    if (generation !== this.generation) throw new SessionError('This sign-in attempt has ended.', 'STALE');
  }
  private async accept(bundle: SessionBundle, generation: number) {
    if (generation !== this.generation) {
      await this.api('/auth/logout', { body: { refreshToken: bundle.refreshToken } }).catch(() => undefined);
      this.assertCurrent(generation);
    }
    if (!validBundle(bundle)) throw new SessionError('The server returned an invalid account response.', 'EXPIRED');
    try {
      await this.serializeStorage(async () => {
        this.assertCurrent(generation);
        await this.storage.set(bundle.refreshToken);
      });
    } catch (error) {
      if (error instanceof SessionError) {
        if (error.code === 'STALE') await this.api('/auth/logout', { body: { refreshToken: bundle.refreshToken } }).catch(() => undefined);
        throw error;
      }
      if (generation === this.generation) {
        this.accessToken = null;
        this.refreshToken = null;
        this.publish({ status: 'storage-error', user: null, message: 'Secure storage is unavailable. Sign-in could not be saved. Retry local sign-out before signing in again.' });
      }
      await this.api('/auth/logout', { body: { refreshToken: bundle.refreshToken } }).catch(() => undefined);
      await this.serializeStorage(async () => { if (generation === this.generation) await this.storage.remove(); }).catch(() => undefined);
      throw new SessionError('Secure storage is unavailable. Sign-in could not be saved.', 'STORAGE');
    }
    if (generation !== this.generation) {
      await this.api('/auth/logout', { body: { refreshToken: bundle.refreshToken } }).catch(() => undefined);
      this.assertCurrent(generation);
    }
    this.accessToken = bundle.accessToken;
    this.refreshToken = bundle.refreshToken;
    this.publish({ status: 'authenticated', user: bundle.user });
  }
  restore() {
    if (this.restorePromise) return this.restorePromise;
    const generation = this.generation;
    this.restorePromise = (async () => {
      this.publish({ status: 'loading', user: null });
      let token: string | null;
      try { token = await this.storage.get(); }
      catch {
        if (generation === this.generation) this.publish({ status: 'storage-error', user: null, message: 'Secure storage could not be read. Retry local sign-out to continue safely.' });
        return;
      }
      if (generation !== this.generation) return;
      if (!token) { this.publish({ status: 'unauthenticated', user: null }); return; }
      this.refreshToken = token;
      try { await this.refresh(); }
      catch (error) {
        if (generation !== this.generation) return;
        if (this.state.status === 'loading') this.publish({ status: 'offline', user: null, message: 'Your session is saved securely. Connect to the service to restore it.' });
      }
    })().finally(() => { this.restorePromise = null; });
    return this.restorePromise;
  }
  async login(organizationSlug: string, identifier: string, password: string, method: 'email' | 'phone' = 'email'): Promise<LoginResponse> {
    if (this.state.status === 'storage-error') throw new SessionError('Clear the previous local session before signing in.', 'STORAGE');
    const generation = ++this.generation;
    const result = await this.api<LoginResponse>('/auth/login', { body: { organizationSlug, [method]: identifier, password } });
    if ('mfaRequired' in result) { this.assertCurrent(generation); return result; }
    await this.accept(result, generation);
    return result;
  }
  async completeMfa(challengeToken: string, value: string, recovery: boolean): Promise<string[]> {
    const generation = this.generation;
    const result = await this.api<SessionBundle>(recovery ? '/auth/mfa/recover' : '/auth/mfa/verify', {
      body: recovery ? { challengeToken, recoveryCode: value } : { challengeToken, code: value },
    });
    await this.accept(result, generation);
    return result.recoveryCodes ?? [];
  }
  private refresh(): Promise<void> {
    const generation = this.generation;
    if (this.pendingRefresh?.generation === generation) return this.pendingRefresh.promise;
    const token = this.refreshToken;
    if (!token) return Promise.reject(new SessionError('Please sign in again.', 'EXPIRED'));
    const promise = (async () => {
      try {
        const result = await this.api<SessionBundle>('/auth/refresh', { body: { refreshToken: token } });
        await this.accept(result, generation);
      } catch (error) {
        if (generation === this.generation && (statusOf(error) === 400 || statusOf(error) === 401 || statusOf(error) === 403 || error instanceof SessionError && error.code === 'EXPIRED') && !(error instanceof SessionError && error.code === 'STORAGE')) {
          this.generation++;
          this.accessToken = null;
          this.refreshToken = null;
          let cleared = true;
          try { await this.serializeStorage(() => this.storage.remove()); } catch { cleared = false; }
          this.publish({ status: cleared ? 'unauthenticated' : 'storage-error', user: null, message: cleared ? 'Your session has expired. Please sign in again.' : 'Your session expired, but secure storage could not be cleared. Retry local sign-out.' });
        }
        throw error;
      }
    })().finally(() => { if (this.pendingRefresh?.generation === generation) this.pendingRefresh = null; });
    this.pendingRefresh = { generation, promise };
    return promise;
  }
  authenticated: ApiRequest = async <T>(path: string, options: RequestOptions = {}): Promise<T> => {
    const generation = this.generation;
    if (!this.accessToken) throw new SessionError('Please sign in again.', 'EXPIRED');
    const requestAccessToken = this.accessToken;
    try {
      const result = await this.api<T>(path, { ...options, accessToken: this.accessToken });
      this.assertCurrent(generation);
      return result;
    } catch (error) {
      this.assertCurrent(generation);
      const verify = this.reauthentication(error, path);
      if (verify) {
        await verify();
        this.assertCurrent(generation);
        const result = await this.api<T>(path, { ...options, accessToken: this.accessToken! }); this.assertCurrent(generation); return result;
      }
      if (statusOf(error) !== 401) throw error;
      // A delayed 401 for an older access token must reuse the completed rotation.
      if (requestAccessToken === this.accessToken) await this.refresh();
      this.assertCurrent(generation);
      try {
        const result = await this.api<T>(path, { ...options, accessToken: this.accessToken! });
        this.assertCurrent(generation);
        return result;
      } catch (retryError) {
        const verify = this.reauthentication(retryError, path);
        if (verify) {
          await verify();
          this.assertCurrent(generation);
          const result = await this.api<T>(path, { ...options, accessToken: this.accessToken! });
          this.assertCurrent(generation);
          return result;
        }
        if (statusOf(retryError) === 401 && generation === this.generation) await this.logout();
        throw retryError;
      }
    }
  };
  async logout(all = false): Promise<void> {
    const accessToken = this.accessToken;
    const refreshToken = this.refreshToken;
    const generation = ++this.generation;
    this.accessToken = null;
    this.refreshToken = null;
    this.publish({ status: 'unauthenticated', user: null });
    const revokeRemote = async () => {
      if (!all || !accessToken) {
        if (refreshToken) await this.api('/auth/logout', { body: { refreshToken } });
        return;
      }
      try { await this.api('/auth/logout-all', { method: 'POST', accessToken }); }
      catch (error) {
        if (statusOf(error) !== 401 || !refreshToken || this.pendingRefresh) throw error;
        // Expired access can still revoke all sessions using a fresh token; never persist it.
        const replacement = await this.api<SessionBundle>('/auth/refresh', { body: { refreshToken } });
        try { await this.api('/auth/logout-all', { method: 'POST', accessToken: replacement.accessToken }); }
        finally { await this.api('/auth/logout', { body: { refreshToken: replacement.refreshToken } }).catch(() => undefined); }
      }
    };
    const results = await Promise.allSettled([
      this.serializeStorage(() => this.storage.remove()),
      revokeRemote(),
    ]);
    if (generation !== this.generation) return;
    if (results[0].status === 'rejected') {
      this.publish({ status: 'storage-error', user: null, message: 'You are signed out in memory, but secure storage could not be cleared. Retry local sign-out.' });
      throw new SessionError('Secure storage could not be cleared.', 'STORAGE');
    }
    if (results[1].status === 'rejected') {
      this.publish({ status: 'unauthenticated', user: null, message: all ? 'Signed out on this device. Other sessions could not be revoked; sign in again to retry.' : 'Signed out on this device. Server revocation could not be confirmed. Try again when connected.' });
      throw new SessionError('Server sign-out could not be confirmed.', 'REMOTE');
    }
  }
}

