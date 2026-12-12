#!/usr/bin/env bash
set -euo pipefail

log() { printf '[xlweb] %s\n' "$*"; }

KERNEL_HOME="${XL_QB_KERNEL_HOME:-/opt/xunlei/files}"
CONFIG="${XL_QB_CONFIG:-/data/config.json}"
DATA_DIR="${DATA_DIR:-/data}"
DOWNLOAD_DIR="${DOWNLOAD_DIR:-/downloads}"

locate_kernel() {
  if [ -x "$KERNEL_HOME/thunder" ]; then
    return 0
  fi

  local source="${THUNDER_DEB:-/thunder.deb}"
  if [ -d "$source" ] && [ -x "$source/thunder" ]; then
    KERNEL_HOME="$source"
    return 0
  fi

  if [ -f "$source" ]; then
    log "extracting Thunder package from $source"
    rm -rf /opt/xunlei
    mkdir -p /opt/xunlei
    dpkg-deb -x "$source" /opt/xunlei
    KERNEL_HOME="/opt/xunlei/opt/apps/com.xunlei.download/files"
    return 0
  fi

  return 1
}

write_config() {
  if [ -f "$CONFIG" ]; then
    return 0
  fi

  mkdir -p "$DATA_DIR" "$DOWNLOAD_DIR" "$(dirname "$CONFIG")"
  log "writing $CONFIG"
  python3 - "$CONFIG" <<'PY'
import json
import os
import sys

download = os.environ.get("DOWNLOAD_DIR", "/downloads")
roots = os.environ.get("SAVE_PATH_ROOTS") or download
cfg = {
    "host": os.environ.get("HOST", "0.0.0.0"),
    "port": int(os.environ.get("PORT", "8080")),
    "username": os.environ.get("QB_USERNAME", "admin"),
    "password": os.environ.get("QB_PASSWORD", "adminadmin"),
    "apiKey": os.environ.get("XLWEB_API_KEY", ""),
    "dataDir": os.environ.get("DATA_DIR", "/data"),
    "downloadDir": download,
    "savePathRoots": [item for item in roots.split(":") if item],
    "kernelHome": os.environ.get("XL_QB_KERNEL_HOME", "/opt/xunlei/files"),
    "sdkVersion": "1.0.0.5",
    "appName": "linux_thunder",
    "appKey": "bGludXhfdGh1bmRlcgClFwE=",
    "pollIntervalMs": int(os.environ.get("POLL_INTERVAL_MS", "1000")),
    "magnetTimeoutMs": int(os.environ.get("MAGNET_TIMEOUT_MS", "120000")),
    "sessionTtlMs": int(os.environ.get("SESSION_TTL_MS", "86400000")),
    "maxUploadBytes": int(os.environ.get("MAX_UPLOAD_BYTES", "20971520")),
    "allowUnauthenticated": os.environ.get("ALLOW_UNAUTHENTICATED", "0") == "1",
}
with open(sys.argv[1], "w", encoding="utf-8") as handle:
    json.dump(cfg, handle, indent=2, ensure_ascii=False)
    handle.write("\n")
PY
}

if [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ]; then
  cat <<'EOF'
xlweb - headless Xunlei kernel with a qBittorrent-compatible API

Environment:
  THUNDER_DEB          path to com.xunlei.download_*.deb (default /thunder.deb)
  XL_QB_KERNEL_HOME    path to the extracted "files" directory
  XL_QB_CONFIG         config path (default /data/config.json)
  DATA_DIR             state and SQLite directory (default /data)
  DOWNLOAD_DIR         default download directory (default /downloads)
  SAVE_PATH_ROOTS      colon-separated allowed save-path roots
  HOST / PORT          bind address (default 0.0.0.0:8080)
  QB_USERNAME          qBittorrent username (default admin)
  QB_PASSWORD          qBittorrent password (default adminadmin)
  XLWEB_API_KEY        optional fixed qB 5.2 API key
  ALLOW_UNAUTHENTICATED set to 1 only behind a trusted reverse proxy

Mount a Thunder .deb at /thunder.deb or an extracted "files" directory at
/opt/xunlei/files, then publish port 8080.
EOF
  exit 0
fi

if [ "${1:-}" = "--check" ]; then
  log "image check"
  test -f /app/src/server.js
  test -f /app/webui/index.html
  test -x /app/deploy/run-server.sh
  python3 --version
  if [ -x "$KERNEL_HOME/thunder" ]; then
    log "Thunder kernel: present at $KERNEL_HOME"
  else
    log "Thunder kernel: missing (mount the .deb at /thunder.deb or an extracted files dir)"
  fi
  exit 0
fi

if ! locate_kernel; then
  cat >&2 <<'EOF'
[xlweb] Thunder kernel not found.

Mount the original package:
  -v /path/com.xunlei.download_1.0.0.5_amd64.deb:/thunder.deb:ro

or mount an extracted "files" directory:
  -v /path/files:/opt/xunlei/files:ro -e XL_QB_KERNEL_HOME=/opt/xunlei/files

The image does not include or redistribute Thunder binaries.
EOF
  exit 1
fi

export XL_QB_KERNEL_HOME="$KERNEL_HOME"
export XL_QB_CONFIG="$CONFIG"
export DATA_DIR DOWNLOAD_DIR
write_config

log "kernel: $KERNEL_HOME"
log "config: $CONFIG"
log "listening: http://${HOST:-0.0.0.0}:${PORT:-8080}/"

exec /app/deploy/run-server.sh
