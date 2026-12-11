#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

if ! command -v patchelf >/dev/null; then
  echo "patchelf not found; install it first (Arch: sudo pacman -S patchelf)" >&2
  exit 1
fi

# NO_STRIP for the libraries of Arch, https://github.com/linuxdeploy/linuxdeploy/issues/272
env $(bash scripts/appimage-env.sh target/gstreamer) NO_STRIP=true npx tauri build --bundles appimage
