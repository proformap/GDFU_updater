/*
 * The link's signal during a transfer: the values the updater measures
 * (updater/src/link_meter.h), collected over a run and turned into numbers
 * and SVG paths. No DOM and no store, so link-signal.test.mjs can check it.
 *
 * All of it is one direction, how well the updater hears the target.
 */

/* An hour at the highest rate. Oldest first out. */
export const HISTORY_MAX = 18000;
const AT_WRAP = 65536;

/* Values the page has not seen yet, appended to `history`. The device sends
 * its newest few every time, so most of them are repeats.
 *
 * `at` counts windows since the run began in 16 bits. At one a second that
 * lasts 18 hours, at five not quite four, so the device's clock says which
 * round it is. Returns `history` itself when there is nothing new. */
export function addLink(history, link, elapsedMs) {
  if (!link || !link.rate) return history;
  const now = (elapsedMs / 1000) * link.rate;
  const last = history.length ? history[history.length - 1].t : -1;
  const fresh = [];
  for (const s of link.samples) {
    const at = s.at + Math.round((now - s.at) / AT_WRAP) * AT_WRAP;
    const t = at / link.rate;
    if (t > (fresh.length ? fresh[fresh.length - 1].t : last)) {
      fresh.push({ ...s, t, dt: 1 / link.rate });
    }
  }
  if (!fresh.length) return history;
  return [...history, ...fresh].slice(-HISTORY_MAX);
}

/* No answer, and not only because the target is still erasing. */
const isSilent = (s) => s.answers === 0 && !s.starting;

/* What to say right now: the newest level, or for how long nothing came.
 * One lost frame is not a silence: below a second the last level stands. */
export function linkNow(history) {
  const last = history[history.length - 1];
  if (!last) return null;
  if (last.starting && last.answers === 0) return { kind: "waiting" };
  let i = history.length - 1;
  while (i >= 0 && isSilent(history[i])) i--;
  if (i < history.length - 1) {
    const seconds = last.t + last.dt - history[i + 1].t;
    if (seconds >= 1) return { kind: "silent", seconds: Math.round(seconds) };
  }
  while (i >= 0 && history[i].answers === 0) i--;
  return i < 0 ? null : { kind: "level", dbm: history[i].avg };
}

export function linkText(now) {
  if (!now) return "";
  if (now.kind === "waiting") return "no answer yet";
  if (now.kind === "silent") return `no answer ${now.seconds} s`;
  return `${now.dbm} dBm`.replace("-", "−");
}

/* Stretches without an answer, [{ from, to }] in seconds. Neighbouring values
 * can be a window apart (a frame in flight delays the end of one), a longer
 * hole is a pause between attempts or a lost connection, not a silence. */
export function silences(history) {
  const out = [];
  let prev = null;
  for (const s of history) {
    if (!isSilent(s)) { prev = null; continue; }
    if (prev && s.t - prev.to <= 1.5 * s.dt) prev.to = s.t + s.dt;
    else out.push(prev = { from: s.t, to: s.t + s.dt });
  }
  return out;
}

export function linkSummary(history) {
  let min = 0, max = -Infinity, sum = 0, n = 0, resends = 0;
  for (const s of history) {
    if (!s.starting) resends += s.resends;
    if (!s.answers) continue;
    min = Math.min(min, s.min);
    max = Math.max(max, s.max);
    sum += s.avg * s.answers;
    n += s.answers;
  }
  const longest = Math.max(0, ...silences(history).map((x) => x.to - x.from));
  return { heard: n > 0, min, max, avg: n ? Math.round(sum / n) : 0,
           longest: longest >= 1 ? Math.round(longest) : 0, resends };
}

/* The levels to draw between, in whole tens so that the grid fits. */
export function linkRange(history, { noise = false, step = 10, least = 20 } = {}) {
  let lo = Infinity, hi = -Infinity;
  for (const s of history) {
    if (s.answers) { lo = Math.min(lo, s.min); hi = Math.max(hi, s.max); }
    if (noise && s.noise) { lo = Math.min(lo, s.noise); hi = Math.max(hi, s.noisePeak); }
  }
  if (lo > hi) return { lo: -110, hi: -110 + least };
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  while (hi - lo < least) { lo -= step; if (hi - lo < least) hi += step; }
  return { lo, hi };
}

/* Merge values that would fall on the same pixels, keeping the extremes. */
function thin(run, limit) {
  if (run.length <= limit) return run;
  const size = Math.ceil(run.length / limit);
  const out = [];
  for (let i = 0; i < run.length; i += size) {
    const part = run.slice(i, i + size);
    out.push({
      x: part[0].x,
      lo: Math.min(...part.map((p) => p.lo)),
      hi: Math.max(...part.map((p) => p.hi)),
      y: part.reduce((a, p) => a + p.y, 0) / part.length,
    });
  }
  return out;
}

/* SVG paths for the box 0,0..w,h: `line` through the averages, `band` from
 * weakest to strongest, `noise` on the channel, `gaps` for the silences. */
export function linkPaths(history, { from, to, w, h, lo, hi }) {
  const X = (t) => ((t - from) / (to - from)) * w;
  const Y = (v) => ((hi - Math.min(hi, Math.max(lo, v))) / (hi - lo)) * h;
  const f = (n) => n.toFixed(1);
  const shown = history.filter((s) => s.t + s.dt > from && s.t <= to);

  /* Unbroken stretches of the values `pick` accepts. */
  const runs = (pick) => {
    const out = [];
    let prev = null;
    for (const s of shown) {
      const p = pick(s);
      if (!p) { prev = null; continue; }
      if (!prev || s.t - prev.t > 2.5 * s.dt) out.push([]);
      out[out.length - 1].push(p);
      prev = s;
    }
    return out.map((r) => thin(r, Math.max(2, Math.floor(w))));
  };
  /* A single value still shows, as a short dash. */
  const draw = (r) => "M" + r.map((p) => `${f(p.x)} ${f(Y(p.y))}`).join("L") +
    (r.length === 1 ? "h1.5" : "");

  const mid = (s) => Math.max(0, X(s.t + s.dt / 2));
  const levels = runs((s) => s.answers && { x: mid(s), y: s.avg, lo: s.min, hi: s.max });
  const noise = runs((s) => !s.answers && s.noise && { x: mid(s), y: s.noise, lo: 0, hi: 0 });
  return {
    line: levels.map(draw).join(""),
    band: levels.filter((r) => r.length > 1).map((r) =>
      "M" + r.map((p) => `${f(p.x)} ${f(Y(p.hi))}`).join("L") +
      "L" + [...r].reverse().map((p) => `${f(p.x)} ${f(Y(p.lo))}`).join("L") + "Z").join(""),
    noise: noise.map(draw).join(""),
    gaps: silences(shown).map((g) => {
      const x = Math.max(0, X(g.from));
      return { x, w: Math.max(1, Math.min(w, X(g.to)) - x) };
    }),
  };
}

/* Round time marks, four to seven of them. */
export function timeTicks(from, to) {
  const span = to - from;
  const step = [5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600].find((s) => span / s <= 6) ??
    Math.ceil(span / 21600) * 3600;
  const out = [];
  for (let t = Math.ceil(from / step) * step; t <= to; t += step) out.push(t);
  return out;
}
