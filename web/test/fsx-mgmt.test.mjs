/*
 * The fsx_mgmt command table, checked against the client's copy of it.
 * No dependencies — run with:  node web/test/fsx-mgmt.test.mjs
 *
 * This file exists for one failure mode, and it is the quiet kind. The command
 * IDs are written down twice: `enum` in updater/src/fsx_mgmt.h and `FSX_ID` in
 * web/js/lib/smp-client.js. Nothing at run time reconciles them. Renumber one
 * side and the client does not fail to connect, does not log an error, and does
 * not get a wrong answer — it sends `statvfs` and the device runs `move`, or it
 * sends a command the device never registered and waits out the 15 s timeout.
 *
 * Adding STOP_DFU as ID 6 is what made this worth writing: it was the first
 * time a command was added to both files in one change, which is exactly when
 * a mismatch is easiest to introduce and hardest to notice.
 */
import { readFileSync, existsSync } from "node:fs";
import { decode, encode } from "../js/lib/cbor.js";
import { fileURLToPath } from "node:url";
import { dirname, resolve, join } from "node:path";
import { FSX_ID, GRP, SmpClient, APP_ID, PARENT_APP_ID, foreignAppReason,
         FS_ERR_NOT_FOUND, describeSmpError }
  from "../js/lib/smp-client.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const header = readFileSync(join(ROOT, "updater/src/fsx_mgmt.h"), "utf8");
const source = readFileSync(join(ROOT, "updater/src/fsx_mgmt.c"), "utf8");

let bad = 0;
const t = (name, cond, extra = "") => {
  console.log(`${cond ? "  ok  " : "  FAIL"} ${name}${cond ? "" : "  " + extra}`);
  if (!cond) bad++;
};

/* --- the enum, as the firmware declares it ------------------------------ */

const fw = {};
for (const m of header.matchAll(/FSX_MGMT_ID_([A-Z_]+)\s*=\s*(\d+)\s*,/g)) {
  fw[m[1]] = Number(m[2]);
}

t("firmware declares at least the six original commands",
  Object.keys(fw).length >= 6, `found ${Object.keys(fw).length}`);

/* --- both sides name the same commands ---------------------------------- */

const fwNames = Object.keys(fw).sort();
const jsNames = Object.keys(FSX_ID).sort();
t("client and firmware declare the same command names",
  JSON.stringify(fwNames) === JSON.stringify(jsNames),
  `firmware=[${fwNames}] client=[${jsNames}]`);

/* --- ...at the same numbers --------------------------------------------- */

for (const name of fwNames) {
  t(`FSX_MGMT_ID_${name} = ${fw[name]} on both sides`,
    FSX_ID[name] === fw[name], `client has ${FSX_ID[name]}`);
}

/* --- no duplicate IDs on either side ------------------------------------ */

const fwIds = Object.values(fw);
t("firmware IDs are unique", new Set(fwIds).size === fwIds.length, fwIds.join(","));
const jsIds = Object.values(FSX_ID);
t("client IDs are unique", new Set(jsIds).size === jsIds.length, jsIds.join(","));

/* --- every declared command is actually registered ----------------------
 *
 * The handler table is sparse-indexed by ID, so an enum entry with no
 * corresponding [FSX_MGMT_ID_X] = { ... } row is a command the client can send
 * and the device will answer MGMT_ERR_ENOTSUP to. Catching that here is the
 * difference between a failing test and a 15 s client timeout. */

/* IDs kept only so the others match the parent project's numbering. Each
 * must say so in fsx_mgmt.h, must register no handler, and must not be
 * sent by the client. */
const RESERVED = new Set(["SUBMIT_PIN"]);
for (const name of RESERVED) {
  t(`FSX_MGMT_ID_${name} is marked reserved in fsx_mgmt.h`,
    new RegExp(`Reserved:[^*]*${name}`).test(header));
  t(`the client never sends FSX_ID.${name}`,
    !new RegExp(`FSX_ID\\.${name}`).test(
      readFileSync(new URL("../js/lib/smp-client.js", import.meta.url), "utf8")));
}

for (const name of fwNames.filter(n => !RESERVED.has(n))) {
  t(`FSX_MGMT_ID_${name} has a handler registered`,
    new RegExp(`\\[FSX_MGMT_ID_${name}\\]\\s*=`).test(source));
}

/* Each row must supply at least one of read/write, or it is registered and
 * still unusable. */
for (const m of source.matchAll(/\[FSX_MGMT_ID_([A-Z_]+)\]\s*=\s*\{([^}]*)\}/g)) {
  const body = m[2];
  const hasRead = /\.mh_read\s*=\s*(?!NULL)\w+/.test(body);
  const hasWrite = /\.mh_write\s*=\s*(?!NULL)\w+/.test(body);
  if (RESERVED.has(m[1])) {
    t(`reserved FSX_MGMT_ID_${m[1]} supplies no handler`, !hasRead && !hasWrite);
    continue;
  }
  t(`FSX_MGMT_ID_${m[1]} supplies a read or a write handler`, hasRead || hasWrite);
}

