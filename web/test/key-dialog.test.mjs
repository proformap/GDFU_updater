/*
 * The node key form, rendered for real and driven by clicks.
 *
 *   npm install --no-save jsdom
 *   node web/test/key-dialog.test.mjs
 *
 * node-key.test.mjs proves the key material is right. This proves what the
 * user meets: a node with a key leads to a form a password manager can fill,
 * a wrong key starts nothing, the right one answers every try, and afterwards
 * the key is in no place this page can reach.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve, join } from "node:path";
import { STATE, RESULT, HEADER_LEN, PAYLOAD_VERSION } from "../js/lib/dfu-status.js";
import { sessionKeys } from "../js/lib/node-key.js";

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
  bundle = execFileSync("npx",
    ["--yes", `esbuild@${ESBUILD_VERSION}`, "test/harness/key-dialog.js",
     "--bundle", "--format=iife", "--platform=browser", "--target=es2022"],
    { cwd: WEB, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
} catch (e) {
  console.log(`  skip  esbuild unavailable (${e.message.split("\n")[0]})`);
  process.exit(0);
}

const V = JSON.parse(readFileSync(join(WEB, "test/fixtures/gdfu-seal-vectors.json"), "utf8"));
const un = (h) => [...Buffer.from(h, "hex")];
const KEY = V.inputs.node_key, PIN = `gdfu:${V.inputs.target_id}`;
const CHAL = un(V.inputs.challenge);

const errors = [], copied = [], asked = [];
const w = new JSDOM(`<!doctype html><body><div id="app"></div><script>${bundle}</script></body>`, {
  runScripts: "dangerously", pretendToBeVisual: true, url: "https://example.org/",
  beforeParse(win) {
    win.addEventListener("error", (e) => errors.push("window.error: " + (e.error?.stack || e.message)));
    win.console.error = (...a) => errors.push("console.error: " + a.join(" "));
    win.console.warn = (...a) => errors.push("console.warn: " + a.join(" "));
    win.confirm = (m) => { asked.push(m); return true; };
    Object.defineProperty(win.navigator, "clipboard", { value: { writeText: async (x) => { copied.push(x); } } });
  },
}).window;
const d = w.document, T = w.__keyTest;
const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));

let bad = 0;
const t = (name, ok, extra = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${extra ? `  [${extra}]` : ""}`);
  if (!ok) bad++;
};
const feed = async (state, o = {}) => {
  const b = new Uint8Array(HEADER_LEN);
  b[0] = PAYLOAD_VERSION; b[1] = state; b[3] = o.result ?? RESULT.NONE; b[4] = o.attempt ?? 1; b[5] = 5;
  T.feed([...b]);
  await wait();
};
const btn = (label, root = d) => [...root.querySelectorAll("button")].find((b) => b.textContent.trim() === label);
const press = async (b) => { b.dispatchEvent(new w.MouseEvent("click", { bubbles: true, cancelable: true })); await wait(); };
const form = () => d.querySelector("#key-overlay form");
const keyIn = () => d.querySelector('#key-overlay input[type="password"]');
const detail = () => d.querySelector('#key-overlay .key-detail input');
const errText = () => d.querySelector("#key-overlay .cfg-banner.err")?.textContent ?? "";
const enter = async (key) => { keyIn().value = key; await press(form().querySelector('button[type="submit"]')); };
const leaving = () => !w.dispatchEvent(new w.Event("beforeunload", { cancelable: true }));
/* Everywhere a page could have left it: markup, field values, log, storage. */
const traces = () => {
  const text = (d.documentElement.innerHTML.replace(bundle, "") +
    [...d.querySelectorAll("input")].map((i) => i.value).join() + T.lines().join() +
    JSON.stringify({ ...w.localStorage }) + JSON.stringify({ ...w.sessionStorage }) + d.cookie).toUpperCase();
  return text.includes(KEY);
};
const row = (o = {}) => ({ id: PIN, name: "GDFU Solar", rssi: -60, best: -60, n: 3, fl: 8, chal: CHAL, fp: un(V.fingerprint), ...o });

