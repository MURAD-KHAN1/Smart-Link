# Wifi-App

A multi-tenant ISP account and billing application for replacing manual customer, subscription and collection records. Existing modules include authentication, customer management, packages, subscriptions, transactional billing, proof review, credit allocation, reports and in-app financial notifications. Production release remains blocked. See [current validation and remaining work](docs/RELEASE-VALIDATION.md); older phase documents describe earlier implementation stages.

The app includes owner profile and security settings, business branding, and financial document generation. Owner email OTP recovery and encrypted backup tooling are available for future setup. See [Operations](docs/OPERATIONS.md) for delivery, OCR and backup restoration.

## Requirements and verified environment

Windows PowerShell, Node.js 24 LTS (verified 24.21.0), npm 11 (11.19.0), Git (2.55.0.windows.3). Node 24 remains a supported [LTS line](https://nodejs.org/en/about/previous-releases). Mobile uses Expo SDK 58, React 19.3 and React Native 0.88. Use [Expo Go for SDK 58](https://expo.dev/go).

MongoDB must support transactions: use a replica set or Atlas. A single standalone mongod is insufficient. No restaurant database or previous credentials are used.

## Run locally: three PowerShell terminals

The local development configuration has already been generated in ignored backend/.env without displaying its secrets. On a fresh checkout, run setup:dev once; it refuses to overwrite an existing file.

Terminal 1:

~~~powershell
Set-Location C:\Users\LENOVO\Desktop\Wifi-App\backend
npm ci
# Fresh checkout only:
npm run setup:dev
npm run db:dev
~~~

Keep this terminal running. db:dev starts a real single-node MongoDB replica set on loopback port 27017 using mongodb-memory-server. It downloads a MongoDB binary if necessary. **Its data is ephemeral and is lost when stopped.** It is for synthetic development data. If port 27017 is occupied, configure your own replica set instead.

Terminal 2:

~~~powershell
Set-Location C:\Users\LENOVO\Desktop\Wifi-App\backend
npm run dev
~~~

For a compiled run, use npm run build followed by npm start. Check http://localhost:4000/health. The API checks replica-set support and creates declared indexes before listening. It does not silently drop existing indexes or migrate existing data.

Terminal 3:

~~~powershell
Set-Location C:\Users\LENOVO\Desktop\Wifi-App\mobile
npm ci
Copy-Item .env.example .env
notepad .env
npm start -- --lan
~~~

Set EXPO_PUBLIC_API_URL to http://YOUR_COMPUTER_LAN_IP:4000/api. Find the Wi-Fi IPv4 address with Get-NetIPConfiguration. localhost on a phone means that phone, not this computer. Only the public API address belongs in EXPO_PUBLIC variables.

Use the phone and computer on the same trusted Wi-Fi network, allow the Node development processes through the Windows private-network firewall if prompted, and scan the Metro QR code with Expo Go (Android) or the iOS camera. Do not forward development ports through your router. Windows cannot run an iOS simulator; a physical iPhone with matching Expo Go can connect. On machines that block npm.ps1, use npm.cmd and npx.cmd; no execution-policy change is needed. Updated exact startup commands are in [release validation](docs/RELEASE-VALIDATION.md).

The local HTTP address is for development. Mobile release builds require HTTPS. Physical device behavior still requires manual verification; compilation is not a device test.

## Create the first owner

No owner account or password is supplied by the application. Provisioning is a local, development-only administrative command. Start the development database first.

~~~powershell
Set-Location C:\Users\LENOVO\Desktop\Wifi-App\backend
New-Item -ItemType Directory -Force -Path private | Out-Null
icacls private /inheritance:r /grant:r "$($env:USERDOMAIN)\$($env:USERNAME):(OI)(CI)F"
notepad private\provision-owner.json
~~~

Enter this shape in the editor, replacing the empty strings with your synthetic development organization, identity, and private passphrase:

~~~json
{
  "organizationName": "",
  "organizationSlug": "",
  "email": "",
  "name": "",
  "password": ""
}
~~~

The slug must be lowercase, 2–80 characters, with hyphens between words; password setup accepts 12–128 characters without truncation. Use fictitious identities, such as an address under example.test. Do not paste the passphrase into chat or put it in shell arguments.

~~~powershell
npm run provision:owner
Remove-Item -LiteralPath private\provision-owner.json
~~~

Sign in with organization code, email and password. Every owner must enroll a real TOTP authenticator and verify a code before receiving an authenticated session. Save the ten recovery codes in a password manager when shown. They are displayed once. Lost password recovery retains MFA; losing every MFA factor has no bypass.

## Invitations and resets in development

An authenticated owner can POST /api/auth/invitations with email and name; the API returns metadata, never the raw invitation token. Invite issuance and revocation are currently API-only. No customer management module has been built.

The explicit file delivery adapter writes private invitation/reset links under backend/private/outbox; it sends no email. Open a file locally in an editor, then paste the token into the Activate account or Reset password form. Do not print tokens in terminal logs or copy files into shared folders.

The default wifi-app:// links are for a development/standalone build registered with that scheme. Expo Go uses a Metro URL such as exp://YOUR_LAN_IP:8081/--/activate?token=...; use manual token entry or set APP_LINK_BASE_URL to your actual allowed HTTPS application link. No real delivery service is configured.

Forgot password always returns the same eligibility message. Successful reset revokes all existing sessions. Owner login uses restricted MFA challenges; TOTP/recovery secrets stay in memory on mobile, and refresh tokens use Expo SecureStore.

## Atlas alternative and missing production configuration

If you already have Atlas, create a dedicated development database user limited to wifi_app_dev and allow your current development IP. In Atlas Connect > Drivers, copy the URI into backend/.env locally; URL-encode the password and select /wifi_app_dev in the path. Never use the restaurant database/user or share the URI in chat. Atlas replica sets support the transactions used here.

Tests always launch their own isolated local replica set with a random wifi_app_test_* database. They never clean an external URI. Production requires a separate wifi_app_prod database, TLS, independent cryptographic signing/encryption keys, verified HTTPS/proxy configuration, least-privilege credentials, and a real delivery adapter. See backend/.env.production.example. Production startup deliberately fails closed until delivery is implemented.

## Checks

~~~powershell
Set-Location C:\Users\LENOVO\Desktop\Wifi-App\backend
npm run typecheck
npm run lint
npm run test:unit
npm run test:integration
npm run build
npm audit

Set-Location C:\Users\LENOVO\Desktop\Wifi-App\mobile
npm run typecheck
npm test
npx expo install --check
npx expo-doctor
npm audit
~~~

Read [the implementation report](docs/IMPLEMENTATION-REPORT.md) for executed results, all changed paths, progress estimates and limitations. Backend audit currently reports zero findings; mobile retains three moderate findings from one upstream minimatch advisory. No breaking audit fix was applied.

## Documentation

- [Architecture](docs/ARCHITECTURE.md) and [database](docs/DATABASE.md)
- [API contracts](docs/API.md) and [verified A2 reuse](docs/A2-REUSE.md)
- [Security](docs/SECURITY.md) and [production checklist](docs/PRODUCTION-CHECKLIST.md)
- [Roadmap](docs/ROADMAP.md)

No repository was pushed, service deployed, paid resource created, or real customer/payment data used.

For approved hosting and account setup, see the [Render production runbook](docs/RENDER.md).

For a time-limited synthetic classroom session, see the [classroom demo runbook](docs/CLASSROOM-DEMO.md).
