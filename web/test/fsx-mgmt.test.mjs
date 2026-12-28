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
import { FSX_ID, GRP, MGMT_OP, SmpClient, APP_ID, PARENT_APP_ID, foreignAppReason,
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
    smp.connect = async () => { calls.push("connect"); smp.char = {}; return "Wio Tracker L1 Updater"; };
    smp.fsxCaps = async () => {
      calls.push("caps");
      if (caps === null) throw new Error("no such command");
      return caps;
    };
    smp.disconnect = () => { calls.push("disconnect"); smp.char = null; };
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

/* --- POWER_OFF (12) ------------------------------------------------------
 *
 * The ID is checked with the rest above. What is checked here is what the
 * ID-sync tests cannot see: that the choice of 12 is written down as this
 * project's (the parent's table stops at 11), that the firmware refuses with
 * a bare rc the client can read, and that the browser's button refuses during
 * a DFU, asks first, and reads the refusals. */
{
  t("POWER_OFF is 12, after BATTERY", fw.POWER_OFF === 12 && fw.BATTERY === 11);
  t("fsx_mgmt.h says 12 is this project's choice, not the parent's",
    /ID 12 is this project's choice, not the parent's/.test(header));

  const handler = source.match(/static int fsx_power_off\([\s\S]*?\n}/)?.[0] ?? "";
  t("POWER_OFF is a write", /\[FSX_MGMT_ID_POWER_OFF\]\s*=\s*\{\s*\.mh_read\s*=\s*NULL,\s*\.mh_write\s*=\s*fsx_power_off/.test(source));
  t("POWER_OFF refuses during a DFU or a client's scan with MGMT_ERR_EBUSY",
    /if \(dfu_runner_busy\(\) \|\| smp_scan_running\(\)[^)]*\)\)[\s\S]*?return MGMT_ERR_EBUSY;/.test(handler));
  t("...as a bare rc, not an err map (the client only rejects on rc)",
    !/smp_add_cmd_err/.test(handler));
  t("SCAN on:false forgets the client's scan",
    /survey_stop\(\);\s*s_smp_scan_at = 0;/.test(source));
  t("POWER_OFF answers delay_ms", /"delay_ms"/.test(handler));

  const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
  t("prj.conf enables CONFIG_POWEROFF", /^CONFIG_POWEROFF=y$/m.test(read("updater/prj.conf")));
  t("power_off.c is built", /src\/power_off\.c/.test(read("updater/CMakeLists.txt")));
  t("dfu_runner_start refuses while a power-off is pending",
    /if \(s_busy \|\| power_off_pending\(\)\)/.test(read("updater/src/dfu_runner.c")));
  const ui = read("updater/src/ui.c");
  t("the display menu has a Power off row", /" Power off"/.test(ui));
  t("...behind its own confirmation screen", /case S_POWER:/.test(ui) && /draw_power\(\)/.test(ui));
  {
    /* A refusal must be seen: it stays on POWER with the reason drawn over
     * the wake lines, rather than going back to TARGETS, which looked
     * exactly like nothing had happened (found on a Heltec V3). */
    const start = ui.match(/static void start_power_off\(void\)[\s\S]*?\n}/)?.[0] ?? "";
    const refused = start.slice(0, start.indexOf("enter_screen(S_OFF)"));
    t("a refused menu power-off stays on its screen", !/enter_screen\(S_TARGETS\)/.test(refused));
    t("...and says which activity it waits for",
      /Not now: an upload/.test(start) && /Not now: a flash/.test(start));
  }

  const tb = readFileSync(new URL("../js/components/FileToolbar.js", import.meta.url), "utf8");
  const btn = tb.match(/<button[^>]*@click="powerOff"[^>]*>/)?.[0] ?? "";
  t("the toolbar has a Power off button", btn.length > 0);
  t("...disabled while disconnected, during a DFU or during a transfer",
    /:disabled="!connected \|\| dfuActive \|\| transferring"/.test(btn));
  t("...where a transfer is any task() or a whole upload batch",
    /const transferring = computed\(\(\) => busy\.value \|\| uploading\.value\)/.test(tb));
  {
    /* Between Reboot's closing tag and the Power off handler there is
     * exactly one <button: Power off's own. */
    const end = tb.indexOf("</button>", tb.indexOf('@click="reboot"'));
    const gap = tb.slice(end, tb.indexOf('@click="powerOff"'));
    t("...placed right after Reboot",
      end > 0 && (gap.match(/<button/g) ?? []).length === 1, gap);
  }
  const { ICON_PATHS } = await import("../js/components/Icon.js");
  t("Icon.js has the power glyph", typeof ICON_PATHS.power_settings_new === "string");

  /* --- the transfer guard: a power-off never cuts an upload ----------- */
  {
    const po = read("updater/src/power_off.c");
    const poH = read("updater/src/power_off.h");
    const stream = read("updater/src/fsx_stream.c");
    const hook = read("updater/src/upload_hook.c");
    t("power_off_request refuses during a transfer",
      /if \(dfu_runner_busy\(\) \|\| power_off_transfer_busy\(\)\)\s*\{\s*return -EBUSY;/.test(po));
    t("...and the power-off thread cancels if one started meanwhile",
      /if \(dfu_runner_busy\(\) \|\| power_off_transfer_busy\(\)\)\s*\{[\s\S]{0,200}atomic_clear\(&s_pending\);/.test(po));
    t("POWER_OFF refuses during a transfer", /power_off_transfer_busy\(\)/.test(handler));
    t("the quiet window is 5 s", /#define POWER_OFF_TRANSFER_QUIET_MS 5000/.test(poH));
    /* The definition, not the forward declaration above it. */
    const dataWrite = stream.match(/static ssize_t on_data_write\([^;{]*\)\s*\{[\s\S]*?\n}/)?.[0] ?? "";
    t("fsx_stream notes every data chunk, before the write",
      dataWrite.indexOf("power_off_note_transfer()") >= 0 &&
      dataWrite.indexOf("power_off_note_transfer()") < dataWrite.indexOf("fs_write("));
    t("fsx_stream refuses a START while a power-off is pending",
      /if \(power_off_pending\(\)\)\s*\{\s*reply_error\(conn, RC_BUSY\);/.test(stream));
    t("an SMP file chunk is noted once accepted",
      /firmware_name_acceptable\(ev->filename, &why\)\)\s*\{[^}]*power_off_note_transfer\(\);/.test(hook));
    t("...and refused while a power-off is pending",
      /if \(power_off_pending\(\)\)\s*\{[^}]*MGMT_GROUP_ID_FS;/.test(hook));
    t("an image chunk (self-update) is noted, or refused while pending",
      /MGMT_EVT_OP_IMG_MGMT_DFU_CHUNK[\s\S]*power_off_pending\(\)[\s\S]*MGMT_GROUP_ID_IMAGE[\s\S]*power_off_note_transfer\(\);/.test(hook) &&
      /mgmt_callback_register\(&img_chunk_hook\)/.test(hook));
    t("prj.conf enables the image upload hook",
      /^CONFIG_MCUMGR_GRP_IMG_UPLOAD_CHECK_HOOK=y$/m.test(read("updater/prj.conf")));
  }

  /* The real powerOff(), with the link stubbed. */
  const storeMod = await import("../js/store.js");
  const { smp } = storeMod;
  let calls = [];
  let answer = () => ({ delay_ms: 750, wake: "PRG" });
  let confirmed = true;
  globalThis.confirm = (msg) => { calls.push(`confirm:${msg}`); return confirmed; };
  smp.fsxPowerOff = async () => { calls.push("power_off"); return answer(); };
  smp.fsxScan = async (on) => { calls.push(`scan:${on}`); return {}; };
  const lastLog = () => storeMod.logLines[storeMod.logLines.length - 1]?.msg ?? "";
  const reset = () => { calls = []; confirmed = true; answer = () => ({ delay_ms: 750, wake: "PRG" }); };

  storeMod.dfuStatus.value = { ...storeMod.dfuStatus.value, active: true };
  reset();
  await storeMod.powerOff();
  t("powerOff() during a DFU sends nothing and asks nothing", calls.length === 0, calls.join(","));
  t("...and says why", /not while a DFU is running/.test(lastLog()), lastLog());
  storeMod.dfuStatus.value = { ...storeMod.dfuStatus.value, active: false };

  for (const [what, flag] of [["a task()", storeMod.busy], ["an upload batch", storeMod.uploading]]) {
    reset();
    flag.value = true;
    await storeMod.powerOff();
    flag.value = false;
    t(`powerOff() during ${what} sends nothing and asks nothing`, calls.length === 0, calls.join(","));
    t("...and says why", /not while a transfer is running/.test(lastLog()), lastLog());
  }

  /* `uploading` holds across the whole batch, including between files,
   * where `busy` (one task() per file) briefly drops. */
  {
    const seen = [];
    const origWrite = smp.writeFile, origHas = smp.hasStream, origList = smp.fsxList;
    smp.hasStream = () => true;
    smp.fsxList = async () => ({ entries: [] });
    smp.writeFile = async () => { seen.push(storeMod.uploading.value); };
    const file = (name) => ({ name, size: 3, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer });
    storeMod.connected.value = true;
    const p = storeMod.uploadFiles([file("a.txt"), file("b.txt")]);
    t("uploading is set as the batch starts", storeMod.uploading.value === true);
    await p;
    storeMod.connected.value = false;
    t("...and stays set for every file", seen.length === 2 && seen.every(Boolean), JSON.stringify(seen));
    t("...and is cleared when the batch ends", storeMod.uploading.value === false);
    smp.writeFile = origWrite; smp.hasStream = origHas; smp.fsxList = origList;
  }

  reset();
  confirmed = false;
  await storeMod.powerOff();
  t("powerOff() asks first, and a No sends nothing",
    calls.length === 1 && calls[0].startsWith("confirm:"), calls.join(","));
  t("...the question says how to wake the board", /RESET/.test(calls[0] ?? ""));

  reset();
  storeMod.connected.value = true;
  storeMod.scannerOpen.value = true;
  await storeMod.powerOff();
  t("powerOff() closes an open scanner before asking the device",
    calls.indexOf("scan:false") >= 0 && calls.indexOf("scan:false") < calls.indexOf("power_off"),
    calls.join(","));
  t("...and logs how to wake it", /wake it with PRG or RESET/.test(lastLog()), lastLog());
  storeMod.connected.value = false;

  reset();
  answer = () => { const e = new Error("busy"); e.rc = 10; throw e; };
  await storeMod.powerOff();
  t("a busy refusal is reported as such", /refused: the device is busy/.test(lastLog()), lastLog());
  reset();
  answer = () => { const e = new Error("not supported"); e.rc = 8; throw e; };
  await storeMod.powerOff();
  t("old firmware is told to update", /cannot power off — update/.test(lastLog()), lastLog());
  reset();
  answer = () => ({ delay_ms: 750 });
  await storeMod.powerOff();
  t("no wake key: RESET only", /wake it with RESET$/.test(lastLog()), lastLog());
}

/* --- SESSION_KEY (13), and a run started with a key -----------------------
 *
 * The one place where a mistake sends firmware unsealed or a key too many
 * over an open link, so what goes out is checked field by field. */
{
  const c = new SmpClient();
  const sent = [];
  let answer = () => ({});
  c.request = async (op, group, cmd, body) => { sent.push({ op, group, cmd, body }); return answer(cmd); };
  const fails = async (p) => { try { await p; return null; } catch (e) { return e.message; } };
  const { READ_REQ, WRITE_REQ } = MGMT_OP;
  const chal = Uint8Array.from({ length: 16 }, (_, i) => i);
  const fp = Uint8Array.of(0x10, 0x6f, 0x7a, 0xcf);

  await c.fsxTriggerDfu("/lfs1/a.zip", "gdfu:01020304");
  t("without a key: one request, and it does not mention one",
    sent.length === 1 && !("key" in sent[0].body), JSON.stringify(sent));
  t("...nor a detailed log, unless it is asked for", !("detail" in sent[0].body));
  await c.fsxTriggerDfu("/lfs1/a.zip", "gdfu:01020304", false, true);
  t("...which is a flag of its own", sent[1].body.detail === true && !("key" in sent[1].body));

  sent.length = 0;
  answer = (cmd) => (cmd === FSX_ID.SESSION_KEY ? { wanted: false } : {});
  await c.fsxTriggerDfu("/lfs1/a.zip", "gdfu:01020304", true);
  t("with a key: asks for the command first, then starts with key:true",
    sent.length === 2 && sent[0].cmd === FSX_ID.SESSION_KEY && sent[0].op === READ_REQ &&
    sent[1].cmd === FSX_ID.TRIGGER_DFU && sent[1].body.key === true, JSON.stringify(sent));

  sent.length = 0;
  answer = (cmd) => {
    if (cmd !== FSX_ID.SESSION_KEY) return {};
    const e = new Error("not supported"); e.rc = 8; throw e;
  };
  const old = await fails(c.fsxTriggerDfu("/lfs1/a.zip", "gdfu:01020304", true));
  t("firmware without the command starts nothing",
    /update it first/.test(old) && !sent.some((s) => s.cmd === FSX_ID.TRIGGER_DFU), old);

  answer = (cmd) => {
    if (cmd !== FSX_ID.TRIGGER_DFU) return { wanted: false };
    const e = new Error("busy"); e.groupRc = 16; throw e;
  };
  t("a busy updater is not reported as started",
    /busy/.test(await fails(c.fsxTriggerDfu("/lfs1/a.zip", "gdfu:01020304", true))) &&
    /busy/.test(await fails(c.fsxTriggerDfu("/lfs1/a.zip"))));

  answer = () => ({ wanted: true, id: "gdfu:01020304", chal, fp });
  const w = await c.fsxKeyWanted();
  t("fsxKeyWanted() names the node, its challenge and its fingerprint",
    w.id === "gdfu:01020304" && w.challenge.join() === chal.join() && w.fingerprint === "106F7ACF",
    JSON.stringify(w));
  answer = () => ({ wanted: false });
  t("...and is null when no run waits", await c.fsxKeyWanted() === null);

  sent.length = 0;
  answer = () => ({ taken: true });
  const keys = { nonce: new Uint8Array(8), enc: new Uint8Array(16), mac: new Uint8Array(16) };
  const ok = await c.fsxOfferKeys({ ...w, ...keys, nodeKey: "secret" });
  t("fsxOfferKeys() sends these five fields and nothing else",
    ok === true && sent[0].op === WRITE_REQ &&
    Object.keys(sent[0].body).sort().join() === "chal,enc,id,mac,nonce", JSON.stringify(sent));
  answer = () => ({ taken: false });
  t("keys that came too late are not reported as taken", await c.fsxOfferKeys({ ...w, ...keys }) === false);
  sent.length = 0;
  t("a key of the wrong length is not sent",
    /enc must be 16 bytes/.test(await fails(c.fsxOfferKeys({ ...w, ...keys, enc: new Uint8Array(32) }))) &&
    sent.length === 0);

  const fn = (name) => new RegExp(`static int ${name}\\([\\s\\S]*?\\n}`).exec(source)?.[0] ?? "";
  const write = fn("fsx_session_key_write");
  t("the firmware wipes its copy and the request, also after a refusal",
    /gdfu_seal_wipe\(&k\.seal\);/.test(write) &&
    write.indexOf("scrub(&enc);") > 0 && write.indexOf("scrub(&mac);") > 0 &&
    write.indexOf("return") > write.indexOf("scrub(&mac);"));
  t("...and logs the outcome only",
    (write.match(/LOG_\w+\([^;]*;/g) ?? []).join() === 'LOG_INF("SESSION_KEY -> rc=%d", rc);');
  t("TRIGGER_DFU passes both flags on",
    /DECODER\("detail", zcbor_bool_decode, &detailed\)/.test(fn("fsx_trigger_dfu")) &&
    /dfu_runner_start\(path, addr, with_key, detailed\)/.test(fn("fsx_trigger_dfu")));
}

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
  answer = (q) => ("path" in q ? { err: { group: 64, rc: 16 } } : { wanted: false });
  t("a refused start says busy with another run",
    /busy with another run/.test((await caught(c.fsxTriggerDfu("/lfs1/a.zip")))?.message ?? ""));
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
  answer = (q) => ("path" in q ? { err: { group: 64, rc: 16 } } : { wanted: false });
  t("a refused start says busy with another run",
    /busy with another run/.test((await caught(c.fsxTriggerDfu("/lfs1/a.zip")))?.message ?? ""));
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

console.log(bad === 0 ? "\nall fsx-mgmt tests passed" : `\n${bad} FAILED`);
process.exit(bad === 0 ? 0 : 1);
