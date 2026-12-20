# Recovery, OCR and backup operations

These are technical-administrator tasks. Branding and owner account settings are available from the owner menu. Infrastructure setup still needs a developer.

## Owner email recovery

Configure these in the private backend environment:

```dotenv
OWNER_EMAIL_PROVIDER=resend
RESEND_API_KEY=replace-locally
EMAIL_FROM=security@your-verified-domain.example
```

Use a verified sending domain and restricted sending key. The adapter calls the [Resend sending API](https://github.com/resend/resend-openapi/blob/main/resend.yaml) using HTTPS with an eight-second timeout. Provider quotas and terms may change; no paid plan is required by the code. Actual delivery and inbox placement were not tested. Production remains deliberately blocked even if these variables are present: invitation delivery and operational readiness must also be verified before that safeguard can be revised.

For synthetic development only, set `OWNER_EMAIL_PROVIDER=file` and `DELIVERY_MODE=file`. The existing ACL-protected `backend/private/outbox` contains development messages. For an OTP message, use the six-digit `token` query parameter from its local link as the code on the Owner email code recovery screen. Do not use that link as a reset authorization. OTPs and reset authorizations are never returned by the request endpoint or logged. Keep the outbox private and remove expired messages manually when no longer needed. No email is sent in file mode.

OTP codes expire in five minutes, permit at most five checks and have a 60-second resend cooldown. Successful verification exchanges the code for a five-minute single-use reset authorization held in mobile memory. A successful reset invalidates prior sessions, reset authorizations and OTPs; MFA enrollment remains intact. Recovery is limited to the registered owner address established during technical provisioning. There is no MFA bypass.

## Local OCR on Windows

1. Open the Windows build link on the [Tesseract installation page](https://tesseract-ocr.github.io/tessdoc/Installation.html), which points to [UB Mannheim](https://github.com/UB-Mannheim/tesseract/wiki). Choose its current 64-bit installer and include English language data. Windows builds are third-party distributions.
2. Run the downloaded installer interactively. Keep security protections enabled and choose a private machine installation location.
3. Verify the installed executable and English trained data:

```powershell
& 'C:\Program Files\Tesseract-OCR\tesseract.exe' --version
& 'C:\Program Files\Tesseract-OCR\tesseract.exe' --list-langs
```

4. Add `TESSERACT_PATH=C:\Program Files\Tesseract-OCR\tesseract.exe` to backend/.env and restart the API. Adjust the path to the actual installation.
5. The owner-authorized `GET /api/auth/finance/ocr/status` reports executable availability. It does not prove recognition quality or that a transfer settled. Test a synthetic screenshot through normal proof review before relying on extraction hints.

No OCR executable was installed here. A generated synthetic image tests unavailable-engine handling; existing screening tests exercise controlled provider text and warnings. No synthetic provider output is presented as real OCR. English/ISO-date extraction remains heuristic, especially with Urdu, rotated text and bank-specific layouts. Owner funds confirmation is mandatory.

## Encrypted backup setup

Install the free [MongoDB Database Tools](https://www.mongodb.com/docs/database-tools/installation/) separately. `mongodump` and `mongorestore` were unavailable during this run. Configure their absolute paths if they are absent from PATH. The scripts use [mongodump configuration files](https://www.mongodb.com/docs/database-tools/mongodump/) so source credentials stay out of process arguments. Temporary credentials receive private ACLs and are removed after the command.

Create two separate administrator-owned locations outside the repository, for example `D:\WifiAppBackups` and `C:\Users\LENOVO\WifiAppKeys`. Restrict both locations to the technical account using folder security settings. In a private terminal, create the key once; never overwrite an existing key:

```powershell
$keyFile = 'C:\Users\LENOVO\WifiAppKeys\backup.hex'
if (Test-Path -LiteralPath $keyFile) { throw 'Keep the existing backup key.' }
node.exe -e "require('node:fs').writeFileSync(process.argv[1],require('node:crypto').randomBytes(32).toString('hex'),{flag:'wx',mode:384})" $keyFile
icacls.exe $keyFile /inheritance:r /grant:r "$($env:USERDOMAIN)\$($env:USERNAME):F"
```

Configure private backend/.env:

```dotenv
BACKUP_DIRECTORY=D:\WifiAppBackups
BACKUP_KEY_FILE=C:\Users\LENOVO\WifiAppKeys\backup.hex
BACKUP_RETENTION_DAYS=14
MONGODUMP_PATH=C:\Program Files\MongoDB\Tools\100\bin\mongodump.exe
MONGORESTORE_PATH=C:\Program Files\MongoDB\Tools\100\bin\mongorestore.exe
```

Adjust actual tool locations. From backend:

```powershell
npm.cmd run backup:create
npm.cmd run backup:verify -- wifi-TIMESTAMP-RANDOMHEX.enc
```

Use the exact generated filename printed by a successful backup. AES-256-GCM authenticates the content and metadata. Files have timestamps and unique names. The key stays outside both backup storage and Git. Rotation removes only matching old generated files after a successful write and integrity check. Nonzero exit codes indicate failure; configure your scheduler to alert on them. No credentials or database-tool error bodies are logged.

The current helper buffers archives in memory, caps the encoded payload at 256 MB and kills tools after ten minutes. Use it for development-scale datasets; provision sufficient RAM and disk. Retention multiplies storage use, and key loss makes backups unrecoverable. There is no included external/offsite copy. Local disk failure can destroy local backups, so this alone is not production disaster recovery. Independently encrypted offsite storage may have service costs.

**Consistency:** pause all writers and background billing jobs during a logical dump. A database-scoped mongodump without oplog replay does not provide a cross-collection transaction snapshot while writes continue. Production needs a separately validated maintenance/snapshot strategy, offsite copies, retention monitoring and measured recovery objectives.

## Isolated restore only

Start a separate synthetic local MongoDB on loopback port 27018. Never point this command at Atlas or the existing application database. Choose a fresh random suffix for every test:

```dotenv
RESTORE_TEST_URI=mongodb://127.0.0.1:27018/wifi_app_restore_test_1234567890abcdef
```

```powershell
npm.cmd run backup:restore-test -- wifi-TIMESTAMP-RANDOMHEX.enc
```

The helper authenticates/decrypts the entire backup before invoking mongorestore. It accepts only a credential-free numeric loopback URI, the restricted test name and no query options. It rejects targets with existing collections, remaps only the source namespace, never passes `--drop`, and stops on restore errors. A failed restore can leave a partial isolated test database; inspect it privately and choose a fresh name next time. Verify collection counts, indexes and synthetic financial totals separately. Real restoration was not performed here; only cryptography and URI guards were tested.

## Daily Windows scheduling

In Task Scheduler choose **Create Task** under the technical account, daily at an appropriate quiet time. Set **Do not start a new instance** for overlapping runs and enable failure retries and task history. Configure the action:

- Program: `C:\Program Files\nodejs\node.exe`
- Arguments: `"C:\Users\LENOVO\Desktop\Wifi-App\backend\node_modules\tsx\dist\cli.mjs" "C:\Users\LENOVO\Desktop\Wifi-App\backend\scripts\backup.ts" create`
- Start in: `C:\Users\LENOVO\Desktop\Wifi-App\backend`

Use the same account granted access to the key and backup directory. Task Scheduler must not display an interactive terminal. Test the task manually and review its exit status. No scheduled task was installed by this session. Production hosting should use a restricted systemd timer/container scheduler or equivalent, with the same working directory/environment, singleton execution, secured secrets, monitoring and external backups. Do not place secrets directly in scheduler arguments.

## Dependency and Hermes findings

The installed Hermes executable succeeds outside this sandbox. Full Android and iOS `.hbc` exports also succeeded outside the sandbox. No file unblocking, Defender exclusion, execution-policy change or compiler replacement was needed. This resolves the observed sandbox restriction, but does not constitute device testing.

`npm ls minimatch --all` finds `expo@58.1.1 → @expo/fingerprint@0.22.0 → minimatch@10.2.6`. The audit reports 26 moderate affected packages through this shared tooling path: `@expo/cli`, `@expo/devtools`, `@expo/dom-webview`, `@expo/fingerprint`, `@expo/log-box`, `@expo/metro-config`, `@expo/metro-runtime`, `@expo/router-server`, `@expo/vector-icons`, `babel-preset-expo`, `expo`, `expo-asset`, `expo-constants`, `expo-file-system`, `expo-font`, `expo-glass-effect`, `expo-image-loader`, `expo-image-picker`, `expo-keep-awake`, `expo-linear-gradient`, `expo-linking`, `expo-router`, `expo-secure-store`, `expo-sharing`, `expo-status-bar`, and `minimatch`.

The underlying findings are [glob expansion resource amplification](https://github.com/advisories/GHSA-g3hv-75wg-m249) and [literal escaping mismatch](https://github.com/advisories/GHSA-c859-jr93-m5j4). This installed path is Expo fingerprint/build tooling rather than a backend payment endpoint. The package is transitively installed through a production-declared dependency, so production-only installation does not by itself eliminate the finding. No exploit assessment of every Expo tool is claimed. npm reports no compatible available fix; a supported Expo dependency update is required. No forced major upgrade or override was applied.
