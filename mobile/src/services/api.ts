import type { ApiRequest, RequestOptions } from '../features/auth/types';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status: number, code = 'REQUEST_FAILED') {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export const classroomBuild = process.env.EXPO_PUBLIC_CLASSROOM_DEMO === 'true';
const localApiUrl = 'http://localhost:4000/api';
const browser = typeof window !== 'undefined' && typeof window.document !== 'undefined';
const localBrowser = browser && __DEV__ && ['localhost', '127.0.0.1'].includes(window.location.hostname);
// A dedicated web endpoint overrides the loopback default without changing Expo Go's LAN endpoint.
const configuredUrl = classroomBuild ? process.env.EXPO_PUBLIC_API_URL ?? ''
  : (browser ? process.env.EXPO_PUBLIC_WEB_API_URL : undefined)
  ?? (localBrowser ? localApiUrl : process.env.EXPO_PUBLIC_API_URL ?? localApiUrl);
const knownErrors = new Map([
  ['PACKAGE_UNAVAILABLE', { status: 404, message: 'The selected package is unavailable. Choose an active package and retry.' }],
  ['SUBSCRIPTION_ALREADY_ASSIGNED', { status: 409, message: 'This package and fee are already assigned. Use Renew or Extend to add service days.' }],
  ['SUBSCRIPTION_OVERLAP', { status: 409, message: 'The proposed activation date overlaps the current or previous subscription.' }],
  ['SUBSCRIPTION_CHANGED', { status: 409, message: 'The subscription changed. Refresh before trying again.' }],
  ['INVOICE_NOT_FOUND', { status: 404, message: 'This invoice is unavailable. Open My Bill to reload your invoices.' }],
  ['INVOICE_NOT_PAYABLE', { status: 404, message: 'This invoice no longer has a payable balance. Check My Bill before retrying.' }],
  ['PAYMENT_METHOD_DISABLED', { status: 400, message: 'This payment method is no longer available. Refresh your receiving accounts.' }],
  ['DUPLICATE_PAYMENT_PROOF', { status: 409, message: 'This screenshot or reference already has an active or approved submission. Check Payment Status.' }],
  ['RENEWAL_UNAVAILABLE', { status: 409, message: 'No renewal bill is available for this subscription. Refresh its status or contact the provider.' }],
  ['PROOF_ALREADY_APPROVED', { status: 409, message: 'This payment is already approved. Use the payment history correction workflow to change it.' }],
  ['PROOF_ADJUSTMENT_REQUIRED', { status: 400, message: 'Explain why the verified amount differs from the amount submitted.' }],
]);
function apiBase() {
  let url: URL;
  try { url = new URL(configuredUrl); }
  catch { throw new ApiError('The API address is invalid. Check EXPO_PUBLIC_API_URL.', 0, 'CONFIGURATION'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new ApiError('The API address is invalid. Check EXPO_PUBLIC_API_URL.', 0, 'CONFIGURATION');
  }
  if ((!__DEV__ || classroomBuild) && url.protocol !== 'https:') {
    throw new ApiError('A secure HTTPS API address is required for this build.', 0, 'CONFIGURATION');
  }
  if (classroomBuild && !['/api', '/api/'].includes(url.pathname)) {
    throw new ApiError('The classroom API address must end in /api.', 0, 'CONFIGURATION');
  }
  return configuredUrl.replace(/\/$/, '');
}
export const request: ApiRequest = async <T>(path: string, options: RequestOptions = {}): Promise<T> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(apiBase() + path, {
      method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
      headers: {
        Accept: 'application/json',
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(options.accessToken ? { Authorization: 'Bearer ' + options.accessToken } : {}),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    });
    if (!response.ok) {
      // Avoid surfacing arbitrary server/proxy bodies or logging sensitive inputs.
      const message = response.status === 429
        ? 'Too many attempts. Please wait a moment before trying again.'
        : response.status === 401 ? 'Your credentials or verification code could not be verified.'
          : response.status === 403 ? 'This account is not allowed to perform this action.'
            : response.status === 400 || response.status === 410 ? 'The details or link are invalid or expired. Please check them and try again.'
              : 'The service could not complete this request. Please try again.';
      let code = 'REQUEST_FAILED';
      if ([400, 403, 404, 409].includes(response.status)) {
        const body = await response.json().catch(() => null);
        if (response.status === 403 && ['PASSWORD_REAUTH_REQUIRED', 'MFA_REAUTH_REQUIRED'].includes(body?.code)) code = body.code;
        const knownError = knownErrors.get(body?.code);
        if (knownError?.status === response.status) {
          throw new ApiError(knownError.message, response.status, body.code);
        }
      }
      throw new ApiError(message, response.status, code);
    }
    if (response.status === 204) return undefined as T;
    const body = await response.text();
    return (body ? JSON.parse(body) : undefined) as T;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(__DEV__
      ? 'Unable to reach Wifi-App. Check the API LAN address, backend and Wi-Fi connection. Expo tunnel only tunnels Metro, not the API.'
      : 'Unable to reach Wifi-App. Check your connection and try again.', 0, 'NETWORK');
  } finally { clearTimeout(timeout); }
};

