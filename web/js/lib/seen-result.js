/* Remembers the last update result this browser has shown. */
const SEEN_KEY = "gdfu.result-seen";
const idOf = (s) => [s.state, s.result, s.elapsedMs, s.sent].join("|");

export function isSeen(status) {
  try { return localStorage.getItem(SEEN_KEY) === idOf(status); } catch { return false; }
}
export function markSeen(status) {
  try { localStorage.setItem(SEEN_KEY, idOf(status)); } catch { /* shown again, no harm */ }
}
