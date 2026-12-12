#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
KERNEL_HOME="${XL_QB_KERNEL_HOME:-/opt/xunlei/files}"
CONFIG="${XL_QB_CONFIG:-$ROOT/config.json}"

if [ ! -x "$KERNEL_HOME/thunder" ]; then
  echo "thunder binary not found at $KERNEL_HOME/thunder" >&2
  echo "set XL_QB_KERNEL_HOME to the extracted deb 'files' directory" >&2
  exit 1
fi

export XL_QB_KERNEL_HOME="$KERNEL_HOME"
export XL_QB_CONFIG="$CONFIG"
export ELECTRON_RUN_AS_NODE=1
export LD_LIBRARY_PATH="$KERNEL_HOME${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"

exec "$KERNEL_HOME/thunder" "$ROOT/src/server.js" --config "$CONFIG"
