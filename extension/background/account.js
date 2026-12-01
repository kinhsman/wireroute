// account.js: signing in to SLVPN and keeping its list of servers fresh.
//
// Signing in works like on the TV: ask for a code, open the page that shows it,
// sign in there with Google, and collect this computer's sign-in once. After
// that one call, "state", brings the countries and takes our reports.
//
// Stored (chrome.storage.local):
//   slvpnAccount  {state, server, token, name, email, settings, askedAt, error, pairing}
//   slvpnData     {countries}              replaced by every good answer
//   slvpnNames    {route or server id: {name, ...}}  so a gone country still has its name
//   slvpnPins     {countryRoute: serverId} the server picked by hand
//   slvpnOutbox   [report]                 waiting to be told

import * as slvpn from "../lib/slvpn.js";

const CALL_MS = 15_000;
const SIGNED_OUT = { state: "signedout" };
const KEYS = ["slvpnAccount", "slvpnData", "slvpnNames", "slvpnPins", "slvpnOutbox"];

let deps = null; // {server(), connected(), deviceName()}
let account = SIGNED_OUT;
let data = { countries: [] };
let names = {};
let pins = {};
let outbox = [];
let asking = null; // the one "state" call in flight
let generation = 0; // goes up on sign-out, so late answers are dropped
let pollTimer = null;
let soonTimer = null;

export async function init(d) {
  deps = d;
  const got = await chrome.storage.local.get(KEYS);
  account = got.slvpnAccount ?? SIGNED_OUT;
  data = got.slvpnData ?? { countries: [] };
  names = got.slvpnNames ?? {};
  pins = got.slvpnPins ?? {};
  outbox = got.slvpnOutbox ?? [];
  if (account.pairing) schedulePoll(0);
}

export const get = () => ({ account, countries: data.countries, names, pins });
export const signedIn = () => !!account.token;

// Writes go one after another, so a report added during a call isn't lost.
let writing = Promise.resolve();
function save(patch) {
  writing = writing.then(() => chrome.storage.local.set(patch)).catch((e) => console.warn("save failed", e));
  return writing;
}

function setAccount(next) {
  account = next;
  return save({ slvpnAccount: next });
}

function setData(countries) {
  if (JSON.stringify(countries) === JSON.stringify(data.countries)) return Promise.resolve();
  data = { countries };
  names = slvpn.names(countries, names);
  return save({ slvpnData: data, slvpnNames: names });
}

function setOutbox(next) {
  outbox = next;
  return save({ slvpnOutbox: next });
}

export function pin(route, serverId) {
  const next = { ...pins };
  if (serverId) next[route] = serverId;
  else delete next[route];
  pins = next;
  return save({ slvpnPins: next });
}

class ApiError extends Error {
  constructor(status, message, removed = false) {
    super(message);
    this.status = status;
    this.removed = removed;
  }
}

async function call(server, path, body, token) {
  let res;
  try {
    res = await fetch(server + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
      body: JSON.stringify(body ?? {}),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(CALL_MS),
    });
  } catch {
    throw new ApiError(0, "Can't reach SLVPN. Check your internet and try again.");
  }
  const json = await res.json().catch(() => null);
  if (!res.ok || !json) throw new ApiError(res.status, json?.error || "SLVPN didn't answer properly.", !!json?.removed);
  return { status: res.status, json };
}

// --- signing in ---

export async function signIn() {
  const server = slvpn.cleanServer(await deps.server());
  if (!server) throw new Error("This copy of SLVPN has no server address. Run the install line again.");
  stopPoll();
  const mine = ++generation;
  const { json } = await call(server, "/tv/api/pair/start", {
    tvName: await deps.deviceName(),
    model: "Chrome",
    appVersion: chrome.runtime.getManifest().version,
  });
  if (mine !== generation) return;
  const url = String(json.url ?? "");
  const pairing = {
    deviceCode: json.deviceCode,
    userCode: json.userCode,
    url,
    until: Date.now() + (json.expiresIn || 300) * 1000,
    every: Math.min(60, Math.max(1, json.pollEvery || 5)),
  };
  await setAccount({ state: "pairing", server, pairing });
  // Only a page of the SLVPN address itself is opened.
  if (slvpn.cleanServer(url) === server) await chrome.tabs.create({ url });
  schedulePoll(pairing.every);
}

export async function cancelSignIn() {
  if (!account.pairing) return;
  stopPoll();
  generation++;
  await setAccount(SIGNED_OUT);
}

function stopPoll() {
  clearTimeout(pollTimer);
  pollTimer = null;
}

function schedulePoll(seconds) {
  stopPoll();
  pollTimer = setTimeout(poll, seconds * 1000);
}

