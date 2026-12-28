/*
 * The log view, rendered for real, against a device that rotates its files.
 *
 *   npm install --no-save jsdom
 *   node web/test/log-viewer.test.mjs
 *
 * The device keeps three log files and deletes the oldest when it needs a new
 * one. The page's list is from the last refresh, so it can name files that are
 * gone. The view then showed "0 B, 0 lines", as if the log were empty.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve, join } from "node:path";

let JSDOM;
try {
  ({ JSDOM } = await import("jsdom"));
} catch {
  console.log("  skip  jsdom not installed (npm install --no-save jsdom)");
  process.exit(0);
}

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/* One esbuild version for the whole repo. Read out of the build script rather
 * than pinned again here — a second copy of a version number is a second
 * thing to forget. */
const ESBUILD_VERSION = readFileSync(join(WEB, "tools/build-single.mjs"), "utf8")
  .match(/ESBUILD_VERSION\s*=\s*"([^"]+)"/)?.[1];
if (!ESBUILD_VERSION) {
  console.log("  FAIL could not read ESBUILD_VERSION out of tools/build-single.mjs");
  process.exit(1);
}

let bundle;
try {
  bundle = execFileSync(
    "npx",
    ["--yes", `esbuild@${ESBUILD_VERSION}`, "test/harness/log-viewer.js",
     "--bundle", "--format=iife", "--platform=browser", "--target=es2022"],
    { cwd: WEB, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
  );
} catch (e) {
  console.log(`  skip  esbuild unavailable (${e.message.split("\n")[0]})`);
  process.exit(0);
}

const css = ["tokens.css", "base.css", "layout.css", "config.css"]
  .map(f => readFileSync(join(WEB, "css", f), "utf8")).join("\n");

const errors = [];
const dom = new JSDOM(
  `<!doctype html><html><head><style>${css}</style></head>` +
  `<body><div id="app"></div><script>${bundle}</script></body></html>`,
  {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    url: "https://example.org/",
    beforeParse(win) {
      win.addEventListener("error", (e) =>
        errors.push("window.error: " + (e.error?.stack || e.message)));
      win.console.error = (...a) => errors.push("console.error: " + a.join(" "));
      win.console.warn = (...a) => errors.push("console.warn: " + a.join(" "));
    },
  },
);

const w = dom.window, d = w.document;
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const click = (el) => el.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));

await wait(300);

let bad = 0;
const t = (name, ok, extra = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${extra ? `  [${extra}]` : ""}`);
  if (!ok) bad++;
};

const T = w.__logTest;
const line = (s) => `[00:00:01.000,000] <inf> app: ${s}\n`;
const text = (sel) => d.querySelector(sel)?.textContent.replace(/\s+/g, " ").trim() ?? "";
const settle = () => wait(60);

T.device({ "LOG.0018": line("a"), "LOG.0019": line("b"), "LOG.0020": line("newest") });
T.listed(["LOG.0015", "LOG.0016", "LOG.0017"]);
T.open();
await settle();
t("opens the newest file on the device, not the newest one listed earlier",
  text(".cfg-head .path") === "/lfs1/LOG.0020" && /newest/.test(text(".logv-body")), text(".cfg-head .path"));
t("...and says nothing about a missing file", !/no longer/.test(text(".logv-status")));
t("the menu offers the files that are there",
  [...d.querySelectorAll('select[aria-label="Log file"] option')].map((o) => o.value.slice(-4)).join() === "0018,0019,0020");
T.close();
await settle();

T.listed(["LOG.0015", "LOG.0016", "LOG.0017"]);
T.open("/lfs1/LOG.0017");
await settle();
t("a file that is gone is replaced by the newest one",
  text(".cfg-head .path") === "/lfs1/LOG.0020" && /newest/.test(text(".logv-body")), text(".cfg-head .path"));
t("...and the view says so", /LOG\.0017 is no longer on the device/.test(text(".logv-status")), text(".logv-status"));

T.device({ "LOG.0021": line("x"), "LOG.0022": line("latest") });
click([...d.querySelectorAll(".logv-bar button")].find((b) => /Reload/.test(b.textContent)));
await settle();
t("Reload notices it too", text(".cfg-head .path") === "/lfs1/LOG.0022" && /latest/.test(text(".logv-body")));
T.close();
await settle();

T.device({ "LOG.0003": line("older"), "LOG.0004": line("newer") });
T.listed(["LOG.0003", "LOG.0004"]);
T.open("/lfs1/LOG.0003");
await settle();
t("a file that is there opens as asked, without a note",
  text(".cfg-head .path") === "/lfs1/LOG.0003" && /older/.test(text(".logv-body")) &&
  !/no longer/.test(text(".logv-status")));
T.close();
await settle();

T.device({});
T.listed(["LOG.0003"]);
T.open("/lfs1/LOG.0003");
await settle();
t("no log files at all: said, not shown as an empty log",
  /no such file|No log files/.test(text(".logv-status")), text(".logv-status"));

t("no errors or warnings on the way", errors.length === 0, errors.join(" | ").slice(0, 300));
console.log(bad === 0 ? "\nall log viewer tests passed" : `\n${bad} FAILED`);
process.exit(bad === 0 ? 0 : 1);
