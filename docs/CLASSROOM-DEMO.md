# Smart-Link classroom demo

The classroom entrypoint uses a separate, empty `wifi_app_demo` database. On first startup it creates one synthetic organization, two restricted logins, a package, an active subscription, and a training invoice. Restarts preserve classroom work. The demo rejects an unmarked database containing existing records and requires the same seed credentials on subsequent starts. Start another clean demo in a fresh dedicated database deployment if the account credentials or instructor authenticator are lost. Keep production credentials and customer records out of the classroom environment.

## Render settings

| Setting | Value |
| --- | --- |
| Blueprint Path | `render.demo.yaml` |
| Service | `smart-link-classroom-demo` |
| Compute | Free, with auto-deploy off |
| Runtime / root | Node 24.21.0 / `backend` |
| Build command | `npm ci --include=dev && npm run build` |
| Start command | `npm run start:demo` |
| Health check | `/ready` |
| API URL | `https://<assigned-render-host>/api` |
| Environment | `NODE_ENV=demo`, `BIND_HOST=0.0.0.0`, `HTTPS_ENFORCED=true`, `DELIVERY_MODE=disabled`, `OWNER_EMAIL_PROVIDER=disabled`, `SESSION_TTL_DAYS=1` |

Render supplies `PORT`. Use a new Blueprint with the classroom path and review its resources before starting it. The existing `render.yaml` is the production Blueprint. The Free web service can sleep after idle periods and take time to wake. Open `/ready` before class. [Render Blueprint setup](https://render.com/docs/infrastructure-as-code) and [Free instance limitations](https://render.com/docs/free).

Set these values in Render from the [backend demo template](../backend/.env.classroom.example):

- `MONGODB_URI` must point to a new, authenticated, transaction-capable replica set with validated TLS and the database path `/wifi_app_demo`. An eligible Atlas Free cluster is an option. Use a dedicated database user scoped to that database. Allow only the reviewed Render egress ranges in the database network access list. Leave chargeable features off. [Atlas Free cluster setup](https://www.mongodb.com/docs/atlas/tutorial/deploy-free-tier-cluster/).
- `JWT_ACCESS_SECRET` and `MFA_ENCRYPTION_KEY` are separate random 32-byte values encoded as 64 hex characters. `DEMO_OWNER_PASSWORD` and `DEMO_CUSTOMER_PASSWORD` are independently generated passwords of at least 20 characters. Keep all four in the secret store.
- `DEMO_EXPIRES_AT` is the UTC classroom end time in ISO 8601 format, within the next 14 days. After that time the API rejects requests and readiness returns 503.
- `CORS_ORIGINS` is the exact HTTPS origin, such as `https://smart-link-classroom-demo.onrender.com`, without a path or trailing slash. Put `TRUST_PROXY_HOPS=1` only for a verified single-hop ingress that overwrites client forwarding headers. Confirm the actual hop count and HTTPS behavior from outside Render before sharing access. [Express proxy configuration](https://expressjs.com/guide/behind-proxies/).

## Expo Go and Android APK

From `mobile`, use the installed Expo SDK 58 dependencies. Set these PowerShell variables for an approved test session, replacing the hostname with the actual Render assignment. Existing local environment files can stay in place.

```powershell
$env:EXPO_PUBLIC_CLASSROOM_DEMO = 'true'
$env:EXPO_PUBLIC_API_URL = 'https://smart-link-classroom-demo.onrender.com/api'
npm.cmd ci
npx.cmd expo start --go --lan
```

Use an Expo Go version compatible with SDK 58. The phone and Metro host need local connectivity for this Expo Go command. The application itself sends HTTPS requests to Render. If the Android APK is installed, Metro is unnecessary. The URL and build flag are public app configuration. Keep credentials in the backend secret store. [Expo environment variables](https://docs.expo.dev/guides/environment-variables/).

For the installable APK, create or link a **separate classroom Expo project** after approval. Set the local and EAS `preview` values for `EXPO_PUBLIC_API_URL` and `CLASSROOM_EAS_PROJECT_ID` to the assigned HTTPS URL and that project's ID. The `classroom-demo` profile sets the demo flag, uses internal distribution, and builds an APK for Android package `com.smartlink.classroomdemo`. In the Expo project settings, disable **Unauthenticated access to internal builds**. With authorized free build quota available, run:

```powershell
npx.cmd eas-cli build --platform android --profile classroom-demo
```

Use the signed APK for privately authorized classroom devices. The build does not require a Play Store release. [Expo APK profile](https://docs.expo.dev/build-reference/apk/) and [Expo internal distribution](https://docs.expo.dev/build/internal-distribution/).

## Classroom walkthrough

1. Sign in to organization `smart-link-classroom`. Use `owner@classroom.example.test` for the instructor and `customer@classroom.example.test` for the learner. Distribute the two passwords separately to authorized participants only. The instructor enrolls a TOTP authenticator on first sign-in and uses fresh codes when prompted.
2. Open both dashboards. From the customer invoice, submit a simulated amount. The server creates a marked sample proof for the instructor's review. From the owner view, inspect the sample, record a simulated approval, and check the updated invoice and ledger. No wallet, bank, upload or OCR service is needed. Keep any descriptions and notes synthetic.
3. Account creation, activation, recovery, password changes, profile uploads and receiving-account edits are closed in the demo. Use the existing invoice, subscription and manual billing actions for exercises. Background billing and email workers are absent from classroom startup.
4. After class, stop the demo service, revoke its dedicated database credentials and remove demo resources according to the approved cleanup plan.
