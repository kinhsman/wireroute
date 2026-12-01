// options.js: Sites, Servers and Settings pages.

import * as store from "../lib/store.js";
import { cleanIcon, flag, groupIcon, parseConf, toConf } from "../lib/conf.js";
import { cleanPattern, normHost } from "../lib/hosts.js";
import { ago, serverHealth, speedText } from "../lib/health.js";
import { SHOW_FROM_BYTES, bytesText, dayKey } from "../lib/usage.js";
import { PACKS, addPack } from "../lib/packs.js";
import * as wgeasy from "../lib/wgeasy.js";
import { LOAD, accountMessage, countryView, isCountry } from "../lib/slvpn.js";
import { el } from "../lib/dom.js";

const $ = (id) => document.getElementById(id);
let d = null; // {servers, rules, learned, settings, checks, state}
let os = ""; // "mac", "win", "linux"
let signInProblem = ""; // why the last SLVPN button press failed

function showNotice(id, text) {
  const n = $(id);
  n.textContent = text;
  n.classList.toggle("hidden", !text);
}

// --- tabs ---

function showTab() {
  const name = (location.hash || "#sites").slice(1);
  for (const t of ["sites", "servers", "settings"]) {
    $("tab-" + t).classList.toggle("hidden", t !== name);
    document.querySelector(`[data-tab="${t}"]`).classList.toggle("active", t === name);
  }
  // Fresh countries and round trips whenever the Servers page is looked at.
  if (name === "servers") store.ask("opened").then(soon).catch(() => {});
}
window.addEventListener("hashchange", showTab);

// --- data ---

async function load() {
  const saved = await store.load(["servers", "groups", "rules", "learned", "settings", "checks", "usage"]);
  let state = { helper: { connected: false, missing: false }, tunnels: {} };
  try {
    state = await store.ask("state");
  } catch {
    /* worker starting */
  }
  d = { ...saved, state };
}

async function refresh() {
  await load();
  render();
}

function routeOptions(selected, { withDefault = false } = {}) {
  const opts = [];
  if (withDefault) opts.push(el("option", { value: "default", selected: selected === "default" }, "Default"));
  opts.push(el("option", { value: "direct", selected: selected === "direct" }, "🏠 Direct (no VPN)"));
  const countries = d.state.slvpn?.countries ?? [];
  for (const c of countries) {
    const id = `slvpn-${c.id}`;
    opts.push(el("option", { value: id, selected: selected === id }, `${flag(c.country)} ${c.name} (SLVPN)`));
  }
  for (const g of d.groups) {
    opts.push(el("option", { value: g.id, selected: selected === g.id }, `${groupIcon(g, d.checks[g.members[0]]?.loc)} ${g.name} (group)`));
  }
  for (const s of d.servers) {
    opts.push(el("option", { value: s.id, selected: selected === s.id }, `${flag(d.checks[s.id]?.loc)} ${s.name}`));
  }
  const known = (id) => d.servers.some((s) => s.id === id) || d.groups.some((g) => g.id === id) || countries.some((c) => `slvpn-${c.id}` === id);
  if (selected && selected !== "default" && selected !== "direct" && !known(selected)) {
    const gone = d.state.slvpn?.names?.[selected]?.name ?? "SLVPN country";
    const why = d.state.slvpn?.state === "approved" ? "not yours any more" : "sign in again";
    opts.push(el("option", { value: selected, selected: true }, isCountry(selected) ? `⚠️ ${gone} (SLVPN, ${why})` : "⚠️ Deleted server"));
  }
  return opts;
}

function tunnelPill(id) {
  const h = serverHealth(d.state.tunnels[id], d.checks[id]);
  return el("span", { class: "pill " + h.cls, title: h.title }, el("span", { class: "dot " + h.cls }), h.text);
}

// --- render ---

function render() {
  const h = d.state.helper;
  const hs = $("helper-state");
  hs.replaceChildren(
    el("span", { class: "dot " + (h.connected ? "ok" : "bad") }),
    el(
      "div",
      {},
      h.connected ? `Helper running (v${h.version})` : h.missing ? "Helper not installed" : "Helper not running",
      !h.connected
        ? el("button", { class: "link", id: "install-helper", onclick: () => chrome.tabs.create({ url: chrome.runtime.getURL("setup/setup.html") }) }, "Install helper")
        : null
    )
  );
  const version = chrome.runtime.getManifest().version;
  $("version").textContent = `v${version.replace(/^(\d+\.\d+)\.0$/, "$1")}`;
  const log = os === "win" ? "%LOCALAPPDATA%\\SLVPN\\Logs\\helper.log" : os === "mac" ? "~/Library/Logs/SLVPN/helper.log" : "";
  $("about").textContent = `SLVPN ${version}.${log ? ` Helper log: ${log}` : ""}`;

  renderSlvpn();
  renderUpdates();
  renderSites();
  renderServers();
  renderGroups();
  renderSettings();
}

