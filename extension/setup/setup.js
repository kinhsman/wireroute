// setup.js: the welcome page. While the helper is missing it shows the way to
// install it and moves on by itself; after that, signing in to SLVPN.

import { ask } from "../lib/store.js";
import { accountMessage } from "../lib/slvpn.js";
import { el } from "../lib/dom.js";

const $ = (id) => document.getElementById(id);
const RAW = "https://raw.githubusercontent.com/kinhsman/wireroute/main/install";
const EVERY_MS = 3000;

let os = "win";
let state = null;
let problem = ""; // why the last button press failed
let shown = ""; // what's on screen, so a refresh doesn't redraw under the mouse

const dim = (text) => el("p", { class: "dim" }, text);
const button = (label, onclick, primary = false) => el("button", { class: "btn" + (primary ? " btn-primary" : ""), onclick }, label);
const link = (label, onclick) => el("button", { class: "link", onclick }, label);
const addServers = () => chrome.tabs.create({ url: chrome.runtime.getURL("options/options.html#servers") });

function press(cmd) {
  return async (e) => {
    e.target.disabled = true;
    problem = "";
    try {
      await ask(cmd);
    } catch (err) {
      problem = err.message;
    }
    shown = "";
    await refresh();
  };
}

/** The one line to paste, with its Copy button. */
function command(line) {
  const copy = button("Copy", async () => {
    await navigator.clipboard.writeText(line);
    copy.textContent = "Copied";
    setTimeout(() => (copy.textContent = "Copy"), 1500);
  });
  return el("div", { class: "cmd" }, el("code", {}, line), copy);
}

/** The helper isn't there yet. */
function install(server) {
  const windows = os === "win";
  const line = windows
    ? `irm ${server ? `${server}/tv/win` : `${RAW}/get.ps1`} | iex`
    : `curl -fsSL ${server ? `${server}/tv/mac` : `${RAW}/get.sh`} | bash`;
  const other = link(windows ? "On a Mac?" : "On Windows?", () => {
    os = windows ? "mac" : "win";
    shown = "";
    render();
  });
  const wait = dim(
    state.helper.missing ? "This page moves on by itself when it is done." : "The helper is installed but isn't running. Installing it again fixes that."
  );
  if (windows && server) {
    return {
      title: "One step to finish",
      body: [
        el("a", { class: "btn btn-primary", id: "install", href: `${server}/tv/win/setup.cmd`, download: "SLVPN-Setup.cmd" }, "Install SLVPN"),
        dim("Open the file that downloads. No admin password."),
        dim("Or open PowerShell, paste this line and press Enter."),
        command(line),
        wait,
        other,
      ],
    };
  }
  return {
    title: "One line to finish",
    body: [
      dim(`${windows ? "Windows: open PowerShell" : "Mac: open Terminal"}, paste, press Enter. No admin password.`),
      command(line),
      wait,
      other,
    ],
  };
}

/** The helper runs: sign in to SLVPN, or add your own servers. */
function ready() {
  const s = state.slvpn;
  const own = link("I'll add my own servers", addServers);
  const trouble = problem || s.error ? el("p", { class: "problem", role: "alert" }, problem || s.error) : null;
  const view = (body, title = "SLVPN is ready") => ({ title, pill: "Installed and running", body });

  if (!s.available) return view([dim("Add your WireGuard servers to start."), button("Add a server", addServers, true)]);
  if (s.state === "signedout" || s.state === "removed") {
    const words = s.state === "removed" ? "This computer was removed. Sign in to use SLVPN again." : "Sign in once. Your countries show up by themselves.";
    return view([dim(words), el("div", { class: "two" }, button("Sign in with Google", press("signIn"), true), own), trouble]);
  }
  if (s.state === "pairing") {
    return view(
      [dim("Pick your Google account on the new tab. The code should match."), el("div", { class: "code" }, s.code), button("Cancel", press("cancelSignIn"))],
      "Finish on the new tab"
    );
  }
  if (s.state === "checking") return view([dim("One moment."), trouble], "Signing in");
  const message = accountMessage({ state: s.state });
  if (message) {
    return view(
      [dim(message.body), message.pill ? el("span", { class: "pill warn" }, message.pill) : button("Sign out", press("signOut")), trouble, own],
      message.title
    );
  }
  const words = s.countries.length
    ? "Open a website, click the SLVPN icon and pick a country."
    : "Signed in. The owner hasn't given you a country yet.";
  return view([dim(words), el("div", { class: "two" }, button("Add my own servers", addServers))], "You're signed in");
}

function render() {
  if (!state) return;
  const { helper, slvpn } = state;
  const next = JSON.stringify([os, helper.connected, helper.missing, slvpn.available, slvpn.server, slvpn.state, slvpn.code, slvpn.error, slvpn.countries.length, problem]);
  if (next === shown) return;
  shown = next;
  const screen = helper.connected ? ready() : install(slvpn.server);
  $("title").textContent = screen.title;
  $("pill").className = "pill ok" + (screen.pill ? "" : " hidden");
  $("pill").textContent = screen.pill ?? "";
  $("body").replaceChildren(...screen.body.filter(Boolean));
}

async function refresh() {
  state = await ask("state", { live: true }).catch(() => state);
  render();
}

let busy = false;
async function tick() {
  if (busy || document.hidden) return;
  busy = true;
  try {
    // Nothing to press: the page finds the helper by itself once it's in.
    if (state && !state.helper.connected) await ask("reconnect").catch(() => {});
    await refresh();
  } finally {
    busy = false;
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.event === "changed") refresh();
});
chrome.runtime.getPlatformInfo((info) => {
  os = info.os === "win" ? "win" : "mac";
  shown = "";
  render();
});

refresh();
setInterval(tick, EVERY_MS);
