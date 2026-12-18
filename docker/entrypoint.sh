#!/usr/bin/env bash
set -euo pipefail

log() { printf '[xlweb] %s\n' "$*"; }

KERNEL_HOME="${XL_QB_KERNEL_HOME:-/opt/xunlei/files}"
CONFIG="${XL_QB_CONFIG:-/data/config.json}"
DATA_DIR="${DATA_DIR:-/data}"
DOWNLOAD_DIR="${DOWNLOAD_DIR:-/downloads}"
PUID="${PUID:-1000}"
PGID="${PGID:-1000}"

validate_ids() {
  case "$PUID" in
    ''|*[!0-9]*) log "error: PUID must be a non-negative integer (got '$PUID')"; exit 1 ;;
  esac
  case "$PGID" in
    ''|*[!0-9]*) log "error: PGID must be a non-negative integer (got '$PGID')"; exit 1 ;;
  esac
  if [ "$PUID" -gt 2147483647 ] || [ "$PGID" -gt 2147483647 ]; then
    log "error: PUID/PGID out of range"
    exit 1
  fi
}

find_deb() {
  local source="$1"
  find "$source" -maxdepth 2 -type f -name '*.deb' 2>/dev/null | sort | head -n 1 || true
}

locate_kernel() {
  if [ -x "$KERNEL_HOME/thunder" ]; then
    return 0
  fi

  local source="${THUNDER_DEB:-/thunder.deb}"
  local deb=""

  if [ -d "$source" ] && [ -x "$source/thunder" ]; then
    KERNEL_HOME="$source"
    return 0
  fi

  if [ -f "$source" ]; then
    deb="$source"
  elif [ -d "$source" ]; then
    deb="$(find_deb "$source")"
  fi

  # Also accept a directory of original .deb files mounted at /thunder.
  if [ -z "$deb" ] && [ -z "${THUNDER_DEB:-}" ] && [ -d /thunder ]; then
    deb="$(find_deb /thunder)"
  fi

  if [ -z "$deb" ]; then
    return 1
  fi

  log "extracting Thunder package from $deb"
  rm -rf /opt/xunlei
  mkdir -p /opt/xunlei
  dpkg-deb -x "$deb" /opt/xunlei
  KERNEL_HOME="/opt/xunlei/opt/apps/com.xunlei.download/files"
  [ -x "$KERNEL_HOME/thunder" ]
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

ensure_identity() {
  # gosu accepts numeric uid:gid directly. Creating matching passwd/group
  # entries makes libraries that call getpwuid/getgrgid behave normally.
  if ! getent group "$PGID" >/dev/null 2>&1; then
    groupadd --gid "$PGID" xlweb
  fi
  if ! getent passwd "$PUID" >/dev/null 2>&1; then
    useradd --uid "$PUID" --gid "$PGID" --home-dir "$DATA_DIR" \
      --no-create-home --shell /usr/sbin/nologin xlweb
  fi
}

prepare_permissions() {
  if [ "$(id -u)" -ne 0 ]; then
    log "warning: container started as UID $(id -u); ignoring PUID/PGID (${PUID}:${PGID}). Mount an extracted kernel and make /data and /downloads writable."
    return 0
  fi

  if [ "$PUID" = "0" ] && [ "$PGID" = "0" ]; then
    log "running as root (PUID=0 PGID=0)"
    return 0
  fi

  ensure_identity

  if [ "${SKIP_CHOWN:-0}" = "1" ]; then
    log "SKIP_CHOWN=1: not changing ownership (running as ${PUID}:${PGID})"
    return 0
  fi

  mkdir -p "$DATA_DIR" "$DOWNLOAD_DIR" "$(dirname "$CONFIG")"
  log "chown -R ${PUID}:${PGID} ${DATA_DIR} ${DOWNLOAD_DIR}"
  if ! chown -R "$PUID:$PGID" "$DATA_DIR" "$DOWNLOAD_DIR"; then
    log "error: failed to chown data/download directories to ${PUID}:${PGID}; set SKIP_CHOWN=1 if ownership is already correct"
    exit 1
  fi
  # Never chown the parent directory of XL_QB_CONFIG: it may point outside
  # /data (for example /config.json, whose parent is /). Only the file itself
  # needs to belong to the runtime user; a custom config directory must be
  # writable by PUID:PGID for atomic settings updates.
  if [ -e "$CONFIG" ] && ! chown "$PUID:$PGID" "$CONFIG"; then
    log "error: failed to chown ${CONFIG} to ${PUID}:${PGID}"
    exit 1
  fi

  # The extracted kernel normally lives under /opt/xunlei. A read-only bind
  # mount of a pre-extracted kernel is also supported; failure to chown it is
  # not fatal because the server only needs to execute it.
  if [ -d "$KERNEL_HOME" ]; then
    local kernel_root="${KERNEL_HOME%/files}"
    if [ "$kernel_root" = "$KERNEL_HOME" ] || [ -z "$kernel_root" ]; then
      kernel_root="$KERNEL_HOME"
    fi
    chown -R "$PUID:$PGID" "$kernel_root" 2>/dev/null || log "note: could not chown ${kernel_root} (read-only kernel mount; continuing)"
  fi
}

run_as_identity() {
  if [ "$(id -u)" -eq 0 ] && { [ "$PUID" != "0" ] || [ "$PGID" != "0" ]; }; then
    exec gosu "$PUID:$PGID" /app/deploy/run-server.sh
  fi
  exec /app/deploy/run-server.sh
}

validate_ids

if [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ]; then
  cat <<'EOF'
xlweb - headless Xunlei kernel with a qBittorrent-compatible API

Environment:
  THUNDER_DEB          path to com.xunlei.download_*.deb, or a directory containing it
                       (default /thunder.deb; also scans /thunder for *.deb)
  XL_QB_KERNEL_HOME    path to the extracted "files" directory
  XL_QB_CONFIG         config path (default /data/config.json)
  DATA_DIR             state and SQLite directory (default /data)
  DOWNLOAD_DIR         default download directory (default /downloads)
  SAVE_PATH_ROOTS      colon-separated allowed save-path roots
  HOST / PORT          bind address (default 0.0.0.0:8080)
  QB_USERNAME          qBittorrent username (default admin)
  QB_PASSWORD          qBittorrent password (default adminadmin)
  XLWEB_API_KEY        optional fixed qB 5.2 API key
  PUID / PGID          numeric uid:gid to run the server as (default 1000:1000)
  SKIP_CHOWN           set to 1 to skip chown of /data and /downloads
  ALLOW_UNAUTHENTICATED set to 1 only behind a trusted reverse proxy

Mount a Thunder .deb at /thunder.deb (or mount a directory at /thunder), or
mount an extracted "files" directory at /opt/xunlei/files, then publish 8080.
EOF
  exit 0
fi

if [ "${1:-}" = "--check" ]; then
  log "image check"
  test -f /app/src/server.js
  test -f /app/webui/index.html
  test -x /app/deploy/run-server.sh
  command -v gosu >/dev/null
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

or mount a directory containing the package:
  -v /path/to/debs:/thunder:ro

or mount an extracted "files" directory:
  -v /path/files:/opt/xunlei/files:ro -e XL_QB_KERNEL_HOME=/opt/xunlei/files

The image does not include or redistribute Thunder binaries.
EOF
  exit 1
fi

export XL_QB_KERNEL_HOME="$KERNEL_HOME"
export XL_QB_CONFIG="$CONFIG"
export DATA_DIR DOWNLOAD_DIR
mkdir -p "$DATA_DIR" "$DOWNLOAD_DIR" "$(dirname "$CONFIG")"
write_config
prepare_permissions
export HOME="$DATA_DIR"

log "kernel: $KERNEL_HOME"
log "config: $CONFIG"
log "identity: ${PUID}:${PGID}"
log "listening: http://${HOST:-0.0.0.0}:${PORT:-8080}/"

run_as_identity
