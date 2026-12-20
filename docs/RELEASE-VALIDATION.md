# Development validation — 7 December 2026

This is a partial completion record, not production certification. Existing uncommitted development work was preserved.

## Latest continuation results

Owner profile now supports name/contact edits, image replacement/removal, registered email/account dates, password changes, active-session revocation, appearance and billing notification preferences. Security notifications stay enabled. Fresh verification protects sensitive changes; owner passwords retain the twelve-character minimum and Argon2id hashing. Email changes are not offered without a verified-address-change workflow.

Business settings expose all requested text fields plus private logo/cover controls. Dashboards show real branding. New invoice and receipt records capture text/logo snapshots; document rendering uses those saved values after business edits. Legacy financial records without a snapshot retain their existing fallback behavior rather than inventing historical branding.

Owner email-code recovery now supports six-digit cryptographic OTPs, keyed hashes, five-minute code/reset expiry, five checks, sixty-second resend cooldown, request throttling, generic eligibility responses, single-use consumption, session/reset/OTP revocation, audit events and reset notifications. Resend is configurable; development delivery stays in the private outbox. No external email was sent. Production release remains blocked.

Encrypted manual backup, integrity verification and isolated restore commands are implemented. AES-256-GCM and restoration URI guards are tested. MongoDB tools and backup locations/keys are not configured here, so no actual backup, restoration or scheduled task is claimed. See [operations setup](OPERATIONS.md).

The owner document screen generates daily/monthly/yearly collection reports, current outstanding reports, customer financial statements and subscription activity history, in addition to existing invoice/receipt exports. PDFs include A4 pagination, fixed-width body text, business logos/contact information, document identifiers and footers. Saved invoices/receipts use saved branding; newly generated reports use current branding. Sharing/downloading remains supported by the existing mobile adapter. Printing is through the device's PDF reader/share destination. Unicode names still use an ASCII fallback; a fully embedded Unicode font and direct print integration remain future work.

Validation: **109 backend tests and 36 mobile tests passed** (145 total); backend lint and both TypeScript checks passed. New coverage includes profile security, business isolation, all six report types, branding preservation, OTP expiry/attempts/replay/session revocation, backup authentication/URI guards, synthetic OCR fallback and logo PDF pagination. These are automated/API tests, not physical-device UI tests. Existing financial/security regressions remain passing.

Android and iOS Hermes bytecode exports succeeded outside the sandbox. The installed compiler executed normally there; the earlier permission denial came from sandbox execution restrictions. No Windows security settings were disabled. Later JavaScript-only exports also succeeded. Mobile audit remains **26 moderate** findings through Expo fingerprint/minimatch tooling; no forced upgrades. Backend audit baseline is zero findings, and no backend dependency was added.

Unverified external work: Resend sender/key/inbox verification, actual Tesseract recognition, MongoDB utility installation and isolated restoration, daily backup task activation, consistent production backup/offsite strategy, physical Android/iPhone attachment/sharing/printing and LAN/tunnel sessions. Complete production deployment review, exhaustive device accessibility/animation testing and Unicode PDF rendering remain open. No commercial readiness claim is made. Exact setup and dependency paths are in [OPERATIONS.md](OPERATIONS.md).

The remaining sections below record the earlier baseline; this section supersedes their implementation-status statements.

## Exact PowerShell startup

Use three terminals. For a fresh checkout run `npm.cmd ci` in backend and mobile first. Generate backend configuration with `npm.cmd run setup:dev` only if it does not already exist. Never overwrite a configured environment.

```powershell
Set-Location C:\Users\LENOVO\Desktop\Wifi-App\backend
npm.cmd run db:dev
```

The helper database is ephemeral synthetic development storage. Existing persistent databases should retain their existing replica-set configuration instead.

```powershell
Set-Location C:\Users\LENOVO\Desktop\Wifi-App\backend
npm.cmd run dev
```

```powershell
Set-Location C:\Users\LENOVO\Desktop\Wifi-App\mobile
Get-NetIPConfiguration
# Replace with this computer's current Wi-Fi IPv4 address:
$lanAddress = '192.168.1.10'
Invoke-RestMethod "http://${lanAddress}:4000/health"
$env:EXPO_PUBLIC_API_URL = "http://${lanAddress}:4000/api"
$env:REACT_NATIVE_PACKAGER_HOSTNAME = $lanAddress
npx.cmd expo start --go --lan --clear
```

