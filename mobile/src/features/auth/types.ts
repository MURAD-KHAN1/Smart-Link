export type Role = 'OWNER' | 'CUSTOMER';

export interface User {
  id: string;
  name: string;
  email: string | null;
  role: Role;
  organizationId: string;
  verifiedAccountDelivery?: boolean;
  organization: { id: string; name: string; slug: string };
}
export interface SessionBundle {
  accessToken: string;
  refreshToken: string;
  user: User;
  recoveryCodes?: string[];
}
export interface MfaChallenge {
  mfaRequired: true;
  challengeToken: string;
  enrollmentRequired?: boolean;
  expiresAt?: string;
  stepUp?: boolean;
}
export type LoginResponse = SessionBundle | MfaChallenge;
export type SessionStatus = 'loading' | 'authenticated' | 'unauthenticated' | 'offline' | 'storage-error';
export interface SessionState { status: SessionStatus; user: User | null; message?: string }
export interface TokenStorage {
  get(): Promise<string | null>;
  set(token: string): Promise<void>;
  remove(): Promise<void>;
}
export interface RequestOptions {
  method?: 'GET' | 'POST' | 'DELETE';
  body?: unknown;
  accessToken?: string;
}
export type ApiRequest = <T>(path: string, options?: RequestOptions) => Promise<T>;

