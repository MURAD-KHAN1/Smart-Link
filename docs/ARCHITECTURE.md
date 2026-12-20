# Architecture

The workspace contains an Expo Router/TypeScript native application in mobile, Express 5/TypeScript API in backend, and documentation in docs. Backend services own identity, organization status, role authorization and lifecycle transactions. Mobile does not infer roles from email or submit roles to authentication APIs.

## Backend

config validates environment-specific database names, independent signing/encryption keys, proxy/CORS/TLS settings and production release blockers. database connects only to a transaction-capable replica set, then creates declared indexes without dropping existing indexes.

models defines Organization, User, Session, RefreshToken, Invitation, PasswordReset, MfaChallenge, AuditLog and rate-limit bucket collections. routes validates exact request fields with Zod; services performs transactions and capability handling. middleware verifies both JWT claims and current database state. No arbitrary client object becomes a MongoDB query.

Session is one stable family document. RefreshToken stores each random token hash and whether it was consumed. Rotation consumes the current hash, writes the family and inserts the replacement in one transaction. Replay writes and revokes that same family, conflicting with concurrent rotation. Two overlapping refreshes may produce one HTTP success, followed by revocation caused by the duplicate. No replacement remains usable after replay. Mobile coordinates refresh requests to avoid this security consequence during normal use.

Access tokens contain session ID, user ID, tenant ID, role and authVersion. Every protected request checks a live matching session, active user and organization, current version and role, and MFA status. Logout-all and reset increment user authVersion and revoke families; a stale password/MFA request cannot create a usable replacement session.

Owner provisioning creates organization, owner and audit event transactionally from private local input. It is an explicit development command, never a public registration endpoint. Invitations can only create customers in their issuing organization. Password reset preserves MFA.

A restricted, password-verified owner challenge supports initial MFA enrollment or verification. Enrollment atomically installs an AES-GCM encrypted secret, accepts one TOTP step, hashes ten recovery codes, increments authVersion and revokes prior sessions. TOTP verification uses a monotonic per-user step check; recovery atomically removes one hash. There are no MFA disable/reset/regeneration endpoints.

## Mobile

app contains supporting authentication screens and role-protected owner/customer layouts. src/components provides accessible forms, password visibility, loading/status and reusable controls. src/features/auth contains validated forms, SessionManager, provider and shared account shell; src/services owns the public API client; src/state stores only non-sensitive appearance preferences.

The API client times out requests, normalizes safe errors and requires HTTPS for release builds. SessionManager injects API/storage dependencies for tests, stores access tokens only in memory and serializes SecureStore writes. A single shared refresh promise coordinates requests, while generation checks prevent late responses from restoring a signed-out identity. Failed server revocation is reported separately from successful local sign-out. Offline restoration keeps the encrypted refresh token for retry.

TanStack Query caches account data using tenant/user keys and clears on identity changes. App foreground activity checks current account authorization. Navigation guards use the backend role; API authorization remains the actual access boundary.

The appearance preference supports system, light and dark themes. Screens use safe areas, scrollable keyboard-aware forms and constrained content widths. No images or custom native modules were needed.

## Development boundaries

Local ephemeral development and randomly named isolated test replica sets are distinct. File delivery is an honest local outbox, not an email service. Its inline filesystem work leaves response-timing differences; production needs queued delivery. Production startup remains blocked. Native device/assistive technology checks, distributed-load testing, backups and independent security review remain release work.

The assignment currently has two core account shells. Login, activation, forgot/reset password and MFA are supporting flows. The requested four-to-six core business screens become meaningful only when later customer/subscription modules are authorized; this phase does not add empty business screens to meet a count.