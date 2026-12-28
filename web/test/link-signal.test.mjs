/*
 * The page's side of the link's signal: collecting the values, what to say,
 * and what to draw.   node web/test/link-signal.test.mjs
 */
import {
  addLink, linkNow, linkText, silences, linkSummary, linkRange, linkPaths, timeTicks, HISTORY_MAX,
} from "../js/lib/link-signal.js";

let bad = 0;
const t = (name, ok, extra = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && extra ? `  [${extra}]` : ""}`);
  if (!ok) bad++;
};
const eq = (name, got, want) => t(name, JSON.stringify(got) === JSON.stringify(want), JSON.stringify(got));

const heard = (at, avg = -90, o = {}) => ({ at, min: avg - 2, avg, max: avg + 1, noise: 0, noisePeak: 0,
  answers: 17, resends: 0, starting: false, ...o });
const quiet = (at, o = {}) => ({ at, min: 0, avg: 0, max: 0, noise: -110, noisePeak: -104,
  answers: 0, resends: 2, starting: false, ...o });
const all = (samples, rate = 1) => samples.reduce((h, s) =>
  addLink(h, { rate, samples: [s] }, ((s.at + 1) * 1000) / rate), []);
const span = (from, to, make) => Array.from({ length: to - from }, (_, i) => make(from + i));

/* --- collecting --------------------------------------------------------------- */
{
  let h = addLink([], { rate: 1, samples: [heard(3), heard(4)] }, 5000);
  h = addLink(h, { rate: 1, samples: [heard(3), heard(4), heard(5)] }, 6000);
  eq("repeats are dropped, new values are kept", h.map((s) => s.t), [3, 4, 5]);
  t("nothing new returns the same array", addLink(h, { rate: 1, samples: [heard(5)] }, 6400) === h);
  t("no signal block changes nothing", addLink(h, null, 7000) === h);
  eq("a lost notification is made up for by the next",
    addLink(h, { rate: 1, samples: [heard(6), heard(7), heard(8)] }, 9000).map((s) => s.t), [3, 4, 5, 6, 7, 8]);
}
eq("the time follows the rate", all([heard(10), heard(11)], 5).map((s) => s.t), [2, 2.2]);
{
  const h = addLink([], { rate: 5, samples: [heard(65535), heard(0), heard(1)] }, (65538 / 5) * 1000);
  eq("the 16-bit window number is carried on past its end", h.map((s) => Math.round(s.t * 5)), [65535, 65536, 65537]);
}
eq("the oldest values go first", (() => {
  const h = addLink(Array.from({ length: HISTORY_MAX }, (_, i) => ({ ...heard(i), t: i, dt: 1 })),
    { rate: 1, samples: [heard(HISTORY_MAX)] }, (HISTORY_MAX + 1) * 1000);
  return [h.length, h[0].t];
})(), [HISTORY_MAX, 1]);

/* --- what to say -------------------------------------------------------------- */
const say = (samples, rate) => linkText(linkNow(all(samples, rate)));
eq("nothing measured says nothing", linkText(linkNow([])), "");
eq("a level", say([heard(0, -91)]), "−91 dBm");
eq("a silence, with its length", say([heard(0), ...span(1, 13, quiet)]), "no answer 12 s");
eq("one lost frame at five a second is no silence", say([heard(0, -88), quiet(1), quiet(2)], 5), "−88 dBm");
eq("waiting for START's answer is not called a silence",
  say(span(0, 6, (at) => quiet(at, { starting: true }))), "no answer yet");
eq("silent from the first frame", say(span(0, 4, quiet)), "no answer 4 s");

/* --- silences and the summary --------------------------------------------------- */
{
  const h = all([heard(0), ...span(1, 21, quiet), heard(21), quiet(22), heard(23),
    ...span(60, 65, (at) => quiet(at, { starting: true }))]);
  eq("silences: found, separate, and START's wait is none",
    silences(h).map((g) => [g.from, g.to]), [[1, 21], [22, 23]]);
  const s = linkSummary(h);
  eq("summary", [s.min, s.avg, s.max, s.longest, s.resends], [-92, -90, -89, 20, 42]);
}
eq("a pause between attempts does not join two silences",
  silences(all([quiet(5), quiet(6), quiet(30), quiet(31)])).map((g) => g.to - g.from), [2, 2]);
eq("a summary without any answer", linkSummary(all([quiet(0)])).heard, false);
{
  const s = linkSummary(all([heard(0, -90, { answers: 1 }), heard(1, -80, { answers: 9 })]));
  eq("the average counts answers, not windows", s.avg, -81);
}

/* --- drawing -------------------------------------------------------------------- */
eq("range in whole tens around the levels", linkRange(all([heard(0, -91), heard(1, -84)])), { lo: -100, hi: -80 });
eq("...with the noise when asked", linkRange(all([heard(0, -91), quiet(1)]), { noise: true }), { lo: -110, hi: -90 });
t("...and never empty", (() => { const r = linkRange([]); return r.hi - r.lo >= 20; })());
for (const v of [-127, -90, -60, -1]) {
  const r = linkRange(all([heard(0, v, { min: v, max: v })]), { step: 5, least: 15 });
  t(`a steady ${v} dBm gets room above or below`, r.lo <= v && r.hi >= v && r.hi - r.lo >= 15, JSON.stringify(r));
}
{
  const h = all([...span(0, 10, (at) => heard(at)), ...span(10, 20, quiet), ...span(20, 30, (at) => heard(at))]);
  const p = linkPaths(h, { from: 0, to: 30, w: 300, h: 100, lo: -110, hi: -80 });
  eq("the line breaks at a silence", p.line.split("M").length - 1, 2);
  eq("the silence is where the line is not", p.gaps, [{ x: 100, w: 100 }]);
  t("the noise is drawn there", p.noise.startsWith("M105.0 "), p.noise.slice(0, 20));
  t("the band closes", (p.band.match(/Z/g) || []).length === 2);
  t("no broken numbers", !/NaN|Infinity|undefined/.test(JSON.stringify(p)));
}
{
  const h = all([...span(0, 5, (at) => heard(at)), ...span(40, 45, (at) => heard(at))]);
  const p = linkPaths(h, { from: 0, to: 45, w: 300, h: 100, lo: -110, hi: -80 });
  t("a hole without values breaks the line and is no silence",
    p.line.split("M").length === 3 && p.gaps.length === 0);
}
{
  const h = Array.from({ length: HISTORY_MAX }, (_, i) =>
    ({ ...heard(i, i === 9001 ? -119 : -90), t: i / 5, dt: 0.2 }));
  const p = linkPaths(h, { from: 0, to: 3600, w: 300, h: 100, lo: -130, hi: -80 });
  t("an hour of values is thinned to the pixels there are", p.line.split("L").length <= 301);
  t("...and a single weak one stays visible in the band", p.band.includes(((130 - 121 + 0) ? ((-80 + 121) / 50) * 100 : 0).toFixed(1)));
}
t("one value alone is visible", /h1\.5$/.test(linkPaths(all([heard(0)]), { from: 0, to: 30, w: 300, h: 50, lo: -110, hi: -80 }).line));
for (const to of [30, 85, 137, 343, 3600, 30000]) {
  const n = timeTicks(0, to).length;
  t(`time marks over ${to} s: a handful`, n >= 3 && n <= 7, String(n));
}

console.log(bad === 0 ? "\nall link-signal tests passed" : `\n${bad} FAILED`);
process.exit(bad === 0 ? 0 : 1);
