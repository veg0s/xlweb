#!/usr/bin/env bash
set -euo pipefail

PREFIX="${PREFIX:-$HOME/xl-qb}"
DATA_DIR="${DATA_DIR:-$PREFIX/data}"
DOWNLOAD_DIR="${DOWNLOAD_DIR:-$HOME/Downloads/xl-qb}"
HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-8080}"
QB_USER="${XL_QB_USERNAME:-admin}"
QB_PASS="${XL_QB_PASSWORD:-adminadmin}"
DEB=""
KERNEL_HOME="${XL_QB_KERNEL_HOME:-}"
WITH_SYSTEMD=1

usage() {
  cat <<'EOF'
Usage: install.sh [options]
  --deb FILE          extract kernel from the .deb (dpkg-deb -x)
  --kernel-home DIR   use an already extracted 'files' directory
  --prefix DIR        install prefix (default ~/xl-qb)
  --data DIR          state/db directory (default PREFIX/data)
  --download DIR      download directory (default ~/Downloads/xl-qb)
  --host HOST         bind host (default 127.0.0.1)
  --port PORT         bind port (default 8080)
  --user NAME         qBittorrent username (default admin)
  --password PASS     qBittorrent password (default adminadmin)
  --no-systemd        do not install a systemd --user unit
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --deb) DEB="$2"; shift 2;;
    --kernel-home) KERNEL_HOME="$2"; shift 2;;
    --prefix) PREFIX="$2"; shift 2;;
    --data) DATA_DIR="$2"; shift 2;;
    --download) DOWNLOAD_DIR="$2"; shift 2;;
    --host) HOST="$2"; shift 2;;
    --port) PORT="$2"; shift 2;;
    --user) QB_USER="$2"; shift 2;;
    --password) QB_PASS="$2"; shift 2;;
    --no-systemd) WITH_SYSTEMD=0; shift;;
    -h|--help) usage; exit 0;;
    *) echo "unknown option: $1" >&2; usage; exit 1;;
  esac
done

SRC="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$PREFIX" "$DATA_DIR" "$DOWNLOAD_DIR"

if [ -n "$DEB" ]; then
  echo "[install] extracting kernel from $DEB"
  rm -rf "$PREFIX/kernel"
  mkdir -p "$PREFIX/kernel"
  dpkg-deb -x "$DEB" "$PREFIX/kernel"
  KERNEL_HOME="$PREFIX/kernel/opt/apps/com.xunlei.download/files"
elif [ -z "$KERNEL_HOME" ]; then
  KERNEL_HOME="$PREFIX/kernel/opt/apps/com.xunlei.download/files"
fi

if [ ! -x "$KERNEL_HOME/thunder" ]; then
  echo "[install] thunder binary not found at $KERNEL_HOME/thunder" >&2
  echo "[install] pass --deb or --kernel-home" >&2
  exit 1
fi

if [ "$SRC" != "$PREFIX" ]; then
  mkdir -p "$PREFIX"
  cp -r "$SRC/src" "$SRC/webui" "$SRC/package.json" "$SRC/deploy" "$PREFIX/"
  cp -n "$SRC/config.example.json" "$PREFIX/" 2>/dev/null || true
fi

echo "[install] writing $PREFIX/config.json"
python3 - "$PREFIX/config.json" "$HOST" "$PORT" "$QB_USER" "$QB_PASS" "$DATA_DIR" "$DOWNLOAD_DIR" "$KERNEL_HOME" <<'PY'
import json, sys
out, host, port, user, password, data, download, kernel = sys.argv[1:]
cfg = {
    "host": host,
    "port": int(port),
    "username": user,
    "password": password,
    "dataDir": data,
    "downloadDir": download,
    "savePathRoots": [download],
    "kernelHome": kernel,
    "sdkVersion": "1.0.0.5",
    "appName": "linux_thunder",
    "appKey": "bGludXhfdGh1bmRlcgClFwE=",
    "pollIntervalMs": 1000,
    "magnetTimeoutMs": 120000,
    "sessionTtlMs": 86400000,
    "maxUploadBytes": 20971520,
    "allowUnauthenticated": False
}
with open(out, "w") as f:
    json.dump(cfg, f, indent=2)
PY

chmod +x "$PREFIX/deploy/run-server.sh" "$PREFIX/deploy/install.sh" 2>/dev/null || true

cat > "$PREFIX/start.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
mkdir -p "$PREFIX"
export XL_QB_KERNEL_HOME="$KERNEL_HOME"
export XL_QB_CONFIG="$PREFIX/config.json"
nohup "$PREFIX/deploy/run-server.sh" >>"$PREFIX/xl-qb.log" 2>&1 &
echo \$! > "$PREFIX/xl-qb.pid"
echo "started pid \$(cat "$PREFIX/xl-qb.pid"), log: $PREFIX/xl-qb.log"
EOF

cat > "$PREFIX/stop.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
if [ -f "$PREFIX/xl-qb.pid" ]; then
  kill "\$(cat "$PREFIX/xl-qb.pid")" 2>/dev/null || true
  rm -f "$PREFIX/xl-qb.pid"
fi
EOF
chmod +x "$PREFIX/start.sh" "$PREFIX/stop.sh"

if [ "$WITH_SYSTEMD" = "1" ] && command -v systemctl >/dev/null 2>&1; then
  UNIT_DIR="$HOME/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  sed -e "s#%h/xl-qb/kernel/opt/apps/com.xunlei.download/files#$KERNEL_HOME#g" \
      -e "s#%h/xl-qb#$PREFIX#g" "$PREFIX/deploy/xl-qb.service" > "$UNIT_DIR/xl-qb.service"
  if systemctl --user daemon-reload 2>/dev/null && systemctl --user enable --now xl-qb 2>/dev/null; then
    echo "[install] systemd --user unit started (systemctl --user status xl-qb)"
  else
    echo "[install] systemd --user unavailable; use $PREFIX/start.sh"
  fi
fi

echo "[install] done"
echo "  kernel : $KERNEL_HOME"
echo "  config : $PREFIX/config.json"
echo "  start  : $PREFIX/start.sh"
echo "  login  : $QB_USER / $QB_PASS"
echo "  api    : http://$HOST:$PORT/api/v2/app/version"
echo "  api key: 首次启动后见 $PREFIX/xl-qb.log（grep 'WebUI API key'）或 $DATA_DIR/api-key"
