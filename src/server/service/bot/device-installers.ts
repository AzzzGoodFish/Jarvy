/** One-line installer scripts for `jarvy-agent` (zero-Node Go binary, A111) and `jarvy-node` (Node 22+ compute node, A115).
 * Self-signed HTTPS installs pin the Root CA SHA-256 fingerprint before downloading, and pass the pairing token via
 * `X-Pairing-Token` header rather than URL query parameters (P0 #4). */

const POSIX_ARG_PARSE = `SERVER=""
TOKEN=""
FINGERPRINT=""
for arg in "$@"; do
  case "$arg" in
    --server=*) SERVER="\${arg#--server=}" ;;
    --token=*) TOKEN="\${arg#--token=}" ;;
    --fingerprint=*) FINGERPRINT="\${arg#--fingerprint=}" ;;
  esac
done
if [ -z "$SERVER" ]; then
  PREV=""
  for arg in "$@"; do
    if [ "$PREV" = "--server" ]; then SERVER="$arg"; break; fi
    PREV="$arg"
  done
fi
if [ -z "$TOKEN" ]; then
  PREV=""
  for arg in "$@"; do
    if [ "$PREV" = "--token" ]; then TOKEN="$arg"; break; fi
    PREV="$arg"
  done
fi
if [ -z "$FINGERPRINT" ]; then
  PREV=""
  for arg in "$@"; do
    if [ "$PREV" = "--fingerprint" ]; then FINGERPRINT="$arg"; break; fi
    PREV="$arg"
  done
fi
if [ -z "$SERVER" ]; then
  for arg in "$@"; do
    case "$arg" in
      http://*|https://*) SERVER="$arg"; break ;;
    esac
  done
fi`;

const POSIX_PIN_CA = (label: string) => `CA_DER=""
CA_PEM=""
cleanup() { rm -f "$TMP" "$CA_DER" "$CA_PEM" 2>/dev/null || true; }
trap cleanup EXIT

CURL_EXTRA=""
case "$SERVER" in
  https://*)
    if [ -n "$FINGERPRINT" ]; then
      CA_DER="\${TMP}.root.der"
      CA_PEM="\${TMP}.root.pem"
      if [ -n "$TOKEN" ]; then
        curl -kfsSL -H "X-Pairing-Token: \${TOKEN}" "\${SERVER}/api/connection/root.crt" -o "$CA_DER"
      else
        curl -kfsSL "\${SERVER}/api/connection/root.crt" -o "$CA_DER"
      fi
      ACTUAL_FP=""
      if command -v openssl >/dev/null 2>&1; then
        ACTUAL_FP="$(openssl x509 -inform DER -in "$CA_DER" -noout -fingerprint -sha256 | sed 's/^.*=//' | tr '[:lower:]' '[:upper:]')"
        openssl x509 -inform DER -in "$CA_DER" -out "$CA_PEM"
      else
        echo "${label} install: openssl is required to verify self-signed root certificate fingerprint" >&2
        exit 1
      fi
      EXPECTED_FP="$(printf '%s' "$FINGERPRINT" | tr '[:lower:]' '[:upper:]')"
      if [ "$ACTUAL_FP" != "$EXPECTED_FP" ]; then
        echo "${label} install: root certificate fingerprint mismatch (expected $EXPECTED_FP, got $ACTUAL_FP)" >&2
        exit 1
      fi
      CURL_EXTRA="--cacert $CA_PEM"
    fi
    ;;
esac`;

/** POSIX sh one-line installer for `jarvy-agent` served at `GET /api/devices/install.sh` (A111). */
export function renderInstallSh(): string {
  return `#!/bin/sh
set -eu

${POSIX_ARG_PARSE}
if [ -z "$SERVER" ]; then
  echo "jarvy-agent install: missing --server <url>" >&2
  exit 1
fi
SERVER="\${SERVER%/}"

OS_RAW="$(uname -s)"
ARCH_RAW="$(uname -m)"
case "$OS_RAW" in
  Linux) PLATFORM="linux" ;;
  Darwin) PLATFORM="darwin" ;;
  *) echo "Unsupported OS: $OS_RAW" >&2; exit 1 ;;
esac
case "$ARCH_RAW" in
  x86_64|amd64) ARCH="x64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) echo "Unsupported CPU architecture: $ARCH_RAW" >&2; exit 1 ;;
esac

if [ -w /usr/local/bin ]; then
  BIN_DIR="/usr/local/bin"
else
  BIN_DIR="\${HOME}/.local/bin"
  mkdir -p "$BIN_DIR"
fi
DEST="\${BIN_DIR}/jarvy-agent"
TMP="\${DEST}.part.$$"

${POSIX_PIN_CA("jarvy-agent")}

echo "Downloading jarvy-agent (\${PLATFORM}/\${ARCH}) -> \${DEST}..."
if [ -n "$TOKEN" ]; then
  # Pass pairing token in header rather than URL query string so it stays out of proxy/access logs (P0 #4).
  curl -fsSL $CURL_EXTRA -H "X-Pairing-Token: \${TOKEN}" "\${SERVER}/api/devices/agent?platform=\${PLATFORM}&arch=\${ARCH}" -o "$TMP"
else
  curl -fsSL $CURL_EXTRA "\${SERVER}/api/devices/agent?platform=\${PLATFORM}&arch=\${ARCH}" -o "$TMP"
fi
chmod 755 "$TMP"
mv -f "$TMP" "$DEST"

case ":\${PATH}:" in
  *":\${BIN_DIR}:"*) ;;
  *) echo "Tip: add \${BIN_DIR} to your PATH to run 'jarvy-agent on / off / status' directly." ;;
esac

exec "$DEST" join "$@"
`;
}

