/*
 * A whole GDFU update to a node with a key, on the host.
 *
 *   node web/test/gdfu-sealed-run.test.mjs
 *
 * The real runner, transport, key slot and sealing (updater/src) against a
 * small node, on a simulated clock: harness/gdfu-run.c. What is held here is
 * what a single frame cannot show: every try asks for new session keys, a
 * broken transfer recovers, nothing goes out unsealed once a key is in play,
 * and no session key outlives its try.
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
  console.log("  skip  no C compiler; the sealed update was not run");
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), "gdfu-run-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

/* The one function of dfu_status.c this needs; the rest of it is Bluetooth. */
const map = /^enum dfu_status_result dfu_status_from_dfu_result[\s\S]*?^}/m
  .exec(readFileSync(join(SRC, "dfu_status.c"), "utf8"))[0];
writeFileSync(join(dir, "map.c"), `#include "dfu_status.h"\n#include "dfu_transport.h"\n${map}\n`);

const inc = ["-std=gnu11", "-Wall", "-I", join(HARNESS, "zephyr-host"), "-I", SRC, "-I", HARNESS];
const src = (f) => join(SRC, f);
/* Every wipe goes through the harness, which looks at the same memory again
 * after the run. */
for (const f of ["transport_gdfu", "gdfu_keys"]) {
  execFileSync("cc", [...inc, "-Dgdfu_seal_wipe=run_seal_wipe", "-c", src(`${f}.c`),
    "-o", join(dir, `${f}.o`)], { stdio: "inherit" });
}
execFileSync("cc", [...inc, join(dir, "transport_gdfu.o"), join(dir, "gdfu_keys.o"),
  join(dir, "map.c"), src("dfu_runner.c"), src("gdfu_seal.c"), src("gdfu_frame.c"),
  join(HARNESS, "gdfu-run.c"), join(HARNESS, "gdfu-run-node.c"), "-o", join(dir, "run")],
{ stdio: "inherit" });

function run(args) {
  const p = spawnSync(join(dir, "run"), args.split(" ").filter(Boolean),
    { encoding: "utf8", timeout: 20000 });
  if (p.status !== 0) return { died: p.status ?? p.signal, log: p.stderr.slice(-300) };
  return { ...Object.fromEntries(p.stdout.trim().split(" ").map((kv) => {
    const [k, v] = kv.split("=");
    return [k, Number(v)];
  })), log: p.stderr };
}

/* `want` lists only what the scenario is about. */
function check(name, args, want) {
  const r = run(args);
  /* True of every run. */
  const all = { wiped: 1, ...(args.includes("with_key=0") ? {} : { plain: 0 }), ...want };
  const wrong = Object.entries(all).filter(([k, v]) =>
    typeof v === "function" ? !v(r[k]) : r[k] !== v).map(([k]) => `${k}=${r[k]}`);
  t(name, r.died === undefined && wrong.length === 0,
    r.died !== undefined ? `died ${r.died}: ${r.log}` : wrong.join(" "));
  return r;
}
const done = { result: RESULT.OK, image: 1, booted: 1 };

check("a sealed update arrives whole, with one set of keys", "",
  { ...done, attempts: 1, offers: 1, erases: 1, places: 2 });
for (const size of [4, 184, 188, 368]) {
  check(`...also an image of ${size} bytes`, `size=${size}`, done);
}
check("...and the largest init packet that still fits its tag", "dat=184", done);
check("one byte more is refused before anything is sent", "dat=185",
  { result: RESULT.REMOTE_ERROR, starts: 0 });

check("a node without a key: as before, no keys asked for", "with_key=0 node_key=0",
  { ...done, asked: 0, plain: 1 });
check("a client without a key: one refusal, nothing erased", "with_key=0",
  { result: RESULT.KEY_REQUIRED, attempts: 1, starts: 1, erases: 0, asked: 0 });
