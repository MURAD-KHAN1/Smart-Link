param(
  [string]$LanAddress,
  [string]$DataDirectory,
  [switch]$Restart
)
$ErrorActionPreference = 'Stop'
$mobile = Split-Path $PSScriptRoot -Parent
$backend = Join-Path (Split-Path $mobile -Parent) 'backend'
$runtime = Join-Path $mobile '.expo\wifi-app-lan'
$legacy = Join-Path $env:TEMP 'Wifi-App-Phase2-d58e0592'
$node = (Get-Command node.exe).Source

if (!$LanAddress) {
  $wifi = [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() |
    Where-Object { $_.NetworkInterfaceType -eq 'Wireless80211' -and $_.OperationalStatus -eq 'Up' }
  $addresses = @($wifi | ForEach-Object { $_.GetIPProperties().UnicastAddresses } |
    Where-Object { $_.Address.AddressFamily -eq 'InterNetwork' -and $_.Address.ToString() -notlike '169.254.*' } |
    ForEach-Object { $_.Address.ToString() } | Select-Object -Unique)
  if ($addresses.Count -ne 1) { throw 'Use -LanAddress with this laptop''s Wi-Fi IPv4 address.' }
  $LanAddress = $addresses[0]
}
$address = $null
if (![Net.IPAddress]::TryParse($LanAddress, [ref]$address) -or $address.AddressFamily -ne 'InterNetwork' -or
    [Net.IPAddress]::IsLoopback($address) -or $address.Equals([Net.IPAddress]::Any)) {
  throw 'Supply this laptop''s Wi-Fi IPv4 address.'
}

New-Item -ItemType Directory -Force -Path $runtime | Out-Null
$dataPathFile = Join-Path $runtime 'mongo-path.txt'
if (!$DataDirectory -and (Test-Path -LiteralPath $dataPathFile)) {
  $DataDirectory = (Get-Content -LiteralPath $dataPathFile -Raw).Trim()
  if (!(Test-Path -LiteralPath $DataDirectory)) { throw "Saved MongoDB directory is missing: $DataDirectory" }
}
if (!$DataDirectory) {
  $DataDirectory = if (Test-Path -LiteralPath (Join-Path $legacy 'mongo\WiredTiger')) {
    Join-Path $legacy 'mongo'
  } else { Join-Path $runtime 'mongo' }
}
$DataDirectory = [IO.Path]::GetFullPath($DataDirectory)

$api = "http://${LanAddress}:4000"
$metro = "http://${LanAddress}:8081"
$settings = Join-Path $runtime 'backend.env'
if (!(Test-Path -LiteralPath $settings)) {
  $oldSettings = Join-Path $legacy 'backend.env'
  $keys = if (Test-Path -LiteralPath $oldSettings) {
    Get-Content -LiteralPath $oldSettings | Where-Object { $_ -match '^(JWT_ACCESS_SECRET|MFA_ENCRYPTION_KEY)=[a-f0-9]{64}$' }
  }
  if (@($keys).Count -ne 2) {
    $keys = & $node -e "for (const name of ['JWT_ACCESS_SECRET','MFA_ENCRYPTION_KEY']) console.log(name+'='+require('node:crypto').randomBytes(32).toString('hex'))"
    if ($LASTEXITCODE -ne 0) { throw 'Could not generate local backend keys.' }
  }
  $keys | Set-Content -LiteralPath $settings -Encoding ASCII
}

# Select the isolated database explicitly, even if backend/.env points elsewhere.
$env:NODE_ENV = 'development'
$env:PORT = '4000'
$env:BIND_HOST = '0.0.0.0'
$env:MONGODB_URI = 'mongodb://127.0.0.1:27182/wifi_app_dev?replicaSet=wifiPhase2'
$env:CORS_ORIGINS = "http://localhost:8081,http://127.0.0.1:8081,$metro"
$env:DOTENV_CONFIG_PATH = $settings
$env:DOTENV_CONFIG_QUIET = 'true'
$env:DOTENV_CONFIG_OVERRIDE = 'true'
$env:DELIVERY_MODE = 'disabled'
$env:OWNER_EMAIL_PROVIDER = 'disabled'
$env:EXPO_PUBLIC_API_URL = "$api/api"
$env:EXPO_PUBLIC_WEB_API_URL = "$api/api"
$env:REACT_NATIVE_PACKAGER_HOSTNAME = $LanAddress
foreach ($name in 'EXPO_OFFLINE','EXPO_NO_CLIENT_ENV_VARS','EXPO_TOKEN','EXPO_PACKAGER_PROXY_URL','EXPO_PUBLIC_WEB_HOST','RESEND_API_KEY','EMAIL_FROM') {
  Remove-Item "Env:$name" -ErrorAction SilentlyContinue
}
$env:EXPO_NO_DOTENV = '1'

function Get-Listener([int]$Port) {
  foreach ($line in (netstat -ano -p TCP)) {
    if ($line -match "^\s*TCP\s+\S+:${Port}\s+\S+\s+LISTENING\s+(\d+)\s*$") {
      return [int]$Matches[1]
    }
  }
}

function Start-LanService([string]$Name, [string]$Directory, [string[]]$Arguments) {
  Start-Process -FilePath $node -WorkingDirectory $Directory -ArgumentList $Arguments -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput (Join-Path $runtime "$Name.log") -RedirectStandardError (Join-Path $runtime "$Name.err")
}

function Wait-Ready([string]$Name, [scriptblock]$Probe) {
  $deadline = (Get-Date).AddSeconds(45)
  do {
    if (& $Probe) { return }
    Start-Sleep -Milliseconds 500
  } while ((Get-Date) -lt $deadline)
  throw "$Name did not become ready. See $runtime for service logs."
}

# Check Expo sign-in before touching running services.
Push-Location $mobile
try {
  $account = (& $node node_modules/expo/bin/cli whoami | Select-Object -Last 1).Trim()
  if ($LASTEXITCODE -ne 0 -or !$account -or $account -match 'not logged in|not signed in') {
    throw 'Run npx.cmd expo login in mobile with the same Expo account as the iPhone.'
  }
} finally { Pop-Location }

$launches = @(
  @{ Name = 'api'; Port = 4000; Directory = $backend; Arguments = @('--import','tsx','src/server.ts') },
  @{ Name = 'expo'; Port = 8081; Directory = $mobile; Arguments = @('node_modules/expo/bin/cli','start','--go','--lan','--port','8081','--clear') }
)
foreach ($service in $launches) {
  $recordFile = Join-Path $runtime "$($service.Name).json"
  $listener = Get-Listener $service.Port
  if (!$listener) { continue }
  $record = if (Test-Path -LiteralPath $recordFile) { Get-Content -LiteralPath $recordFile -Raw | ConvertFrom-Json }
  $running = Get-Process -Id $listener
  if (!$record -or $record.id -ne $listener -or $record.started -ne $running.StartTime.ToFileTimeUtc().ToString()) {
    throw "Port $($service.Port) is occupied by PID $listener. This script only restarts listeners it started."
  }
  if ($Restart -or $record.lan -ne $LanAddress) {
    Stop-Process -Id $running.Id
    $running.WaitForExit(5000) | Out-Null
  }
}

$mongoListener = Get-Listener 27182
if (!$mongoListener) {
  Start-LanService 'mongo' $backend @('--import','tsx','scripts/lan-fixtures.ts','db',('"' + $DataDirectory + '"')) | Out-Null
}
Push-Location $backend
try {
  if ($mongoListener) {
    & $node --import tsx scripts/lan-fixtures.ts ping $DataDirectory
    if ($LASTEXITCODE -ne 0) { throw 'The running MongoDB does not match the selected isolated database.' }
  } else {
    Wait-Ready 'Isolated MongoDB' { & $node --import tsx scripts/lan-fixtures.ts ping $DataDirectory 2>$null | Out-Null; $LASTEXITCODE -eq 0 }
  }
  $DataDirectory | Set-Content -LiteralPath $dataPathFile
  & $node --import tsx scripts/lan-fixtures.ts seed (Join-Path $runtime 'fixtures.credentials.json')
  if ($LASTEXITCODE -ne 0) { throw 'Could not prepare the isolated synthetic fixtures.' }
} finally { Pop-Location }

foreach ($service in $launches) {
  if (Get-Listener $service.Port) { continue }
  $app = Start-LanService $service.Name $service.Directory $service.Arguments
  @{ id = $app.Id; started = $app.StartTime.ToFileTimeUtc().ToString(); lan = $LanAddress } |
    ConvertTo-Json | Set-Content -LiteralPath (Join-Path $runtime "$($service.Name).json")
  if ($service.Name -eq 'api') {
    Wait-Ready 'LAN API' { try { (Invoke-RestMethod "$api/health" -TimeoutSec 2).status -eq 'ok' } catch { $false } }
  }
}

Wait-Ready 'LAN API' { try { (Invoke-RestMethod "$api/health" -TimeoutSec 2).status -eq 'ok' } catch { $false } }
Wait-Ready 'Expo Go' {
  try {
    $manifest = Invoke-RestMethod "$metro/" -TimeoutSec 3 -Headers @{
      'expo-platform'='ios'; Accept='application/expo+json'; 'expo-protocol-version'='0'
    }
    $manifest.extra.expoGo.username -eq $account -and $manifest.extra.expoClient.hostUri -eq "${LanAddress}:8081"
  } catch { $false }
}

Push-Location $mobile
try {
  @"
const fs = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const expo = createRequire(resolve('node_modules/expo/node_modules/@expo/cli/build/src/utils/qr.js'));
const qr = expo('toqr').toQR('exp://${LanAddress}:8081');
const { PNG } = require('pngjs');
const side = Math.sqrt(qr.length), margin = 4, scale = 10, width = (side + 2 * margin) * scale;
const image = new PNG({ width, height: width });
image.data.fill(255);
for (let row = 0; row < side; row++) {
  for (let column = 0; column < side; column++) {
    if (!qr[row * side + column]) continue;
    for (let y = 0; y < scale; y++) {
      for (let x = 0; x < scale; x++) {
        const offset = (((row + margin) * scale + y) * width + (column + margin) * scale + x) * 4;
        image.data.fill(0, offset, offset + 3);
      }
    }
  }
}
fs.writeFileSync('.expo/wifi-app-expo-go-qr.png', PNG.sync.write(image));
"@ | & $node -
  if ($LASTEXITCODE -ne 0) { throw 'Could not write the Expo Go QR code.' }
} finally { Pop-Location }
Write-Host "Browser  $metro"
Write-Host "API      $api/api"
Write-Host "Expo Go  exp://${LanAddress}:8081"
Write-Host "QR image $(Join-Path $mobile '.expo\wifi-app-expo-go-qr.png')"
