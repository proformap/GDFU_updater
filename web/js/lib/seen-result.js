/*
 * Remembers the last update result this browser has shown.
 *
 * Apart from store.js on purpose: the store handles node keys and uses no
 * browser storage (node-key.test.mjs checks it). This file only ever gets a
 * status record.
 */
const SEEN_KEY = "gdfu.result-seen";
const idOf = (s) => [s.state, s.result, s.elapsedMs, s.sent].join("|");

export function isSeen(status) {
  try { return localStorage.getItem(SEEN_KEY) === idOf(status); } catch { return false; }
}
export function markSeen(status) {
  try { localStorage.setItem(SEEN_KEY, idOf(status)); } catch { /* shown again, no harm */ }
}
