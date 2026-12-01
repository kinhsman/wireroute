// popup.js: pick where the site you're on goes: an SLVPN country (or one of
// its servers), a server or group of yours, or direct.

import * as store from "../lib/store.js";
import { flag, groupIcon } from "../lib/conf.js";
import { normHost } from "../lib/hosts.js";
import { serverHealth } from "../lib/health.js";
import { SHOW_FROM_BYTES, bytesText, dayKey } from "../lib/usage.js";
import { LOAD, accountMessage, countryView, isCountry, pingText } from "../lib/slvpn.js";
import { el } from "../lib/dom.js";

const $ = (id) => document.getElementById(id);

let tab = null;
let data = null; // {servers, groups, rules, settings, checks, usage, state, info}
let busy = false;
let open = null; // the country whose servers are shown; null = the site's own
let problem = ""; // why the last sign-in press failed

// While the popup is open, speed and up/down readings refresh this often.
const LIVE_EVERY_MS = 4000;

async function loadAll() {
  // ?tab=<id> picks a tab explicitly (used by the screenshot test).
  const forced = Number(new URLSearchParams(location.search).get("tab"));
  [tab] = forced ? [await chrome.tabs.get(forced)] : await chrome.tabs.query({ active: true, currentWindow: true });
  const saved = await store.load(["servers", "groups", "rules", "settings", "checks", "usage"]);
  const state = await store.ask("state", { live: true });
  const info = tab ? await store.ask("tabInfo", { tabId: tab.id, url: tab.url }) : { host: "" };
  data = { ...saved, state, info };
}

function routeName(route) {
  if (route === "direct") return "Direct";
  return (
    data.servers.find((s) => s.id === route) ??
    data.groups.find((g) => g.id === route) ??
    data.state.slvpn.names[route]
  )?.name ?? "Missing server";
}

const todayText = (id) => {
  const n = data.usage?.day === dayKey() ? data.usage.bytes[id] : 0;
  return n >= SHOW_FROM_BYTES ? `${bytesText(n)} today` : "";
};

// --- the SLVPN account card ---

function accountCard() {
  const s = data.state.slvpn;
  if (!s.available) return null;
  const button = (label, cmd, primary = false) =>
    el("button", { class: "btn" + (primary ? " btn-primary" : ""), onclick: (e) => act(cmd, e.target) }, label);
  const words = (title, body, ...more) => [el("h2", {}, title), el("p", { class: "dim" }, body), ...more];
  const error = problem || s.error;
  const trouble = error ? el("p", { class: "problem", role: "alert" }, error) : null;

  if (s.state === "signedout" || s.state === "removed") {
    const body = s.state === "removed" ? "This computer was removed. Sign in to use SLVPN again." : "Sign in and your countries show up by themselves.";
    return words("Get SLVPN servers", body, button("Sign in with Google", "signIn", true), trouble);
  }
  if (s.state === "pairing") {
    return words("Finish on the new tab", "Pick your Google account there. The code should match.", el("div", { class: "code" }, s.code), button("Cancel", "cancelSignIn"));
  }
  if (s.state === "checking") return words("Signing in", "One moment.", trouble);
  const message = accountMessage({ state: s.state });
  if (message) {
    return words(
      message.title,
      message.body,
      message.pill ? el("span", { class: "pill warn" }, message.pill) : button("Sign out", "signOut"),
      trouble
    );
  }
  if (!s.countries.length) return words("No countries yet", "Signed in. The owner hasn't given you a country yet.", button("Sign out", "signOut"), trouble);
  return null;
}

async function act(cmd, button) {
  button.disabled = true;
  problem = "";
  busy = true;
  try {
    await store.ask(cmd);
  } catch (e) {
    problem = e.message;
  } finally {
    busy = false;
  }
  refresh();
}

// --- rows ---