check("a key for a node that has none: nothing is sent", "node_key=0",
  { result: RESULT.KEY_NOT_SET, starts: 0, erases: 0 });
check("...nor when only a forged beacon says so", "forge=1",
  { result: RESULT.KEY_NOT_SET, starts: 0, erases: 0 });

check("a wrong key: refused twice, nothing erased, then it stops", "wrong=1",
  { result: RESULT.KEY_REFUSED, attempts: 2, offers: 2, erases: 0 });
check("no answer from the client: stops after five minutes", "client=0",
  { result: RESULT.KEY_TIMEOUT, starts: 0, ms: (v) => v >= 300000 && v < 310000 });
check("keys for the challenge before the current one still work", "think=130000",
  { ...done, stale: 0, nack16: 0 });
check("older ones are turned away and asked for again", "think=250000",
  { ...done, stale: 1, nack16: 0 });

/* Near the edge of its range a node can hear nothing for a while. */
check("deaf for 10 s in mid-transfer: carries on, same session", "cut_at=20 cut_ms=10000",
  { ...done, attempts: 1, offers: 1, erases: 1 });
check("...for 24 s too, just short of the node's idle clock", "cut_at=20 cut_ms=24000",
  { ...done, attempts: 1, erases: 1 });
check("...and without a key", "with_key=0 node_key=0 cut_at=20 cut_ms=24000",
  { ...done, attempts: 1, erases: 1 });
check("START unheard for 50 s: answered soon after, one try", "deaf_ms=50000",
  { ...done, attempts: 1, erases: 1, ms: (v) => v < 60000 });
check("...and one heard only at the end still gets its answer", "deaf_ms=59500 size=600000",
  { ...done, attempts: 1, erases: 1 });
check("no node for good: the try ends after 75 s", "deaf_ms=80000",
  { ...done, attempts: 2, offers: 2, erases: 1, ms: (v) => v > 80000 && v < 100000 });

check("a broken transfer: new keys, then it arrives whole", "cut_at=20 cut_ms=40000",
  { ...done, attempts: 2, offers: 2, erases: 2, nack16: 0 });
check("...also when only DATA is lost: the sealed ABORT frees the node",
  "cut_at=20 cut_ms=26000 cut_data_only=1", { ...done, offers: 2, nack16: 0, busy: 0 });
check("...also with a scan_timeout shorter than the node's silence",
  "cut_at=20 cut_ms=40000 scan=6", { ...done, attempts: 2 });
check("...twice in a row", "cut_at=20 cut_ms=40000 cut_times=2",
  { ...done, attempts: 3, offers: 3 });
check("the node breaks off by itself: its old beacon is not used again", "flash_fail=5",
  { ...done, attempts: 2, offers: 2, nack16: 0 });
check("START's answer lost for a while: a repeat gets it, nothing is erased twice",
  "cut_at=0 cut_ms=25000", { ...done, nack16: 0, offers: 1, erases: 1 });
check("...until the session is over: one refusal is not a wrong key",
  "cut_at=0 cut_ms=35000", { ...done, nack16: 1, offers: 2 });
check("the client leaves after the first keys: stops, and says why",
  "cut_at=20 cut_ms=40000 client=1", { result: RESULT.KEY_TIMEOUT, offers: 1, booted: 0 });

check("Stop during a transfer: the node is free at once", "stop_at=20",
  { stopped: 1, result: -1, free: (v) => v >= 0 && v <= 5000 });
check("Stop right after START: free at once too", "stop_at=0",
  { stopped: 1, erases: 1, free: (v) => v >= 0 && v <= 5000 });
