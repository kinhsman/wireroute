// slvpn.js: the SLVPN servers pfRemote gives this person, turned into what the
// helper, the popup and the settings page need. Pure: no chrome.* calls, so it
// runs under Node tests too.
//
// A country is a route ("slvpn-1") and each of its servers a server
// ("slvpn-s3"). They are kept apart from the servers you add yourself: they are
// replaced by every answer from SLVPN and can't be edited or exported.

import { parseConf } from "./conf.js";

export const PREFIX = "slvpn-";
export const countryRoute = (poolId) => `${PREFIX}${poolId}`;
export const serverIdFor = (ref) => `${PREFIX}${ref}`;
export const isManaged = (id) => String(id ?? "").startsWith(PREFIX);
export const isCountry = (id) => /^slvpn-\d+$/.test(String(id ?? ""));
export const poolOf = (id) => (isCountry(id) ? Number(String(id).slice(PREFIX.length)) : 0);

/** Reports sent in one call. */
export const BATCH = 100;

function num(v, min, max, fallback) {
  return Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : fallback;
}

/** The numbers pfRemote sets, kept inside sane limits. */
export function normalizeSettings(raw = {}) {
  return {
    checkEvery: num(raw.checkEvery, 1, 3600, 5),
    failsToMove: num(raw.failsToMove, 1, 100, 3),
    holdSeconds: num(raw.holdSeconds, 10, 86400, 600),
    refreshSeconds: num(raw.refreshSeconds, 60, 86400, 900),
    measureTries: num(raw.measureTries, 1, 10, 3),
    measureWaitMs: num(raw.measureWaitMs, 200, 30000, 2000),
    checkTarget: /^\d{1,3}(\.\d{1,3}){3}$/.test(raw.checkTarget ?? "") ? raw.checkTarget : "1.1.1.1",
    waitingEverySeconds: num(raw.waitingEverySeconds, 2, 3600, 5),
    reportQueue: num(raw.reportQueue, 10, 2000, 500),
    missPenaltyMs: num(raw.missPenaltyMs, 0, 10000, 100),
  };
}

const text = (v, max = 60) => (typeof v === "string" ? v.trim().slice(0, max) : "");

function loadOf(raw) {
  if (!raw || !["quiet", "busy", "very_busy"].includes(raw.level)) return null;
  const out = { level: raw.level };
  if (Number.isFinite(raw.connected)) out.connected = raw.connected;
  if (Number.isFinite(raw.mbps)) out.mbps = raw.mbps;
  return out;
}

function usable(config) {
  try {
    parseConf(config);
    return true;
  } catch {
    return false;
  }
}

/**
 * pfRemote's countries, with the settings it left out (this computer already
 * holds that version) filled in from what's held.
 * @returns {{countries, bad: [{poolId, accessId}]}} bad: settings that can't be read
 */
export function takeCountries(raw, held = []) {
  const kept = new Map();
  for (const c of held) for (const s of c.servers) kept.set(`${s.accessId}:${s.rev}`, s.config);
  const bad = [];
  const countries = [];
  for (const c of Array.isArray(raw) ? raw : []) {
    if (!Number.isInteger(c?.id) || c.id <= 0) continue;
    const servers = [];
    for (const s of Array.isArray(c.servers) ? c.servers : []) {
      if (!Number.isInteger(s?.accessId) || !Number.isInteger(s?.rev) || !/^[\w-]{1,40}$/.test(s?.serverRef ?? "")) continue;
      const old = kept.get(`${s.accessId}:${s.rev}`);
      let config = typeof s.config === "string" && s.config ? s.config : old;
      if (!config) continue;
      if (!usable(config)) {
        bad.push({ poolId: c.id, accessId: s.accessId });
        // New settings that can't be read leave the ones in use.
        const before = held.flatMap((x) => x.servers).find((x) => x.accessId === s.accessId && usable(x.config));
        if (!before) continue;
        config = before.config;
      }
      const failedAt = Date.parse(s.failedAt ?? "");
      servers.push({
        accessId: s.accessId,
        ref: s.serverRef,
        name: text(s.name),
        use: s.use === "backup" ? "backup" : "normal",
        rev: s.rev,
        penaltyMs: num(s.penaltyMs, 0, 100000, 0),
        load: loadOf(s.load),
        failedAt: Number.isFinite(failedAt) ? failedAt : 0,
        config,
      });
    }
    if (!servers.length) continue;
    countries.push({ id: c.id, name: text(c.name, 40) || "SLVPN", country: /^[A-Za-z]{2}$/.test(c.country ?? "") ? c.country.toUpperCase() : "", servers });
  }
  return { countries, bad };
}