function renderSites() {
  const countries = d.state.slvpn?.countries ?? [];
  const country = countries.length ? `slvpn-${countries[0].id}` : "";
  // A pick made in these boxes stays while the page redraws.
  const siteRoute = $("site-route").value;
  $("site-route").replaceChildren(...routeOptions(siteRoute || country || (d.servers[0]?.id ?? "direct")));
  $("add-pack").classList.toggle("hidden", d.servers.length === 0 && !countries.length);
  const packPick = $("pack-pick").value;
  const packRoute = $("pack-route").value;
  $("pack-pick").replaceChildren(...PACKS.map((p) => el("option", { value: p.id, selected: p.id === packPick }, `${p.name} (${p.sites.length})`)));
  $("pack-route").replaceChildren(...routeOptions(packRoute || country || (d.groups[0]?.id ?? d.servers[0]?.id ?? "direct")));
  $("default-route").replaceChildren(...routeOptions(d.settings.defaultRoute));
  $("sites-empty").classList.toggle("hidden", d.rules.length > 0);

  const counts = {};
  for (const id of Object.values(d.learned)) counts[id] = (counts[id] ?? 0) + 1;

  const rules = [...d.rules].sort((a, b) => a.pattern.localeCompare(b.pattern));
  $("site-list").replaceChildren(
    ...rules.map((r) => {
      const hosts = Object.entries(d.learned)
        .filter(([, id]) => id === r.id)
        .map(([host]) => host)
        .sort();
      const select = el("select", { "aria-label": "Server for " + r.pattern }, ...routeOptions(r.route));
      select.addEventListener("change", () => updateRule(r.id, { route: select.value }));

      return el(
        "div",
        { class: "card item" },
        el(
          "div",
          { class: "item-main" },
          el("img", { class: "icon", alt: "", src: chrome.runtime.getURL(`/_favicon/?pageUrl=${encodeURIComponent("https://" + r.pattern)}&size=32`) }),
          el("div", { class: "names" }, el("b", {}, r.pattern), el("span", {}, r.exact ? "Only this exact address" : "Includes all its subdomains")),
          select
        ),
        el(
          "div",
          { class: "item-opts" },
          el(
            "label",
            {},
            el("input", { type: "checkbox", checked: r.autoFollow !== false, onchange: (e) => updateRule(r.id, { autoFollow: e.target.checked }) }),
            "Auto-detect hidden addresses"
          ),
          el(
            "label",
            {},
            el("input", { type: "checkbox", checked: !r.exact, onchange: (e) => updateRule(r.id, { exact: !e.target.checked }) }),
            "Include subdomains"
          ),
          el("span", { class: "spacer" }),
          el("button", { class: "btn btn-sm btn-danger", onclick: () => removeRule(r) }, "Remove")
        ),
        hosts.length
          ? el(
              "details",
              { class: "hosts" },
              el("summary", {}, `${hosts.length} detected hidden addresses follow this site`),
              el(
                "ul",
                {},
                ...hosts.map((host) =>
                  el(
                    "li",
                    {},
                    el("span", { title: host }, host),
                    el("button", { title: "Forget this address", onclick: () => store.ask("forget", { host }).then(refresh) }, "×")
                  )
                )
              )
            )
          : null
      );
    })
  );
}

function renderServers() {
  const usedBy = {};
  for (const r of d.rules) usedBy[r.route] = (usedBy[r.route] ?? 0) + 1;
  $("server-list").replaceChildren(
    ...d.servers.map((s) => {
      const check = d.checks[s.id];
      const checkBtn = el("button", { class: "btn btn-sm" }, "Check");
      checkBtn.addEventListener("click", async () => {
        checkBtn.disabled = true;
        checkBtn.textContent = "Checking";
        try {
          await store.ask("check", { server: s.id });
          await refresh();
        } catch (e) {
          checkBtn.disabled = false;
          checkBtn.textContent = "Check";
          showNotice("server-error", `${s.name}: ${e.message}`);
        }
      });
      const uses = (usedBy[s.id] ?? 0) + (d.settings.defaultRoute === s.id ? 1 : 0);
      return el(
        "div",
        { class: "card item" },
        el(
          "div",
          { class: "item-main" },
          el("span", { class: "icon" }, flag(check?.loc)),
          el("div", { class: "names" }, el("b", {}, s.name), el("span", { class: "mono" }, s.endpoint)),
          tunnelPill(s.id)
        ),
        el(
          "div",
          { class: "item-opts" },
          el(
            "span",
            { class: "server-stats" },
            check
              ? check.sameAsYou
                ? `⚠️ Sites see ${check.ip}, your own address: this server sends its traffic back out through your network`
                : `Sites see ${check.ip}${check.loc ? " (" + check.loc + ")" : ""}`
              : "Not checked yet",
            ` · used by ${d.settings.defaultRoute === s.id ? "every other site" : `${usedBy[s.id] ?? 0} site${usedBy[s.id] === 1 ? "" : "s"}`}`,
            ...d.groups.filter((g) => g.members.includes(s.id)).map((g) => ` · in group ${g.name}`),
            d.usage?.day === dayKey() && d.usage.bytes[s.id] >= SHOW_FROM_BYTES ? ` · ${bytesText(d.usage.bytes[s.id])} today` : "",
            ` · badge shows "${s.label || "auto"}"`
          ),
          el("span", { class: "spacer" }),
          checkBtn,
          el("button", { class: "btn btn-sm", onclick: () => editServer(s) }, "Edit"),
          el("button", { class: "btn btn-sm", onclick: () => renameServer(s) }, "Rename"),
          el("button", { class: "btn btn-sm", onclick: () => download(`${s.name}.conf`, toConf(s), "text/plain") }, "Export"),
          el("button", { class: "btn btn-sm btn-danger", onclick: () => removeServer(s, uses) }, "Delete")
        )
      );
    })
  );
}

