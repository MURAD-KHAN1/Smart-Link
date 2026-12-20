# Production Checklist

Production release is blocked. `NODE_ENV=production` deliberately rejects startup because verified invitation/password-reset delivery is not implemented. This checklist records remaining work; completed authentication features do not establish production readiness. Do not remove the startup gate merely to deploy the development outbox.

## Identity and delivery blockers

- [ ] Implement and verify a real invitation/reset delivery adapter and asynchronous queue, including authenticated sender configuration, delivery failures, retry/idempotency policy, recipient privacy, link expiry, and abuse controls. Preserve the same forgot-password response and remove the current development inline-delivery timing distinction.
- [ ] Define controlled production organization/owner provisioning. The current owner command is development-only; public owner registration is not implemented.
- [ ] Define and test operator-assisted recovery for loss of both an owner's TOTP authenticator and all recovery codes: identity verification, approvals, secure reenrollment, session/challenge invalidation, and audit evidence. Password reset must not silently bypass MFA.
- [ ] Exercise enrollment, code replay rejection across challenges, recovery-code single use, invitation reissue/revocation, reset expiry, and account/organization disablement on real devices and deployment infrastructure.

## Infrastructure and secrets

- [ ] Provision a transaction-capable MongoDB replica set or supported sharded cluster with authentication, least-privilege credentials, network restrictions, TLS, monitored backups, and tested restoration. Standalone MongoDB cannot support these flows.
- [ ] Deploy and inspect unique/TTL indexes before opening traffic. Assess records eligible for TTL deletion before changing policy; deletion cannot be undone by increasing the TTL. Retain consumed refresh hashes until family expiry. Follow [MongoDB TTL guidance](https://www.mongodb.com/docs/manual/core/index-ttl/).
- [ ] Plan migration of any old session schema and indexes, invalidate legacy sessions, and initialize account authentication versions. Do not assume a model change updates existing records.
- [ ] Store independent signing/encryption keys in a secret manager. Establish rotation, key compromise response, encrypted-backup access, and recovery for MFA encryption keys. Verify local and deployed file permissions, including Windows ACLs; never print secrets or embed them in EXPO_PUBLIC values.
- [ ] Enforce HTTPS, exact HTTPS CORS origins, the expected production database name/TLS, and explicit trusted-proxy hops. Validate spoofed forwarding headers against the actual ingress topology before relying on IP limits.
- [ ] Protect development outbox and provisioning inputs during local use, then remove them according to a defined retention policy. Keep the raw bearer links and passwords outside logs, source control, screenshots, and deployment artifacts.

## Authorization, concurrency, and client behavior

- [ ] Verify every protected route reads current user, organization, family, authentication version, and required MFA state. Add tenant and resource-ownership checks to each new domain endpoint; navigation guards are not server authorization.
- [ ] Test multi-process rotation/replay and logout/reset races under load. Duplicate refresh consumes are intentionally treated as replay and revoke the whole family, including descendants. Confirm client refresh serialization and the sign-in-again behavior after a committed rotation response is lost.
- [ ] Test shared MongoDB per-IP/per-account counters across instances, fixed-window boundary bursts, unavailable counters, proxy behavior, and the separate per-process burst limiter.
- [ ] Validate SecureStore write/read/delete failures, interrupted rotation, foreground revocation checks, cold restore, offline sign-out, and logout-all failure messaging on Android/iOS. Follow [Expo SecureStore guidance](https://docs.expo.dev/versions/latest/sdk/securestore/); browser credential handling requires a separate reviewed design.
- [ ] Confirm server/app clock synchronization and bounded TOTP tolerance, plus rejection of repeated accepted time steps, against [RFC 6238](https://www.rfc-editor.org/rfc/rfc6238).

## Operations and verification

- [ ] Export security audit events to restricted external storage with a reviewed retention and tamper-evidence strategy. Current MongoDB AuditLog records can be modified by a database writer and are not tamper-proof.
- [ ] Define monitoring and alerts for replay, MFA/reset failures, rate-limit abuse, delivery errors, database/transaction failures, and suspicious tenant access. Drill incident response, credential rotation, backup restoration, and account recovery.
- [ ] Run the appropriate backend/mobile build, typecheck, lint, automated integration/concurrency checks, real-device acceptance checks, independent penetration testing, and infrastructure load/failover tests. Record actual results and remaining failures; this document makes no final test-pass claim.
- [ ] Re-run backend/mobile dependency audits and review the lockfiles. The implementation snapshot reported backend install audit 0 and mobile three moderate entries from one [minimatch advisory](https://github.com/advisories/GHSA-g3hv-75wg-m249), with zero high/critical findings. There was no compatible 10.x patch; the reviewed fingerprint path uses optimization level 1. Track upstream remediation, document reachability, and validate any major override rather than applying an automatic Expo downgrade.
- [ ] Implement and separately review later billing/payment/receipt security controls before enabling those features, including resource authorization, private evidence storage, upload validation/scanning, and appropriate retention.

See [SECURITY.md](SECURITY.md) for implemented behavior, concurrency semantics, and known limitations. Release approval requires evidence that these blockers have been resolved and the production startup gate has been changed only with the verified delivery implementation.