/* --- the scanner leads to the form --------------------------------------- */

T.connect();
T.rows = [row(), row({ id: "gdfu:0A0B0C0D", name: "GDFU Plain", fl: 0, chal: undefined, fp: undefined }),
          row({ id: "gdfu:0E0E0E0E", name: "GDFU Broken", fp: [0, 0, 0, 0] })];
const openForm = async () => {
  T.scan(); await wait();
  const r = [...d.querySelectorAll(".scan-row")].find((x) => /Solar/.test(x.textContent));
  await press(btn("Flash…", r));
  await press(d.querySelector(".scan-file"));
};
T.scan(); await wait();
{
  const by = (n) => [...d.querySelectorAll(".scan-row")].find((x) => x.textContent.includes(n));
  t("only nodes with a key are marked", !!by("Solar").querySelector(".scan-badge") &&
    !by("Plain").querySelector(".scan-badge"));
  t("a node without a valid key cannot be flashed, with a reason",
    btn("Flash…", by("Broken")).disabled && /no valid key/.test(btn("Flash…", by("Broken")).title));
  await press(btn("Flash…", by("Plain")));
  await press(d.querySelector(".scan-file"));
  t("a node without a key gets the same last step, without a key field",
    !!form() && !keyIn() && form().querySelectorAll("input").length === 1 && !!detail() && !T.calls.trigger.length);
  t("...with file, node and ID",
    /repeater_gdfu\.zip to .*Plain ?, ID 0A0B0C0D/.test(form().querySelector(".key-what").textContent.replace(/\s+/g, " ")),
    form().querySelector(".key-what").textContent.replace(/\s+/g, " "));
  t("...and the button has the focus", d.activeElement === btn("Start update"));
  T.triggerError = "busy";
  await press(btn("Start update"));
  t("...a refused start is shown there", !!form() && /did not start: busy/.test(errText()));
  T.triggerError = ""; T.calls.trigger.length = 0;
  await press(btn("Start update"));
  t("...and it starts this node, without a key and without another question",
    JSON.stringify(T.calls.trigger) === JSON.stringify([["/lfs1/repeater_gdfu.zip", "gdfu:0A0B0C0D", false, false]]) &&
    !asked.length && !form());
  T.calls.trigger.length = 0;
}
await openForm();
t("a node with a key opens the form and starts nothing", !!form() && !T.calls.trigger.length && !asked.length);
t("the scanner is closed behind it", !d.querySelector("#scanner-overlay"));

/* --- the form ------------------------------------------------------------ */

{
  const user = form().querySelector('input[autocomplete="username"]');
  t("a login form: user name is the node ID", user?.type === "text" && user.value === V.inputs.target_id, user?.value);
  t("...and the password field is for a saved one", keyIn()?.getAttribute("autocomplete") === "current-password");
  t("...with a submit button", form().querySelectorAll('button[type="submit"]').length === 1 &&
    [...form().querySelectorAll("button")].every((b) => b.hasAttribute("type")));
  t("the key field has the focus", d.activeElement === keyIn());
  /* A phone's keyboard leaves about 330 px. */
  const more = form().querySelector("details");
  t("only file, node, two fields and one button are in view, the rest is folded",
    !more.open && [...form().querySelectorAll("button")].filter((b) => !more.contains(b)).length === 1 &&
    [...form().querySelectorAll("p")].filter((p) => !more.contains(p)).length === 1);
  t("...with the file and the node named",
    /repeater_gdfu\.zip to .*Solar/.test(form().querySelector(".key-what").textContent.replace(/\s+/g, " ")));
}
await press(btn("Copy ID"));
await press(btn("Copy key"));
t("copying an empty key says so", copied.length === 1 && /no key/.test(errText()), errText());
keyIn().value = KEY;
await press(btn("Copy key"));
t("ID and key are copied", copied.join() === `${V.inputs.target_id},${KEY}`);
t("...with a word about the clipboard", /clipboard/.test(d.querySelector("#key-overlay .warn")?.textContent ?? ""));