function renderSettings() {
  for (const input of document.querySelectorAll("[data-setting]")) {
    input.checked = !!d.settings[input.dataset.setting];
  }
}

// --- SLVPN ---

function press(cmd) {
  return async (e) => {
    e.target.disabled = true;
    signInProblem = "";
    try {
      await store.ask(cmd);
    } catch (err) {
      signInProblem = err.message;
    }
    await refresh();
  };
}

function leave() {
  if (!confirm("Sign out of SLVPN? Sites set to an SLVPN country will be blocked until you sign in again or pick something else.")) return;
  return press("signOut")({ target: document.querySelector("#slvpn-account .btn") });
}

function renderAccount(s) {
  const button = (label, onclick, primary = false) => el("button", { class: "btn" + (primary ? " btn-primary" : ""), onclick }, label);
  const signOut = button("Sign out", leave);
  let title = "SLVPN servers";
  let body = "Sign in and your countries show up by themselves.";
  let extra = [];
  let action = button("Sign in with Google", press("signIn"), true);
  if (s.state === "removed") body = "This computer was removed. Sign in to use SLVPN again.";
  if (s.state === "pairing") {
    [title, body] = ["Finish on the new tab", "Pick your Google account there. The code should match."];
    extra = [el("div", { class: "code" }, s.code)];
    action = button("Cancel", press("cancelSignIn"));
  } else if (s.state === "checking") {
    [title, body, action] = ["Signing in", "One moment.", signOut];
  } else if (s.state === "approved") {
    body = `Signed in${s.email ? ` as ${s.email}` : ""}. ${s.countries.length ? "These update by themselves." : "The owner hasn't given you a country yet."}`;
    action = signOut;
  } else {
    const message = accountMessage({ state: s.state });
    if (message) {
      [title, body, action] = [message.title, message.body, signOut];
      if (message.pill) extra = [el("span", { class: "pill warn" }, message.pill)];
    }
  }
  const problem = signInProblem || s.error;
  $("slvpn-account").replaceChildren(
    el(
      "div",
      { class: "grow" },
      el("b", {}, title),
      el("div", { class: "dim small" }, body),
      problem ? el("div", { class: "small problem", role: "alert" }, problem) : null
    ),
    ...extra,
    action
  );
}

function countryCard(c) {
  const view = countryView(c, { status: d.state.smart?.[`slvpn-${c.id}`], pins: d.state.slvpn.pins, tunnels: d.state.tunnels, pings: d.state.pings });
  const counts = view.servers.some((s) => s.connected !== undefined);
  const inUse = view.servers.find((s) => s.id === view.current);
  const failed = d.state.smart?.[view.id]?.failed;
  const pill = failed
    ? el("span", { class: "pill warn" }, "Not reachable")
    : inUse
      ? el("span", { class: "pill ok" }, view.pin ? `Using ${inUse.name}` : `Auto uses ${inUse.name}`)
      : null;
  const widths = ["", "76px", "60px", ...(counts ? ["88px", "72px"] : []), "150px", "52px"];
  const th = (text, cls = "") => el("th", { class: cls }, text);
  const td = (child, cls = "", title) => el("td", { class: cls, title }, child);
  const use = (server, on, name) =>
    td(
      el(
        "button",
        { class: "use", role: "radio", "aria-checked": String(on), "aria-label": `Use ${name}`, "data-server": server, onclick: () => store.ask("pin", { country: view.id, server }).then(refresh) },
        el("span", { class: "radio" + (on ? " on" : "") })
      ),
      "c"
    );
  const bars = (level) =>
    el("span", { class: "bars " + (LOAD[level]?.cls ?? ""), role: "img", "aria-label": LOAD[level] ? `Load: ${LOAD[level].word}` : "Load unknown", title: LOAD[level]?.word ?? "" }, el("i"), el("i"), el("i"));
  const auto = el("tr", { class: "auto" }, el("td", { class: "l", colspan: String(widths.length - 1) }, "Auto, best right now"), use("", !view.pin, `the best ${view.name} server`));
  const rows = view.servers.map((s) => {
    const last = s.failedAt ? `Failed ${ago((Date.now() - s.failedAt) / 1000)} ago` : s.failing ? "Not answering" : "None";
    return el(
      "tr",
      {},
      td(el("span", {}, s.name, s.backup ? el("span", { class: "tag" }, "backup") : null), "l", s.name),
      td(s.ping > 0 ? `${s.ping} ms` : s.ping < 0 ? "–" : "", "", s.ping < 0 ? "No answer" : undefined),
      td(bars(s.load), "c"),
      counts ? td(String(s.connected ?? "")) : null,
      counts ? td(String(s.mbps ?? "")) : null,
      td(last, last === "None" ? "l" : "l warn"),
      use(s.id, view.pin === s.id, s.name)
    );
  });
  return el(
    "div",
    { class: "card country", "data-country": view.id },
    el("div", { class: "chead" }, el("span", { class: "icon" }, flag(view.country)), el("span", { class: "cn" }, view.name), pill),
    el(
      "div",
      { class: "scroll" },
      el(
        "table",
        { class: counts ? "" : "guest" },
        el("colgroup", {}, ...widths.map((w) => el("col", w ? { style: `width:${w}` } : {}))),
        el(
          "thead",
          {},
          el("tr", {}, th("Server", "l"), th("Ping"), th("Load", "c"), counts ? th("Connected") : null, counts ? th("Mb/s") : null, th("Last problem", "l"), th("Use", "c"))
        ),
        el("tbody", {}, auto, ...rows)
      )
    )
  );
}

