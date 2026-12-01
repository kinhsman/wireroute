// SLVPN end to end: a throwaway Chrome, the real helper, fake WireGuard
// servers and a stand-in for the SLVPN service on this computer. Signs in,
// waits for approval, routes a site through a country, picks servers, loses
// one, and signs out.
//
//   node test/e2e/slvpn.js          (SHOTS=<folder> also saves screenshots)

import http from "node:http";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { Browser, EXT_ID, ROOT, fakePid, finish, setup, sleep, step, until } from "./harness.js";

const { tmp } = await setup(["A", "B", "C"]);
const conf = (n) => readFileSync(join(tmp, `${n}.conf`), "utf8");
const SHOTS = process.env.SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

// --- the stand-in service ---

const fake = { claimed: false, person: "waiting", reports: [], signedOut: 0, removed: false, haveSeen: [] };
const server = (accessId, ref, name, letter, extra = {}) => ({ accessId, serverRef: ref, name, use: "normal", rev: 1, penaltyMs: 0, load: { level: "quiet", connected: 3, mbps: 6 }, config: conf(letter), ...extra });
const countries = () => [
  {
    id: 1,
    name: "Vietnam",
    country: "VN",
    servers: [
      server(11, "s1", "Hanoi 1", "A"),
      server(12, "s2", "Saigon 1", "B", { penaltyMs: 500, load: { level: "busy", connected: 9, mbps: 48 } }),
      server(13, "s3", "Da Nang", "C", { use: "backup", load: { level: "quiet", connected: 0, mbps: 0 }, failedAt: new Date(Date.now() - 12 * 60_000).toISOString() }),
    ],
  },
];

const api = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const send = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const body = raw ? JSON.parse(raw) : {};
    const path = req.url.split("?")[0];
    if (path === "/link") {
      res.writeHead(200, { "Content-Type": "text/html" });
      return res.end("<title>link</title>KMPR-7WXA");
    }
    if (path === "/tv/api/pair/start") return send(200, { deviceCode: "device-1", userCode: "KMPR-7WXA", url: `${base}/link?c=KMPR-7WXA`, expiresIn: 300, pollEvery: 1 });
    if (path === "/tv/api/pair/poll") return fake.claimed ? send(200, { token: "token-1" }) : send(202, { state: "waiting_phone" });
    if (req.headers.authorization !== "Bearer token-1") return send(401, { error: "Sign in again." });
    if (path === "/tv/api/signout") {
      fake.signedOut++;
      return send(200, { ok: true });
    }
    if (path === "/tv/api/state") {
      if (fake.removed) return send(410, { removed: true, error: "Removed." });
      fake.reports.push(...(body.reports ?? []));
      fake.haveSeen = body.have ?? [];
      const held = new Set(fake.haveSeen.map((h) => `${h.accessId}:${h.rev}`));
      const list = fake.person === "approved" ? countries() : [];
      for (const c of list) for (const s of c.servers) if (held.has(`${s.accessId}:${s.rev}`)) delete s.config;
      return send(200, {
        accepted: (body.reports ?? []).map((r) => r.eventId),
        settings: { checkEvery: 1, failsToMove: 2, holdSeconds: 10, refreshSeconds: 60, measureTries: 1, measureWaitMs: 1500, checkTarget: "1.1.1.1", waitingEverySeconds: 2, reportQueue: 500, missPenaltyMs: 100 },
        person: { state: fake.person, name: "Alex", email: "alex@example.com" },
        countries: list,
      });
    }
    send(404, { error: "no" });
  });
});
await new Promise((res) => api.listen(0, "127.0.0.1", res));
const base = `http://127.0.0.1:${api.address().port}`;

// A copy of the extension that knows where the stand-in is.
const extDir = join(tmp, "extension");
cpSync(join(ROOT, "extension"), extDir, { recursive: true });
writeFileSync(join(extDir, "server.json"), JSON.stringify({ server: base }));

const b = new Browser(join(tmp, "profile"));
await b.launch();
await b.cdp("Extensions.loadUnpacked", { path: extDir });
const url = (page) => `chrome-extension://${EXT_ID}/${page}`;
const opt = await b.openPage(url("options/options.html#servers"));
await until(() => b.evaluate(opt.sessionId, "document.readyState === 'complete'"), "options page");
const js = (page, code) => b.evaluate(page.sessionId, code);
const store = (key) => js(opt, `chrome.storage.local.get('${key}').then(x => x['${key}'])`);
const state = () => b.ask(opt.sessionId, "state", { live: true });
const textOf = (page, sel) => js(page, `document.querySelector(${JSON.stringify(sel)})?.innerText ?? ''`);
const press = (page, label) =>
  until(() => js(page, `(() => { const x = [...document.querySelectorAll('button, a')].find(b => b.textContent.trim() === ${JSON.stringify(label)} && b.offsetParent); x?.click(); return !!x })()`), `button ${label}`);

