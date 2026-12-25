/*
 * GDFU authenticated transfer: the firmware's sealing against the protocol.
 *
 *   node web/test/gdfu-seal.test.mjs
 *
 * updater/src/gdfu_seal.c is compiled on the host and held to three things it
 * did not produce itself:
 *
 *  - the vectors of the protocol document (fixtures/gdfu-seal-vectors.json),
 *  - the published AES-128 (FIPS 197) and AES-CMAC (RFC 4493) examples,
 *  - a second implementation below, on Node's own AES, for every length and
 *    for random keys. The vectors cover two DATA lengths, both under two
 *    blocks; a counter that goes wrong in block 3 would pass them.
 *
 * The session keys are derived here, not in the firmware: the node key stays
 * in the web client.
 */
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createCipheriv, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, resolve, join } from "node:path";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = resolve(WEB, "..", "updater", "src");
const HARNESS = join(WEB, "test", "harness");
const V = JSON.parse(readFileSync(join(WEB, "test", "fixtures", "gdfu-seal-vectors.json"), "utf8"));

let bad = 0;
const t = (name, ok, extra = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && extra ? `  [${extra}]` : ""}`);
  if (!ok) bad++;
};
const same = (name, got, want) => t(name, got === want, `got ${got}, want ${want}`);

const hex = (b) => Buffer.from(b).toString("hex").toUpperCase();
const un = (h) => Buffer.from(h, "hex");
const be32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
const flip = (b, bit) => { const c = Buffer.from(b); c[bit >> 3] ^= 1 << (bit & 7); return c; };

/* --- the second implementation, on Node's AES --------------------------- */
const aes = (k, block) => {
  const c = createCipheriv("aes-128-ecb", k, null).setAutoPadding(false);
  return Buffer.concat([c.update(block), c.final()]);
};
const cmac = (k, m) => {
  const dbl = (b) => {
    const n = BigInt("0x" + hex(b)) << 1n;
    const r = (n >> 128n) ? (n & ((1n << 128n) - 1n)) ^ 0x87n : n;
    return un(r.toString(16).padStart(32, "0"));
  };
  const k1 = dbl(aes(k, Buffer.alloc(16)));
  const whole = m.length > 0 && m.length % 16 === 0;
  const p = whole ? Buffer.from(m)
    : Buffer.concat([m, Buffer.from([0x80]), Buffer.alloc(15 - (m.length % 16))]);
  const sub = whole ? k1 : dbl(k1);
  for (let i = 0; i < 16; i++) p[p.length - 16 + i] ^= sub[i];
  const c = createCipheriv("aes-128-cbc", k, Buffer.alloc(16)).setAutoPadding(false);
  return Buffer.concat([c.update(p), c.final()]).subarray(-16);
};
const refTag = (mac, type, off, body) =>
  cmac(mac, Buffer.concat([Buffer.from([type]), be32(off), body])).subarray(0, 8);
const refCtr = (enc, off, b) =>
  createCipheriv("aes-128-ctr", enc, Buffer.concat([be32(off), Buffer.alloc(12)])).update(b);
const refData = (enc, mac, off, plain) => {
  const c = refCtr(enc, off, plain);
  return Buffer.concat([c, refTag(mac, 4, off, c)]);
};

/* --- compile ------------------------------------------------------------- */
let cc = null;
for (const candidate of ["cc", "gcc", "clang"]) {
  try { execFileSync(candidate, ["--version"], { stdio: "ignore" }); cc = candidate; break; }
  catch { /* next */ }
}
if (!cc) {
  console.log("  skip  no C compiler; the sealing is not exercised");
  process.exit(0);
}
const dir = mkdtempSync(join(tmpdir(), "gdfu-seal-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const build = (name, main, ...more) => {
  const bin = join(dir, name);
  execFileSync(cc, ["-O1", "-Wall", "-Wextra", "-Werror", "-I", SRC, "-o", bin,
                    join(HARNESS, main), ...more], { stdio: "pipe" });
  return (lines, answers = lines.length) => {
    const out = execFileSync(bin, { input: lines.join("\n") + "\n", maxBuffer: 1 << 26 })
      .toString().trim().split("\n");
    if (out.length !== answers && answers) throw new Error(`${out.length} answers to ${lines.length}`);
    return out;
  };
};
let run, frame;
try {
  run = build("seal", "gdfu-seal.c");
  frame = build("frame", "gdfu-frame.c", join(SRC, "gdfu_frame.c"));
} catch (e) {
  t("gdfu_seal.c compiles on the host with -Wall -Wextra -Werror", false,
    (e.stderr?.toString() || e.message).slice(0, 400));
  process.exit(1);
}
const one = (line) => run([line])[0];

/* --- the interface ------------------------------------------------------- */
{
  const hdr = readFileSync(join(SRC, "gdfu_seal.h"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const fns = [...hdr.matchAll(/^(?:int|void) (\w+)\(/gm)].map((m) => m[1]).sort().join();
  same("the module offers sealing and wiping, nothing that takes a node key", fns,
    "gdfu_seal_abort,gdfu_seal_data,gdfu_seal_start,gdfu_seal_wipe");
  same("sizes: 184 plain bytes per DATA, 36-byte START, 8-byte tag", one("const"),
    "GDFU_SEAL_MAX_PLAIN=184 GDFU_SEAL_START_LEN=36 GDFU_SEAL_TAG_LEN=8");
}

/* --- the new codes --------------------------------------------------------- */
{
  const got = frame(["const"], 0);
  for (const [k, v] of Object.entries(V.codes)) t(`${k} = ${v}`, got.includes(`${k}=${v}`));
}

/* --- published AES and CMAC examples -------------------------------------- */
same("AES-128, FIPS 197 C.1",
  one("aes 000102030405060708090A0B0C0D0E0F 00112233445566778899AABBCCDDEEFF"),
  "69C4E0D86A7B0430D8CDB78070B4C55A");
{
  const K = "2B7E151628AED2A6ABF7158809CF4F3C";
  const M = "6BC1BEE22E409F96E93D7E117393172AAE2D8A571E03AC9C9EB76FAC45AF8E51" +
            "30C81C46A35CE411E5FBC1191A0A52EFF69F2445DF4F9B17AD2B417BE66C3710";
  for (const [n, mac] of [[0, "BB1D6929E95937287FA37D129B756746"],
                          [16, "070A16B46B4D4144F79BDD9DD04A287C"],
                          [40, "DFA66747DE9AE63030CA32611497C827"],
                          [64, "51F0BEBF7E3B9D92FC49741779363CFE"]]) {
    same(`AES-CMAC, RFC 4493, ${n} bytes`, one(`cmac ${K} ${M.slice(0, 2 * n) || "-"}`), mac);
  }
}

/* --- the protocol's vectors ----------------------------------------------- */
const I = V.inputs;
const session = I.challenge + I.nonce + I.target_id;
same("fingerprint of the node key", one(`cmac ${I.node_key} 03`).slice(0, 8), V.fingerprint);
same("K_enc", one(`cmac ${I.node_key} 01${session}`), V.k_enc);
same("K_mac", one(`cmac ${I.node_key} 02${session}`), V.k_mac);

const KEYS = `${V.k_enc} ${V.k_mac}`;
const plainStart = frame([`start 4 0 0 ${V.start.app_size}`])[0];
const start = one(`start ${KEYS} ${plainStart} ${V.start.flags} ${I.nonce}`);
same("START payload", start, V.start.payload);
const data = run(V.data.map((d) => `data ${KEYS} ${d.offset} ${d.plain} 192`));
V.data.forEach((d, i) => same(`DATA payload at offset ${d.offset}`, data[i], d.payload));
same("the second DATA starts where the first one's tag ended",
  String(data[0].length / 2), String(V.data[1].offset));
same("ABORT payload", one(`abort ${KEYS}`), V.abort);

/* The whole frames, through the firmware's own codec. */
{
  const enc = (type, seq, off, payload, session_id = I.session_id) =>
    frame([`enc ${type} ${I.profile} 0 0x${I.target_id} 0x${session_id} ${seq} ${off} ${payload}`])[0];
  const F = V.frames;
  same("START frame", enc(2, F.start.sequence, 0, start), F.start.hex);

  /* The codec sends flags 0 and refuses anything else, as GDFU v1 has it.
   * This vector sets MORE (bit 0), so the flag and the CRC over it are put in
   * here. The tag does not cover the flag. */
  const f = un(enc(4, F.data.sequence, V.data[F.data.data].offset, data[F.data.data]));
  f[7] = F.data.more ? 1 : 0;
  const crc = (b) => {
    let c = 0xffffffff;
    for (const x of b) { c ^= x; for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0); }
    return ~c >>> 0;
  };
  f.writeUInt32BE(crc(f.subarray(0, -4)), f.length - 4);
  same("DATA frame with MORE set", hex(f), F.data.hex);

  const h2 = (n) => n.toString(16).padStart(2, "0").toUpperCase();
  const [rc, type, , , target, , seq, , len, payload] = frame([`dec ${F.beacon.hex}`])[0].split(" ");
  same("22-byte BEACON decodes: board, capabilities, challenge, fingerprint",
    [rc, type, target, len, payload].join(" "),
    ["0", "1", I.target_id, "22",
     h2(F.beacon.board) + h2(F.beacon.caps) + I.challenge + V.fingerprint].join(" "));
  same("BEACON frame", enc(1, `0x${seq}`, 0, payload, "0"), F.beacon.hex);

  /* What the firmware makes of a beacon's payload. */
  const read = (p) => frame([`beacon ${p}`])[0];
  const none = `${"0".repeat(32)} ${"0".repeat(8)}`;
  const full = `5 1 1 ${I.challenge} ${V.fingerprint}`;
  same("the vector's beacon needs a key: challenge and fingerprint read", read(payload), full);
  same("bytes after the known ones are ignored", read(payload + "AABBCC"), full);
  same("a target without a key: 2 bytes, as today", read("0501"), `5 0 0 ${none}`);
  same("...1 byte", read("05"), `5 0 0 ${none}`);
  same("...and none, an older bootloader", read("-"), `0 0 0 ${none}`);
  same("without the capability, the bytes after it mean nothing",
    read("0501" + payload.slice(4)), `5 0 0 ${none}`);
  same("a key but no challenge is needed, not complete", read("0502"), `5 1 0 ${none}`);
  same("...nor is one that is a byte short", read(payload.slice(0, -2)), `5 1 0 ${none}`);
}

/* The firmware commands use the same two primitives. The updater never sends
 * them; they are more fixed points for its AES and CMAC. */
{
  const C = V.commands, K = I.node_key;
  same("set gdfu.lock value", one(`cmac ${K} 06`).slice(0, 16), C.lock);
  same("set gdfu.rekey sealed key", one(`aes ${one(`cmac ${K} 04`)} ${C.new_key}`), C.sealed);
  same("set gdfu.rekey proof", one(`cmac ${K} 05${C.sealed}`).slice(0, 16), C.proof);
  same("fingerprint of the new key", one(`cmac ${C.new_key} 03`).slice(0, 8), C.new_fingerprint);
}

/* --- against the second implementation ------------------------------------- */
{
  const cases = [];
  const offsets = [0, 22, 0x01020304, 0xffffff00];
  for (let len = 1; len <= 184; len++) {
    for (const off of offsets) cases.push([randomBytes(16), randomBytes(16), off, randomBytes(len)]);
  }
  const want = cases.map(([e, m, o, p]) => hex(refData(e, m, o, p)));
  const args = ([e, m, o, p]) => `${hex(e)} ${hex(m)} ${o} ${hex(p)}`;
  const miss = (got) => got.findIndex((g, i) => g !== want[i]);
  same("every DATA length 1..184 matches Node's AES, random keys",
    String(miss(run(cases.map((c) => `data ${args(c)} 192`)))), "-1");
  same("...and so does sealing in place",
    String(miss(run(cases.map((c) => `inplace ${args(c)}`)))), "-1");

  const starts = Array.from({ length: 200 }, (_, i) =>
    [randomBytes(16), randomBytes(16), randomBytes(16), i & 1, randomBytes(8)]);
  const got = run(starts.map(([e, m, s, f, n]) => `start ${hex(e)} ${hex(m)} ${hex(s)} ${f} ${hex(n)}`));
  t("START matches it too, with and without the force flag", starts.every(([, m, s, f, n], i) => {
    const body = Buffer.concat([s, Buffer.from([f, 0, 0, 0]), n]);
    return got[i] === hex(Buffer.concat([body, refTag(m, 2, 0, body)]));
  }));
  const aborts = run(starts.map(([e, m]) => `abort ${hex(e)} ${hex(m)}`));
  t("...and ABORT", starts.every(([, m], i) => aborts[i] === hex(refTag(m, 10, 0, Buffer.alloc(0)))));
}

/* --- what a receiver relies on --------------------------------------------- */
{
  const enc = un(V.k_enc), mac = un(V.k_mac);
  const plain = randomBytes(184), off = 22;
  const sealed = un(one(`data ${KEYS} ${off} ${hex(plain)} 192`));
  const opens = (p, o) => refTag(mac, 4, o, p.subarray(0, -8)).equals(p.subarray(-8));
  t("a full DATA payload opens again to the same bytes",
    opens(sealed, off) && refCtr(enc, off, sealed.subarray(0, -8)).equals(plain));
  const bits = (n) => Array.from({ length: n }, (_, i) => i);
  t("a flipped bit anywhere in it is noticed", bits(sealed.length * 8).every((b) => !opens(flip(sealed, b), off)));
  t("so is any other offset", bits(32).every((b) => !opens(sealed, (off ^ (1 << b)) >>> 0)));

  /* From the sender's side: everything that goes in reaches the tag. */
  const tags = (lines) => new Set(run(lines).map((x) => x.slice(-16))).size === lines.length;
  const s = un(plainStart), n = un(I.nonce);
  t("every bit of START and nonce, and the flag, changes START's tag", tags([
    `start ${KEYS} ${hex(s)} 0 ${hex(n)}`, `start ${KEYS} ${hex(s)} 1 ${hex(n)}`,
    ...bits(128).map((b) => `start ${KEYS} ${hex(flip(s, b))} 0 ${hex(n)}`),
    ...bits(64).map((b) => `start ${KEYS} ${hex(s)} 0 ${hex(flip(n, b))}`)]));
  t("every bit of K_mac changes ABORT's tag", tags([`abort ${KEYS}`,
    ...bits(128).map((b) => `abort ${V.k_enc} ${hex(flip(mac, b))}`)]));
  same("sealing the same bytes again gives the same payload, so a resend is safe",
    one(`data ${KEYS} ${off} ${hex(plain)} 192`), hex(sealed));
}

/* --- limits and wiping ------------------------------------------------------ */
/* The harness answers OVERRUN if a byte beyond the result was touched. */
const B = (n) => "AB".repeat(n);
same("184 plain bytes fill a 192-byte payload", String(one(`data ${KEYS} 0 ${B(184)} 192`).length / 2), "192");
same("185 are refused, output untouched", one(`data ${KEYS} 0 ${B(185)} 512`), "ERR");
same("so are none", one(`data ${KEYS} 0 - 192`), "ERR");
same("so is a buffer without room for the tag", one(`data ${KEYS} 0 ${B(20)} 27`), "ERR");
same("one that just fits is taken", String(one(`data ${KEYS} 0 ${B(20)} 28`).length / 2), "28");
t("undefined START flags are refused",
  run([2, 3, 4, 8, 16, 32, 64, 128].map((f) => `start ${KEYS} ${plainStart} ${f} ${I.nonce}`))
    .every((r) => r === "ERR"));
same("wiping leaves only zeros", one(`wipe ${KEYS}`), "0".repeat(64));

console.log(bad ? `\n${bad} FAILURES` : "\nall gdfu-seal tests passed");
process.exit(bad ? 1 : 0);