{
  const fill = async (value) => {
    keyIn().focus(); keyIn().value = value;
    keyIn().dispatchEvent(new w.Event("input", { bubbles: true })); await wait(150);
  };
  const send = form().querySelector('button[type="submit"]');
  await fill("");
  await fill(KEY.slice(0, 20));
  t("half a key leaves the focus in the field", d.activeElement === keyIn());
  for (let i = 21; i <= KEY.length; i++) {
    keyIn().value = KEY.slice(0, i); keyIn().dispatchEvent(new w.Event("input", { bubbles: true }));
  }
  await wait(150);
  t("typing the last digit by hand does too", d.activeElement === keyIn());
  await fill("");
  await fill(KEY);
  t("a key filled in at once moves on to the button, so a phone's keyboard closes",
    d.activeElement === send && keyIn().value === KEY && !T.calls.trigger.length);
}

await enter("FF" + KEY.slice(2));
t("a wrong key starts nothing", !T.calls.trigger.length && !T.held() && /not the key of this node/.test(errText()), errText());
t("...and leaves the field empty", keyIn().value === "");
form().querySelector('input[autocomplete="username"]').value = "A1B2C3D4";
await enter("FF" + KEY.slice(2));
t("another node's entry is pointed out", /says A1B2C3D4, this node is 01020304/.test(errText()));
await enter("1234");
t("a malformed key starts nothing", !T.calls.trigger.length && /32 characters/.test(errText()));

T.triggerError = "this updater's firmware cannot use a key yet — update it first";
await enter(KEY);
t("a refused start is shown in the form and the key is dropped", !!form() && /update it first/.test(errText()) && !T.held());
T.triggerError = ""; T.calls.trigger.length = 0;

keyIn().value = KEY;
d.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await wait();
t("Escape closes the form and starts nothing", !form() && !T.held() && !T.calls.trigger.length && !traces());

/* --- a run with a broken transfer ---------------------------------------- */

T.wanted = { id: PIN, fingerprint: V.fingerprint, challenge: CHAL };
await openForm();
t("the form opens empty again", keyIn().value === "" && !errText());
t("the detailed log is off", detail().checked === false);
detail().checked = true;
await enter("FF" + KEY.slice(2));
t("...and stays ticked after a wrong key", detail().checked === true && !T.calls.trigger.length);
await enter(KEY.toLowerCase());
t("the right key starts the run for this node, with a key and the detailed log",
  JSON.stringify(T.calls.trigger) === JSON.stringify([["/lfs1/repeater_gdfu.zip", PIN, true, true]]) && !form());
t("the key is held, and the page warns before it is left", T.held() && leaving());
await feed(STATE.SCANNING);
t("no keys go out before the updater asks", T.calls.offers.length === 0 && T.held());
const right = (o) => {
  const k = sessionKeys(Uint8Array.from(un(KEY)), PIN, Uint8Array.from(o.challenge), Uint8Array.from(o.nonce));
  return `${o.enc}` === `${k.enc}` && `${o.mac}` === `${k.mac}` && o.id === PIN;
};
await feed(STATE.AWAITING_KEY);
t("the updater gets session keys for its challenge",
  T.calls.offers.length === 1 && right(T.calls.offers[0]) && `${T.calls.offers[0].challenge}` === `${CHAL}`);
t("no Enter key button while the key is here", !btn("Enter key…"));
await feed(STATE.UPLOADING); await feed(STATE.COOLDOWN);
t("the key survives a broken transfer", T.held());
T.wanted.challenge = CHAL.map((b) => b ^ 0x55);
await feed(STATE.AWAITING_KEY, { attempt: 2 });
t("the next try gets new keys for the new challenge", T.calls.offers.length === 2 && right(T.calls.offers[1]) &&
  `${T.calls.offers[1].challenge}` === `${T.wanted.challenge}` && `${T.calls.offers[1].nonce}` !== `${T.calls.offers[0].nonce}`);