function renderSlvpn() {
  const s = d.state.slvpn;
  $("slvpn").classList.toggle("hidden", !s?.available);
  if (!s?.available) return;
  renderAccount(s);
  // Where a narrow window was scrolled to stays.
  const scrolled = [...document.querySelectorAll(".country .scroll")].map((n) => n.scrollLeft);
  $("slvpn-countries").replaceChildren(...s.countries.map(countryCard));
  document.querySelectorAll(".country .scroll").forEach((n, i) => (n.scrollLeft = scrolled[i] ?? 0));
}

// --- updates ---

function updateText(u, helper) {
  if (u.checking) return "Checking.";
  if (u.stuck) return `SLVPN ${u.next} is downloaded, but Chrome loads SLVPN from another folder. Run the install line again, then load that folder.`;
  if (u.pending) return `${u.next} is ready. It installs the next time your computer is idle.`;
  if (u.mode === "store") return "Chrome installs new versions by itself.";
  if (!helper.connected) return "Updates need the helper. It isn't running.";
  if (u.error) return `Couldn't check: ${u.error}`;
  if (u.available) return `${u.latest} is out. This copy was loaded by hand, so it doesn't update itself.`;
  if (u.checkedAt) return `Up to date. Checked ${ago((Date.now() - u.checkedAt) / 1000)} ago.`;
  return "SLVPN checks for new versions by itself.";
}

function renderUpdates() {
  const u = d.state.update;
  if (!u) return;
  $("update-title").textContent = `SLVPN ${u.version}`;
  $("update-sub").textContent = updateText(u, d.state.helper);
  $("check-update").disabled = u.checking || !d.state.helper.connected;
  $("apply-update").classList.toggle("hidden", !u.pending || u.stuck);
}

$("check-update").addEventListener("click", async (e) => {
  e.target.disabled = true;
  $("update-sub").textContent = "Checking.";
  await store.ask("checkUpdate").catch(() => {});
  await refresh().catch(() => {});
});
$("apply-update").addEventListener("click", async (e) => {
  e.target.disabled = true;
  $("update-sub").textContent = "Updating. This page reopens in a moment.";
  await store.ask("applyUpdate").catch(() => {});
});

// --- changes ---
// Every change reads what's saved right now (never the copy on screen, which
// can be a moment old) and changes run one at a time, so quick clicks can't
// undo or duplicate each other.

let queue = Promise.resolve();
function change(fn) {
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
}
const fresh = (keys) => store.load(keys);

// --- sites ---

const updateRule = (id, patch) => change(async () => {
  const { rules: saved } = await fresh(["rules"]);
  const rules = saved.map((r) => (r.id === id ? { ...r, ...patch } : r));
  await store.save({ rules });
  await refresh();
});

const removeRule = (r) => change(async () => {
  const saved = await fresh(["rules", "learned"]);
  const rules = saved.rules.filter((x) => x.id !== r.id);
  const learned = Object.fromEntries(Object.entries(saved.learned).filter(([, id]) => id !== r.id));
  await store.save({ rules, learned });
  await refresh();
});

$("add-site").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = $("site-input").value;
  const route = $("site-route").value;
  change(async () => {
    const pattern = cleanPattern(input);
    if (!pattern) return showNotice("site-error", "That doesn't look like a website. Try something like cnn.com.");
    const { rules: saved } = await fresh(["rules"]);
    if (saved.some((r) => normHost(r.pattern) === pattern && !r.exact)) {
      return showNotice("site-error", `${pattern} is already in the list.`);
    }
    showNotice("site-error", "");
    await store.save({ rules: [...saved, { id: store.newId(), pattern, exact: false, route, autoFollow: true }] });
    if ($("site-input").value === input) $("site-input").value = "";
    await refresh();
  });
});