/** What a server is called: the owner's friendly name, else its place in the country. */
export const serverName = (server, index) => server.name || `Server ${index + 1}`;

/** The list as it is when SLVPN can't be reached: nothing it counted is still true. */
export function forgetLoad(countries) {
  return countries.map((c) => ({ ...c, servers: c.servers.map((s) => ({ ...s, penaltyMs: 0, load: null })) }));
}

/** Every country and server this list names, by route and server id. */
export function names(countries, before = {}) {
  const out = { ...before };
  for (const c of countries) {
    out[countryRoute(c.id)] = { name: c.name, country: c.country };
    c.servers.forEach((s, i) => (out[serverIdFor(s.ref)] = { name: serverName(s, i), accessId: s.accessId }));
  }
  return out;
}

/**
 * The servers and groups the helper gets for SLVPN.
 * @param o.countries  takeCountries' list
 * @param o.settings   normalizeSettings' numbers
 * @param o.pins       {countryRoute: serverId}  the server the person chose
 * @param o.known      names() so far, for countries that are gone
 * @param o.routes     routes something points at: a gone one stays as an empty
 *                     country, so its sites are blocked, never sent direct
 */
export function helperConfig({ countries = [], settings, pins = {}, known = {}, routes = [] }) {
  const rules = normalizeSettings(settings);
  const servers = new Map();
  const groups = countries.map((c) => {
    const id = countryRoute(c.id);
    const backup = [];
    const penalty = {};
    const members = [];
    c.servers.forEach((s, i) => {
      const sid = serverIdFor(s.ref);
      if (members.includes(sid)) return;
      members.push(sid);
      if (s.use === "backup") backup.push(sid);
      if (s.penaltyMs) penalty[sid] = s.penaltyMs;
      if (!servers.has(sid)) {
        servers.set(sid, { id: sid, name: `${c.name} ${serverName(s, i)}`, ...parseConf(s.config), checkSec: rules.checkEvery, failsDown: rules.failsToMove });
      }
    });
    return {
      id,
      name: c.name,
      members,
      smart: {
        pin: members.includes(pins[id]) ? pins[id] : "",
        backup,
        penalty,
        missMs: rules.missPenaltyMs,
        holdSec: rules.holdSeconds,
        tries: rules.measureTries,
        waitMs: rules.measureWaitMs,
        checkTarget: rules.checkTarget,
      },
    };
  });
  const have = new Set(groups.map((g) => g.id));
  for (const route of new Set(routes)) {
    if (isCountry(route) && !have.has(route)) {
      groups.push({ id: route, name: known[route]?.name ?? "SLVPN", members: [], smart: {} });
    }
  }
  return { servers: [...servers.values()], groups };
}

/** {accessId, rev} for every setting this computer holds. */
export function have(countries) {
  const out = new Map();
  for (const c of countries) for (const s of c.servers) out.set(s.accessId, { accessId: s.accessId, rev: s.rev });
  return [...out.values()];
}

// --- reports: what pfRemote hears about. Never anything about sites. ---

export function makeReport({ event, route, server, from, reason, traffic }, known, { now = Date.now(), id = crypto.randomUUID() } = {}) {
  const access = (sid) => known[sid]?.accessId;
  const r = { eventId: id, at: new Date(now).toISOString(), event };
  if (poolOf(route)) r.poolId = poolOf(route);
  if (access(server)) r.accessId = access(server);
  if (access(from)) r.fromAccessId = access(from);
  if (reason) r.reason = reason;
  r.bytesRx = traffic?.rxBytes ?? 0;
  r.bytesTx = traffic?.txBytes ?? 0;
  return r;
}

/** The newest `max` reports. */
export const queued = (queue, added, max = 500) => [...queue, ...added].slice(-max);

