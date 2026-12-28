/*
 * A whole GDFU update, on the host.
 *
 *   node web/test/gdfu-run.test.mjs
 *
 * The real runner and transport (updater/src) against a small node, on a
 * simulated clock: harness/gdfu-run.c. What is held here is what a single
 * frame cannot show: how long an update keeps trying on a bad link, that it
 * does not erase the node twice for it, and that Stop still works.
 */
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, resolve, join } from "node:path";
import { RESULT } from "../js/lib/dfu-status.js";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = resolve(WEB, "..", "updater", "src");
const HARNESS = join(WEB, "test", "harness");

let bad = 0;
const t = (name, ok, extra = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && extra ? `  [${extra}]` : ""}`);
  if (!ok) bad++;
};

try {
  execFileSync("cc", ["--version"], { stdio: "ignore" });
} catch {
  console.log("  skip  no C compiler; the update was not run");
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), "gdfu-run-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

/* The one function of dfu_status.c this needs; the rest of it is Bluetooth. */
const map = /^enum dfu_status_result dfu_status_from_dfu_result[\s\S]*?^}/m
  .exec(readFileSync(join(SRC, "dfu_status.c"), "utf8"))[0];
writeFileSync(join(dir, "map.c"), `#include "dfu_status.h"\n#include "dfu_transport.h"\n${map}\n`);

const src = (f) => join(SRC, f);
execFileSync("cc", ["-std=gnu11", "-Wall", "-I", join(HARNESS, "zephyr-host"), "-I", SRC,
  "-I", HARNESS, join(dir, "map.c"), src("dfu_runner.c"), src("transport_gdfu.c"),
  src("gdfu_keys.c"), src("gdfu_seal.c"), src("gdfu_frame.c"), join(HARNESS, "gdfu-run.c"), join(HARNESS, "gdfu-run-node.c"),
  "-o", join(dir, "run")], { stdio: "inherit" });

function run(args) {
  const p = spawnSync(join(dir, "run"), args.split(" ").filter(Boolean),
    { encoding: "utf8", timeout: 20000 });
  if (p.status !== 0) return { died: p.status ?? p.signal, log: p.stderr.slice(-300) };
  return Object.fromEntries(p.stdout.trim().split(" ").map((kv) => {
    const [k, v] = kv.split("=");
    return [k, Number(v)];
  }));
}

/* `want` lists only what the scenario is about. */
function check(name, args, want) {
  const r = run(args);
  const wrong = Object.entries(want).filter(([k, v]) =>
    typeof v === "function" ? !v(r[k]) : r[k] !== v).map(([k]) => `${k}=${r[k]}`);
  t(name, r.died === undefined && wrong.length === 0,
    r.died !== undefined ? `died ${r.died}: ${r.log}` : wrong.join(" "));
}
const done = { result: RESULT.OK, image: 1, booted: 1 };
const once = { ...done, attempts: 1, erases: 1 };
/* Frame types, for cut_type. */
const { SET_TX_POWER, DATA, ACK } = Object.fromEntries([...readFileSync(src("gdfu_frame.h"), "utf8")
  .matchAll(/GDFU_PKT_(\w+)\s*=\s*(\d+)/g)].map((m) => [m[1], m[2]]));

check("an update arrives whole", "", once);
for (const size of [4, 184, 188, 368]) {
  check(`...also an image of ${size} bytes`, `size=${size}`, once);
}

/* Near the edge of its range a node can hear nothing for a while. */
check("deaf for 10 s in mid-transfer: carries on, same session", "cut_at=20 cut_ms=10000", once);
check("...for 24 s too, just short of the node's idle clock", "cut_at=20 cut_ms=24000", once);
check("START unheard for 50 s: answered soon after, one try", "deaf_ms=50000",
  { ...once, ms: (v) => v < 60000 });
check("...and one heard only at the end still gets its answer", "deaf_ms=59500 size=600000", once);
check("no node for good: the try ends after 75 s", "deaf_ms=80000",
  { ...done, attempts: 2, erases: 1, ms: (v) => v > 80000 && v < 100000 });
check("START's answer lost for a while: a repeat gets it, nothing is erased twice",
  "cut_at=0 cut_ms=25000", once);
check("SET_TX_POWER unheard for 20 s: carries on",
  `cut_at=0 cut_ms=20000 cut_type=${SET_TX_POWER}`, once);

check("a longer break: a new try, and it arrives whole", "cut_at=20 cut_ms=40000",
  { ...done, attempts: 2, erases: 2 });
check("...also when only DATA is lost: ABORT frees the node",
  `cut_at=20 cut_ms=26000 cut_type=${DATA}`, { ...done, attempts: 2, busy: 0 });
check("...twice in a row", "cut_at=20 cut_ms=40000 cut_times=2", { ...done, attempts: 3 });

check("Stop during a transfer: the node is free at once", "stop_at=20",
  { stopped: 1, result: -1, free: (v) => v >= 0 && v <= 5000 });
/* The node hears nothing while it erases: 5.5 s for this size. */
for (const ms of [0, 100, 3000, 5400]) {
  check(`Stop ${ms} ms after START, during the erase: free right after it`,
    `size=259820 stop_ms=${ms}`,
    { stopped: 1, erases: 1, busy: 0, ms: (v) => v < 9000, free: (v) => v >= 0 && v <= 5000 });
}
check("...and with the largest image", "size=802816 stop_ms=100",
  { stopped: 1, erases: 1, free: (v) => v >= 0 && v <= 5000 });
check("Stop when no node hears START: over soon after the time an erase takes",
  "size=259820 deaf_ms=600000 stop_ms=20000", { stopped: 1, erases: 0, ms: (v) => v < 30000 });
check("...and a second Stop ends that at once", "size=259820 deaf_ms=600000 stop_ms=20000 again_ms=1500",
  { stopped: 1, erases: 0, ms: (v) => v < 23000 });
check("START's answer lost for good: ABORT frees the node for the next try",
  `cut_at=0 cut_ms=76000 cut_type=${ACK}`, { ...done, busy: 0, ms: (v) => v < 90000 });

{
  const failed = [];
  for (let seed = 1; seed <= 40; seed++) {
    const r = run(`loss=${5 + (seed % 4) * 5} seed=${seed} size=${4000 + seed * 412}`);
    if (!(r.result === RESULT.OK && r.image)) failed.push(`${seed}: ${r.result ?? r.died}`);
  }
  t("40 updates with 5 to 20 % of all frames lost arrive whole", !failed.length, failed.join(", "));
}

console.log(bad ? `${bad} FAILED` : "all gdfu-run tests passed");
process.exit(bad ? 1 : 0);