$("add-pack").addEventListener("submit", (e) => {
  e.preventDefault();
  const pack = PACKS.find((p) => p.id === $("pack-pick").value);
  const route = $("pack-route").value;
  if (!pack) return;
  change(async () => {
    const { rules: saved } = await fresh(["rules"]);
    const res = addPack(saved, pack, route, store.newId);
    await store.save({ rules: res.rules });
    const kept = res.kept.length ? ` ${res.kept.join(", ")} ${res.kept.length === 1 ? "was" : "were"} already in the list and kept ${res.kept.length === 1 ? "its" : "their"} server.` : "";
    showNotice("pack-note", res.added.length ? `Added ${res.added.length} site${res.added.length === 1 ? "" : "s"} from ${pack.name}.${kept}` : `Every site in ${pack.name} was already in the list.`);
    await refresh();
  });
});

$("default-route").addEventListener("change", (e) => {
  const value = e.target.value;
  change(async () => {
    const { settings } = await fresh(["settings"]);
    await store.save({ settings: { ...settings, defaultRoute: value } });
    await refresh();
  });
});

// --- servers ---

const sameServer = (a, b) => a.privateKey === b.privateKey && a.publicKey === b.publicKey && a.endpoint === b.endpoint;

const addServers = (entries) => change(async () => {
  const servers = [...(await fresh(["servers"])).servers];
  const added = [];
  const errors = [];
  for (const { name, text, from } of entries) {
    try {
      const s = parseConf(text);
      if (servers.some((x) => sameServer(x, s))) {
        errors.push(`${name}: already added.`);
        continue;
      }
      // from: where it came from (wg-easy address and client), to spot repeats.
      servers.push({ id: store.newId(), name: name || "Server " + (servers.length + 1), label: "", ...s, ...(from ? { from } : {}) });
      added.push(name);
    } catch (e) {
      errors.push(`${name}: ${e.message}`);
    }
  }
  if (added.length) await store.save({ servers });
  showNotice("server-error", errors.join(" "));
  showNotice("server-ok", added.length ? `Added ${added.join(", ")}. Pick it for a site from the SLVPN icon.` : "");
  await refresh();
});

async function readFiles(files) {
  const entries = [];
  for (const f of files) {
    if (f.size > 64 * 1024) {
      entries.push({ name: f.name, text: "" });
      continue;
    }
    entries.push({ name: f.name.replace(/\.conf$/i, ""), text: await f.text() });
  }
  await addServers(entries);
}

const drop = $("drop");
drop.addEventListener("dragover", (e) => {
  e.preventDefault();
  drop.classList.add("over");
});
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", (e) => {
  e.preventDefault();
  drop.classList.remove("over");
  readFiles([...e.dataTransfer.files]);
});
$("pick-file").addEventListener("click", () => $("file").click());
$("file").addEventListener("change", (e) => {
  readFiles([...e.target.files]);
  e.target.value = "";
});
// The paste box doubles as the editor for a server already added: it opens
// with that server's config, and saving keeps the same server, so its sites,
// groups and badge stay as they are. The helper reconnects it by itself.
let editingId = null;

function openPaste(s) {
  editingId = s?.id ?? null;
  $("paste-title").textContent = s ? `Edit ${s.name}` : "";
  $("paste-title").classList.toggle("hidden", !s);
  $("paste-name").value = s?.name ?? "";
  $("paste-text").value = s ? toConf(s) : "";
  $("paste-save").textContent = s ? "Save changes" : "Add server";
  showNotice("server-error", "");
  $("paste-form").classList.remove("hidden");
  $("paste-form").scrollIntoView({ block: "center", behavior: "smooth" });
  (s ? $("paste-text") : $("paste-name")).focus({ preventScroll: true });
}

function closePaste() {
  editingId = null;
  $("paste-form").classList.add("hidden");
  $("paste-name").value = "";
  $("paste-text").value = "";
}

const editServer = (s) => openPaste(s);

const saveServer = (id, name, text) => change(async () => {
  const { servers, checks } = await fresh(["servers", "checks"]);
  const old = servers.find((x) => x.id === id);
  if (!old) return showNotice("server-error", "That server was deleted meanwhile.");
  let s;
  try {
    s = parseConf(text);
  } catch (e) {
    return showNotice("server-error", `${old.name}: ${e.message}`);
  }
  if (servers.some((x) => x.id !== id && sameServer(x, s))) {
    return showNotice("server-error", "Another server already has this config.");
  }
  const changes = { servers: servers.map((x) => (x.id === id ? { ...x, ...s, name: name || x.name } : x)) };
  // A new address can mean a new exit country: check it again.
  if (s.endpoint !== old.endpoint && checks[id]) {
    const { [id]: _gone, ...rest } = checks;
    changes.checks = rest;
  }
  await store.save(changes);
  showNotice("server-error", "");
  showNotice("server-ok", `Saved ${name || old.name}.`);
  closePaste();
  await refresh();
});

$("show-paste").addEventListener("click", () => openPaste(null));
$("cancel-paste").addEventListener("click", closePaste);
$("paste-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = $("paste-name").value.trim();
  if (editingId) return saveServer(editingId, name, $("paste-text").value);
  await addServers([{ name, text: $("paste-text").value }]);
  if ($("server-error").classList.contains("hidden")) closePaste();
});

