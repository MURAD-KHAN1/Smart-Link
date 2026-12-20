# Roadmap

## Phase 1B implemented

Database-backed, tenant-scoped authentication; stable session families and transactional refresh/replay handling; revocation and strict JWT verification; development owner provisioning; invitation/activation; password reset; mandatory owner MFA with recovery codes; real mobile sessions and role navigation; shared limits; audit events; isolated integration and mobile session tests.

## Finish release prerequisites

1. Perform Android and iOS Expo Go device walkthroughs, screen reader/large text/contrast checks, background/foreground checks and reboot/storage failure testing.
2. Replace local file delivery with a verified asynchronous invitation/reset transport and durable queue; remove the production startup blocker only after tests and operational review.
3. Define verified operator provisioning and lost-all-MFA-factor recovery, secret-key rotation, secure backup/restore, deployment proxy/TLS and tenant-specific database privileges.
4. Review migration against any existing data, multi-instance/load/chaos behavior and independent penetration testing. Resolve or explicitly assess the Expo fingerprint/minimatch advisory against the shipping dependency tree.
5. Add continuous integration with locked installs, type/lint/test/build/audit checks and a supported MongoDB replica set.

## Recommended next feature phase

After the above authentication acceptance checks, implement tenant-scoped customer and package management with owner-controlled access, validated integer minor-unit pricing and audit history. Define exactly which four-to-six business screens the assignment requires before adding navigation.

Then add subscriptions and expiry rules using UTC persistence and Asia/Karachi presentation, followed by private payment evidence and explicit owner reconciliation. Package/subscription/payment modules have not been implemented here.

Later receipt support must validate signatures, type/size/dimensions, use authenticated private retrieval, SHA-256 duplicate detection, transaction ID checks, idempotent atomic owner approval and financial audit history. AI/OCR may flag untrusted evidence for review; it must not certify payments or approve renewals. Use synthetic receipts during development and never send real receipts to external AI services without appropriate authorization.