# SLVPN privacy policy

Last updated: 1 December 2026

SLVPN is a Chrome extension and a small helper program on your computer.

## What stays on your computer
- The websites you picked and which server each one uses
- Other addresses those websites load, found by watching requests in Chrome
- Servers you add yourself, including their keys
- Your settings

The names and addresses of the websites you visit are never sent to the SLVPN service.

## If you sign in to SLVPN
The SLVPN service is run by the person who gave you access. It receives and stores:
- your Google account name and email address, to approve you
- a name for your device and the SLVPN version
- which SLVPN servers you use, when connections work, fail or switch, and how much data went through them

Like any internet service it also sees your IP address, which is used to limit repeated sign-in attempts.

## VPN traffic
Websites you send through a server pass through that server. As with any VPN, whoever runs the server can see your IP address and where that traffic goes. If you add your own WireGuard servers, nothing about them is sent to the SLVPN service.

## Other connections
- To test a server, the helper makes a small request through it to Cloudflare, which shows the country it exits from.
- The helper downloads updates from GitHub.
- If you import servers from your own wg-easy, the extension talks to that server only.

## What we do not do
Your data is not sold or given to third parties, not used for advertising, and not used to judge creditworthiness. SLVPN's use of information received from Chrome APIs follows the Chrome Web Store User Data Policy, including the Limited Use requirements.

## Your choices
Signing out removes this computer from the SLVPN servers. Uninstalling removes the data kept on your computer. To have your account removed, ask the person who gave you access.

## Contact
https://github.com/kinhsman/wireroute/issues