async function renameServer(s) {
  const name = prompt("Name for this server", s.name);
  if (name === null || !name.trim()) return;
  const label = prompt("Short badge text (up to 4 letters, like US or VN). Leave empty to use its country.", s.label ?? "");
  await change(async () => {
    const { servers } = await fresh(["servers"]);
    await store.save({
      servers: servers.map((x) =>
        x.id === s.id ? { ...x, name: name.trim(), label: (label ?? x.label ?? "").trim().slice(0, 4).toUpperCase() } : x
      ),
    });
    await refresh();
  });
}

async function removeServer(s, uses) {
  const inGroups = d.groups.filter((g) => g.members.includes(s.id)).map((g) => g.name);
  const parts = [`Delete ${s.name}?`];
  if (uses) parts.push(`${uses} site setting${uses === 1 ? " uses" : "s use"} it. Those sites will be blocked until you pick another server.`);
  if (inGroups.length) parts.push(`It will also be taken out of ${inGroups.join(", ")}.`);
  if (!confirm(parts.join(" "))) return;
  await change(async () => {
    const { servers, groups } = await fresh(["servers", "groups"]);
    await store.save({
      servers: servers.filter((x) => x.id !== s.id),
      groups: groups.map((g) => ({ ...g, members: g.members.filter((m) => m !== s.id) })),
    });
    await refresh();
  });
}

// --- groups ---

/** How a group is doing, from its members' states. */
function groupState(g) {
  const states = g.members.map((id) => d.state.tunnels[id]?.state);
  const up = states.filter((x) => x === "up").length;
  if (!g.members.length) return ["warn", "No servers yet"];
  if (states.every((x) => !x)) return ["", "Off until a site uses it"];
  if (up === 0 && states.some((x) => x === "starting")) return ["warn", "Connecting"];
  if (up === 0) return ["bad", "All servers down"];
  return ["ok", `${up} of ${g.members.length} up`];
}

function renderGroups() {
  const usedBy = {};
  for (const r of d.rules) usedBy[r.route] = (usedBy[r.route] ?? 0) + 1;
  const serverName = (id) => d.servers.find((s) => s.id === id)?.name ?? "Deleted server";
  $("group-list").replaceChildren(
    ...d.groups.map((g) => {
      const [cls, text] = groupState(g);
      const uses = (usedBy[g.id] ?? 0) + (d.settings.defaultRoute === g.id ? 1 : 0);
      const others = d.servers.filter((s) => !g.members.includes(s.id));
      const addSelect = el("select", { "aria-label": `Server to add to ${g.name}` }, ...others.map((s) => el("option", { value: s.id }, `${flag(d.checks[s.id]?.loc)} ${s.name}`)));
      const members = g.members.length
        ? g.members.map((id, i) => {
            const st = d.state.tunnels[id]?.state;
            const dot = st === "up" ? "ok" : st === "starting" ? "warn" : st ? "bad" : "";
            const speed = st === "up" ? speedText(d.state.tunnels[id]?.pingMs) : "";
            return el(
              "li",
              {},
              el("span", { class: "grow" }, `${flag(d.checks[id]?.loc)} ${serverName(id)}`),
              speed ? el("span", { class: "speed" }, speed) : null,
              el("span", { class: "dot " + dot, title: st ?? "off" }),
              el("button", { class: "btn btn-sm", title: "Try this one earlier", disabled: i === 0, onclick: () => moveMember(g.id, i, -1) }, "↑"),
              el("button", { class: "btn btn-sm", title: "Try this one later", disabled: i === g.members.length - 1, onclick: () => moveMember(g.id, i, 1) }, "↓"),
              el("button", { class: "btn btn-sm btn-danger", title: "Take out of this group", onclick: () => removeMember(g.id, id) }, "Remove")
            );
          })
        : [el("li", { class: "empty-note" }, g.fastest ? "Add servers below. The fastest one that's up is used." : "Add servers below. The first one is used while it's up.")];
      const mode = el(
        "select",
        { "aria-label": `Which server ${g.name} uses`, title: "Fastest only moves to another server when it's clearly quicker, so sites don't keep changing address" },
        el("option", { value: "order", selected: !g.fastest }, "The first one that's up"),
        el("option", { value: "fastest", selected: !!g.fastest }, "The fastest one that's up")
      );
      mode.addEventListener("change", () => setFastest(g.id, mode.value === "fastest"));
      return el(
        "div",
        { class: "card item", "data-group": g.id },
        el(
          "div",
          { class: "item-main" },
          el("span", { class: "icon" }, groupIcon(g, d.checks[g.members[0]]?.loc)),
          el("div", { class: "names" }, el("b", {}, g.name), el("span", {}, `used by ${uses} site setting${uses === 1 ? "" : "s"} · badge shows "${g.label || "auto"}"`)),
          el("span", { class: "pill " + cls }, el("span", { class: "dot " + cls }), text)
        ),
        el("ol", { class: "members" }, ...members),
        others.length
          ? el("div", { class: "add-member" }, addSelect, el("button", { class: "btn btn-sm", onclick: () => addMember(g.id, addSelect.value) }, "Add server"))
          : null,
        el(
          "div",
          { class: "item-opts" },
          el("label", {}, "Uses", mode),
          el("span", { class: "spacer" }),
          el("button", { class: "btn btn-sm", onclick: () => renameGroup(g) }, "Rename"),
          el("button", { class: "btn btn-sm btn-danger", onclick: () => removeGroup(g, uses) }, "Delete")
        )
      );
    })
  );
}

