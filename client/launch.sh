#!/usr/bin/env bash
# Linux/Proton counterpart of client/launch.ps1.
#
# The game is Windows-only, so it runs under Proton. Nothing about the install is
# modified here: the CA goes into the game's own bundle via `proxy.mjs trust`
# (reversible with `untrust`), and the AccelByte endpoints are passed as -ab*
# command-line flags exactly as launch.ps1 does. Only ClientConfigService has no
# flag, so Game.ini is written inside the Proton prefix, not on the host.
#
#   ./client/launch.sh [--name <display name>] [--windowed] [--backend URL]
#                      [--proton <dir>] [--uninstall] [-- <extra game args>]
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA="$REPO/local-data"
APPID=1283700
BACKEND="http://127.0.0.1:${REVIVE_PORT:-24970}"
PROXY_PORT=24972   # same defaults as launch.ps1
TLS_PORT=24973     # server/lib/services.ts hardcodes 24973 for the Loki platform URLs
NAME=""; WINDOWED=0; UNINSTALL=0; PROTON_DIR=""; EXTRA=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --name) NAME="$2"; shift 2 ;;
    --backend) BACKEND="$2"; shift 2 ;;
    --proton) PROTON_DIR="$2"; shift 2 ;;
    --windowed) WINDOWED=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --) shift; EXTRA=("$@"); break ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

