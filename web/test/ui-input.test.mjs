/*
 * Every board with a display has an input model ui.c implements. No
 * dependencies:
 *
 *   node web/test/ui-input.test.mjs
 *
 * ---- what this is defending -------------------------------------------
 *
 * `src/ui.c` has two input models, picked at build time from the devicetree:
 *
 *   joystick    gpio-keys reporting the five codes ui.c's on_key() handles
 *               (Wio Tracker L1);
 *   one button  a `zephyr,input-longpress` node turning one key into a short
 *               and a long code, which ui.c reads from that node (Heltec V4).
 *
 * Both compile on any board, and the UI comes up and draws either way, so a
 * board whose keys report codes ui.c does not handle is a screen nobody can
 * move: a target list that never becomes a flash. Nothing at build or run
 * time says so. This holds each display board's keys to the codes ui.c
 * actually branches on.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve, join, basename } from "node:path";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");
const codeOf = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^\s*\/\/.*$/gm, "");

let bad = 0;
const t = (name, cond, extra = "") => {
  console.log(`${cond ? "  ok  " : "  FAIL"} ${name}${extra ? `  [${extra}]` : ""}`);
  if (!cond) bad++;
};

const ui = codeOf(read("updater/src/ui.c"));

/* --- ui.c: what each model branches on ---------------------------------- */

t("ui.c picks the one-button model from a zephyr,input-longpress node",
  /DT_COMPAT_GET_ANY_STATUS_OKAY\(zephyr_input_longpress\)/.test(ui) &&
  /#define ONE_BUTTON\s+DT_NODE_EXISTS\(LONGPRESS_NODE\)/.test(ui));
t("...and reads its two codes from that node, not from a literal",
  /#define KEY_NEXT .*DT_PROP_BY_IDX\(LONGPRESS_NODE, short_codes, 0\)/.test(ui) &&
  /#define KEY_OK .*DT_PROP_BY_IDX\(LONGPRESS_NODE, long_codes, 0\)/.test(ui));
t("...and queues only those two codes, so a wake is not an action",
  /if \(code != KEY_NEXT && code != KEY_OK\)\s*\{\s*return;/.test(ui));

/* The joystick model is on_key()'s #else branch. The codes it names are the
 * contract a joystick board has to meet. */
const onKey = /static void on_key\(uint16_t code[\s\S]*?#else([\s\S]*?)#endif\s*\}/.exec(ui);
t("found the joystick branch of on_key()", !!onKey);
const JOYSTICK = new Set([...(onKey?.[1] ?? "").matchAll(/INPUT_KEY_([A-Z0-9_]+)/g)].map(m => m[1]));
t("the joystick branch handles five codes", JOYSTICK.size === 5, [...JOYSTICK].sort().join(","));

/* --- each display board -------------------------------------------------- */

/* Custom boards live under updater/boards/<vendor>/<board>/; their .dts says
 * whether there is a display. The application overlay for a target is
 * updater/boards/<board>_<qualifiers>.overlay. */
const BOARDS = "updater/boards";
const dtsFiles = [];
for (const vendor of readdirSync(join(ROOT, BOARDS))) {
  const vdir = join(ROOT, BOARDS, vendor);
  if (!statSync(vdir).isDirectory()) continue;
  for (const board of readdirSync(vdir)) {
    const bdir = join(vdir, board);
    if (!statSync(bdir).isDirectory()) continue;
    for (const f of readdirSync(bdir)) {
      if (f.endsWith(".dts")) dtsFiles.push({ board, path: join(BOARDS, vendor, board, f) });
    }
  }
}

const overlays = readdirSync(join(ROOT, BOARDS)).filter(f => f.endsWith(".overlay"));
let displays = 0;
const checked = new Set();

/* A board whose devicetree is upstream's (zephyr/ is not checked out in CI)
 * restates `zephyr,display` and its key's `zephyr,code` in its application
 * overlay, so the overlay alone carries everything checked below. */
const sources = dtsFiles.map(({ board, path }) => {
  const mine = overlays.filter(o => o === `${board}.overlay` || o.startsWith(`${board}_`));
  mine.forEach(o => checked.add(o));
  return { board, label: basename(path), mine,
           all: codeOf(read(path)) + mine.map(o => codeOf(read(`${BOARDS}/${o}`))).join("\n") };
});
for (const o of overlays) {
  if (!checked.has(o)) {
    sources.push({ board: o.replace(/\.overlay$/, ""), label: o, mine: [o],
                   all: codeOf(read(`${BOARDS}/${o}`)) });
  }
}

for (const { board, label, mine, all } of sources) {
  if (!/zephyr,display\s*=/.test(all)) continue;
  displays++;
  t(`${label}: has an application overlay`, mine.length > 0, mine.join(","));

  const keyCodes = new Set([...all.matchAll(/zephyr,code\s*=\s*<\s*INPUT_KEY_([A-Z0-9_]+)\s*>/g)]
    .map(m => m[1]));
  const lp = /compatible\s*=\s*"zephyr,input-longpress";([\s\S]*?)\};/.exec(all);

  if (lp) {
    const prop = (name) => [...(new RegExp(`${name}\\s*=\\s*([^;]*);`).exec(lp[1])?.[1] ?? "")
      .matchAll(/INPUT_KEY_([A-Z0-9_]+)/g)].map(m => m[1]);
    const input = prop("input-codes"), short = prop("short-codes"), long = prop("long-codes");
    t(`${board}: one button: one input code`, input.length === 1, input.join(","));
    t(`${board}: ...which a gpio-keys node reports`, keyCodes.has(input[0]), input[0]);
    t(`${board}: ...turned into one short and one long code`,
      short.length === 1 && long.length === 1, `short ${short} long ${long}`);
    t(`${board}: ...that differ`, short[0] !== long[0]);
    t(`${board}: ...and a hold threshold`, /long-delay-ms\s*=\s*<\s*\d+\s*>/.test(lp[1]));
    /* A second key (the ThinkNode M1's function key) must report one of
     * the two codes ui.c queues; any other code is dropped by on_input()
     * and the key is dead. */
    const others = [...keyCodes].filter(c => c !== input[0]);
    const dead = others.filter(c => c !== short[0] && c !== long[0]);
    t(`${board}: ...and any other key reports the short or the long code`,
      dead.length === 0, dead.length ? `dead ${dead.join(",")}` : (others.join(",") || "none"));
  } else {
    const missing = [...JOYSTICK].filter(c => !keyCodes.has(c));
    t(`${board}: joystick: its keys report every code ui.c handles`, missing.length === 0,
      missing.length ? `missing ${missing.join(",")}` : [...keyCodes].sort().join(","));
  }
}
t("at least three boards have a display", displays >= 3, `found ${displays}`);

console.log(bad ? `\n${bad} failure(s)` : "\nall ok");
process.exit(bad ? 1 : 0);
