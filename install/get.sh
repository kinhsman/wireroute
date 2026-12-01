#!/usr/bin/env bash
#
# One-line install of SLVPN for Chrome on a Mac, for your own WireGuard
# servers. No admin rights needed.
#
#   curl -fsSL https://raw.githubusercontent.com/kinhsman/wireroute/main/install/get.sh | bash
#
# Downloads the latest helper from GitHub Releases; the helper installs itself.

set -euo pipefail

# Everything is inside main so a half-downloaded script never runs.
main() {
  local repo="kinhsman/wireroute" arch dir
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) arch=arm64 ;;
    Darwin-x86_64) arch=amd64 ;;
    *) echo "This installer is for Macs. On Windows, use the PowerShell line." >&2; exit 1 ;;
  esac
  dir=$(mktemp -d)
  # The folder's name goes into the cleanup now: dir only exists inside main,
  # and the cleanup runs after main has finished.
  trap "rm -rf '$dir'" EXIT
  echo "Downloading SLVPN..."
  curl -fsSL -o "$dir/slvpn-host" "https://github.com/$repo/releases/latest/download/slvpn-host-darwin-$arch"
  chmod 755 "$dir/slvpn-host"
  "$dir/slvpn-host" install
}

main "$@"