/* The node hears nothing while it erases: 5.5 s for this size. */
for (const [who, key] of [["with a key", ""], ["without a key", "with_key=0 node_key=0 "]]) {
  for (const ms of [0, 100, 3000, 5400]) {
    check(`Stop ${ms} ms after START, during the erase, ${who}: free right after it`,
      `${key}size=259820 stop_ms=${ms}`,
      { stopped: 1, erases: 1, busy: 0, nack16: 0, ms: (v) => v < 9000,
        free: (v) => v >= 0 && v <= 5000 });
  }
  check(`...and with the largest image, ${who}`, `${key}size=802816 stop_ms=100`,
    { stopped: 1, erases: 1, free: (v) => v >= 0 && v <= 5000 });
  check(`Stop when no node hears START, ${who}: over soon after the time an erase takes`,
    `${key}size=259820 deaf_ms=600000 stop_ms=20000`,
    { stopped: 1, erases: 0, ms: (v) => v < 30000 });
  check(`...and a second Stop ends that at once, ${who}`,
    `${key}size=259820 deaf_ms=600000 stop_ms=20000 again_ms=1500`,
    { stopped: 1, erases: 0, ms: (v) => v < 23000 });
}
check("Stop while waiting for keys", "stop_wait=1", { stopped: 1, starts: 0 });

{
  const failed = [];
  for (let seed = 1; seed <= 40; seed++) {
    const r = run(`loss=${5 + (seed % 4) * 5} seed=${seed} size=${4000 + seed * 412}`);
    if (!(r.result === RESULT.OK && r.image && r.wiped && !r.plain)) failed.push(`${seed}: ${r.result ?? r.died}`);
  }
  t("40 updates with 5 to 20 % of all frames lost arrive whole", !failed.length, failed.join(", "));
}

/* The log of a run must not hold what the client sent. */
{
  const { log } = run("cut_at=20 cut_ms=40000");
  t("the log says that it waits for keys, and prints none",
    /waiting for session keys/.test(log) && !/[0-9a-f]{16}/i.test(log));
  t("no log call sees a key", ["gdfu_keys.c", "transport_gdfu.c"].every((f) =>
    !/LOG_\w+\([^;]*(seal\.|nonce)/.test(readFileSync(src(f), "utf8"))));
}

/* The log goes to flash: short, unless a detailed one was asked for. */
{
  const count = (log, re) => (log.match(re) ?? []).length;
  const loss = /no answer to frame|answered after \d+ resend/g;
  const weak = "loss=20 size=60000 seed=1 cut_at=60 cut_ms=5000";
  const short = run(weak), long = run(`${weak} detailed=1`);
  const sum = /summary: (\d+) of (\d+) B, (\d+) B\/s, (\d+) losses, (\d+) resends, longest silence ([\d.]+) s, (\d+) of 3 s or more/.exec(short.log);
  t("a short log has no line for a single loss, only their number",
    count(short.log, loss) === 0 && Number(sum?.[4]) > 50 && Number(sum[5]) >= Number(sum[4]), sum?.[0]);
  t("...a line when a silence gets long, and one when it ends",
    Number(sum[7]) === 1 && Number(sum[6]) >= 5 && count(short.log, /no answer for 3\.\d s/g) === 1 &&
    count(short.log, /answered again after/g) === 1);
  t("...and far fewer lines than the detailed one", short.log.length * 5 < long.log.length,
    `${short.log.length} / ${long.log.length}`);
  t("a detailed log has two lines for every loss, and the same numbers in its summary",
    count(long.log, loss) === 2 * Number(sum[4]) && long.log.includes(sum[0]));

  const two = run("cut_at=20 cut_ms=40000 detailed=1").log;
  t("every try gets its summary, and a detailed log covers all of them",
    count(two, /summary: broke off, no answer/g) === 1 && count(two, /summary: passed/g) === 1);
  t("the summary names no node", !/summary:.*(01020304|GDFU)/.test(short.log + two));
  t("...and says so when START was never answered",
    /summary: no session, .*START never answered/.test(run("deaf_ms=80000").log));
  t("...or when the key was refused", /summary: key refused/.test(run("wrong=1").log));
}

console.log(bad ? `${bad} FAILED` : "all gdfu-sealed-run tests passed");
process.exit(bad ? 1 : 0);