export function accepted(queue, ids) {
  const done = new Set(ids ?? []);
  return queue.filter((r) => !done.has(r.eventId));
}

// --- what the popup and the settings page show ---

export const LOAD = { quiet: { word: "Quiet", cls: "q" }, busy: { word: "Busy", cls: "b" }, very_busy: { word: "Very busy", cls: "v" } };

/** A server's round trip in ms: from its live tunnel, else the last measurement; -1 no answer, 0 unknown. */
export function pingOf(id, { tunnels = {}, pings = {} } = {}) {
  const t = tunnels[id];
  if (t?.state === "up" && t.pingMs > 0) return t.pingMs;
  if (t?.state === "down" || t?.state === "error") return -1;
  return pings[id] ?? 0;
}

export const pingText = (ms) => (ms > 0 ? `${ms} ms` : ms < 0 ? "No answer" : "");

/**
 * One country as shown on screen.
 * @param o.status  the helper's {server, picking, failed} for it, when in use
 * @returns {{id, name, country, sub, warn, current, pin, servers}}
 */
export function countryView(country, { status, pins = {}, tunnels = {}, pings = {} } = {}) {
  const id = countryRoute(country.id);
  const read = { tunnels, pings };
  const servers = country.servers.map((s, i) => {
    const sid = serverIdFor(s.ref);
    const ping = pingOf(sid, read);
    return {
      id: sid,
      name: serverName(s, i),
      backup: s.use === "backup",
      failedAt: s.failedAt || 0,
      failing: tunnels[sid]?.state === "down" || tunnels[sid]?.state === "error",
      ping,
      load: s.load?.level ?? "",
      connected: s.load?.connected,
      mbps: s.load?.mbps,
    };
  });
  const pin = servers.some((s) => s.id === pins[id]) ? pins[id] : "";
  const current = status?.server && servers.some((s) => s.id === status.server) ? status.server : "";
  const named = (s) => (pingText(s.ping) ? `${s.name} · ${pingText(s.ping)}` : s.name);

  let sub;
  let warn = false;
  if (status?.failed) [sub, warn] = ["Not reachable", true];
  else if (status?.picking && !current) sub = "Connecting";
  else if (current) {
    const s = servers.find((x) => x.id === current);
    sub = named(s);
    warn = s.failing;
  } else if (pin) sub = named(servers.find((s) => s.id === pin));
  else {
    const answered = servers.filter((s) => s.ping > 0);
    const normal = answered.filter((s) => !s.backup);
    const best = Math.min(...(normal.length ? normal : answered).map((s) => s.ping));
    sub = Number.isFinite(best) ? `Auto · ${best} ms` : "Auto";
  }
  return { id, name: country.name, country: country.country, sub, warn, current, pin, servers };
}

/** The account's state in the words the screens use. */
export function accountMessage(account) {
  switch (account?.state) {
    case "waiting":
      return { title: "Waiting for approval", body: "You can close this. Your countries appear once the owner says yes.", pill: "Signed in, not approved yet" };
    case "declined":
      return { title: "Not approved", body: "The owner didn't approve this sign-in.", pill: "" };
    case "suspended":
      return { title: "Access paused", body: "The owner paused your access. Your countries come back when it's switched on again.", pill: "" };
    case "set_aside":
      return { title: "Signed in on too many devices", body: "This one was set aside. Sign out and in again to use it.", pill: "" };
    case "removing":
      return { title: "Access is being removed", body: "The owner is removing this account.", pill: "" };
    default:
      return null;
  }
}

/** The SLVPN address, as an origin. https only, plain http for this computer (tests). */
export function cleanServer(raw) {
  try {
    const u = new URL(String(raw ?? "").trim());
    const local = u.hostname === "127.0.0.1" || u.hostname === "localhost";
    return u.protocol === "https:" || (u.protocol === "http:" && local) ? u.origin : "";
  } catch {
    return "";
  }
}

/** Whether version a comes after b ("2.0.10" after "2.0.9"). */
export function newer(a, b) {
  const parts = (v) => String(v ?? "").split(".").map((x) => parseInt(x, 10) || 0);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < 4; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  }
  return false;
}
