/*
 * Bluetooth pairing, as the user meets it: what the page says before, during
 * and after, and that an updater without pairing connects as it always did.
 *
 *   npm install --no-save jsdom
 *   node web/test/pairing.test.mjs
 *
 * The browser's Bluetooth is scripted. What real browsers do with a wrong PIN
 * or a cancelled window is not shown by this.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve, join } from "node:path";
import { PHASE, connectProblem, lostNotice, pinFrom, watchPin } from "../js/lib/pairing.js";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let bad = 0;
const t = (name, ok, extra = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${ok || !extra ? "" : `  [${extra}]`}`);
  if (!ok) bad++;
};
const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const all = (p) => [p.title, ...p.lines].join(" ");

/* --- the firmware's settings ---------------------------------------------- */
{
  const UPD = join(WEB, "../updater");
  const read = (f) => readFileSync(join(UPD, f), "utf8");
  const prj = new Map(read("prj.conf").split("\n")
    .filter((l) => l.startsWith("CONFIG_")).map((l) => l.split("=")));
  t("pairing is on for every board", prj.get("CONFIG_APP_BT_PAIRING") === "y");
  t("...only with a code: level 4", prj.get("CONFIG_BT_SMP_SC_ONLY") === "y" &&
    prj.get("CONFIG_MCUMGR_TRANSPORT_BT_PERM_RW_AUTHEN") === "y");
  /* prj.conf comes first, so a later file could turn it off for some boards. */
  const later = [...readdirSync(join(UPD, "boards")).map((f) => `boards/${f}`),
                 ...readdirSync(join(UPD, "socs")).map((f) => `socs/${f}`)].filter((f) => f.endsWith(".conf"));
  const weaker = later.filter((f) =>
    /^CONFIG_(APP_BT_PAIRING\w*|BT_SMP\w*|BT_BONDABLE|BT_SETTINGS|MCUMGR_TRANSPORT_BT_PERM\w*)=/m.test(read(f)));
  t("...and no board changes that", later.length >= 12 && weaker.length === 0, weaker.join(" "));

  /* Without a storage_partition a board forgets every device at a restart. */
  const partitions = (f, seen = new Set()) => {
    if (seen.has(f)) return "";
    seen.add(f);
    const src = read(f);
    return src + [...src.matchAll(/^#include "([^"]+)"/gm)]
      .map((m) => partitions(join(dirname(f), m[1]), seen)).join("");
  };
  for (const f of readdirSync(join(UPD, "boards")).filter((f) => f.endsWith(".overlay"))) {
    t(`${f}: has a place for the pairings`, /^\s*storage_partition: partition@/m.test(partitions(`boards/${f}`)));
  }
}

/* --- the messages --------------------------------------------------------- */

const name = "Heltec V3 Updater";
t("closing the browser's list is not a problem",
  connectProblem({ phase: PHASE.CHOOSE, error: { name: "NotFoundError" } }) === null);
t("a browser that may not search says so",
  /could not search/.test(connectProblem({ phase: PHASE.CHOOSE, error: { name: "SecurityError" } }).title));
{
  const typed = connectProblem({ phase: PHASE.PAIR, ms: 9000, name });
  const atOnce = connectProblem({ phase: PHASE.PAIR, ms: 200, name });
  const link = connectProblem({ phase: PHASE.LINK, ms: 200, name });
  t("a wrong code: says so, and that the next one is new", /code was wrong/.test(all(typed)) && /new code/.test(all(typed)));
  t("refused at once: forgetting it here comes first", /forget "Heltec V3 Updater"/.test(atOnce.lines[0]));
  t("no connection: out of range comes first", /out of range/.test(link.lines[0]) && /forget "Heltec/.test(all(link)));
}

t("a lost link names the updater and the way back after sleep",
  /Heltec V3 Updater lost/.test(lostNotice(name).title) && /asleep/.test(all(lostNotice(name))) && lostNotice(name).again);

/* --- the PIN over USB ----------------------------------------------------- */

/* Built from the firmware's own format, so changing one side fails here. */
const source = readFileSync(join(WEB, "../updater/src/pairing.c"), "utf8");
const format = JSON.parse(`"${source.match(/"(\\r\\n\*\*\* Bluetooth[^"]*)"/)[1]}"`);
const line = (pin) => format.replace("%06u", pin);
t("the PIN is found in the updater's own line", pinFrom(`boot\r\n${line("004217")}`) === "004217");
t("...the newest one", pinFrom(line("111111") + line("222222")) === "222222");
t("...and not in half a line", pinFrom(line("123456").slice(0, 32)) === "" && pinFrom("") === "");
{
  const seen = [], enc = new TextEncoder();
  let clock = 0;
  const parts = [enc.encode(line("004217").slice(0, 20)), enc.encode(line("004217").slice(20)),
                 enc.encode(line("004217")), null, null, null, enc.encode(line("900001"))];
  const link = { closed: false, buf: new Uint8Array(0), async drain() {
    clock += 3000;
    if (!parts.length) { this.closed = true; return; }
    this.buf = parts.shift() ?? new Uint8Array(0);
  } };
  await watchPin(link, (p) => seen.push(p), () => clock);
  t("read in pieces, shown once, removed when the updater stops, then the next",
    seen.join() === "004217,,900001,", seen.join());
}

/* --- the page ------------------------------------------------------------- */

let JSDOM, bundle;
try {
  ({ JSDOM } = await import("jsdom"));
  const version = readFileSync(join(WEB, "tools/build-single.mjs"), "utf8").match(/ESBUILD_VERSION\s*=\s*"([^"]+)"/)[1];
  bundle = execFileSync("npx", ["--yes", `esbuild@${version}`, "test/harness/pairing.js",
    "--bundle", "--format=iife", "--platform=browser", "--target=es2022"],
    { cwd: WEB, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
} catch (e) {
  console.log(`  skip  the page: jsdom or esbuild missing (${e.message.split("\n")[0]})`);
  process.exit(bad ? 1 : 0);
}

const errors = [], asked = [];
const port = { opened: 0, closed: 0, feed: null };
const w = new JSDOM(`<!doctype html><body><div id="app"></div><script>${bundle}</script></body>`, {
  runScripts: "dangerously", pretendToBeVisual: true, url: "https://example.org/",
  beforeParse(win) {
    win.addEventListener("error", (e) => errors.push(e.error?.stack || e.message));
    win.console.error = (...a) => errors.push(a.join(" "));
    win.console.warn = (...a) => errors.push(a.join(" "));
    win.confirm = (m) => { asked.push(m); return true; };
    win.TextDecoder = TextDecoder; win.TextEncoder = TextEncoder;
    Object.defineProperty(win.navigator, "bluetooth", { value: {} });
    Object.defineProperty(win.navigator, "serial", { value: { requestPort: async () => {
      let push, end;
      const queue = [];
      port.feed = (s) => { const v = { value: new TextEncoder().encode(s), done: false }; if (push) { push(v); push = null; } else queue.push(v); };
      return {
        open: async () => { port.opened++; }, close: async () => { port.closed++; },
        readable: { getReader: () => ({
          read: () => queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => { push = end = r; }),
          cancel: async () => end?.({ done: true }), releaseLock() {},
        }) },
      };
    } } });
  },
}).window;
const d = w.document, T = w.__pairTest;
const panel = () => d.querySelector(".pair-panel")?.textContent.replace(/\s+/g, " ") ?? "";
const btn = (label) => [...d.querySelectorAll("button")].find((b) => b.textContent.trim() === label);
const press = async (b, ms) => { b.click(); await wait(ms); };
const err = (n, m) => Object.assign(new Error(m), { name: n });
const isConnected = () => !!btn("Disconnect");
await wait();

t("before connecting: one line, the rest folded",
  /six-digit code/.test(panel()) && !d.querySelector(".pair-panel details").open);

T.choose = () => { throw err("NotFoundError", "User cancelled the requestDevice() chooser."); };
await press(btn("Connect"));
t("closing the browser's list shows no failure", !d.querySelector(".pair-panel.fail") && !!btn("Connect") && T.closed === 0);
T.choose = null;

/* An updater from before pairing. */
await press(btn("Connect"), 150);
t("an older updater connects", isConnected() && !panel());
t("...is marked as not protected", /Not protected/.test(d.querySelector("header").textContent) &&
  T.lines().some((l) => /not protected/.test(l)));
t("...and offers nothing to forget", !btn("Forget devices"));
await press(btn("Disconnect"));
t("disconnecting shows no failure", !d.querySelector(".pair-panel.fail") && !isConnected());
t("...and offers no way back", !btn("Connect again"));

/* A link that ends by itself, as after the computer slept. */
await press(btn("Connect"), 150);
T.drop(); await wait();
t("a lost link offers the way back", /Connection to Heltec V3 Updater lost/.test(panel()) && !!btn("Connect again"));
t("...without talk of a code", !/code/.test(panel()));
{
  const searches = T.searches;
  await press(btn("Connect again"), 150);
  t("it connects without the browser's list", isConnected() && !panel() && T.searches === searches);
  T.drop(); await wait();
  T.link = () => { throw err("NetworkError", "Bluetooth Device is no longer in range."); };
  await press(btn("Connect again"), 150);
  t("gone meanwhile: says so, and that Connect searches",
    /Could not reach/.test(panel()) && /press Connect and pick/.test(panel()) && !!btn("Connect again") && !btn("Connect").disabled);
  T.link = null;
  await press(btn("Connect"), 150);
  t("Connect still searches", isConnected() && T.searches === searches + 1);
}

/* An updater that is off: some browsers wait for it without end. */
{
  T.drop(); await wait();
  const real = w.setTimeout;
  w.setTimeout = (f, ms, ...a) => real(f, ms === 20000 ? 300 : ms, ...a);
  let answer;
  T.link = () => new Promise((r) => { answer = r; });
  await press(btn("Connect again"), 100);
  t("while it waits, the page says so", !!btn("Connecting…"));
  await wait(400);
  t("no answer ends by itself", /Could not reach/.test(panel()) && !!btn("Connect"));
  let closed = T.closed;
  answer(); await wait();
  t("a link that comes too late is closed, so others can find the updater",
    T.closed === closed + 1 && !isConnected() && /Could not reach/.test(panel()));

  await press(btn("Connect again"), 400);
  const late = answer;
  T.link = null;
  await press(btn("Connect"), 150);
  closed = T.closed;
  late(); await wait();
  t("...but not one that a newer connection uses", isConnected() && T.closed === closed);
  w.setTimeout = real;
}
await press(btn("Disconnect"));

/* One with pairing. */
T.caps = { ...T.caps, paired: 2 };
let done, fail;
T.pair = () => new Promise((r, j) => { done = r; fail = j; });
await press(btn("Connect"), 400);
t("no help while it may still go through without a code", !panel());
await wait(1100);
t("help while the code is asked for, with the places to look",
  /Look at its display/.test(panel()) && d.querySelector(".pair-panel details").open);
done(); await wait(150);
t("connected, without the mark", isConnected() && !/Not protected/.test(d.querySelector("header").textContent));

T.busy(true); await wait();
t("nothing is forgotten during an update", btn("Forget devices").disabled);
T.busy(false); await wait();
await press(btn("Forget devices"));
t("forgetting asks first", T.forgets === 1 && /this device included/.test(asked.at(-1)));
T.drop(); await wait();
t("...and says what to do on this side", /forget "Heltec V3 Updater" there too/.test(panel()) && !d.querySelector(".pair-panel.fail"));

/* Failures. */
let closed = T.closed;
await press(btn("Connect"), 200);
fail(err("NetworkError", "Authentication failed.")); await wait();
t("refused at once: forget it here", /did not accept this device/.test(panel()) && !!d.querySelector(".pair-panel.fail"));
t("...the browser's words are in the log", T.lines().some((l) => /Authentication failed\./.test(l)));
t("...and the link is not left open", T.closed === closed + 1);
await press(btn("Connect"), 3200);
T.drop(); await wait();
t("the updater hangs up and the browser says nothing: still over",
  /did not finish/.test(panel()) && !!btn("Connect") && !btn("Connect").disabled);
await press(btn("Connect"), 100);
t("the next try clears the message", !panel());
done(); await wait(150);
t("...and connects", isConnected());
t("one lost link is reported once, however often one connected",
  T.lines().filter((l) => l === "disconnected").length === T.drops, String(T.drops));
await press(btn("Disconnect"));

T.pair = null; T.caps = null; T.onCaps = T.drop;
const lost = T.lines().length;
await press(btn("Connect"), 200);
t("a link lost at the start is not called foreign firmware",
  !T.lines().slice(lost).some((l) => /Drone MeshCore/.test(l)) && !isConnected(), T.lines().slice(lost).join(" | "));

/* USB. */
T.onCaps = null;
T.pair = () => new Promise((r) => { done = r; }); T.caps = { app: "gdfu-updater", transports: 16, paired: 1 };
await press(btn("Show the code from USB"), 100);
t("USB is open and waits", port.opened === 1 && /USB is open/.test(panel()));
await press(btn("Connect"), 1400);
port.feed(line("004217")); await wait(100);
t("the code is on the page", d.querySelector(".pair-pin")?.textContent === "004217");
t("...and not in the log", !T.lines().some((l) => l.includes("004217")));
done(); await wait(700);
t("once connected, the port is closed and the code gone",
  isConnected() && port.closed === 1 && !d.documentElement.innerHTML.replace(bundle, "").includes("004217"));

t("no errors on the page", errors.length === 0, errors.join("\n"));
console.log(bad ? `\n${bad} failed` : "\nall passed");
process.exit(bad ? 1 : 0);