/** One 30px choice: icon, name, a few words, and its radio. */
function choice({ value, icon, name, sub = "", cls = "", dot, title, selected, onPick, chevron }) {
  const pick = () => (onPick ? onPick() : choose(value));
  const line = el(
    "div",
    { class: "line", title, onclick: pick },
    el(
      "button",
      { class: "pick", role: "radio", "aria-checked": String(!!selected), "data-route": value },
      el("span", { class: "flag" }, icon),
      el("span", { class: "nm" }, name),
      sub ? el("span", { class: "sub " + cls }, sub) : null
    ),
    dot !== undefined ? el("span", { class: "dot " + dot }) : null,
    chevron ?? null,
    el("span", { class: "radio" + (selected ? " on" : "") })
  );
  return el("div", { class: "opt" + (selected ? " sel" : "") }, line);
}

/** How a group is doing: which server it uses, or how many are up. */
function groupState(g, via) {
  const states = g.members.map((id) => data.state.tunnels[id]?.state);
  const up = states.filter((s) => s === "up").length;
  if (via) {
    const speed = pingText(data.state.tunnels[via]?.pingMs);
    const h = serverHealth(data.state.tunnels[via], null);
    return { text: routeName(via) + (speed ? ` · ${speed}` : ""), dot: h.cls || "ok", title: `${g.fastest ? "Fastest is" : "Using"} ${routeName(via)}` };
  }
  if (states.every((s) => !s)) return { text: "", dot: "", title: "Off until a site uses it" };
  if (up === 0 && states.some((s) => s === "starting")) return { text: "Connecting", dot: "warn" };
  if (up === 0) return { text: "All down", dot: "bad", cls: "bad", title: "All servers down" };
  return { text: `${up} of ${g.members.length} up`, dot: "ok", title: g.fastest ? "Uses the fastest" : "" };
}

/** Your own groups and servers. */
function mineRows(selected) {
  const { servers, groups, checks, state, info } = data;
  const rows = groups.map((g) => {
    const st = groupState(g, info.route === g.id ? info.via : "");
    const lead = checks[info.route === g.id && info.via ? info.via : g.members[0]]?.loc;
    return choice({ value: g.id, icon: groupIcon(g, lead), name: g.name, sub: st.text, cls: st.cls, dot: st.dot, title: st.title, selected: selected === g.id });
  });
  for (const s of servers) {
    const t = state.tunnels[s.id];
    const h = serverHealth(t, checks[s.id]);
    const sub = t?.state === "up" ? pingText(t.pingMs) : t?.state === "starting" ? "Connecting" : t?.state === "down" ? "Not reachable" : t?.state === "error" ? "Problem" : "";
    const title = [h.title, h.where, todayText(s.id)].filter(Boolean).join("\n");
    rows.push(choice({ value: s.id, icon: flag(checks[s.id]?.loc), name: s.name, sub, cls: h.cls === "bad" ? "bad" : "", dot: h.cls, title, selected: selected === s.id }));
  }
  return rows;
}

// --- SLVPN countries ---

function bars(load) {
  const l = LOAD[load];
  return el("span", { class: "bars " + (l?.cls ?? ""), title: l?.word ?? "", role: "img", "aria-label": l ? `Load: ${l.word}` : "Load unknown" }, el("i"), el("i"), el("i"));
}