/** POSIX sh one-line installer for standalone `jarvy-node` served at `GET /api/devices/install-node.sh` (A115). */
export function renderInstallNodeSh(): string {
  return `#!/bin/sh
set -eu

${POSIX_ARG_PARSE}
if [ -z "$SERVER" ]; then
  echo "jarvy-node install: missing --server <url>" >&2
  exit 1
fi
SERVER="\${SERVER%/}"

if ! command -v node >/dev/null 2>&1; then
  echo "jarvy-node install: Node.js 22+ is required (not found in PATH)." >&2
  exit 1
fi
NODE_MAJOR="$(node -p "Number(process.versions.node.split('.')[0])" 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "jarvy-node install: Node.js 22+ is required (found $(node -v 2>/dev/null || echo unknown))." >&2
  exit 1
fi

if [ -w /usr/local/bin ]; then
  BIN_DIR="/usr/local/bin"
else
  BIN_DIR="\${HOME}/.local/bin"
  mkdir -p "$BIN_DIR"
fi
DEST="\${BIN_DIR}/jarvy-node"
TMP="\${DEST}.part.$$"

${POSIX_PIN_CA("jarvy-node")}

echo "Downloading jarvy-node -> \${DEST}..."
if [ -n "$TOKEN" ]; then
  curl -fsSL $CURL_EXTRA -H "X-Pairing-Token: \${TOKEN}" "\${SERVER}/api/devices/node.mjs" -o "$TMP"
else
  curl -fsSL $CURL_EXTRA "\${SERVER}/api/devices/node.mjs" -o "$TMP"
fi
chmod 755 "$TMP"
mv -f "$TMP" "$DEST"

case ":\${PATH}:" in
  *":\${BIN_DIR}:"*) ;;
  *) echo "Tip: add \${BIN_DIR} to your PATH to run 'jarvy-node on / off / status' directly." ;;
esac

exec "$DEST" join "$@"
`;
}

/** Windows PowerShell one-line installer for `jarvy-agent` served at `GET /api/devices/install.ps1` (A111). */
export function renderInstallPs1(): string {
  return `param(
  [Parameter(Mandatory=$true)][string]$Server,
  [Parameter(Mandatory=$true)][string]$Token,
  [string]$Fingerprint = "",
  [string]$Name = ""
)
$ErrorActionPreference = "Stop"
$Server = $Server.TrimEnd("/")
$BinDir = Join-Path $env:LOCALAPPDATA "Jarvy\\bin"
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
$Dest = Join-Path $BinDir "jarvy-agent.exe"
$Tmp = "$Dest.part"

$CurlArgs = @("-fsSL")
$CaDer = "$Tmp.root.der"
$CaPem = "$Tmp.root.pem"
try {
  if ($Server.StartsWith("https://") -and $Fingerprint) {
    & curl.exe -kfsSL -H "X-Pairing-Token: $Token" "$Server/api/connection/root.crt" -o $CaDer
    if ($LASTEXITCODE -ne 0) { throw "Failed to download root certificate (curl exit $LASTEXITCODE)" }
    $Cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($CaDer)
    $HashBytes = [System.Security.Cryptography.SHA256]::Create().ComputeHash($Cert.RawData)
    $ActualFp = ([System.BitConverter]::ToString($HashBytes) -replace "-", ":").ToUpperInvariant()
    if ($ActualFp -ne $Fingerprint.Trim().ToUpperInvariant()) {
      throw "Root certificate fingerprint mismatch (expected $Fingerprint, got $ActualFp)"
    }
    $PemBody = [System.Convert]::ToBase64String($Cert.RawData, [System.Base64FormattingOptions]::InsertLineBreaks)
    Set-Content -Path $CaPem -Value "-----BEGIN CERTIFICATE-----\`n$PemBody\`n-----END CERTIFICATE-----\`n" -Encoding Ascii
    $CurlArgs += @("--cacert", $CaPem, "--ssl-no-revoke")
  }
  Write-Host "Downloading jarvy-agent (win32/x64) -> $Dest..."
  & curl.exe @CurlArgs -H "X-Pairing-Token: $Token" "$Server/api/devices/agent?platform=win32&arch=x64" -o $Tmp
  if ($LASTEXITCODE -ne 0) { throw "Failed to download jarvy-agent (curl exit $LASTEXITCODE)" }
  Move-Item -Force $Tmp $Dest
} finally {
  Remove-Item -Force -ErrorAction SilentlyContinue $Tmp, $CaDer, $CaPem
}

$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not $UserPath -or -not ($UserPath.Split(";") -contains $BinDir)) {
  $NextPath = if ($UserPath) { "$UserPath;$BinDir" } else { $BinDir }
  [Environment]::SetEnvironmentVariable("Path", $NextPath, "User")
  $env:Path = "$env:Path;$BinDir"
}

$JoinArgs = @("join", "--server", $Server, "--token", $Token)
if ($Fingerprint) { $JoinArgs += @("--fingerprint", $Fingerprint) }
if ($Name) { $JoinArgs += @("--name", $Name) }
& $Dest @JoinArgs
`;
}