await feed(STATE.UPLOADING);
await feed(STATE.DONE, { result: RESULT.OK });
t("the key is forgotten when the run ends", !T.held() && !leaving());
t("no trace of it in the page, the log or browser storage", !traces());

/* --- every other way out -------------------------------------------------- */

const run = async () => { await openForm(); await enter(KEY); await feed(STATE.SCANNING); return T.held(); };
{
  let ok = await run(); await feed(STATE.FAILED, { result: RESULT.KEY_REFUSED });
  t("forgotten after a failure", ok && !T.held());
  ok = await run(); await press(d.querySelector(".dfu-stop"));
  t("forgotten after Stop", ok && T.calls.stops === 1 && !T.held());
  await feed(STATE.IDLE);
  ok = await run(); T.drop(); await wait();
  t("forgotten when the link drops", ok && !T.held() && !leaving());
}

/* --- back after a reload or a dropped link ------------------------------- */

T.calls.trigger.length = T.calls.offers.length = 0;
T.connect();
T.wanted = null;
await feed(STATE.AWAITING_KEY);
t("a waiting run without its key offers the form", !!btn("Enter key…"));
await press(btn("Enter key…"));
t("...but not before the updater names the node", !form() && /not waiting/.test(T.lines().join()));
T.wanted = { id: PIN, fingerprint: V.fingerprint, challenge: CHAL };
await press(btn("Enter key…"));
t("no choice of log for a run that has started", !!form() && !detail());
await enter("FF" + KEY.slice(2));
t("a wrong key is refused here too", /not the key/.test(errText()) && !T.calls.offers.length);
await enter(KEY);
t("the right key continues the run without a new start",
  !form() && T.calls.offers.length === 1 && right(T.calls.offers[0]) && !T.calls.trigger.length);
await feed(STATE.FAILED, { result: RESULT.KEY_TIMEOUT });
await feed(STATE.AWAITING_KEY); await press(btn("Enter key…"));
const wasOpen = !!form();
await feed(STATE.FAILED, { result: RESULT.KEY_TIMEOUT });
t("the form closes when the run ends without it", wasOpen && !form());
t("still no trace of the key", !traces());

/* --- Flash next to a file: the file first, then the node ----------------- */

