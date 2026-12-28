/*
 * What the page locks while a node is being updated, rendered for real.
 *
 *   npm install --no-save jsdom
 *   node web/test/node-lock.test.mjs
 *
 * Update updater ends in a restart and Reboot is one: either would leave the
 * node part-flashed. Bundled and mounted as in dfu-banner.test.mjs.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve, join } from "node:path";
import { STATE, RESULT, HEADER_LEN, PAYLOAD_VERSION } from "../js/lib/dfu-status.js";

let JSDOM;
try {
  ({ JSDOM } = await import("jsdom"));
} catch {
  console.log("  skip  jsdom not installed (npm install --no-save jsdom)");
  process.exit(0);
}

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ESBUILD_VERSION = readFileSync(join(WEB, "tools/build-single.mjs"), "utf8")
  .match(/ESBUILD_VERSION\s*=\s*"([^"]+)"/)?.[1];

let bundle;
try {
  bundle = execFileSync(
    "npx",
    ["--yes", `esbuild@${ESBUILD_VERSION}`, "test/harness/node-lock.js",
     "--bundle", "--format=iife", "--platform=browser", "--target=es2022"],
    { cwd: WEB, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
  );
} catch (e) {
  console.log(`  skip  esbuild unavailable (${e.message.split("\n")[0]})`);
  process.exit(0);
}

const errors = [];
const dom = new JSDOM(
  `<!doctype html><html><body><div id="app"></div><script>${bundle}</script></body></html>`,
  {
    runScripts: "dangerously", pretendToBeVisual: true, url: "https://example.org/",
    beforeParse(win) {
      win.addEventListener("error", (e) => errors.push(e.error?.stack || e.message));
      win.console.error = (...a) => errors.push(a.join(" "));
      win.console.warn = (...a) => errors.push(a.join(" "));
      win.confirm = () => true;
      win.prompt = () => "other.zip";
      win.File.prototype.arrayBuffer ??= async () => new win.ArrayBuffer(1);
    },
  },
);
const w = dom.window, d = w.document;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
await wait(300);

let bad = 0;
const t = (name, ok, extra = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && extra ? `  [${extra}]` : ""}`);
  if (!ok) bad++;
};

const feed = async (state, result = RESULT.NONE) => {
  const b = new Array(HEADER_LEN).fill(0);
  b[0] = PAYLOAD_VERSION; b[1] = state; b[3] = result; b[4] = 1; b[5] = 5;
  w.__lockTest.feed(b);
  await wait(60);
};
const buttons = () => [...d.querySelectorAll("button")]
  .map((b) => [(b.getAttribute("aria-label") ?? b.textContent).trim().replace(/ node\.zip$/, ""), b]);
/* Only these: a button added later has its own rule and its own test. */
const KNOWN = ["Update updater", "Refresh", "Upload", "Config", "Device log", "Scan", "Reboot",
  "Auto flash", "Flash", "Check", "Rename", "Delete"];
const locked = () => buttons().filter(([n, b]) => b.disabled && KNOWN.includes(n)).map(([n]) => n).sort().join();
const button = (name) => buttons().find(([n]) => n === name)?.[1];

const names = buttons().map(([n]) => n);
t("the buttons are there", KNOWN.every((n) => names.includes(n)), names.join());
await feed(STATE.IDLE);
t("nothing is locked without a run", locked() === "", locked());
await feed(STATE.SCANNING);
t("while the updater only searches, restarting and file work stay possible",
  locked() === "Auto flash,Check,Flash,Scan", locked());
for (const s of [STATE.UPLOADING, STATE.COOLDOWN]) {
  await feed(s);
  t(`state ${s}: everything that could break the node's update is locked`,
    locked() === "Auto flash,Check,Delete,Flash,Reboot,Rename,Scan,Update updater,Upload", locked());
}
t("...and says why", /node is being updated/.test(button("Reboot")?.title) &&
  /node is being updated/.test(button("Update updater")?.title));
let sent = await w.__lockTest.callAll();
t("...and a click that came first does nothing either", sent === "", sent);
await feed(STATE.DONE, RESULT.OK);
t("all of it is back after the run", locked() === "", locked());
sent = await w.__lockTest.callAll();
t("...and works", sent === "reset,rename,delete,upload", sent);

t("no errors or warnings on the way", errors.length === 0, errors.join(" | ").slice(0, 400));
console.log(bad ? `\n${bad} FAILED` : "\nall passed");
process.exit(bad ? 1 : 0);