say() { printf '  %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

STEAM_ROOT="${STEAM_ROOT:-$HOME/.local/share/Steam}"
[[ -d "$STEAM_ROOT" ]] || die "Steam root not found at $STEAM_ROOT (set STEAM_ROOT)"

# --- game install -------------------------------------------------------------------------------
GAME=""
if [[ -f "$DATA/generated/install.json" ]]; then
  GAME="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["gameRoot"])' "$DATA/generated/install.json" 2>/dev/null || true)"
fi
[[ -n "$GAME" && -d "$GAME" ]] || GAME="$STEAM_ROOT/steamapps/common/SUPERVIVE"
EXE="$GAME/Loki/Binaries/Win64/SUPERVIVE-Win64-Shipping.exe"
[[ -f "$EXE" ]] || die "game exe not found: $EXE — run: bun tools/setup.ts --game <install>"

PFX="$STEAM_ROOT/steamapps/compatdata/$APPID/pfx"
CFG="$PFX/drive_c/users/steamuser/AppData/Local/SUPERVIVE/Saved/Config/WindowsClient"

if (( UNINSTALL )); then
  rm -f "$CFG/Engine.ini" "$CFG/Game.ini"
  bun "$REPO/client/proxy.mjs" untrust --game "$GAME" || true
  say "removed config overrides and untrusted the local CA"
  exit 0
fi

# --- proton -------------------------------------------------------------------------------------
if [[ -z "$PROTON_DIR" ]]; then
  for c in "$STEAM_ROOT/compatibilitytools.d"/* "$STEAM_ROOT/steamapps/common/proton-cachyos-slr" \
           "$STEAM_ROOT/steamapps/common/proton-cachyos-native" "$STEAM_ROOT/steamapps/common/Proton - Experimental"; do
    [[ -x "$c/proton" ]] && { PROTON_DIR="$c"; break; }
  done
fi
[[ -n "$PROTON_DIR" && -x "$PROTON_DIR/proton" ]] || die "no Proton found — pass --proton <dir>"
say "proton    $PROTON_DIR"

# --- 1. TLS proxy -------------------------------------------------------------------------------
if ! ss -ltn "sport = :$PROXY_PORT" 2>/dev/null | grep -q LISTEN; then
  say "starting proxy on $PROXY_PORT / TLS $TLS_PORT"
  nohup bun "$REPO/client/proxy.mjs" serve --backend "$BACKEND" --port "$PROXY_PORT" --tls-port "$TLS_PORT" \
    >"$DATA/proxy.log" 2>&1 &
  sleep 2
fi

if ! bun "$REPO/client/proxy.mjs" status --game "$GAME" 2>/dev/null | grep -q '"trusted": *true'; then
  cat >&2 <<EOF

The game does not trust the local CA yet. This appends it to the game's own
bundle ($GAME/Loki/Content/Certificates/cacert.pem), keeping a byte-exact
backup. Run it yourself, then re-run this script:

  bun client/proxy.mjs trust --game "$GAME"

Undo at any time with:  bun client/proxy.mjs untrust --game "$GAME"
EOF
  exit 1
fi
say "CA trusted in the game's bundle"

# --- 2. login -----------------------------------------------------------------------------------
PROFILE="$DATA/profile.json"
if [[ -z "$NAME" && -f "$PROFILE" ]]; then
  NAME="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["displayName"])' "$PROFILE" 2>/dev/null || true)"
fi
[[ -n "$NAME" ]] || { read -rp "Pick a display name: " NAME; }
KEY=""
if [[ -f "$PROFILE" ]]; then
  KEY="$(python3 -c '
import json,sys
d=json.load(open(sys.argv[1]))
print(d["profileKey"] if d.get("displayName")==sys.argv[2] and d.get("backend")==sys.argv[3] else "")' \
    "$PROFILE" "$NAME" "$BACKEND" 2>/dev/null || true)"
fi
LOGIN="$(curl -sS --max-time 10 -X POST "$BACKEND/revive/login" -H 'Content-Type: application/json' \
  --data-binary "$(python3 -c 'import json,sys;print(json.dumps({"displayName":sys.argv[1],"profileKey":sys.argv[2]}))' "$NAME" "$KEY")")"
AUTH="$(python3 -c 'import json,sys;print(json.loads(sys.argv[1]).get("authCode",""))' "$LOGIN")"
[[ -n "$AUTH" ]] || die "login failed against $BACKEND: $LOGIN"
python3 -c '
import json,sys
d=json.loads(sys.argv[1])
json.dump({"displayName":d["displayName"],"userId":d["userId"],"profileKey":d["profileKey"],"backend":sys.argv[2]},
          open(sys.argv[3],"w"))' "$LOGIN" "$BACKEND" "$PROFILE"
say "signed in as $NAME"

# --- 3. AccelByte endpoints (same keys and order as launch.ps1) ---------------------------------
BASE="https://127.0.0.1:$TLS_PORT"
declare -a KEYS=(BaseUrl IamServerUrl PlatformServerUrl LobbyServerUrl BasicServerUrl CloudStorageServerUrl
  GameProfileServerUrl StatisticServerUrl QosManagerServerUrl LeaderboardServerUrl CloudSaveServerUrl
  GameTelemetryServerUrl AgreementServerUrl AchievementServerUrl SessionBrowserServerUrl ChatServerUrl
  GroupServerUrl UGCServerUrl InventoryServerUrl SeasonPassServerUrl ReportingServerUrl SessionServerUrl
  MatchmakingV2ServerUrl GDPRServerUrl AMSServerUrl SocialServerUrl MatchmakingServerUrl LoginServerUrl)
declare -a VALS=("$BASE" "$BASE/iam" "$BASE/platform" "wss://localhost:$TLS_PORT/lobby" "$BASE/basic"
  "$BASE/binary" "$BASE/soc-profile" "$BASE/statistic" "$BASE/qosm" "$BASE/leaderboard" "$BASE/cloudsave"
  "$BASE/game-telemetry" "$BASE/agreement" "$BASE/achievement" "$BASE/sessionbrowser" "$BASE/chat"
  "$BASE/group" "$BASE/ugc" "$BASE/inventory" "$BASE/seasonpass" "$BASE/reporting" "$BASE/session"
  "$BASE/match2" "$BASE/gdpr" "$BASE/ams" "$BASE/social" "$BASE/matchmaking" "$BASE/login")

# ClientConfigService has no -ab flag, so it goes in the prefix's user config.
mkdir -p "$CFG"
CC="$BASE/client-config"
{ printf '[/Script/Loki.ClientConfigService]\r\n'
  for k in ProdClientConfigURL PreProdClientConfigURL DevClientConfigURL PartnerClientConfigURL; do
    printf '%s="%s"\r\n' "$k" "$CC"
  done; } > "$CFG/Game.ini"
{ for section in AccelByteSettings AccelByteSettingsTCProduction; do
    printf '[/Script/AccelByteUe4Sdk.%s]\r\n' "$section"
    for i in "${!KEYS[@]}"; do printf '%s="%s"\r\n' "${KEYS[$i]}" "${VALS[$i]}"; done
    printf 'GameTelemetryCacheEnabled=false\r\n\r\n'
  done; } > "$CFG/Engine.ini"
say "config written to the Proton prefix"

# --- 4. launch ----------------------------------------------------------------------------------
FLAGS=(-AccelbyteEnv=TCProduction "-httpproxy=127.0.0.1:$PROXY_PORT" -nosteam -AccelbyteLauncher
       "--AB_AUTH_CODE=$AUTH" -SkipVersionCheck)
for i in "${!KEYS[@]}"; do FLAGS+=("-ab${KEYS[$i]}" "${VALS[$i]}"); done
(( WINDOWED )) && FLAGS+=(-windowed -ResX=1280 -ResY=720)
FLAGS+=("${EXTRA[@]+"${EXTRA[@]}"}")

say "launching under Proton"
cd "$(dirname "$EXE")"
export STEAM_COMPAT_DATA_PATH="$STEAM_ROOT/steamapps/compatdata/$APPID"
export STEAM_COMPAT_CLIENT_INSTALL_PATH="$STEAM_ROOT"
export JUSTICE_AUTHORIZATION_CODE="$AUTH"
mkdir -p "$STEAM_COMPAT_DATA_PATH"
exec "$PROTON_DIR/proton" run "$EXE" "${FLAGS[@]}"
