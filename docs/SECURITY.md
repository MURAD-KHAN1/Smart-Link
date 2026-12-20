# Security

This repository implements an authentication foundation for development and review. It is not a production-ready deployment or an independent security certification. Production startup is deliberately blocked until a verified invitation and password-reset delivery adapter is implemented, even when the other production environment checks pass.

## Authentication and tenant boundaries

- Passwords use Argon2id with 19456 KiB memory, two iterations, and parallelism one. Newly activated/provisioned accounts require passwords of 12-128 characters. Password hashes are excluded from ordinary model selections and response DTOs.
- Login resolves an explicit organization slug and then the email within that organization. Unknown users still perform password verification against a dummy hash; invalid credentials, disabled accounts, and suspended organizations receive the same credential error.
- Access JWTs use HS256 with a validated issuer, audience, expiry, issued-at time, subject, session ID, organization, role, and authentication version. Access lifetime is at most 15 minutes and never exceeds the session family's remaining absolute lifetime.
- Every authenticated API request checks the current Session, User, and Organization in MongoDB. Signature verification alone is insufficient: revoked/expired sessions, disabled users, suspended organizations, changed roles, authentication-version mismatches, and missing required MFA are rejected. Database failures do not grant access.
- Owners must complete MFA in every environment, including development. An unenrolled owner receives an enrollment challenge after password verification, rather than an authenticated session. Enrolled users also require MFA.
- Role checks are followed by organization-scoped resource lookups. For example, the owner customer endpoint includes the authenticated organization in its database filter and returns 404 for a customer outside that scope. Client-supplied role or organization identity cannot change the authenticated identity.

## Sessions, rotation, and concurrency

Refresh tokens contain 48 random bytes; only SHA-256 hashes are persisted. One stable Session document represents a token family. A separate RefreshToken ledger retains consumed hashes until that family's absolute expiry. The default lifetime is 30 days, configurable downward; rotating a token does not extend it.

Rotation uses a MongoDB transaction to write the stable family, atomically consume the presented ledger entry, and insert its replacement. Replaying a consumed token transactionally revokes the same stable family. Those writes conflict with concurrent rotations, so transaction retries serialize the decisions; descendants of a revoked family fail both refresh and access-token checks.

Duplicate refresh requests therefore revoke the family, even when they arise from a legitimate retry. The mobile SessionManager shares a refresh promise, serializes secure-storage writes, checks session generations, and reuses a completed rotation for delayed 401 responses. A lost response after a committed rotation can require signing in again; the server does not provide an idempotent refresh-retry grace period.

Logout revokes the family associated with the supplied refresh token, including when that token was previously consumed. Logout-all increments the user's authentication version and revokes their families transactionally. Password reset also increments the version and invalidates existing sessions and outstanding reset capabilities. These changes reject already-issued access tokens on their next server check. A request already authorized before a concurrent revocation can still finish; revocation does not cancel an operation already in progress.

## Invitations, reset, and MFA

Owner provisioning is a development-only local command, not a public registration endpoint. Owners can issue tenant-bound customer invitations. Activation consumes a hashed, expiring invitation and creates an ACTIVE CUSTOMER in one transaction; callers cannot choose a different tenant or role. Reissue replaces the invitation token, and owners can revoke pending invitations.

Password-reset requests use a uniform 202 message. Reset capabilities are hashed, expiring, single-use, tenant-bound, and tied to the user's authentication version. The development request path performs local delivery inline for eligible accounts, so response timing can still reveal account eligibility. A production delivery queue must remove that distinction and be assessed for enumeration resistance.

