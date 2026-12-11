#!/usr/bin/env bash
# The variables that https://github.com/linuxdeploy/linuxdeploy-plugin-gstreamer reads, which copies every plugin it finds unless told otherwise.
# VP9 only: libvpx is BSD licensed and the format royalty free, while x264 is GPL and H.264 patent encumbered.
set -euo pipefail

out="${1:?usage: $0 <output directory>}"

debian_multiarch="/usr/lib/$(uname -m)-linux-gnu"
for d in "$debian_multiarch/gstreamer-1.0" /usr/lib64/gstreamer-1.0 /usr/lib/gstreamer-1.0; do
  if [ -f "$d/libgstcoreelements.so" ]; then src="$d"; break; fi
done
[ -n "${src:-}" ] || { echo "no GStreamer plugin directory found" >&2; exit 1; }

for s in "$debian_multiarch/gstreamer1.0/gstreamer-1.0" /usr/libexec/gstreamer-1.0 "$src"; do
  if [ -x "$s/gst-plugin-scanner" ]; then scanner="$s/gst-plugin-scanner"; break; fi
done

rm -rf "$out"
mkdir -p "$out/plugins" "$out/helpers"

need() {
  [ -f "$src/libgst$1.so" ] || { echo "missing GStreamer plugin: $1 (in $src)" >&2; exit 1; }
  cp "$src/libgst$1.so" "$out/plugins/"
}
optional() {
  if [ -f "$src/libgst$1.so" ]; then cp "$src/libgst$1.so" "$out/plugins/"; fi
}

need coreelements
need app
need vpx
# https://gitlab.freedesktop.org/gstreamer/gstreamer/-/merge_requests/898 merged the two in GStreamer 1.22, and Ubuntu 22.04 has 1.20.
if [ -f "$src/libgstvideoconvertscale.so" ]; then
  need videoconvertscale
else
  need videoconvert
  need videoscale
fi
autovideoflip_elements=(autoconvert videofilter)
for p in "${autovideoflip_elements[@]}"; do optional "$p"; done

if [ -n "${scanner:-}" ]; then cp "$scanner" "$out/helpers/"; fi

out="$(cd "$out" && pwd)"
echo "GSTREAMER_PLUGINS_DIR=$out/plugins"
echo "GSTREAMER_HELPERS_DIR=$out/helpers"
echo "LINUXDEPLOY_EXCLUDED_LIBRARIES=libwayland-client.so.0;libwayland-cursor.so.0;libwayland-egl.so.1;libwayland-server.so.0"