const updateGroup = (id, fn) =>
  change(async () => {
    const { groups } = await fresh(["groups"]);
    await store.save({ groups: groups.map((g) => (g.id === id ? fn(g) : g)) });
    await refresh();
  });

const setFastest = (id, fastest) => updateGroup(id, (g) => ({ ...g, fastest }));
const addMember = (id, serverId) => serverId && updateGroup(id, (g) => (g.members.includes(serverId) ? g : { ...g, members: [...g.members, serverId] }));
const removeMember = (id, serverId) => updateGroup(id, (g) => ({ ...g, members: g.members.filter((m) => m !== serverId) }));
const moveMember = (id, index, by) =>
  updateGroup(id, (g) => {
    const members = [...g.members];
    const to = index + by;
    if (to < 0 || to >= members.length) return g;
    [members[index], members[to]] = [members[to], members[index]];
    return { ...g, members };
  });

$("add-group").addEventListener("submit", (e) => {
  e.preventDefault();
  const name = $("group-name").value.trim();
  change(async () => {
    if (!name) return showNotice("group-error", "Give the group a name, like Vietnam.");
    const { groups } = await fresh(["groups"]);
    if (groups.some((g) => g.name.toLowerCase() === name.toLowerCase())) return showNotice("group-error", `There's already a group called ${name}.`);
    showNotice("group-error", "");
    await store.save({ groups: [...groups, { id: store.newId(), name, label: "", members: [] }] });
    $("group-name").value = "";
    await refresh();
  });
});

async function renameGroup(g) {
  const name = prompt("Name for this group", g.name);
  if (name === null || !name.trim()) return;
  const label = prompt("Short badge text (up to 4 letters, like VN). Leave empty to use the name.", g.label ?? "");
  const icon = prompt("Icon: a country code like VN for its flag, or paste any emoji. Leave empty to use the first server's flag.", g.icon ?? "");
  await updateGroup(g.id, (x) => ({
    ...x,
    name: name.trim(),
    label: (label ?? x.label ?? "").trim().slice(0, 4).toUpperCase(),
    icon: icon === null ? x.icon ?? "" : cleanIcon(icon),
  }));
}

async function removeGroup(g, uses) {
  const msg = uses
    ? `Delete ${g.name}? ${uses} site setting${uses === 1 ? " uses" : "s use"} it. Those sites will be blocked until you pick something else.`
    : `Delete ${g.name}? Its servers stay.`;
  if (!confirm(msg)) return;
  await change(async () => {
    const { groups } = await fresh(["groups"]);
    await store.save({ groups: groups.filter((x) => x.id !== g.id) });
    await refresh();
  });
}

// --- settings ---

for (const input of document.querySelectorAll("[data-setting]")) {
  input.addEventListener("change", () => {
    const value = input.checked;
    change(async () => {
      const { settings } = await fresh(["settings"]);
      await store.save({ settings: { ...settings, [input.dataset.setting]: value } });
      await refresh();
    });
  });
}

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = el("a", { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

$("export").addEventListener("click", () => {
  const withKeys = $("with-keys").checked;
  const servers = d.servers.map((s) => (withKeys ? s : { id: s.id, name: s.name, label: s.label, endpoint: s.endpoint }));
  const backup = { slvpn: 1, servers, groups: d.groups, rules: d.rules, learned: d.learned, settings: d.settings };
  download(`slvpn-backup${withKeys ? "-with-keys" : ""}.json`, JSON.stringify(backup, null, 2), "application/json");
});
$("import").addEventListener("click", () => $("import-file").click());
$("import-file").addEventListener("change", async (e) => {
  const f = e.target.files[0];
  e.target.value = "";
  if (!f) return;
  try {
    const b = JSON.parse(await f.text());
    // Backups made before the rename say "wireroute".
    if (b.slvpn !== 1 && b.wireroute !== 1) throw new Error("not an SLVPN backup");
    const full = (b.servers ?? []).filter((s) => s.privateKey && s.publicKey);
    if (!confirm(`Replace your sites and settings with the backup? ${full.length} server(s) with keys will be added.`)) return;
    await change(async () => {
      const saved = await fresh(["servers", "settings"]);
      const servers = [...saved.servers];
      for (const s of full) if (!servers.some((x) => x.id === s.id)) servers.push(s);
      await store.save({
        servers,
        groups: b.groups ?? [],
        rules: b.rules ?? [],
        learned: b.learned ?? {},
        settings: { ...saved.settings, ...(b.settings ?? {}) },
      });
      await refresh();
    });
  } catch (err) {
    alert("Couldn't import: " + err.message);
  }
});
$("forget-all").addEventListener("click", async () => {
  if (!confirm("Forget every detected address?")) return;
  await store.save({ learned: {} });
  await refresh();
});

// --- live updates ---

// Debounced: detected addresses arrive in bursts while you browse.
let refreshTimer = null;
function soon() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, 400);
}
chrome.storage.onChanged.addListener((_c, area) => {
  if (area === "local") soon();
});
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.event === "changed") soon();
});

