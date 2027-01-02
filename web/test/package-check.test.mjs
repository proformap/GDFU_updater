/*
 * A damaged package must be refused before the node is touched.
 *
 *   node web/test/package-check.test.mjs
 *
 * The node erases its application at START, so a package found to be damaged
 * after that leaves it with no firmware. Runs the real runner, transport,
 * package reader and inspector against the simulated node of
 * gdfu-sealed-run.test.mjs. Needs a C compiler, and skips without one.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, "..", "..", "updater", "src");
const HARNESS = join(HERE, "harness");

let bad = 0;
const t = (name, ok, extra = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && extra ? `  [${extra}]` : ""}`);
  if (!ok) bad++;
};

const c = (f) => readFileSync(join(SRC, f), "utf8");

/* fsx_stream.c is all Bluetooth, so its half is read rather than run. */
{
  const finish = /case OP_FINISH:([\s\S]*?)\n\tcase OP_ABORT:([\s\S]*?)\n\tdefault:/.exec(c("fsx_stream.c"));
  t("a short upload is deleted, not kept",
    !!finish && /written != s_sess\.expected[\s\S]*?session_close\(RC_WRITE_FAILED\)[\s\S]*?break;/.test(finish[1]));
  t("so is an aborted one", !!finish && /session_close\(RC_WRITE_FAILED\)/.test(finish[2]));
}

try {
  execFileSync("cc", ["--version"], { stdio: "ignore" });
} catch {
  console.log("  skip  no C compiler; the package check was not run");
  process.exit(bad ? 1 : 0);
}

const dir = mkdtempSync(join(tmpdir(), "gdfu-package-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

/* ---- packages ---------------------------------------------------------- */
const SIZE = 20480;
/* The image the harness expects to find on the node (image_byte()). */
const image = Buffer.from(Uint8Array.from({ length: SIZE }, (_, i) => i * 7 + (i >> 8) * 13 + 5));

function crc16(buf) {
  let crc = 0xffff;
  for (const b of buf) {
    crc ^= b << 8;
    for (let k = 0; k < 8; k++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  return crc;
}
function init(img) {
  const b = Buffer.alloc(14);
  b.writeUInt16LE(0x52, 0);
  b.writeUInt16LE(0xffff, 2);
  b.writeUInt32LE(0xffffffff, 4);
  b.writeUInt16LE(1, 8);
  b.writeUInt16LE(0xb6, 10);
  b.writeUInt16LE(crc16(img), 12);
  return b;
}
function entry(name, data, csize = data.length) {
  const h = Buffer.alloc(30);
  h.writeUInt32LE(0x04034b50, 0);
  h.writeUInt16LE(20, 4);
  h.writeUInt32LE(crc32(data), 14);
  h.writeUInt32LE(csize >>> 0, 18);
  h.writeUInt32LE(data.length, 22);
  h.writeUInt16LE(name.length, 26);
  return Buffer.concat([h, Buffer.from(name), data]);
}
const manifest = entry("manifest.json", Buffer.from(JSON.stringify(
  { manifest: { application: { bin_file: "a.bin", dat_file: "a.dat" } } })));
/* The reader stops at the central directory, so its signature is enough. */
const end = Buffer.alloc(46);
end.writeUInt32LE(0x02014b50, 0);

const good = Buffer.concat([manifest, entry("a.dat", init(image)), entry("a.bin", image), end]);
const flipped = Buffer.from(good);
flipped[good.length - end.length - 5000] ^= 1;

/* ---- the run ----------------------------------------------------------- */
const map = /^enum dfu_status_result dfu_status_from_dfu_result[\s\S]*?^}/m.exec(c("dfu_status.c"))[0];
writeFileSync(join(dir, "map.c"), `#include "dfu_status.h"\n#include "dfu_transport.h"\n${map}\n`);
const inc = ["-std=gnu11", "-Wall", "-DREAL_PACKAGE", "-I", join(HARNESS, "zephyr-host"),
  "-I", SRC, "-I", HARNESS];
for (const f of ["transport_gdfu", "gdfu_keys"]) {
  execFileSync("cc", [...inc, "-Dgdfu_seal_wipe=run_seal_wipe", "-c", join(SRC, `${f}.c`),
    "-o", join(dir, `${f}.o`)], { stdio: "inherit" });
}
execFileSync("cc", [...inc, join(dir, "transport_gdfu.o"), join(dir, "gdfu_keys.o"), join(dir, "map.c"),
  ...["dfu_runner", "gdfu_seal", "gdfu_frame", "firmware_zip", "firmware_inspect"].map(f => join(SRC, `${f}.c`)),
  join(HARNESS, "gdfu-run.c"), join(HARNESS, "gdfu-run-node.c"), "-o", join(dir, "run")],
{ stdio: "inherit" });

function run(bytes) {
  const file = join(dir, "x.zip");
  writeFileSync(file, bytes);
  const p = spawnSync(join(dir, "run"), [`size=${SIZE}`, "dat=14"],
    { encoding: "utf8", timeout: 20000, env: { ...process.env, PACKAGE: file } });
  if (p.status !== 0) return { died: p.status ?? p.signal, log: p.stderr.slice(-300) };
  return { ...Object.fromEntries(p.stdout.trim().split(" ").map((kv) => {
    const [k, v] = kv.split("=");
    return [k, Number(v)];
  })), log: p.stderr };
}

const OK = 1, BAD_BUNDLE = 4;
{
  const r = run(good);
  t("an intact package arrives whole", r.result === OK && r.image === 1 && r.erases === 1, JSON.stringify(r));
}
for (const [what, bytes] of [
  ["cut short", good.subarray(0, 12000)],
  ["with one changed bit", flipped],
  ["whose init packet is from another build",
    Buffer.concat([manifest, entry("a.dat", init(Buffer.from("other"))), entry("a.bin", image), end])],
  ["whose sizes run in a circle",
    Buffer.concat([entry("x", Buffer.alloc(0), -31), good])],
]) {
  const r = run(bytes);
  t(`a package ${what} is refused with nothing sent`,
    r.result === BAD_BUNDLE && r.starts === 0 && r.erases === 0, JSON.stringify(r));
}

console.log(bad ? `\n${bad} FAILURES` : "\nall package check tests passed");
process.exit(bad ? 1 : 0);
