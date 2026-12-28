/*
 * The node key in the web app: derivation, and the session that holds it.
 *
 *   node web/test/node-key.test.mjs
 *
 * The derivation is checked against the protocol document's vectors and against
 * node's own AES, never against itself. The session is checked for the three
 * things that would hurt: keys made for the wrong node, a node left waiting
 * while the page holds its key, and a key still held after the run.
 */
import { readFileSync } from "node:fs";
import { createCipheriv, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  cmac, parseNodeKey, keyFingerprint, isUsableFingerprint, nodeIdOf, sessionKeys,
} from "../js/lib/node-key.js";
import { KeySession } from "../js/lib/key-session.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const V = JSON.parse(readFileSync(join(HERE, "fixtures/gdfu-seal-vectors.json"), "utf8"));
const un = (h) => Uint8Array.from(Buffer.from(h, "hex"));
const hex = (b) => Buffer.from(b).toString("hex").toUpperCase();
const fails = (fn) => { try { fn(); return ""; } catch (e) { return e.message; } };

let bad = 0;
const t = (name, ok, extra = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${extra ? `  [${extra}]` : ""}`);
  if (!ok) bad++;
};

/* --- 1. derivation ------------------------------------------------------- */

const KEY = un(V.inputs.node_key);
const PIN = `gdfu:${V.inputs.target_id}`;

t("fingerprint is the document's", keyFingerprint(KEY) === V.fingerprint);
{
  const k = sessionKeys(KEY, PIN, un(V.inputs.challenge), un(V.inputs.nonce));
  t("K_enc is the document's", hex(k.enc) === V.k_enc);
  t("K_mac is the document's", hex(k.mac) === V.k_mac);
}
{
  /* RFC 4493's four examples: empty, one block, a partial block, four blocks. */
  const k = un("2b7e151628aed2a6abf7158809cf4f3c");
  const m = un("6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e51" +
               "30c81c46a35ce411e5fbc1191a0a52eff69f2445df4f9b17ad2b417be66c3710");
  t("CMAC gives RFC 4493's results", [
    [0, "BB1D6929E95937287FA37D129B756746"], [16, "070A16B46B4D4144F79BDD9DD04A287C"],
    [40, "DFA66747DE9AE63030CA32611497C827"], [64, "51F0BEBF7E3B9D92FC49741779363CFE"],
  ].every(([n, want]) => hex(cmac(k, m.subarray(0, n))) === want));
}
{
  /* Many keys, one block each, against node's AES: with a whole block, CMAC is
   * AES(block ^ K1), so K1 and the block cipher are both in it. */
  let same = 0;
  for (let i = 0; i < 500; i++) {
    const k = randomBytes(16), m = randomBytes(16);
    const aes = (b) => createCipheriv("aes-128-ecb", k, null).setAutoPadding(false).update(b);
    const l = BigInt("0x" + aes(Buffer.alloc(16)).toString("hex")) << 1n;
    const k1 = ((l >> 128n) ? (l & ((1n << 128n) - 1n)) ^ 0x87n : l).toString(16).padStart(32, "0");
    const x = Buffer.from(k1, "hex").map((b, j) => b ^ m[j]);
    if (hex(aes(x)) === hex(cmac(k, m))) same++;
  }
  t("500 random keys agree with node's AES", same === 500, `${same}`);
}

/* --- 2. what the user types ---------------------------------------------- */

t("a key is read in either case, with spaces and line breaks",
  hex(parseNodeKey(" 00010203 04050607\n08090a0b 0C0D0E0F ")) === V.inputs.node_key);
for (const [what, text] of [["empty", "  "], ["too short", "0001"], ["too long", "0".repeat(31) + "123"],
                            ["not hex", "Z".repeat(32)], ["all zero", "0".repeat(32)],
                            ["all FF", "f".repeat(32)]]) {
  const msg = fails(() => parseNodeKey(text));
  t(`refused: ${what}`, msg !== "" && !(text.trim() && msg.includes(text.trim())), msg);
}
t("node ID for the user name field", nodeIdOf("gdfu:a1b2c3d4") === "A1B2C3D4" &&
  fails(() => nodeIdOf("ble:1")) !== "");
t("a node without a valid key is recognised",
  isUsableFingerprint(V.fingerprint) && !isUsableFingerprint("00000000") &&
  !isUsableFingerprint("FFFFFFFF") && !isUsableFingerprint(null));

/* --- 3. the session ------------------------------------------------------- */

const wanted = (o = {}) => ({ id: PIN, challenge: un(V.inputs.challenge), fingerprint: V.fingerprint, ...o });

/* A client that answers fsxKeyWanted() from a list, then keeps the last. */
function fake(answers, { take = () => true } = {}) {
  const c = {
    offers: [], reads: 0,
    async fsxKeyWanted() {
      const a = answers[Math.min(c.reads++, answers.length - 1)];
      if (a instanceof Error) throw a;
      return a;
    },
    async fsxOfferKeys(o) {
      c.offers.push({ ...o, enc: hex(o.enc), mac: hex(o.mac), nonce: hex(o.nonce), raw: o });
      return take(c.offers.length);
    },
  };
  return c;
}
const make = (client, extra = {}) => {
  const said = [];
  const key = Uint8Array.from(KEY);
  const s = new KeySession({ client, pin: PIN, key, log: (m) => said.push(m), retryMs: 1, ...extra });
  return { s, key, said };
};
const forTicks = (n) => { let i = 0; return () => i++ < n; };

{
  const c = fake([wanted()]);
  const { s } = make(c);
  await s.supply(() => true);
  const o = c.offers[0];
  const want = sessionKeys(KEY, PIN, un(V.inputs.challenge), un(o.nonce));
  t("keys are made for the node, challenge and nonce that are sent",
    c.offers.length === 1 && o.enc === hex(want.enc) && o.mac === hex(want.mac) &&
    o.id === PIN && hex(o.challenge) === V.inputs.challenge);
  t("the node key itself is not in the request",
    Object.keys(o.raw).sort().join() === "challenge,enc,id,mac,nonce" &&
    ![o.enc, o.mac].includes(V.inputs.node_key));
  t("the session keys are wiped once sent", o.raw.enc.every((b) => !b) && o.raw.mac.every((b) => !b));
  await s.supply(() => true);
  t("every try gets a new nonce", c.offers[1].nonce !== o.nonce && c.offers[1].enc !== o.enc);
}
{
  const c = fake([wanted(), wanted({ challenge: new Uint8Array(16).fill(7) })], { take: (n) => n > 1 });
  const { s } = make(c);
  await s.supply(() => true);
  t("a challenge that has passed is answered again with the new one",
    c.offers.length === 2 && hex(c.offers[1].challenge) === "07".repeat(16));
}
{
  const c = fake([null, new Error("timeout"), wanted()]);
  const { s, said } = make(c);
  await s.supply(() => true);
  t("a board that is not ready yet, or a lost answer, is asked again", c.offers.length === 1);
  t("...and the lost answer is mentioned", said.length === 1, said[0]);
}
for (const [what, w] of [["another node", { id: "gdfu:0A0B0C0D" }], ["another key", { fingerprint: "01020304" }]]) {
  const c = fake([wanted(w)]);
  const { s, said } = make(c);
  await s.supply(forTicks(8));
  t(`no keys for ${what}, said once`, c.offers.length === 0 && c.reads > 1 && said.length === 1, said[0]);
}
{
  const c = fake([wanted()]);
  const { s } = make(c);
  await Promise.all([s.supply(() => true), s.supply(() => true)]);
  t("two status updates at once give one answer", c.offers.length === 1);
}
{
  const c = fake([wanted()]);
  const { s, key } = make(c);
  s.forget();
  t("forget() clears the key bytes", key.every((b) => b === 0) && !s.held);
  await s.supply(() => true);
  t("...and nothing is sent after it", c.offers.length === 0 && c.reads === 0);
}
{
  /* The run ends while the board's answer is on its way. */
  let s;
  const c = fake([wanted()]);
  const read = c.fsxKeyWanted;
  c.fsxKeyWanted = async () => { const r = await read(); s.forget(); return r; };
  ({ s } = make(c));
  await s.supply(() => true);
  t("forgotten during a request: no keys made from an empty key", c.offers.length === 0);
}

/* --- 4. it stays in memory ------------------------------------------------ */

const src = (p) => readFileSync(join(HERE, "..", p), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
for (const f of ["js/lib/node-key.js", "js/lib/key-session.js", "js/components/KeyDialog.js", "js/store.js"]) {
  t(`${f} uses no browser storage`,
    !/localStorage|sessionStorage|indexedDB|document\.cookie|caches\./.test(src(f)));
}

console.log(bad ? `\n${bad} FAILED` : "\nall passed");
process.exit(bad ? 1 : 0);
