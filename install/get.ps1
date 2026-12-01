# One-line install of SLVPN for Chrome on Windows, for your own WireGuard
# servers. No admin rights needed.
#
#   irm https://raw.githubusercontent.com/kinhsman/wireroute/main/install/get.ps1 | iex
#
# Downloads the latest helper from GitHub Releases; the helper installs itself.

& {
  $ErrorActionPreference = "Stop"
  $ProgressPreference = "SilentlyContinue"  # PowerShell 5 downloads far faster without the progress bar
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $repo = "kinhsman/wireroute"
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "amd64" }
  $dir = Join-Path $env:TEMP ("slvpn-" + [guid]::NewGuid())
  New-Item -ItemType Directory -Path $dir | Out-Null
  try {
    Write-Host "Downloading SLVPN..."
    $exe = Join-Path $dir "slvpn-host.exe"
    Invoke-WebRequest -UseBasicParsing "https://github.com/$repo/releases/latest/download/slvpn-host-windows-$arch.exe" -OutFile $exe
    & $exe install
    if ($LASTEXITCODE -ne 0) { throw "The install didn't finish." }
  } finally {
    Remove-Item -Recurse -Force $dir -ErrorAction SilentlyContinue
  }
}
