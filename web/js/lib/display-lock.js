/*
 * Keeps the display on while an update needs this page (Screen Wake Lock).
 *
 * A phone that sleeps pauses the page: an upload stops, and a node that asks
 * for new session keys gets none. The browser may refuse, or not know the
 * feature. The page then has to ask the user, so the state is reported:
 * "off" (not needed), "held" or "refused".
 */
export class DisplayLock {
  constructor(onState, { nav = globalThis.navigator, doc = globalThis.document } = {}) {
    this.onState = onState;
    this.nav = nav;
    this.doc = doc;
    this.wanted = false;
    this.lock = null;
    this.asking = false;
    /* The browser drops the lock whenever the page is hidden. */
    doc?.addEventListener?.("visibilitychange", () => this._update());
  }

  want(on) {
    this.wanted = on;
    return this._update();
  }

  async _update() {
    if (!this.wanted) {
      const lock = this.lock;
      this.lock = null;
      this.onState("off");
      await lock?.release().catch(() => {});
      return;
    }
    if (this.lock || this.asking || this.doc?.visibilityState === "hidden") return;
    this.asking = true;
    let lock = null;
    try { lock = await this.nav.wakeLock.request("screen"); } catch { /* reported below */ }
    this.asking = false;
    if (!this.wanted) {
      await lock?.release().catch(() => {});
      return;
    }
    this.lock = lock;
    this.onState(lock ? "held" : "refused");
    lock?.addEventListener("release", () => {
      if (this.lock !== lock) return;
      this.lock = null;
      this.onState("refused");
    });
  }
}