async function poll() {
  pollTimer = null;
  const { pairing, server } = account;
  if (!pairing) return;
  const mine = generation;
  const over = () => setAccount({ ...SIGNED_OUT, error: "That code ran out. Sign in again." });
  try {
    const { status, json } = await call(server, "/tv/api/pair/poll", { deviceCode: pairing.deviceCode });
    if (mine !== generation) return;
    if (status === 202 || !json.token) {
      // A code claimed in its last seconds can still be collected.
      if (Date.now() > pairing.until + 60_000) return over();
      return schedulePoll(pairing.every);
    }
    await setAccount({ state: "checking", server, token: json.token });
    await refresh();
  } catch (e) {
    if (mine !== generation) return;
    if (e.status === 410 || Date.now() > pairing.until + 5 * 60_000) return over();
    schedulePoll(e.status === 429 ? 30 : pairing.every);
  }
}

export async function signOut() {
  const { token, server } = account;
  stopPoll();
  generation++;
  asking = null;
  await wipe(SIGNED_OUT);
  // Tells SLVPN to take this computer off its servers. Signed out here either way.
  if (token) await call(server, "/tv/api/signout", {}, token).catch(() => {});
}

async function wipe(next) {
  await setOutbox([]);
  await setData([]);
  await setAccount(next);
}

// --- the state call ---

/** Ask SLVPN for the countries and tell it what happened. One call at a time. */
export function refresh() {
  if (!account.token) return Promise.resolve();
  if (!asking) {
    const mine = askState().finally(() => {
      if (asking === mine) asking = null;
    });
    asking = mine;
  }
  return asking;
}

/** Refresh when the last answer is older than this. */
export function refreshIfOlder(seconds) {
  if (account.token && Date.now() - (account.askedAt ?? 0) >= seconds * 1000) return refresh();
  return Promise.resolve();
}

async function askState() {
  const mine = generation;
  const { token, server } = account;
  const settings = slvpn.normalizeSettings(account.settings);
  // "Still on this server", so it counts toward that server's limit.
  const beats = deps.connected().map((c) => slvpn.makeReport({ event: "heartbeat", route: c.route, server: c.server, traffic: c.traffic }, names));
  if (beats.length) await setOutbox(slvpn.queued(outbox, beats, settings.reportQueue));
  const sending = outbox.slice(0, slvpn.BATCH);
  try {
    const { json } = await call(server, "/tv/api/state", {
      appVersion: chrome.runtime.getManifest().version,
      have: slvpn.have(data.countries),
      reports: sending,
    }, token);
    if (mine !== generation) return;
    await setOutbox(slvpn.accepted(outbox, json.accepted));
    const state = json.state === "set_aside" ? "set_aside" : json.person?.state ?? "waiting";
    const taken = slvpn.takeCountries(state === "approved" ? json.countries : [], data.countries);
    await setData(taken.countries);
    await setAccount({
      state,
      server,
      token,
      name: json.person?.name ?? account.name ?? "",
      email: json.person?.email ?? account.email ?? "",
      settings: slvpn.normalizeSettings(json.settings),
      askedAt: Date.now(),
      error: "",
    });
    if (taken.bad.length) {
      const bad = taken.bad.map((b) => ({ eventId: crypto.randomUUID(), at: new Date().toISOString(), event: "config_failed", poolId: b.poolId, accessId: b.accessId, reason: "config_rejected" }));
      await setOutbox(slvpn.queued(outbox, bad, settings.reportQueue));
    }
  } catch (e) {
    if (mine !== generation) return;
    if (e.status === 410 && e.removed) {
      generation++;
      await wipe({ state: "removed" });
    } else if (e.status === 401) {
      generation++;
      await wipe({ ...SIGNED_OUT, error: "You were signed out. Sign in again." });
    } else {
      // Keep what we have, but nothing SLVPN counted against a server is news any more.
      await setData(slvpn.forgetLoad(data.countries));
      await setAccount({ ...account, askedAt: Date.now(), error: e.message });
    }
  }
}

/** Something the helper did with a country: queue it and tell SLVPN shortly. */
export async function report(event, traffic) {
  if (!account.token) return;
  const r = slvpn.makeReport({ ...event, route: event.group, traffic }, names);
  await setOutbox(slvpn.queued(outbox, [r], slvpn.normalizeSettings(account.settings).reportQueue));
  clearTimeout(soonTimer);
  soonTimer = setTimeout(refresh, 1000);
}

/** Once a minute: carry on a sign-in, or refresh when it's due. */
export function tick() {
  if (account.pairing) {
    if (!pollTimer) schedulePoll(0);
    return Promise.resolve();
  }
  if (!account.token) return Promise.resolve();
  const s = slvpn.normalizeSettings(account.settings);
  // A little early, so this computer never drops out of a server's count.
  const due = account.state === "approved" ? s.refreshSeconds - 45 : Math.max(55, s.waitingEverySeconds);
  return refreshIfOlder(due);
}

/** While a screen is open and waiting, ask as often as SLVPN suggests. */
export function watching() {
  if (account.token && account.state !== "approved") {
    return refreshIfOlder(slvpn.normalizeSettings(account.settings).waitingEverySeconds);
  }
  return Promise.resolve();
}
