// update.js: SLVPN checks for a new version by itself and installs it.
//
// The helper does the downloading: it only installs a release whose signature
// matches (host/update.go), replacing its own file and, for a copy installed by
// the one-line command, the extension's folder. This file decides when to look
// and when it's safe to restart into the new version: when Chrome starts, when
// the computer is idle or locked, or when "Update now" is pressed.
//
// A copy from the Chrome Web Store is updated by Chrome itself.

import { newer } from "../lib/slvpn.js";

const EVERY_MS = 6 * 60 * 60 * 1000;
/** After a failed check (offline), look again this soon. */
const RETRY_MS = 30 * 60 * 1000;
const IDLE_AFTER_S = 60;

let deps = null; // {request(msg, timeoutMs), connected(), restartHelper()}
let status = {}; // {state, helper, installed, latest, mode, checkedAt, triedAt, error, store, reloadedFor}
let checking = null;
let ready = Promise.resolve();

export function init(d) {
  deps = d;
  ready = chrome.storage.local.get("slvpnUpdate").then((got) => {
    status = got.slvpnUpdate ?? {};
  });
  // Chrome has a new Web Store version waiting: it takes over at our reload.
  chrome.runtime.onUpdateAvailable?.addListener(async ({ version }) => {
    await ready;
    await set({ store: version });
    await applyIfIdle();
  });
  chrome.idle?.onStateChanged.addListener(async (state) => {
    if (state === "active") return;
    await ready;
    await apply();
  });
  return ready;
}

async function set(patch) {
  status = { ...status, ...patch };
  await chrome.storage.local.set({ slvpnUpdate: status });
}

const running = () => chrome.runtime.getManifest().version;

/** What a restart would bring: "extension", "helper" or "" (nothing waiting). */
export function pending(s = status, version = running()) {
  if (s.store && newer(s.store, version)) return "extension";
  // The helper replaced the extension's folder; Chrome still runs the old files.
  if (s.mode === "unpacked" && newer(s.installed, version)) return "extension";
  if (newer(s.installed, s.helper)) return "helper";
  return "";
}

/** We already restarted for this version and Chrome still shows the old one. */
export const stuck = (s = status, version = running()) => s.mode === "unpacked" && !!s.reloadedFor && s.reloadedFor === s.installed && newer(s.installed, version);

export function view() {
  const version = running();
  const waiting = pending(status, version);
  return {
    version,
    helper: status.helper ?? "",
    latest: status.store && newer(status.store, status.latest) ? status.store : status.latest ?? "",
    mode: status.mode ?? "",
    checkedAt: status.checkedAt ?? 0,
    checking: !!checking,
    error: status.error ?? "",
    pending: waiting,
    next: waiting === "extension" && status.store && newer(status.store, version) ? status.store : waiting ? status.installed : "",
    stuck: stuck(status, version),
    // A developer's own build is only told about a newer release.
    available: status.state === "available" && newer(status.latest, version),
  };
}

/** Ask the helper to look, and install what's newer. */
export function check() {
  if (!checking) {
    checking = run().finally(() => {
      checking = null;
    });
  }
  return checking;
}

async function run() {
  await ready;
  if (!deps.connected()) return;
  await set({ triedAt: Date.now() });
  if (status.mode === "store") {
    await chrome.runtime.requestUpdateCheck?.().catch(() => {});
  }
  try {
    const res = await deps.request({ cmd: "update", apply: true }, 120_000);
    const u = res.update ?? {};
    await set({ state: u.state, helper: u.helper, installed: u.installed, latest: u.latest, mode: u.mode, checkedAt: Date.now(), error: "" });
  } catch (e) {
    await set({ error: e.message });
  }
}

/** Look if it's been a while. */
export async function checkIfDue() {
  await ready;
  const now = Date.now();
  const since = now - (status.checkedAt ?? 0);
  const tried = now - (status.triedAt ?? 0);
  if (since >= EVERY_MS && tried >= RETRY_MS) await check();
}

/** Restart into what's waiting. force: the person pressed "Update now". */
export async function apply({ force = false } = {}) {
  await ready;
  const what = pending();
  if (!what) return false;
  if (what === "helper") {
    await set({ helper: status.installed });
    await deps.restartHelper();
    return true;
  }
  // Never restart over and over for a version Chrome doesn't pick up.
  if (!force && stuck()) return false;
  await set({ reloadedFor: status.installed ?? "" });
  chrome.runtime.reload();
  return true;
}

export async function applyIfIdle() {
  const state = await chrome.idle?.queryState(IDLE_AFTER_S).catch(() => "active");
  if (state && state !== "active") await apply();
}