/** The servers of one country: Auto, then each with ping and load. */
function serverTable(view) {
  const counts = view.servers.some((s) => s.connected !== undefined);
  const cls = counts ? "row" : "row guest";
  const radio = (on) => el("span", { class: "radio" + (on ? " on" : "") });
  const num = (v) => el("span", { class: "num" }, v);
  const head = el(
    "div",
    { class: cls + " head", "aria-hidden": "true" },
    el("span"),
    el("span", {}, "Server"),
    num("Ping"),
    el("span", {}, "Load"),
    counts ? num("On") : el("span"),
    counts ? num("Mb/s") : null
  );
  const row = (server, on, ...cells) =>
    el("button", { class: cls, role: "radio", "aria-checked": String(on), "data-server": server, onclick: () => choosePin(view.id, server) }, radio(on), ...cells);
  const auto = row("", !view.pin, el("span", { class: "nm all" }, "Auto, best right now"));
  const rows = view.servers.map((s) => {
    const failed = s.failedAt || s.failing;
    const tag = failed ? el("span", { class: "tag warn" }, "failed") : s.backup ? el("span", { class: "tag" }, "backup") : null;
    const mbps = s.mbps === undefined ? "" : s.mbps >= 1000 ? `${Math.round(s.mbps / 1000)}k` : String(s.mbps);
    const title = s.id === view.current ? "In use now" : s.ping < 0 ? "No answer" : "";
    const tail = counts
      ? [num(String(s.connected ?? "")), num(mbps)]
      : [el("span", { class: "word" }, LOAD[s.load]?.word ?? "")];
    const r = row(s.id, view.pin === s.id, el("span", { class: "nm" }, s.name, tag), num(s.ping > 0 ? `${s.ping} ms` : s.ping < 0 ? "–" : ""), bars(s.load), ...tail);
    if (title) r.title = title;
    return r;
  });
  return el("div", { class: "srv" }, head, auto, ...rows);
}

function countryRows(selected) {
  const { state } = data;
  const { slvpn } = state;
  const shown = open ?? (isCountry(selected) ? selected : "");
  const rows = slvpn.countries.map((c) => {
    const view = countryView(c, { status: state.smart[`slvpn-${c.id}`], pins: slvpn.pins, tunnels: state.tunnels, pings: state.pings });
    const expanded = shown === view.id;
    const chevron = el(
      "button",
      {
        class: "chev",
        "aria-expanded": String(expanded),
        "aria-label": `${expanded ? "Hide" : "Show"} ${view.name} servers`,
        onclick: (e) => {
          e.stopPropagation();
          open = expanded ? "" : view.id;
          render();
        },
      },
      expanded ? "▾" : "▸"
    );
    const node = choice({ value: view.id, icon: flag(view.country), name: view.name, sub: view.sub, cls: view.warn ? "warn" : "", selected: selected === view.id, chevron });
    if (expanded) node.append(serverTable(view));
    return node;
  });
  // The site's country is gone (signed out, or taken away): it stays picked,
  // and blocked, until something else is chosen.
  if (isCountry(selected) && !slvpn.countries.some((c) => `slvpn-${c.id}` === selected)) {
    const known = slvpn.names[selected];
    const sub = slvpn.state === "approved" ? "Not yours any more" : "Sign in again";
    rows.push(choice({ value: selected, icon: flag(known?.country), name: known?.name ?? "SLVPN", sub, cls: "warn", selected: true, onPick: () => {} }));
  }
  return rows;
}

// --- render ---