const clipped = [];
async function shot(page, name, width = 360, height) {
  if (!SHOTS) return;
  const media = { features: [{ name: "prefers-color-scheme", value: "dark" }] };
  await b.cdp("Emulation.setEmulatedMedia", media, page.sessionId);
  await b.cdp("Emulation.setDeviceMetricsOverride", { width, height: height ?? 600, deviceScaleFactor: 2, mobile: false }, page.sessionId);
  await sleep(700);
  const h = height ?? (await js(page, "Math.ceil(document.body.getBoundingClientRect().height)"));
  await b.cdp("Emulation.setDeviceMetricsOverride", { width, height: h, deviceScaleFactor: 2, mobile: false }, page.sessionId);
  await sleep(200);
  // Anything cut off, or wider than the window.
  const cut = await js(page, `[...document.querySelectorAll('.nm,.sub,.num,.word,.btn,.pill,.tag,th,td,h1,h2')].filter(e => e.offsetParent && e.clientWidth > 0 && e.scrollWidth > e.clientWidth + 1).map(e => e.textContent.trim())`);
  const wide = await js(page, "document.documentElement.scrollWidth > innerWidth");
  if (cut.length || wide) clipped.push(`${name}: ${wide ? "scrolls sideways; " : ""}${cut.join(" | ")}`);
  const { data } = await b.cdp("Page.captureScreenshot", { format: "png" }, page.sessionId);
  writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, "base64"));
  await b.cdp("Emulation.clearDeviceMetricsOverride", {}, page.sessionId);
}

await until(async () => (await state()).helper.connected, "helper connection");
await js(
  opt,
  `chrome.storage.local.set(${JSON.stringify({
    rules: [{ id: "r1", pattern: "site-a.test", exact: false, route: "direct", autoFollow: true }],
    settings: { enabled: true, defaultRoute: "direct", killSwitch: true, blockWebRTC: true, lanDirect: true, notify: false },
  })})`
);

const site = await b.openPage("http://site-a.test/");
await sleep(1500);
const tabId = await js(opt, `chrome.tabs.query({}).then(ts => ts.find(t => (t.url || '').startsWith('http://site-a.test'))?.id)`);
const popup = () => b.openPage(url(`popup/popup.html?tab=${tabId}`));
let pop = await popup();

console.log("signing in to SLVPN");

await step("signed out: the popup offers sign-in", async () => {
  await until(async () => /Get SLVPN servers/.test(await textOf(pop, "#account")), "sign-in card");
  await shot(pop, "popup-signed-out");
  const welcome = await b.openPage(url("setup/setup.html"));
  await until(async () => /SLVPN is ready/.test(await textOf(welcome, "body")), "welcome");
  await shot(welcome, "welcome", 640);
  await b.close(welcome);
});

await step("sign in: the code is shown and the SLVPN page opens", async () => {
  await press(pop, "Sign in with Google");
  await until(async () => (await textOf(pop, "#account")).includes("KMPR-7WXA"), "code");
  await until(async () => (await b.cdp("Target.getTargets")).targetInfos.some((t) => t.url.startsWith(`${base}/link`)), "code page");
  await shot(pop, "popup-code");
});

await step("signed in but not approved yet: says it's waiting", async () => {
  fake.claimed = true;
  await until(async () => (await state()).slvpn.state === "waiting", "waiting", 20000);
  await until(async () => /Waiting for approval/.test(await textOf(pop, "#account")), "waiting card");
  await shot(pop, "popup-waiting");
});

await step("approved: the country shows up by itself", async () => {
  fake.person = "approved";
  await until(async () => (await state()).slvpn.countries.length === 1, "countries", 20000);
  await until(async () => (await textOf(pop, "#countries")).includes("Vietnam"), "country row", 20000);
  assert.ok(!JSON.stringify((await state()).slvpn).includes("PrivateKey"), "no key reaches a screen");
});

async function visit() {
  const page = await b.openPage(`http://site-a.test/?n=${Math.random()}`);
  try {
    return await until(async () => {
      const [title, href] = (await js(page, "document.title + '|' + location.href")).split("|");
      if (href.startsWith(url("blocked/"))) return "blocked";
      return title.startsWith("page:") ? title.split(" ")[0] : null;
    }, "site", 20000);
  } finally {
    await b.close(page);
  }
}
const goesThrough = (want, what) =>
  until(async () => {
    const got = await visit();
    return got === want || (console.log(`       saw ${got}`), false);
  }, what, 40000);

await step("picking Vietnam sends the site through the best server", async () => {
  await press(pop, "Add my own servers").catch(() => {});
  await b.close(pop);
  pop = await popup();
  await until(() => js(pop, `(() => { const x = document.querySelector('.pick[data-route="slvpn-1"]'); x?.click(); return !!x })()`), "country");
  await until(async () => (await store("rules")).some((r) => r.route === "slvpn-1"), "rule saved");
  await goesThrough("page:A", "through Hanoi 1");
});

