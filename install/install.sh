#!/usr/bin/env bash
#
# For working on SLVPN: builds the helper from this source on a Mac or Linux
# and registers it with Chrome. Load the extension folder yourself. Downloads
# Go by itself on a Mac that doesn't have it. No admin rights needed.
#
#   ./install/install.sh            build + install
#   ./install/install.sh --remove   uninstall the helper
#
# To simply use SLVPN, run install/get.sh instead.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GO_CACHE="$HOME/Library/Caches/SLVPN"

# Go builds the helper. Use the Mac's own Go when it's new enough; otherwise
# download the official one into a cache folder (no Homebrew, no
# admin rights) and use that.
go_new_enough() {  # $1 = path to a go binary
  local have NEED_GO
  NEED_GO=$(awk '$1 == "go" { print $2; exit }' "$ROOT/host/go.mod")
  have=$("$1" env GOVERSION 2>/dev/null) || return 1
  awk -v a="${have#go}" -v b="$NEED_GO" 'BEGIN {
    split(a, x, "."); split(b, y, ".")
    exit !(x[1] + 0 > y[1] + 0 || (x[1] + 0 == y[1] + 0 && x[2] + 0 >= y[2] + 0))
  }'
}

fetch_go() {
  local arch ver file
  [[ "$(uname -s)" == "Darwin" ]] || { echo "Install Go first, then run this again." >&2; exit 1; }
  case "$(uname -m)" in
    arm64) arch=arm64 ;;
    x86_64) arch=amd64 ;;
    *) echo "Unsupported Mac chip: $(uname -m)" >&2; exit 1 ;;
  esac
  ver=$(curl -fsSL "https://go.dev/VERSION?m=text" | head -n 1)
  file="$ver.darwin-$arch.tar.gz"
  echo "Downloading Go $ver to build the helper (one time, about 70 MB)..."
  mkdir -p "$GO_CACHE"
  curl -fL --progress-bar -o "$GO_CACHE/$file" "https://dl.google.com/go/$file"
  if ! echo "$(curl -fsSL "https://dl.google.com/go/$file.sha256")  $GO_CACHE/$file" | shasum -a 256 -c - >/dev/null; then
    rm -f "$GO_CACHE/$file"
    echo "The Go download was damaged. Run this again." >&2
    exit 1
  fi
  rm -rf "$GO_CACHE/go"
  tar -xzf "$GO_CACHE/$file" -C "$GO_CACHE"
  rm -f "$GO_CACHE/$file"
}

build_helper() {
  local GO
  if command -v go >/dev/null && go_new_enough go; then
    GO=go
  else
    GO="$GO_CACHE/go/bin/go"
    go_new_enough "$GO" || fetch_go
    # Keep everything this Go downloads in the cache folder too, not in ~/go.
    export GOTOOLCHAIN=local GOPATH="$GO_CACHE/gopath" GOCACHE="$GO_CACHE/build" GOFLAGS=-modcacherw
  fi
  echo "Building the helper..."
  (cd "$ROOT/host" && "$GO" build -trimpath -ldflags="-s -w" -o "$1" .)
}

dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
build_helper "$dir/slvpn-host"
if [[ "${1:-}" == "--remove" ]]; then
  "$dir/slvpn-host" uninstall
  rm -rf "$GO_CACHE"
  exit 0
fi
"$dir/slvpn-host" install --helper-only
echo "If the extension is already loaded, click 'Try again' in its popup."