function render() {
  const { servers, groups, rules, settings, state, info } = data;
  const countries = state.slvpn.countries;
  const mine = servers.length + groups.length;
  const lost = isCountry(info.rule?.route) && !countries.some((c) => `slvpn-${c.id}` === info.rule.route);
  const anything = mine > 0 || countries.length > 0;

  $("enabled").checked = settings.enabled;
  $("helper-missing").classList.toggle("hidden", !state.helper.missing);
  $("helper-down").classList.toggle("hidden", state.helper.missing || state.helper.connected || !settings.enabled);
  const paused = !settings.enabled && settings.resumeAt > Date.now();
  $("off").classList.toggle("hidden", settings.enabled || paused);
  $("paused").classList.toggle("hidden", !paused);
  if (paused) {
    const until = new Date(settings.resumeAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    $("paused-text").textContent = `Paused until ${until}.`;
  }
  const u = state.update;
  const ready = u.pending && !u.stuck;
  $("update").classList.toggle("hidden", !ready);
  if (ready) $("update-text").textContent = `SLVPN ${u.next} is ready.`;

  const card = accountCard();
  $("account").classList.toggle("hidden", !card);
  if (card) $("account").replaceChildren(...card.filter(Boolean));

  $("no-servers").classList.toggle("hidden", anything || state.slvpn.available);

  const hasSite = !!info.host && (anything || lost);
  $("site").classList.toggle("hidden", !hasSite);
  if (hasSite) renderSite();

  // Not signed in yet, with nothing to pick for a site: just your own list.
  const alone = !hasSite && !!card;
  $("mine-card").classList.toggle("hidden", !alone);
  if (alone) {
    $("mine-alone").replaceChildren(...(mine ? mineRows("") : [el("p", { class: "none faint" }, "None yet.")]));
    for (const b of $("mine-alone").querySelectorAll(".line, button")) {
      b.onclick = (e) => e.stopPropagation();
      b.style.cursor = "default";
    }
  }
  $("no-site").classList.toggle("hidden", hasSite || alone || !anything);

  const routed = rules.some((r) => r.route !== "direct") || settings.defaultRoute !== "direct";
  const canPause = settings.enabled && anything && (!card || routed);
  $("pause").classList.toggle("hidden", !canPause);
  $("add-footer").classList.toggle("hidden", canPause || !card);
}

function renderSite() {
  const { settings, servers, groups, info, state } = data;
  const favicon = chrome.runtime.getURL(`/_favicon/?pageUrl=${encodeURIComponent(tab.url)}&size=32`);
  if ($("favicon").getAttribute("src") !== favicon) $("favicon").src = favicon;
  $("site-name").textContent = info.site;
  $("host-name").textContent = info.host !== info.site ? info.host : "";

  const status = $("site-status");
  status.title = "";
  if (!settings.enabled || info.route === "direct") {
    status.className = "pill";
    status.textContent = "Not protected";
  } else if (info.usable && isCountry(info.route) && !state.smart[info.route]?.server) {
    status.className = "pill warn";
    status.textContent = "Connecting";
  } else if (info.usable) {
    status.className = "pill ok";
    status.textContent = "Protected";
    if (info.via) status.title = `Using ${routeName(info.via)}`;
  } else {
    status.className = "pill bad";
    const gone = isCountry(info.route) && !state.slvpn.countries.some((c) => `slvpn-${c.id}` === info.route);
    status.textContent = gone ? "Blocked" : isCountry(info.route) ? "Blocked, not reachable" : groups.some((g) => g.id === info.route) ? "Blocked, all servers down" : "Blocked, server down";
  }

  // Scope: whole site (with subdomains) or this exact address.
  const showExact = info.host !== info.site;
  $("exact-row").classList.toggle("hidden", !showExact);
  $("exact-host").textContent = info.host;
  $("exact-site").textContent = info.site;
  if (info.rule && showExact) $("exact").checked = !!info.rule.exact && normHost(info.rule.pattern) === info.host;

  const current = info.rule ? info.rule.route : "default";
  const auto = info.follows
    ? `Goes with ${info.follows}, which uses it (${routeName(info.route)})`
    : `Same as other sites (${routeName(settings.defaultRoute)})`;
  $("basic").replaceChildren(
    choice({ value: "default", icon: "⚙️", name: "Automatic", title: auto, selected: current === "default" }),
    choice({ value: "direct", icon: "🏠", name: "Direct", title: "Your normal connection, no VPN", selected: current === "direct" })
  );
  const countries = countryRows(current);
  $("slvpn-label").classList.toggle("hidden", !countries.length);
  $("countries").replaceChildren(...countries);
  const mine = mineRows(current);
  $("mine-label").classList.toggle("hidden", !(servers.length + groups.length));
  $("mine").replaceChildren(...mine);

  const det = $("detected");
  det.classList.toggle("hidden", info.hosts.length === 0);
  const following = info.hosts.filter((h) => h.why === "detected").length;
  $("detected-count").textContent = info.rule
    ? `${following} of ${info.hosts.length} hidden addresses go with this site`
    : `This site loaded ${info.hosts.length} other addresses`;
  // The live refresh redraws this list; keep it where you scrolled it.
  const keepScroll = $("detected-list").scrollTop;
  queueMicrotask(() => ($("detected-list").scrollTop = keepScroll));
  $("detected-list").replaceChildren(
    ...info.hosts.map((h) =>
      el(
        "li",
        {},
        el("span", { class: "h", title: h.host }, h.host),
        el(
          "span",
          { class: "r", title: h.follows ? `Goes with ${h.follows}` : "" },
          routeName(h.route) + (h.why === "rule" ? " (own pick)" : h.follows && h.follows !== info.site ? ` (with ${h.follows})` : "")
        )
      )
    )
  );
}

async function pickRoute(value) {
  const exact = !$("exact-row").classList.contains("hidden") && $("exact").checked;
  const { info } = data;
  if (value === "default") {
    if (info.rule) {
      await store.ask("setSiteRoute", { pattern: info.rule.pattern, exact: !!info.rule.exact, route: null, tabId: tab.id });
    }
  } else {
    const pattern = exact ? info.host : info.site;
    await store.ask("setSiteRoute", { pattern, exact, route: value, tabId: tab.id });
  }
}

async function whileBusy(work) {
  if (busy) return;
  busy = true;
  document.body.classList.add("busy");
  try {
    await work();
    await refresh();
  } catch (e) {
    alert(e.message);
  } finally {
    busy = false;
    document.body.classList.remove("busy");
  }
}

const choose = (value) => whileBusy(() => pickRoute(value));

/** Pick a server of a country ("" = Auto) and send this site there. */
const choosePin = (country, server) =>
  whileBusy(async () => {
    await store.ask("pin", { country, server });
    const current = data.info.rule?.route;
    if (current !== country) await pickRoute(country);
  });

async function refresh() {
  await loadAll();
  render();
}

$("enabled").addEventListener("change", async (e) => {
  // Read the switch now: a refresh during the save would reset it.
  const on = e.target.checked;
  busy = true;
  try {
    const { settings } = await store.load(["settings"]);
    await store.save({ settings: { ...settings, enabled: on } });
  } finally {
    busy = false;
  }
  setTimeout(refresh, 400);
});
$("open-options").addEventListener("click", () => chrome.runtime.openOptionsPage());
$("pause").addEventListener("click", async () => {
  busy = true;
  try {
    await store.ask("pause", { minutes: 60 });
  } finally {
    busy = false;
  }
  refresh();
});
$("resume").addEventListener("click", async () => {
  busy = true;
  try {
    await store.ask("resume");
  } finally {
    busy = false;
  }
  refresh();
});
const addServer = () => chrome.tabs.create({ url: chrome.runtime.getURL("options/options.html#servers") });
$("add-server").addEventListener("click", addServer);
$("add-footer").addEventListener("click", addServer);
$("open-setup").addEventListener("click", () => chrome.tabs.create({ url: chrome.runtime.getURL("setup/setup.html") }));
$("reconnect").addEventListener("click", async () => {
  await store.ask("reconnect").catch(() => {});
  refresh();
});
$("update-now").addEventListener("click", async () => {
  $("update-text").textContent = "Updating. SLVPN reopens in a moment.";
  $("update-now").classList.add("hidden");
  busy = true;
  await store.ask("applyUpdate").catch(() => {});
});
$("exact").addEventListener("change", async () => {
  // Move the current rule to the new scope (whole site <-> this address).
  const rule = data.info.rule;
  if (!rule) return;
  await store.ask("setSiteRoute", { pattern: rule.pattern, exact: !!rule.exact, route: null, reload: false });
  await choose(rule.route);
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.event === "changed" && !busy) refresh();
});

refresh();
// Fresh countries and round trips, shown as they arrive.
store.ask("opened").then(() => !busy && refresh()).catch(() => {});
// Keep speed and up/down live while the popup is open. Skipped mid-click so a
// redraw never swallows a pick.
setInterval(() => {
  if (!busy && !document.hidden) refresh().catch(() => {});
}, LIVE_EVERY_MS);