T.connect();
await feed(STATE.IDLE);
T.calls.trigger.length = 0;
{
  const TWIN = "gdfu:0A0B0C0E";
  const scanner = () => d.querySelector("#scanner-overlay");
  const rowOf = (id) => [...d.querySelectorAll(".scan-row")].find((x) => x.textContent.includes(id));
  const flash = () => press(btn("Flash", d.querySelector(".file-table")));
  T.rows = [row({ rssi: -82 }), row({ id: TWIN, rssi: -50, fp: [9, 9, 9, 9] })];

  T.flashable = false;
  await flash();
  t("a file the updater cannot flash opens nothing", !scanner() && /not for a node/.test(T.lines().at(-1)));
  T.flashable = true;

  await flash();
  t("Flash next to a file starts nothing and asks for the node",
    !!scanner() && !T.calls.trigger.length && !asked.length &&
    /Choose the node for repeater_gdfu\.zip/.test(scanner().textContent.replace(/\s+/g, " ")));
  t("two nodes with the same name show their IDs",
    rowOf("01020304").querySelector(".scan-id-under").textContent === "01020304" &&
    rowOf("0A0B0C0E").querySelector(".scan-id-under").textContent === "0A0B0C0E");
  await press(btn("Choose", rowOf("01020304")));
  t("the file is not asked for again", !!form() && !scanner());
  t("the chosen node is taken, not the strongest",
    form().querySelector('input[autocomplete="username"]').value === V.inputs.target_id);
  t("a weak signal is said", /-82 dBm/.test(d.querySelector(".key-weak")?.textContent ?? ""));

  keyIn().value = KEY;
  await press(btn("Back", d.querySelector("#key-overlay")));
  t("Back leads to the nodes with the same file, and drops the key",
    !form() && /Choose the node for repeater_gdfu\.zip/.test(scanner().textContent.replace(/\s+/g, " ")) && !traces());
  await press(btn("Choose", rowOf("0A0B0C0E")));
  t("no word about a good signal", !d.querySelector(".key-weak"));
  await enter(KEY);
  t("the key of the other node is refused", /not the key of this node/.test(errText()) && !T.calls.trigger.length);
  await press(btn("Back", d.querySelector("#key-overlay")));
  await press(btn("Other file…"));
  t("another file can be chosen instead", !!btn("Flash…", rowOf("01020304")) && !btn("Other file…"));
  await press(btn("Flash…", rowOf("01020304")));
  await press(d.querySelector(".scan-file"));
  await enter(KEY);
  t("the right key starts the run for exactly this node, and the detailed log is off again",
    JSON.stringify(T.calls.trigger) === JSON.stringify([["/lfs1/repeater_gdfu.zip", PIN, true, false]]) && !form());

  await feed(STATE.SCANNING);
  T.calls.inspects.length = 0;
  await flash();
  t("no new update while one is running", !scanner() && !T.calls.inspects.length && /already running/.test(T.lines().at(-1)));
  await feed(STATE.DONE, { result: RESULT.OK });

  const scanBtn = [...d.querySelectorAll(".toolbar button")].find((b) => b.getAttribute("aria-label") === "Scan");
  await press(scanBtn);
  t("Scan opens the same list without a file", !!scanner() && !btn("Other file…") && !!btn("Flash…", rowOf("01020304")));
  t("still no trace of the key", !traces());
}

/* --- what a run locks ---------------------------------------------------- */
{
  const tool = (label) => [...d.querySelectorAll(".toolbar button")].find((b) => b.getAttribute("aria-label") === label);
  const row = (start) => [...d.querySelectorAll(".file-table button")]
    .find((b) => (b.getAttribute("aria-label") ?? b.textContent).trim().startsWith(start));
  const off = (list) => list.filter(([, b]) => b.disabled).map(([n]) => n).join(",");
  const all = () => [
    ...["Update updater", "Refresh", "Upload", "Config", "Device log", "Scan", "Reboot", "Power off", "Auto flash"]
      .map((n) => [n, tool(n)]),
    ...["Flash", "Check", "Rename", "Delete"].map((n) => [n, row(n)])];

  await feed(STATE.IDLE);
  t("nothing is locked without a run", off(all()) === "", off(all()));
  await feed(STATE.SCANNING);
  t("while the updater only searches, restarting and file work stay possible",
    off(all()) === "Scan,Power off,Auto flash,Flash,Check", off(all()));
  for (const s of [STATE.UPLOADING, STATE.COOLDOWN, STATE.AWAITING_KEY]) {
    await feed(s);
    t(`state ${s}: everything that could break the node's update is locked`,
      off(all()) === "Update updater,Upload,Reboot,Scan,Power off,Auto flash,Flash,Check,Rename,Delete"
        .split(",").sort((a, b) => all().findIndex(([n]) => n === a) - all().findIndex(([n]) => n === b)).join(","),
      off(all()));
  }
  t("...and says why", /node is being updated/.test(tool("Reboot").title) &&
    /node is being updated/.test(tool("Update updater").title));
  await feed(STATE.DONE, { result: RESULT.OK });
  t("all of it is back after the run", off(all()) === "", off(all()));
}

t("no console errors", errors.length === 0, errors.join(" | ").slice(0, 400));
console.log(bad ? `\n${bad} FAILED` : "\nall passed");
process.exit(bad ? 1 : 0);