MFA uses six-digit TOTP codes with a 30-second step and bounded time tolerance. The verifier rejects previously accepted user time steps, including across separate login challenges. Challenges are hashed, expire within five minutes, and allow at most five code/recovery attempts. Enrollment consumes its challenge, enables MFA, advances the authentication version, and revokes prior families. TOTP secrets are encrypted with AES-256-GCM using an independent encryption key. The one-use rule follows the [TOTP specification, RFC 6238](https://www.rfc-editor.org/rfc/rfc6238).

Enrollment returns ten recovery codes once; only their hashes are stored. Recovery requires a password-authenticated challenge and transactionally consumes both that challenge and one matching recovery-code hash. TOTP/challenge state is committed before session issuance; a later issuance failure can require another login and a new TOTP code. There is no implemented operator recovery process for an owner who loses both the authenticator and every recovery code. Password reset does not disable MFA. Identity verification, approval, secure reenrollment, revocation, and auditing for that case remain release blockers.

## Database and expiry

Startup requires a transaction-capable MongoDB replica set or sharded cluster and checks the server topology before listening. A standalone local MongoDB server is insufficient. Unique and TTL indexes are explicitly created at startup; verify their deployment before accepting traffic. Multi-document guarantees depend on the database transaction configuration, as described in the [MongoDB transaction documentation](https://www.mongodb.com/docs/manual/core/transactions/).

Session, refresh-ledger, invitation, reset, MFA-challenge, and rate-limit records use TTL cleanup where defined. Authorization checks expiry timestamps directly and never waits for background deletion. TTL removal is asynchronous and irreversible without a suitable backup. Creating or shortening an index can make existing documents eligible for deletion; increasing it later does not restore deleted data. Do not shorten consumed refresh-ledger retention below the family's absolute lifetime. Review affected records and restore procedures before changing expiry policy. See [MongoDB TTL behavior](https://www.mongodb.com/docs/manual/core/index-ttl/).

The new stable-family schema is incompatible with old per-token Session records. An existing installation needs a reviewed migration that invalidates old sessions, handles obsolete indexes, and initializes account authentication versions; changing TypeScript schemas alone does not migrate stored data.

## Limits, validation, and logging

Shared MongoDB fixed-window counters enforce IP and account limits across API processes. Defaults are:

| Scope | Limit |
| --- | --- |
| All API requests, per IP | 300 per minute |
| Authentication routes, per IP | 100 per 15 minutes |
| Login, per organization/email digest | 10 per 15 minutes |
| Password-reset request, per organization/email | 5 per 15 minutes |
| MFA challenge | 10 per challenge lifetime, with at most five verification attempts |
| MFA user | 10 per 15 minutes |

A separate per-process API limiter provides burst protection. Shared-counter errors fail closed. Fixed windows permit bursts across window boundaries; production proxy-hop configuration, capacity, abuse detection, and distributed-load behavior still need operational validation.

Helmet, exact CORS origins, a 16 KiB JSON-body limit, Zod body allowlists, declared query allowlists, and centralized safe errors are implemented. CORS does not authorize an API caller. Request logging records method, path without query, request ID, and status; bodies, headers, exception details, and credential-bearing query strings are excluded. The safe duplicate-key, validation/cast, and parser-error mappings adapt the inspected A2 error middleware; see [A2 reuse details](A2-REUSE.md).

AuditLog stores security-event names, organization/actor/target references, and creation times. It does not store passwords or raw capabilities. These records are ordinary database documents: they are not signed, append-only storage, or tamper-proof against database administrators or an attacker with write access. External restricted audit export, retention, monitoring, and incident response remain operational work.

## Secrets and mobile storage

The development setup command generates independent random signing and MFA-encryption keys in the ignored local `backend/.env`, refuses to overwrite an existing configuration, and does not print key values. Configuration rejects missing, malformed, repeated/obvious, or identical keys. Review actual filesystem permissions, especially Windows ACLs; keep configuration, provisioning inputs, and development outbox files out of version control and shared logs. Secret-manager provisioning, key rotation, and encrypted-backup key handling remain deployment requirements. MFA ciphertext cannot be recovered if its encryption key is lost.

The explicit development delivery adapter writes raw invitation/reset links to a private local outbox and applies OS permission restrictions. These files contain bearer capabilities and recipient addresses. They are not email delivery; remove provisioning inputs after use and define outbox cleanup. No SMTP/provider adapter is implemented. `DELIVERY_MODE=disabled` does not make production usable.

Native refresh tokens use Expo SecureStore with the configured device-only/unlocked keychain accessibility; access tokens remain in memory. SecureStore failures are surfaced instead of falling back to plain storage. Platform backup, restore, and storage-error behavior require device testing against the [official Expo SecureStore documentation](https://docs.expo.dev/versions/latest/sdk/securestore/). Browser support needs a separate reviewed credential-storage design.

## Dependency review snapshot

On 2026-12-01 the backend installation reported zero audit vulnerabilities. The mobile audit reported three moderate dependency entries and zero high/critical findings, all tracing to one minimatch advisory through Expo 58.1.0 -> @expo/fingerprint 0.22.0 -> minimatch 10.2.6. These are observations during implementation, not a final release audit or security guarantee.

[GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249) identifies affected versions from 7.0.0 through versions below 11.0.1. No patched 10.x version was published at review time, and fingerprint's declared range is ^10.2.6. The installed fingerprint matchers use the default optimization level 1; the advisory requires level 2 or higher, so this reviewed call path does not enable that mode. Track the upstream fix and reassess if the call sites change. Do not blindly downgrade Expo or force a major minimatch override to silence the report. Re-run both audits and validate any dependency change before release.
