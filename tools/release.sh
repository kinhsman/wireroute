#!/usr/bin/env bash
# Builds and publishes GitHub release v<version>: the helper for every system,
# the extension as a zip, and a signed list of both (update.json). Installed
# copies check that list and update themselves.
#
#   ./tools/release.sh            build, sign, publish
#   ./tools/release.sh --build    build and sign only, publish nothing
#
# Needs Go, Python 3, a signed-in gh and the release signing key
# (SLVPN_RELEASE_KEY, default ~/.config/slvpn/release.key). Back that key up:
# without it installed copies can't be updated. Bump the version in both
# extension/manifest.json and host/types.go first.
#
# SLVPN_SERVER=https://... also builds dist/webstore-<version>.zip, the package
# for the Chrome Web Store, which carries that sign-in address. It is not part
# of the release and the address is never committed.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
KEY="${SLVPN_RELEASE_KEY:-$HOME/.config/slvpn/release.key}"
BUILD_ONLY=0
[[ "${1:-}" == "--build" ]] && BUILD_ONLY=1

EXT_VERSION=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$ROOT/extension/manifest.json")
HOST_VERSION=$(sed -n 's/^const Version = "\(.*\)"/\1/p' "$ROOT/host/types.go")
if [[ "$EXT_VERSION" != "$HOST_VERSION" ]]; then
  echo "Version mismatch: extension $EXT_VERSION, helper $HOST_VERSION" >&2
  exit 1
fi
VERSION=$EXT_VERSION
if [[ $BUILD_ONLY -eq 0 && -n "$(git -C "$ROOT" status --porcelain)" ]]; then
  echo "Commit your changes first: the release is tagged on the current commit." >&2
  exit 1
fi
[[ -f "$KEY" ]] || { echo "No signing key at $KEY" >&2; exit 1; }
PUBLIC=$(cd "$ROOT/host" && go run ./cmd/release-sign -key "$KEY" -public)
if ! grep -qF "var updateKey = \"$PUBLIC\"" "$ROOT/host/update.go"; then
  echo "The signing key does not match the one built into the helper." >&2
  exit 1
fi

# pack <folder> <zip> [file at the top level to leave out]. Hidden files stay out.
# Python rather than zip, which not every machine has.
pack() {
  python3 -I - "$@" <<'PY'
import os, sys, zipfile
src, out, skip = sys.argv[1], sys.argv[2], set(sys.argv[3:])
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for folder, dirs, files in os.walk(src):
        dirs[:] = sorted(d for d in dirs if not d.startswith("."))
        for name in sorted(files):
            path = os.path.join(folder, name)
            inside = os.path.relpath(path, src)
            if not name.startswith(".") and inside not in skip:
                z.write(path, inside)
PY
}

OUT="$ROOT/dist/release-$VERSION"
rm -rf "$OUT"
mkdir -p "$OUT"
for target in windows/amd64 windows/arm64 darwin/arm64 darwin/amd64 linux/amd64; do
  os=${target%/*} arch=${target#*/}
  ext=""; [[ $os == windows ]] && ext=".exe"
  echo "Building $os/$arch..."
  (cd "$ROOT/host" && GOOS=$os GOARCH=$arch CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "$OUT/slvpn-host-$os-$arch$ext" .)
done
pack "$ROOT/extension" "$OUT/slvpn-extension.zip" server.json
(cd "$ROOT/host" && go run ./cmd/release-sign -key "$KEY" -version "$VERSION" -dir "$OUT")

if [[ -n "${SLVPN_SERVER:-}" ]]; then
  STORE="$ROOT/dist/webstore-$VERSION"
  rm -rf "$STORE" "$STORE.zip"
  cp -R "$ROOT/extension" "$STORE"
  printf '{"server":"%s"}\n' "${SLVPN_SERVER%/}" > "$STORE/server.json"
  pack "$STORE" "$STORE.zip"
  echo "Chrome Web Store package: $STORE.zip"
fi

if [[ $BUILD_ONLY -eq 1 ]]; then
  echo "Built $OUT (nothing published)"
  exit 0
fi
git -C "$ROOT" push origin HEAD
gh release create "v$VERSION" "$OUT"/* \
  --repo kinhsman/wireroute \
  --target "$(git -C "$ROOT" rev-parse HEAD)" \
  --title "SLVPN $VERSION" \
  --notes "SLVPN for Chrome $VERSION. Installed copies update themselves.

To install for your own WireGuard servers:

Windows (PowerShell): \`irm https://raw.githubusercontent.com/kinhsman/wireroute/main/install/get.ps1 | iex\`

Mac (Terminal): \`curl -fsSL https://raw.githubusercontent.com/kinhsman/wireroute/main/install/get.sh | bash\`"
echo "Published v$VERSION"
