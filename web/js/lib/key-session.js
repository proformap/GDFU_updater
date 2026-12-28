/*
 * Holds one node's key for the length of one update.
 *
 * Every try needs new session keys: the node draws a new challenge after each
 * broken transfer, and by then it may have no firmware left. So the key cannot
 * go after the first use. It stays here, in memory only, until the run ends,
 * and forget() then overwrites it.
 *
 * What overwriting does not reach: the text the password manager put into the
 * form. JavaScript strings cannot be wiped; the browser frees them when it
 * likes. The form empties its field at once, which is as far as a page can go.
 */
import { keyFingerprint, sessionKeys } from "./node-key.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class KeySession {
  #key; #client; #log; #retryMs; #answering = false; #said = new Set();

  /** Takes over `key` (16 bytes): forget() clears the caller's array too. */
  constructor({ client, pin, key, log = () => {}, retryMs = 1000 }) {
    this.#client = client;
    this.#key = key;
    this.#log = log;
    this.#retryMs = retryMs;
    this.pin = pin;
    this.fingerprint = keyFingerprint(key);
  }

  get held() { return this.#key !== null; }

  forget() {
    this.#key?.fill(0);
    this.#key = null;
  }

  /* Once per session: the loop below comes round every second. */
  #sayOnce(msg) {
    if (this.#said.has(msg)) return;
    this.#said.add(msg);
    this.#log(msg);
  }

  /**
   * Give the updater session keys, as long as `waiting()` says it wants them.
   *
   * Keeps asking instead of trying once. The board may not have its question
   * ready when its status arrives, the challenge can change while an answer is
   * under way, and a request can get lost, and after any of these no new status
   * would come to start this again. The node may be without firmware by then.
   */
  async supply(waiting) {
    if (this.#answering) return;
    this.#answering = true;
    try {
      while (this.held && waiting()) {
        try {
          if (await this.#answer()) return;
        } catch (e) {
          this.#sayOnce(`the updater did not take the keys (${e.message}) — trying again`);
        }
        await sleep(this.#retryMs);
      }
    } finally {
      this.#answering = false;
    }
  }

  async #answer() {
    const q = await this.#client.fsxKeyWanted();
    /* The run can end while the question is on its way. */
    if (!q || !this.held) return false;
    if (q.id !== this.pin || q.fingerprint !== this.fingerprint) {
      this.#sayOnce("the updater asks for another node or another key — no keys sent");
      return false;
    }
    const nonce = crypto.getRandomValues(new Uint8Array(8));
    const { enc, mac } = sessionKeys(this.#key, this.pin, q.challenge, nonce);
    try {
      return await this.#client.fsxOfferKeys({ id: q.id, challenge: q.challenge, nonce, enc, mac });
    } finally {
      enc.fill(0);
      mac.fill(0);
    }
  }
}
