# SLVPN

Send each website through the VPN server you pick, right from Chrome.
cnn.com through your US server, tv360.vn through your Vietnam server, everything
else direct. Hidden addresses a site uses (video servers, logins, players) are
detected and follow it automatically, even on the first visit.

Servers come from two places, and both work side by side:

- SLVPN: sign in with Google and your countries show up by themselves.
- My servers: your own WireGuard configs, added by hand or from wg-easy.

SLVPN was called WireRoute until version 2.0. It started as a fork of
[WireGuardExt](https://github.com/yoprogramo/wireguardext) (Apache-2.0). The
helper and extension have since been rewritten.

## How it works

```
Chrome tab ──> extension (decides nothing, watches who asks for what)
     │                │ hints: "a tv360.vn tab asked for video.viettel.vn"
     ▼                ▼
local proxy in the helper (127.0.0.1, password protected)
     │  rule? hint? learned? default?
     ├──> WireGuard tunnel to server A
     ├──> WireGuard tunnel to server B
     └──> direct
```

- The helper (`host/`) is a small Go program Chrome starts and stops for you.
  It runs WireGuard in userspace (no admin rights, nothing changes on the Mac's
  network) and holds each brand-new connection for a split second until the
  extension says which site it belongs to.
- The extension (`extension/`) watches every request, sends those hints, points
  Chrome at the helper, blocks WebRTC leaks and shows a blocked page when a
  site's server is unreachable (kill switch).

## Install

No admin rights and no Go needed.

- SLVPN members: open the download page your SLVPN owner gave you. Windows has an
  Install button; Mac and PowerShell have one line to paste. That install knows
  the sign-in address.
- Your own servers only:

  Windows (PowerShell):

  ```powershell
  irm https://raw.githubusercontent.com/kinhsman/wireroute/main/install/get.ps1 | iex
  ```

  Mac (Terminal):

  ```bash
  curl -fsSL https://raw.githubusercontent.com/kinhsman/wireroute/main/install/get.sh | bash
  ```

Chrome has one step of its own. Without a Chrome Web Store listing, open
`chrome://extensions`, switch on Developer mode, press Load unpacked and pick
the folder the installer printed (it is already copied, so paste and press
Enter). With a listing, restart Chrome and press Enable extension.

Then sign in on the page that opens, or drop your WireGuard `.conf` files on the
Servers page. On any site, click the SLVPN icon and pick where it goes.

Coming from WireRoute: first save a backup (Settings, Backup, tick the server
keys). Run the install, then load the new folder without removing the old
extension first. If your servers are missing, import the backup.

To build the helper from source instead, run `./install/install.sh`; a Mac
without Go gets the official one in `~/Library/Caches/SLVPN` (one time, about
70 MB, checksum verified). `./install/install.sh --remove` uninstalls.

## Updates

SLVPN looks for a new version every few hours and installs it when Chrome starts,
when the computer is idle or locked, or when you press Update now. The helper
only installs a release whose list of files is signed with the release key. A
copy from the Chrome Web Store is updated by Chrome.

## Picking a server

Inside an SLVPN country the helper takes the server with the lowest ping, adding
time for lost tries, for how busy the server is and for a recent failure. Backup
servers are used only when no normal one works. A server you pick by hand is
kept: if it fails, the site is blocked until it is back or you pick another.

## What else it does

- The popup shows each server's state, speed and the country sites see you
  in (checked by itself every few hours), plus data used today.
- Groups use the first server that's up, or the fastest one. Fastest only
  moves when another server is clearly quicker (1.5 times and 50 ms faster),
  so sites don't keep seeing a new address.
- Alerts when a server you use stops answering, a group switches, or it's back.
- Pause for an hour from the popup; it turns itself back on.
- Right-click a link to open it through a server, or a page to move its site.
- Site packs: add Vietnam TV, Vietnam music or US streaming sites in one go.

## Releasing

Bump the version in `extension/manifest.json` and `host/types.go`, commit, then
run `./tools/release.sh`. It builds the helper for Windows, Mac and Linux, zips
the extension, signs the list of files and publishes GitHub release
`v<version>`, which installs and updates pick up. It needs the release signing
key (default `~/.config/slvpn/release.key`); keep a copy somewhere safe, because
installed copies cannot be updated without it. `SLVPN_SERVER=https://...` also
builds the Chrome Web Store package. No server address is stored in this
repository.

## Tests

```bash
npm test                          # rules, PAC and config parsing
(cd host && go test -race ./...)  # helper, with fake WireGuard servers
npm run e2e                       # real Chrome: features, real-life browsing,
                                  # break-it (leaks, crashes, restart), DNS
                                  # leaks, every button, SLVPN sign-in against
                                  # a fake service
```

The end-to-end test runs a throwaway headless Chrome profile; it never touches
your own profile. `SHOTS=/some/dir npm run e2e` also saves screenshots. On
Linux, set `CHROME` to a Chrome or Chromium if Google Chrome isn't installed,
and keep `TMPDIR` short (Chrome refuses long socket paths).

DNS leaks are checked twice. `TestNoDNSLeaks` (helper) catches any site name
the helper looks up on your computer instead of inside the tunnel.
`test/e2e/dnsleak.js` reads Chrome's own network log while it browses sites
set to a server, including pages with DNS prefetch, preconnect, links,
pictures and a hovered link, and fails on any lookup Chrome sends out for
them. Both first check that they can see a lookup (a Direct site), so a pass
means something.

## Notes

- Two tabs on the same site always share one server; Chrome can't route per tab.
- Chrome's own background traffic (updates, Safe Browsing) follows the default.
- On Macs where the `BasicAuthOverHttpEnabled` policy is off, the helper's Digest
  login still works.
- Logs: `~/Library/Logs/SLVPN/helper.log` (never contains keys).
- Country flags come from a small bundled font (`extension/lib/fonts/`), since
  Chrome on Windows has none and shows "VN" instead. The flag pictures are
  [Twemoji](https://github.com/twitter/twemoji) (CC-BY 4.0), packed as a font by
  [country-flag-emoji-polyfill](https://github.com/talkjs/country-flag-emoji-polyfill) (MIT).