The optional `mobile/scripts/start-lan.ps1 -LanAddress <IPv4>` performs the same preflight when local script policy permits it. No firewall or database rules are changed. Check `/health` from the phone browser as well. Expo Go needs the SDK matching the installed project (58). Enable iOS Local Network permission. Re-run with the current address after Wi-Fi changes. A loading error before JS runs generally concerns Metro reachability; an API request failure after login concerns the separate backend connection.

For blocked LAN connectivity, `npx.cmd expo login` then `npx.cmd expo start --go --tunnel` is the SDK 58 Metro fallback. It requires account/network access and does not expose the backend. A phone outside the LAN needs a separately secured HTTPS development API. See [Expo connection troubleshooting](https://docs.expo.dev/troubleshooting/development-server-connection/). No tunnel or physical-device session was verified here.

## Executed checks

- Baseline backend: 99 tests passed using isolated synthetic replica sets; mobile: 36 tests passed.
- Both TypeScript checks passed.
- Post-change validation: 99 backend and 36 mobile tests passed again; both TypeScript checks and full backend lint passed.
- Full backend lint initially identified two control-character regex violations and unsafe test cleanup; these were corrected.
- Offline `expo install --check`: dependencies up to date; online check could not write the user Expo cache. Offline validation is limited.
- Metro traversed 1,516 modules; default Android export failed because execution of `hermesc.exe` was denied by this environment. This is not a JavaScript import error or a successful release build.
- JavaScript-only export succeeded for Android (1,516 modules) and iOS (1,521 modules), using `npx.cmd expo export --platform android --platform ios --no-bytecode --output-dir .expo-bundle-check`. Both bundles are about 3.1 MB. This debug validation does not change the configured release engine or prove Hermes/device startup.
- Audit: backend zero findings; mobile 26 moderate affected packages, stemming from minimatch advisories GHSA-g3hv-75wg-m249 and GHSA-c859-jr93-m5j4. npm reported no available fix. No forced upgrade was applied.

## Local OCR

Existing extraction covers reference, amount, ISO date, time, receiver, service and status; screening checks tenant references, exact hashes and a bounded perceptual comparison of 200 recent images. These warnings never verify bank settlement. Owners must explicitly confirm funds. Similar layouts can trigger false positives.

The free local Tesseract CLI needs installation by the technical administrator, including English trained data. Configure `TESSERACT_PATH` in backend/.env to its absolute executable path if it is absent from PATH, then restart the backend. Test `& 'C:\Program Files\Tesseract-OCR\tesseract.exe' --version` locally. No financial image goes to a third-party OCR API. This session did not install or execute Tesseract and does not claim actual OCR success. Unavailable/busy/failed OCR leaves manual review available. Limits include 1 MB input, 20 million decoded pixels, 8-second timeout, 12,000 output characters, two concurrent processes per API instance and one OpenMP thread per process. Multi-instance deployments need host-level CPU/memory quotas.

## Verified existing business behavior

Automated integration coverage verifies tenant isolation, role checks, session revocation, owner-assisted customer resets, protected uploads, duplicate payment references, transactional rollback, immutable closing records, partial payments, credit allocation and exactly-once renewal under retries. This is API regression coverage, not the complete requested physical-device workflow.

The PDF renderer now has an A4 navy header, blue divider, alternating rows and fixed confidential/page footers. It retains ASCII fallback and existing protected export access. It is not yet the requested fully branded Unicode table/document suite.

## Outstanding implementation and release blockers

The full request remains unfinished: complete owner profile/security/session UI; editable business branding and historical branding snapshots; five-minute owner email OTP with verified delivery; complete notification search/navigation/scheduling; encrypted scheduled backup tooling and isolated restoration; full premium document templates, logos, Unicode and printing; exhaustive screen/accessibility/performance review; and the complete end-to-end mobile workflow.

Current reset delivery uses private development files, not real email. Production startup deliberately fails closed for delivery configuration. Keep production MFA, HTTPS, database TLS and separate secrets. External configuration still includes verified sender/provider credentials, transaction-capable production MongoDB, local OCR installation, private backup location/encryption keys, billing/notification job supervision and monitoring. No email, SMS, push, router control, payment-provider integration, database restoration or production deployment was verified. Backups must live outside Git and restoration tests must target an isolated database; local backups alone do not provide production disaster recovery.
