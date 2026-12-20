# Database

## Environment isolation

`MONGODB_URI` is required and must select the environment's database explicitly:

| Environment | Required database name |
| --- | --- |
| Development | `wifi_app_dev` |
| Test | `wifi_app_test_<unique suffix>` |
| Production | `wifi_app_prod` |

The previous restaurant application's database must never be used. Database credentials belong only in ignored local environment files. Production additionally requires TLS and is currently blocked by the missing real account-delivery adapter.

Startup connects with a bounded selection timeout and checks MongoDB's `hello` response for a replica set or sharded cluster. A standalone MongoDB server is rejected: authentication, provisioning, activation, reset, and MFA operations depend on transactions.

From `backend/`, `npm run db:dev` starts a loopback-only, single-node `mongodb-memory-server` replica set on port 27017. It is explicitly ephemeral: stopping it discards its data. Keep it running in a separate terminal while using the API. A persistent local replica set or an independently configured Atlas deployment is an alternative; no external account is created by this project.

Integration tests create their own temporary replica set and randomly suffixed `wifi_app_test_...` database. Their cleanup targets that internally generated database; it must never be redirected to user data.

## Implemented collections

All document IDs are MongoDB ObjectIds except the hashed string key of `ratelimitbuckets`. Standard model timestamps are UTC `createdAt`/`updatedAt`; audit events have only `createdAt`, and rate buckets store their window expiration.

| Model / collection | Stored data and constraints | Declared indexes beyond implicit `_id` |
| --- | --- | --- |
| `Organization` / `organizations` | Name, lowercase slug, `ACTIVE\|SUSPENDED` status | Unique `slug` |
| `User` / `users` | Tenant ID, lowercase email, name, `OWNER\|CUSTOMER` role, `INVITED\|ACTIVE\|DISABLED` status, required Argon2id hash, authentication version, MFA state | `organizationId`; unique `(organizationId,email)` |
| `Session` / `sessions` | Stable refresh family: user/tenant IDs, authentication version, MFA verification flag, absolute expiry, revocation/replay timestamps, rotation counter | `userId`; `organizationId`; one TTL index on `expiresAt` |
| `RefreshToken` / `refreshtokens` | SHA-256 token hash, stable session ID, family expiry, consumption timestamp | Unique `tokenHash`; `sessionId`; TTL `expiresAt` |
| `Invitation` / `invitations` | Tenant ID, issuing owner ID, email/name, SHA-256 token hash, expiry, consumption/revocation timestamps | Unique `tokenHash`; unique `(organizationId,email)`; TTL `expiresAt` |
| `PasswordReset` / `passwordresets` | Tenant/user IDs, SHA-256 token hash, captured authentication version, expiry/consumption timestamps | Unique `tokenHash`; `userId`; TTL `expiresAt` |
| `MfaChallenge` / `mfachallenges` | Tenant/user IDs, SHA-256 restricted token hash, captured version, enrollment flag, encrypted pending secret, attempts, expiry/consumption | Unique `tokenHash`; `userId`; TTL `expiresAt` |
| `AuditLog` / `auditlogs` | Event name, optional tenant/actor IDs, optional target ID, creation time | `organizationId`; `(organizationId,createdAt descending)` |
| `RateLimitBucket` / `ratelimitbuckets` | SHA-256 identity plus fixed window in `_id`, atomic count, window expiration | TTL `expiresAt` |

Every TTL index uses `expireAfterSeconds:0`. In particular, Session declares exactly one expiry index; the old duplicate declaration has been removed from source. Expiration is checked in application queries, because MongoDB's background TTL deletion is asynchronous.

Startup explicitly creates declared indexes after confirming transaction support. It does not run destructive `syncIndexes`, remove legacy indexes, or migrate existing data. Index verification results belong in the executed test report; this document describes the declared schema, not a claim about an external database.

## Authentication integrity

Session `_id` is the stable family identifier carried in the JWT's `sid`. Refresh rotation updates this shared session document inside a transaction, consumes one ledger entry, and inserts one replacement. Conflicting rotations serialize through the same family write. A consumed-token replay revokes the family, including any descendant token.

Family expiry is absolute: `SESSION_TTL_DAYS` defaults to 30 days, and replacement refresh tokens retain the original `expiresAt`. Rotation does not extend lifetime. Consumed token hashes remain until that expiry so replay can still be detected. Access-token expiry is capped by both `JWT_ACCESS_TTL_SECONDS` (maximum 900 seconds) and the family's remaining lifetime.

User `authVersion` is copied into sessions and JWTs. Password reset, logout-all, and first MFA enrollment increment it and revoke existing sessions. Protected requests check the persisted session, user, tenant, status, role, MFA requirement, and version.

Invitation activation atomically consumes the invitation and creates a customer in its stored organization. Unique tenant/email prevents duplicate accounts. Reissue replaces the previous invitation token. Password reset atomically consumes the token, checks its captured version, updates the Argon2id hash, invalidates other resets, and revokes sessions.

Active and pending MFA secrets use AES-256-GCM with independent `MFA_ENCRYPTION_KEY`; the envelope stores a version, random IV, authentication tag, and ciphertext. Recovery codes have 128 random bits and are stored only as SHA-256 hashes. Verification atomically advances the last accepted TOTP counter; recovery atomically pulls one code hash. Sensitive user fields and one-time-token hashes are excluded from default selection and public DTOs.

Audit events participate in the transaction for provisioning, activation, reset completion, MFA completion, and core session operations where specified in the services. There is no API to alter audit events, but database-level immutability, retention/export, and tamper-evident storage remain future operational work. Audit logs contain identifiers and event names, not credential payloads.

## Existing-data migration

This schema replaces the old per-token Session design. Existing sessions do not have the new family/version/MFA fields, and old indexes such as a unique `refreshTokenHash` index can conflict with new inserts.

No user database was migrated or cleared during implementation. Before applying this version to an existing installation, back up the database and review a migration in staging. Retire legacy sessions and require fresh login, remove obsolete session indexes through an approved migration, and initialize required authentication-version/MFA fields for existing users. Review existing records before creating unique indexes. Do not run destructive cleanup against an unverified URI. Automated migration and rollout tooling are not implemented.

## Future business schemas

Packages, subscriptions, payments, and notifications remain unimplemented. Their future tenant-owned records must carry `organizationId`; customer-owned resources also need explicit user ownership checks. Store PKR amounts in integer paisa and timestamps in UTC; render dates in the user's timezone.

The payment design must include private evidence metadata, SHA-256 image hashes, unique transaction/idempotency constraints, authorized atomic subscription renewal, and durable financial audit history. Real financial data, receipt storage, OCR/AI review, and payment processing are outside this phase.