chrome.runtime.getPlatformInfo((info) => {
  os = info.os;
  if (d) render();
});
showTab();
refresh();

// While a sign-in or an approval is awaited, keep asking.
setInterval(() => {
  const state = d?.state.slvpn?.state;
  if (!document.hidden && (state === "pairing" || state === "checking" || state === "waiting")) {
    store.ask("state", { live: true }).catch(() => {});
  }
}, 5000);

// --- wg-easy ---

let wgBase = "";
let wgClients = [];

function wgShow(which, text = "") {
  $("wgeasy-signin").classList.toggle("hidden", which !== "signin");
  showNotice("wgeasy-error", which === "error" ? text : "");
}

async function wgConnect() {
  const base = wgeasy.cleanBase($("wgeasy-url").value);
  if (!base) return wgShow("error", "Type the address you open wg-easy at, like 10.12.10.25:51821.");
  wgBase = base;
  wgShow("");
  $("wgeasy-connect").disabled = true;
  try {
    wgClients = await wgeasy.listClients(base);
    await store.save({ wgEasy: { url: base } });
    renderWgClients();
  } catch (e) {
    $("wgeasy-clients").classList.add("hidden");
    if (e instanceof wgeasy.SignInNeeded) wgShow("signin");
    else wgShow("error", e.message);
  } finally {
    $("wgeasy-connect").disabled = false;
  }
}

function renderWgClients() {
  const mine = new Set(d.servers.filter((s) => s.from?.base === wgBase).map((s) => String(s.from.client)));
  $("wgeasy-clients").classList.remove("hidden");
  $("wgeasy-list").replaceChildren(
    ...(wgClients.length
      ? wgClients.map((c) => {
          const have = mine.has(String(c.id));
          const busy = wgeasy.inUseElsewhere(c);
          const note = have ? "Already added" : !c.enabled ? "Turned off in wg-easy" : busy ? "⚠️ Another device is using it now" : c.address;
          const box = el("input", { type: "checkbox", value: String(c.id), disabled: have || !c.enabled });
          return el("li", {}, el("label", {}, box, el("span", {}, c.name)), el("span", { class: "note" + (busy && !have ? " warn" : "") }, note));
        })
      : [el("li", { class: "dim" }, "No configs yet. Make one for this computer below.")])
  );
}

async function wgImport(ids) {
  const entries = [];
  const errors = [];
  for (const id of ids) {
    const c = wgClients.find((x) => String(x.id) === String(id));
    try {
      const text = await wgeasy.clientConfig(wgBase, id);
      entries.push({ name: c?.name ?? `wg-easy ${id}`, text, from: { base: wgBase, client: id } });
    } catch (e) {
      errors.push(`${c?.name ?? id}: ${e instanceof wgeasy.SignInNeeded ? "signed out of wg-easy" : e.message}`);
    }
  }
  if (errors.length) wgShow("error", errors.join(" "));
  if (entries.length) await addServers(entries);
  if (wgBase) wgClients = await wgeasy.listClients(wgBase).catch(() => wgClients);
  renderWgClients();
}

$("show-wgeasy").addEventListener("click", async () => {
  $("wgeasy").classList.remove("hidden");
  const { wgEasy } = await chrome.storage.local.get("wgEasy");
  if (wgEasy?.url && !$("wgeasy-url").value) $("wgeasy-url").value = wgEasy.url;
  $("wgeasy-url").focus();
});
$("wgeasy-close").addEventListener("click", () => $("wgeasy").classList.add("hidden"));
$("wgeasy").addEventListener("submit", (e) => {
  e.preventDefault();
  wgConnect();
});
$("wgeasy-open").addEventListener("click", () => {
  const base = wgeasy.cleanBase($("wgeasy-url").value);
  if (base) chrome.tabs.create({ url: base + "/" });
});
$("wgeasy-add").addEventListener("click", async () => {
  const ids = [...document.querySelectorAll("#wgeasy-list input:checked")].map((x) => x.value);
  if (!ids.length) return wgShow("error", "Tick the configs you want first.");
  await wgImport(ids);
});
$("wgeasy-new").addEventListener("click", async () => {
  const name = prompt("Name for this computer's config in wg-easy", "SLVPN " + (navigator.userAgentData?.platform || "computer"));
  if (name === null || !name.trim()) return;
  try {
    const id = await wgeasy.createClient(wgBase, name.trim());
    wgClients = await wgeasy.listClients(wgBase);
    await wgImport([id]);
  } catch (e) {
    if (e instanceof wgeasy.SignInNeeded) wgShow("signin");
    else wgShow("error", e.message);
  }
});
