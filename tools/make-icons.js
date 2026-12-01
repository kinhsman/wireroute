// Builds the extension icons: the SLVPN shield with its four squares, one lit.
// The small sizes have their own, simpler drawing so they stay sharp. Renders
// in headless Chrome (canvas), so no image libraries needed.
//
//   node tools/make-icons.js

import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SIZES = [16, 32, 48, 128, 512];

const squares = (at, side, radius) =>
  at.map(([x, y], i) => `<rect x="${x}" y="${y}" width="${side}" height="${side}" rx="${radius}" fill="${i === 0 ? "#3FD0B8" : "REST"}"/>`).join("");

const large =
  '<path fill="#0B0C0E" stroke="#69707C" stroke-width="5" stroke-linejoin="round" d="M54,12.5 L84.5,22.5 Q88,23.7 88,27.5 V51 C88,73.5 74,89.5 54,97 C34,89.5 20,73.5 20,51 V27.5 Q20,23.7 23.5,22.5 Z"/>' +
  squares([[33.5, 30], [56.5, 30], [33.5, 53], [56.5, 53]], 18, 5).replaceAll("REST", "#4C515A");

const small =
  '<path fill="#0B0C0E" stroke="#AEB5C0" stroke-width="1.3" stroke-linejoin="round" d="M8,0.8 L15,3.1 V7.6 C15,11.8 12,14.2 8,15.3 C4,14.2 1,11.8 1,7.6 V3.1 Z"/>' +
  squares([[3.6, 3.6], [8.4, 3.6], [3.6, 8.4], [8.4, 8.4]], 4, 1).replaceAll("REST", "#8D95A1");

const svg = (size) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="${size <= 32 ? "0 0 16 16" : "8.5 9.25 91 91"}">${size <= 32 ? small : large}</svg>`;
const sources = Object.fromEntries(SIZES.map((s) => [s, "data:image/svg+xml;base64," + Buffer.from(svg(s)).toString("base64")]));

// Runs inside the page. Returns {size: dataURL}.
const render = `(async () => {
  const out = {};
  for (const [size, src] of Object.entries(${JSON.stringify(sources)})) {
    const img = new Image();
    img.src = src;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = Number(size);
    canvas.getContext("2d").drawImage(img, 0, 0);
    out[size] = canvas.toDataURL("image/png");
  }
  return out;
})()`;

const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-pipe", `--user-data-dir=${join(ROOT, ".icon-profile")}`, "about:blank"], {
  stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
});
let id = 0;
let buf = "";
const waiting = new Map();
chrome.stdio[4].on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\0")) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (waiting.has(msg.id)) waiting.get(msg.id)(msg);
  }
});
const cdp = (method, params = {}, sessionId) =>
  new Promise((res) => {
    const n = ++id;
    waiting.set(n, res);
    chrome.stdio[3].write(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0");
  });

try {
  const { result: { targetId } } = await cdp("Target.createTarget", { url: "about:blank" });
  const { result: { sessionId } } = await cdp("Target.attachToTarget", { targetId, flatten: true });
  const r = await cdp("Runtime.evaluate", { expression: render, awaitPromise: true, returnByValue: true }, sessionId);
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  const urls = r.result.result.value;
  for (const size of SIZES) {
    const png = Buffer.from(urls[size].split(",")[1], "base64");
    const dest = size === 512 ? join(ROOT, "design", "icon-512.png") : join(ROOT, "extension", "icons", `icon-${size}.png`);
    writeFileSync(dest, png);
    console.log("wrote", dest);
  }
} finally {
  chrome.kill("SIGKILL");
}