/* --- the group ID -------------------------------------------------------
 *
 * The firmware writes it as a symbol, not a number:
 *
 *     #define FSX_MGMT_GROUP_ID MGMT_GROUP_ID_PERUSER
 *
 * so checking it against the client's literal 64 means resolving the symbol.
 * Zephyr's header is the authority, but it only exists after `west update` —
 * and the CI job that runs these tests is a bare checkout with no west
 * workspace. So the strong check runs when the tree is there and is skipped,
 * loudly, when it is not. The weak check runs everywhere. */

t("firmware defines FSX_MGMT_GROUP_ID as MGMT_GROUP_ID_PERUSER",
  /#define\s+FSX_MGMT_GROUP_ID\s+MGMT_GROUP_ID_PERUSER/.test(header));

const ZEPHYR_DEFS = join(ROOT, "zephyr/include/zephyr/mgmt/mcumgr/mgmt/mgmt_defines.h");
let peruser = null;
try {
  const m = readFileSync(ZEPHYR_DEFS, "utf8")
    .match(/MGMT_GROUP_ID_PERUSER\s*=\s*(\d+)/);
  if (m) peruser = Number(m[1]);
} catch { /* no west workspace — see above */ }

if (peruser === null) {
  console.log("  skip  MGMT_GROUP_ID_PERUSER lookup (no zephyr/ tree; run after `west update`)");
  t("client's GRP.FSX is the documented PERUSER base", GRP.FSX === 64, `is ${GRP.FSX}`);
} else {
  t(`MGMT_GROUP_ID_PERUSER (${peruser}) matches the client's GRP.FSX`,
    peruser === GRP.FSX, `client has ${GRP.FSX}`);
}

/* --- the registration log line counts, rather than stating, the total ----
 *
 * It used to read "(6 cmds)" as a literal and would have gone on saying so
 * after a seventh was added. */
t("the registration log line derives the command count",
  /ARRAY_SIZE\(fsx_handlers\)/.test(source));

/* --- refusals, in the bytes the device really sends --------------------- */
{
  const c = new SmpClient();
  let answer;
  c.char = {
    async writeValueWithoutResponse(v) {
      const q = new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice();
      const body = encode(answer(decode(q.slice(8))));
      const rsp = new Uint8Array(8 + body.length);
      rsp.set([q[0] | 1, 0, body.length >> 8, body.length & 0xff, q[4], q[5], q[6], q[7]]);
      rsp.set(body, 8);
      queueMicrotask(() => c._onNotify(new DataView(rsp.buffer)));
    },
  };
  const caught = async (p) => { try { await p; return null; } catch (e) { return e; } };

  /* Seen on a Heltec V3: the log view showed "0 B, 0 lines" for a log file
   * that had been rotated away. */
  answer = () => ({ err: { group: GRP.FS, rc: FS_ERR_NOT_FOUND } });
  let e = await caught(c.readFile("/lfs1/LOG.0017"));
  t("reading a file that is gone is an error, not an empty file",
    e?.groupRc === FS_ERR_NOT_FOUND && /no such file/.test(e.message), String(e?.message));
  answer = () => ({ off: 0, data: new Uint8Array(0), len: 0 });
  t("a file that is really empty still reads as empty",
    (await c.readFile("/lfs1/empty")).length === 0);
  answer = () => ({ rc: 0, stopped: true });
  t("rc 0 is no error", (await c.fsxStopDfu()).stopped === true);
  answer = () => ({ rc: 8 });
  e = await caught(c.fsxBattery());
  t("a bare rc is still an error", e?.rc === 8 && /not supported/.test(e.message));
  answer = () => ({ err: { group: 64, rc: 2 } });
  e = await caught(c.fsxRmdir("/lfs1/gone.zip"));
  t("deleting a file that is gone is an error", /no such file/.test(e?.message ?? ""), String(e?.message));
  /* store.js recognises these two by their text. */
  answer = () => ({ err: { group: 64, rc: 16 } });
  t("a scan while the radio is busy says busy", /busy/i.test((await caught(c.fsxScanAll(true, 1)))?.message ?? ""));
  answer = () => ({ err: { group: 64, rc: 134 } });
  t("a scan on a missing radio says not supported",
    /not supported/i.test((await caught(c.fsxScanAll(true, 1)))?.message ?? ""));
  answer = () => ({ err: { group: 64, rc: 16 } });
  t("a run that did not start is not reported as started",
    /busy/.test((await caught(c.fsxTriggerDfu("/lfs1/a.zip")))?.message ?? ""));
  t("an error without a text shows its number",
    /error 99/.test(describeSmpError(64, 1, { err: { group: 64, rc: 99 } })));

  const fsh = join(ROOT, "zephyr/include/zephyr/mgmt/mcumgr/grp/fs_mgmt/fs_mgmt.h");
  if (existsSync(fsh)) {
    const src = readFileSync(fsh, "utf8");
    const block = src.slice(src.indexOf("enum fs_mgmt_err_code_t"));
    const names = block.slice(0, block.indexOf("};")).match(/\bFS_MGMT_ERR_[A-Z_0-9]+/g) ?? [];
    const text = (n) => describeSmpError(8, 0, { err: { group: 8, rc: names.indexOf(n) } });
    t("fs_mgmt: not found has the number the page looks for",
      names.indexOf("FS_MGMT_ERR_FILE_NOT_FOUND") === FS_ERR_NOT_FOUND, names.join());
    t("fs_mgmt: every code has a text, the last one the right one",
      names.slice(1).every((n) => !/^error \d/.test(text(n))) &&
      /closed/.test(text("FS_MGMT_ERR_FILE_CLOSE_FAILED")) && /empty/.test(text("FS_MGMT_ERR_FILE_EMPTY")));
  } else {
    console.log("  skip  no Zephyr tree here, fs_mgmt codes not compared");
  }
}

/* --- app identity: each client refuses the other project's devices -------
 *
 * The parent (Drone MeshCore Updater) uses the same SMP service, the same
 * board names and this same command group, with other transports. CAPS
 * carries `app`; the client drops any device whose `app` is not its own. */
const appDefine = header.match(/#define\s+FSX_MGMT_APP_ID\s+"([^"]+)"/)?.[1];
t("firmware declares FSX_MGMT_APP_ID", !!appDefine);
t("FSX_MGMT_APP_ID matches the client's APP_ID", appDefine === APP_ID,
  `${appDefine} vs ${APP_ID}`);
t("the IDs of the two projects differ", APP_ID !== PARENT_APP_ID);
{
  const caps = source.match(/static int fsx_caps\([\s\S]*?\n}/)?.[0] ?? "";
  t("CAPS puts \"app\" = FSX_MGMT_APP_ID",
    /zcbor_tstr_put_lit\(zse, "app"\)\s*&&\s*zcbor_tstr_put_lit\(zse, FSX_MGMT_APP_ID\)/.test(caps));
}
t("own device accepted", foreignAppReason({ app: APP_ID, transports: 4 }) === null);
for (const [what, caps] of [
  ["a parent device", { app: PARENT_APP_ID, transports: 4 }],
  ["an older parent device (CAPS without app)", { transports: 1 }],
  ["a device with no CAPS at all", null],
  ["an unknown app", { app: "something-else", transports: 4 }],
]) {
  const r = foreignAppReason(caps);
  t(`${what} is refused`, typeof r === "string" && r.length > 0, String(r));
}
t("the refusal names the parent and where to go",
  /Drone MeshCore Updater/.test(foreignAppReason(null)) &&
  /drone_meshcore_updater/.test(foreignAppReason(null)));

/* The real connect(), with the radio stubbed: a refused device must be
 * disconnected and never marked connected, and nothing after the check (board
 * query, file listing) may run against it. */
{
  const storeMod = await import("../js/store.js");
  const { smp } = storeMod;
  const run = async (caps) => {
    const calls = [];
    smp.connect = async () => { calls.push("connect"); return "Wio Tracker L1 Updater"; };
    smp.fsxCaps = async () => {
      calls.push("caps");
      if (caps === null) throw new Error("no such command");
      return caps;
    };
    smp.disconnect = () => { calls.push("disconnect"); };
    smp.osBoard = async () => { calls.push("osBoard"); return "wio_tracker_l1/nrf52840"; };
    smp.startBatteryStatus = async () => true;
    smp.fsxList = async () => { calls.push("list"); return { entries: [] }; };
    smp.fsxStatvfs = async () => ({});
    await storeMod.connect();
    const was = storeMod.connected.value;
    storeMod.connected.value = false;   /* reset for the next case */
    return { calls, connected: was };
  };
  const parent = await run({ app: PARENT_APP_ID, transports: 4 });
  t("connect() to a parent device disconnects it",
    parent.calls.includes("disconnect"), parent.calls.join(","));
  t("...is never marked connected", parent.connected === false);
  t("...and asks it nothing further",
    !parent.calls.includes("osBoard") && !parent.calls.includes("list"),
    parent.calls.join(","));
  const old = await run(null);
  t("connect() to firmware without CAPS disconnects it",
    old.calls.includes("disconnect") && old.connected === false, old.calls.join(","));
  const own = await run({ app: APP_ID, transports: 4 });
  t("connect() to this app's device connects",
    own.connected === true && !own.calls.includes("disconnect"), own.calls.join(","));
  t("...and goes on to ask its board", own.calls.includes("osBoard"));
  const logs = storeMod.logLines.map((l) => l.msg).join("\n");
  t("the refusal reaches the status log", /refused .*Drone MeshCore Updater/.test(logs));
}

console.log(bad === 0 ? "\nall fsx-mgmt tests passed" : `\n${bad} FAILED`);
process.exit(bad === 0 ? 0 : 1);
