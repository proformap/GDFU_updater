/*
 * The node key: reading it, recognising it, and making session keys from it.
 *
 * "GDFU authenticated transfer", section Cryptography. A node with a key takes
 * an update only when it is sealed with keys derived from the node key, the
 * challenge in its beacon and a nonce of ours. This is the one place that
 * derivation happens. The updater never sees the node key: the link to it is
 * not encrypted, so it gets the session keys of one try and nothing else
 * (fsxOfferKeys in smp-client.js).
 *
 * ---- Why AES is written out here ----------------------------------------
 *
 * crypto.subtle has no CMAC, and it exists only in a secure context, which the
 * single-file build opened from disk is not. This runs AES on a few blocks per
 * update, so speed does not matter. Checked against the document's vectors in
 * node-key.test.mjs.
 *
 * No DOM, no storage, no logging: keys come in and go out as arguments.
 */

const SBOX = new Uint8Array(256);
{
  /* The S-box from its definition: inverse in GF(2^8), then the affine map. */
  const rotl = (x, n) => ((x << n) | (x >> (8 - n))) & 0xff;
  let p = 1, q = 1;
  do {
    p = (p ^ (p << 1) ^ (p & 0x80 ? 0x11b : 0)) & 0xff;    // p *= 3
    q ^= q << 1; q ^= q << 2; q ^= q << 4; q &= 0xff;      // q /= 3
    if (q & 0x80) q ^= 0x09;
    SBOX[p] = q ^ rotl(q, 1) ^ rotl(q, 2) ^ rotl(q, 3) ^ rotl(q, 4) ^ 0x63;
  } while (p !== 1);
  SBOX[0] = 0x63;
}

const xtime = (b) => ((b << 1) ^ (b & 0x80 ? 0x1b : 0)) & 0xff;

function expandKey(key) {
  const w = new Uint8Array(176);
  w.set(key);
  for (let i = 16, rcon = 1; i < 176; i += 4) {
    let t = [w[i - 4], w[i - 3], w[i - 2], w[i - 1]];
    if (i % 16 === 0) {
      t = [SBOX[t[1]] ^ rcon, SBOX[t[2]], SBOX[t[3]], SBOX[t[0]]];
      rcon = xtime(rcon);
    }
    for (let j = 0; j < 4; j++) w[i + j] = w[i - 16 + j] ^ t[j];
  }
  return w;
}

/* One block, in place. */
function encryptBlock(w, s) {
  const add = (r) => { for (let i = 0; i < 16; i++) s[i] ^= w[r * 16 + i]; };
  const t = new Uint8Array(16);
  add(0);
  for (let r = 1; r <= 10; r++) {
    for (let i = 0; i < 16; i++) t[i] = SBOX[s[(i + 4 * (i % 4)) % 16]];
    if (r === 10) {
      s.set(t);
    } else {
      for (let c = 0; c < 16; c += 4) {
        const all = t[c] ^ t[c + 1] ^ t[c + 2] ^ t[c + 3];
        for (let i = 0; i < 4; i++) {
          s[c + i] = t[c + i] ^ all ^ xtime(t[c + i] ^ t[c + ((i + 1) % 4)]);
        }
      }
    }
    add(r);
  }
  t.fill(0);
}

/* AES-CMAC, RFC 4493. */
export function cmac(key, msg) {
  const w = expandKey(key);
  const dbl = (b) => {
    const out = new Uint8Array(16);
    for (let i = 0; i < 16; i++) out[i] = (b[i] << 1) | ((b[i + 1] ?? 0) >> 7);
    if (b[0] & 0x80) out[15] ^= 0x87;
    return out;
  };
  const l = new Uint8Array(16);
  encryptBlock(w, l);
  let sub = dbl(l);

  const blocks = Math.max(1, Math.ceil(msg.length / 16));
  const last = new Uint8Array(16);
  const tail = msg.subarray((blocks - 1) * 16);
  last.set(tail);
  if (tail.length < 16) {
    last[tail.length] = 0x80;
    sub = dbl(sub);
  }

  const x = new Uint8Array(16);
  for (let b = 0; b < blocks; b++) {
    for (let i = 0; i < 16; i++) {
      x[i] ^= b < blocks - 1 ? msg[b * 16 + i] : last[i] ^ sub[i];
    }
    encryptBlock(w, x);
  }
  w.fill(0); l.fill(0); sub.fill(0);
  return x;
}

/**
 * The key as typed or filled in: 32 hex digits. Spaces and line breaks are
 * dropped, because copying out of a note adds them.
 *
 * Throws with a sentence for the user, which never repeats what was typed.
 */
export function parseNodeKey(text) {
  const hex = String(text ?? "").replace(/\s+/g, "");
  if (!hex) throw new Error("Enter this node's key.");
  if (!/^[0-9a-f]{32}$/i.test(hex)) {
    throw new Error("A node key is 32 characters long, digits and the letters A to F.");
  }
  const key = Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16));
  /* The protocol forbids both: they are what erased and cleared flash read as. */
  if (key.every((b) => b === 0) || key.every((b) => b === 0xff)) {
    throw new Error("This is not a usable node key.");
  }
  return key;
}

const toHex = (bytes) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();

/** What the node announces about its key, as targetAuth() renders it. Public. */
export function keyFingerprint(key) {
  return toHex(cmac(key, Uint8Array.of(3)).subarray(0, 4));
}

/** False for what a node announces when it has a key area but no valid key. */
export function isUsableFingerprint(fp) {
  return /^[0-9A-F]{8}$/.test(fp ?? "") && fp !== "00000000" && fp !== "FFFFFFFF";
}

/** "gdfu:A1B2C3D4" as the user knows it: "A1B2C3D4". */
export function nodeIdOf(pin) {
  const m = /^gdfu:([0-9a-f]{8})$/i.exec(pin ?? "");
  if (!m) throw new Error(`"${pin}" is not a node ID`);
  return m[1].toUpperCase();
}

/** The two session keys for one try. The caller wipes them. */
export function sessionKeys(key, pin, challenge, nonce) {
  const id = Uint8Array.from(nodeIdOf(pin).match(/../g), (h) => parseInt(h, 16));
  const derive = (label) => cmac(key, Uint8Array.of(label, ...challenge, ...nonce, ...id));
  return { enc: derive(1), mac: derive(2) };
}