await step("SLVPN hears which server is in use", async () => {
  await until(() => fake.reports.some((r) => r.event === "connected" && r.accessId === 11), "connected report", 20000);
  await until(() => fake.haveSeen.length === 3, "settings kept, not fetched twice", 90000);
});

await step("the popup lists the servers with ping and load", async () => {
  await b.close(pop);
  pop = await popup();
  await until(async () => /Hanoi 1[\s\S]*\d+ ms[\s\S]*Saigon 1[\s\S]*\d+ ms/.test(await textOf(pop, ".srv")), "server rows", 30000);
  await shot(pop, "popup-signed-in");
});

await step("a server picked by hand is used", async () => {
  await until(() => js(pop, `(() => { const x = document.querySelector('.row[data-server="slvpn-s2"]'); x?.click(); return !!x })()`), "server row");
  await goesThrough("page:B", "through Saigon 1");
});

await step("the picked server goes down: blocked, never sent direct; Auto moves on", async () => {
  process.kill(fakePid("B"), "SIGSTOP");
  await goesThrough("blocked", "blocked while the picked server is down");
  await b.close(pop);
  pop = await popup();
  await until(async () => /Blocked[\s\S]*Saigon 1[\s\S]*failed/.test(await textOf(pop, "#site")), "popup says so", 20000);
  await shot(pop, "popup-server-down");
  const blocked = await b.openPage(url(`blocked/blocked.html#${encodeURIComponent("http://site-a.test/")}`));
  await until(async () => /Vietnam/.test(await textOf(blocked, "body")), "country named");
  await shot(blocked, "blocked", 640, 480);
  await b.close(blocked);
  await b.ask(opt.sessionId, "pin", { country: "slvpn-1", server: "" });
  await goesThrough("page:A", "Auto back on Hanoi 1");
  process.kill(fakePid("B"), "SIGCONT");
});

await step("on Auto, a server that stops answering is left for another", async () => {
  process.kill(fakePid("A"), "SIGSTOP");
  await goesThrough("page:B", "moved to Saigon 1");
  await until(() => fake.reports.some((r) => r.event === "moved" && r.accessId === 12), "moved report", 30000);
  process.kill(fakePid("A"), "SIGCONT");
});

await step("settings page: account, servers table and updates", async () => {
  await js(opt, "location.hash = '#servers', true");
  await until(async () => /Signed in as alex@example\.com[\s\S]*Vietnam[\s\S]*Hanoi 1/.test(await textOf(opt, "#slvpn")), "SLVPN section", 20000);
  await sleep(3000);
  await shot(opt, "options-servers", 1100, 900);
  // Table headers sit over their columns.
  const aligned = await js(opt, `[...document.querySelectorAll('.country table')].every(t => { const x = (n) => [...n].map(e => Math.round(e.getBoundingClientRect().x)).join(); return x(t.querySelectorAll('th')) === x(t.querySelectorAll('tbody tr:nth-child(2) td')) })`);
  assert.ok(aligned, "headers aligned");
  await shot(opt, "options-servers-narrow", 600, 900);
  await js(opt, "location.hash = '#settings', true");
  await until(async () => /SLVPN 2\.0\.0/.test(await textOf(opt, "#tab-settings")), "updates card");
  await shot(opt, "options-settings", 1100, 800);
  await js(opt, "location.hash = '#sites', true");
  await until(async () => /Vietnam \(SLVPN\)/.test(await textOf(opt, "#site-list")), "country in site list");
  await shot(opt, "options-sites", 1100, 700);
});

await step("signing out blocks the site (never direct) and tells SLVPN", async () => {
  await js(opt, "location.hash = '#servers', window.confirm = () => true, true");
  await until(() => js(opt, `(() => { const x = [...document.querySelectorAll('#slvpn-account button')].find(b => b.textContent === 'Sign out'); x?.click(); return !!x })()`), "sign out");
  await until(() => fake.signedOut === 1, "service told");
  await until(async () => !(await store("slvpnData"))?.countries.length, "countries gone");
  assert.ok(!JSON.stringify(await js(opt, "chrome.storage.local.get(null)")).includes("PrivateKey"), "no SLVPN key left behind");
  await goesThrough("blocked", "blocked after sign-out");
  await b.close(pop);
  pop = await popup();
  await until(async () => /Sign in again/.test(await textOf(pop, "#countries")), "lost country shown");
  await shot(pop, "popup-after-signout");
});

await step("a computer removed by the owner is told so", async () => {
  fake.person = "approved";
  await press(pop, "Sign in with Google");
  await until(async () => (await state()).slvpn.countries.length === 1, "signed in again", 20000);
  fake.removed = true;
  // The next look at SLVPN (opening a screen asks once the last is 30 s old).
  await until(async () => (await b.ask(opt.sessionId, "opened"), (await state()).slvpn.state === "removed"), "removed", 90000);
  await until(async () => /was removed/.test(await textOf(pop, "#account")), "removed card");
});

if (clipped.length) console.log("CLIPPED\n  " + clipped.join("\n  "));
await b.close(site);
api.close();
await b.quit();
finish();
