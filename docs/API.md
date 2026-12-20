# API

Development base URL: `http://localhost:4000/api`. Protected routes require `Authorization: Bearer <accessToken>`. Send JSON; the request body limit is 16 KiB. API responses set `Cache-Control: no-store`.

## Session responses

A successful customer login, MFA completion, or refresh returns:

```json
{
  "accessToken": "<short-lived JWT>",
  "refreshToken": "<opaque rotating token>",
  "user": {
    "id": "<user ID>",
    "name": "<display name>",
    "email": "<email>",
    "role": "CUSTOMER",
    "organizationId": "<organization ID>",
    "organization": {
      "id": "<organization ID>",
      "name": "<organization name>",
      "slug": "<organization slug>"
    }
  }
}
```

Role is `OWNER` or `CUSTOMER`, supplied by the backend. Password hashes, MFA secrets, recovery-code hashes, and token hashes are excluded from this DTO. `GET /auth/me` returns the `user` object directly.

Every owner login requires MFA, including development. A password-verified owner, or an account with MFA enabled, receives this restricted response instead of access/refresh tokens:

```json
{
  "mfaRequired": true,
  "challengeToken": "<restricted opaque challenge>",
  "enrollmentRequired": true,
  "expiresAt": "<UTC ISO timestamp>"
}
```

## Authentication routes

| Method and route | Body / authorization | Success |
| --- | --- | --- |
| `POST /auth/login` | `{organizationSlug,email,password}` | 200 session response or MFA challenge |
| `POST /auth/refresh` | `{refreshToken}` | 200 session response with replacement refresh token |
| `POST /auth/logout` | `{refreshToken}` | 204, including an unknown token |
| `POST /auth/logout-all` | Bearer token; empty JSON object | 204; increments the user's authentication version and revokes their sessions |
| `GET /auth/me` | Bearer token | 200 safe user DTO |
| `GET /auth/customers/:id` | Owner bearer token | 200 `{id,name,email,role,organizationId,status}` for a customer in the owner's organization |

Login identity is `(organizationSlug,email)`; the same email may belong to different organizations. Login normalizes email and organization slug to lowercase. Login accepts passwords of 8–1024 characters without truncation, allowing verification of existing credentials; newly set passwords use the stricter rule below.

Wrong credentials, unknown identities, disabled users, and suspended organizations return 401 with `{"error":"Invalid organization, email or password"}`. Expired, revoked, replayed, or otherwise invalid refresh tokens return 401. A replay revokes the stable session family and its descendant credentials. Concurrent refresh requests can therefore invalidate the winning response when another request is identified as replay; clients must coordinate refresh requests.

Protected requests validate JWT algorithm, issuer, audience, expiration, required claims, session state, current account/organization status, role, and authentication version. Customer access to the owner-only resource route returns 403. An owner requesting another organization's customer receives 404.

## Invitations and password setup

| Method and route | Body / authorization | Success |
| --- | --- | --- |
| `POST /auth/invitations` | Owner bearer token; `{email,name}` | 201 `{invitation:{id,email,name,expiresAt},message}` |
| `DELETE /auth/invitations/:id` | Owner bearer token | 204 |
| `POST /auth/activate` | `{token,password}` | 200 `{message}`; sign in afterward |
| `POST /auth/forgot-password` | `{organizationSlug,email}` | Generic 202 `{message}` |
| `POST /auth/reset-password` | `{token,password}` | 200 `{message}`; sign in afterward |

Activation and password reset require 12–128 character passwords; passwords are never trimmed or silently truncated. All listed JSON request schemas reject unknown fields. Activation accepts no role or organization ID and always creates a `CUSTOMER` from the invitation's server-stored tenant identity.

Invitation lifetime is configured by `INVITATION_TTL_HOURS` (default 48 hours). Reissuing an invitation for the same tenant/email replaces its previous token. Existing accounts cannot be reinvited. Revocation is scoped to the authenticated owner's organization; absent, consumed, or already revoked invitations return 404. Invalid, expired, consumed, revoked, or otherwise unusable activation tokens return 400.

Reset lifetime is configured by `PASSWORD_RESET_TTL_MINUTES` (default 15 minutes). Invalid, expired, consumed, or stale reset tokens return 400. Successful reset atomically consumes the token, changes the password, increments `authVersion`, consumes other outstanding resets for that user, and revokes their sessions. Existing MFA stays enabled.

Forgot-password returns the same 202 body for eligible and unknown identities. Development file delivery runs inline, so response timing is not equalized. When `DELIVERY_MODE=disabled`, no delivery is attempted. Production startup is blocked until a real verified delivery adapter is implemented.

Invitation and reset tokens are never returned by these API responses or printed. Development delivery writes private JSON files under `backend/private/outbox/`; each file contains a `link` with the one-time token. Default links are `wifi-app://activate?token=...` and `wifi-app://reset-password?token=...`. Treat these ignored local files as credentials and remove them after use. No email is sent by this adapter.

## MFA

| Method and route | Body | Success |
| --- | --- | --- |
| `POST /auth/mfa/enroll` | `{challengeToken}` from a password-verified enrollment challenge | 200 `{secret,uri}` for manual authenticator enrollment |
| `POST /auth/mfa/verify` | `{challengeToken,code}`; exactly six decimal digits | 200 session response |
| `POST /auth/mfa/recover` | `{challengeToken,recoveryCode}` | 200 session response |

The first successful enrollment verification also returns `recoveryCodes`: ten codes, each containing 32 hexadecimal characters separated into groups of four with hyphens. Recovery accepts this format or the same 32 characters without hyphens. Show the codes once and keep them offline; they are not retrievable later.

Challenge lifetime is `MFA_CHALLENGE_TTL_SECONDS` (default 300 seconds), with five verification/recovery attempts per challenge. Shared challenge and account rate limits also apply. Invalid, expired, consumed, stale, replayed, or incorrect MFA attempts return 401; enrollment against an unsuitable challenge returns 400. No unrestricted token is issued before successful verification.

Enrollment keeps an encrypted pending secret on the restricted challenge until a valid TOTP is supplied. Completion atomically installs the secret, increments the authentication version, revokes prior sessions, and consumes the challenge. Existing enrollment cannot be overwritten through this API. TOTP uses a 30-second period and one adjacent step of tolerance; the last accepted step is atomically recorded to reject reuse across challenges.

Recovery consumes the challenge and the matching hashed code atomically. It authenticates the existing MFA account; it does not disable MFA. There are no MFA disable, reset, or recovery-code regeneration endpoints. Losing the authenticator and every recovery code requires a separately verified operator recovery procedure, which is not implemented.

## Owner provisioning and errors

There is no public registration or owner creation endpoint. In development, run `npm run provision:owner` from `backend/`. The CLI accepts no credential arguments and reads ignored `backend/private/provision-owner.json` with exactly `organizationName`, `organizationSlug`, `email`, `name`, and `password`. It creates the organization, owner, and audit event in one transaction; duplicate identity returns a controlled failure. It does not print credentials. Securely remove the local input after provisioning.

Errors use `{error:string}`. Zod validation errors return 400 with `{error:"Invalid request",fields:[{field,message}]}`. Other relevant statuses are 403 for insufficient role, 404 for scoped missing resources, 409 for duplicate records, 413 for oversized bodies, 429 for rate limits, 503 for unavailable invitation delivery, and a generic 500 for unexpected failures. API IP, authentication IP, account, reset, and MFA limits use shared MongoDB buckets; an additional per-process burst limiter applies. No database error, password, token, or OTP is included in an error response.