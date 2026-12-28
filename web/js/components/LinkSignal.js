import { computed, ref, onMounted, onUnmounted } from "../vue.js";
import { linkHistory } from "../store.js";
import {
  linkNow, linkText, linkPaths, linkRange, linkSummary, timeTicks,
} from "../lib/link-signal.js";

/* Seconds the small graph looks back. */
const RECENT = 60;

/* The current level with the last minute beside it. A tap opens LinkChart.
 *
 * `live` is false once nothing is being measured (a pause between attempts, a
 * finished run): the number would be old news, the graph is not. */
export const LinkSpark = {
  name: "LinkSpark",
  props: { live: Boolean, open: Boolean },
  emits: ["toggle"],
  setup(props) {
    const W = 110, H = 22;
    const now = computed(() => (props.live ? linkNow(linkHistory.value) : null));
    const text = computed(() => linkText(now.value));
    const g = computed(() => {
      const all = linkHistory.value;
      const last = all[all.length - 1];
      const to = last ? last.t + last.dt : RECENT;
      const from = to - RECENT;
      const recent = all.filter((s) => s.t + s.dt > from);
      return linkPaths(recent, {
        from, to, w: W, h: H, ...linkRange(recent, { step: 5, least: 15 }),
      });
    });
    const label = computed(() => (text.value ? `Signal ${text.value}. ` : "Signal. ") +
      (props.open ? "Hide the graph" : "Show the graph"));
    return { W, H, now, text, g, label };
  },
  /* aria-live off: the banner is a live region, and a level a second is not
   * something to read out. */
  template: /* html */ `
    <button class="link-spark" type="button" aria-live="off" @click="$emit('toggle')"
            :aria-expanded="open ? 'true' : 'false'" :aria-label="label" :title="label">
      <svg :viewBox="'0 0 ' + W + ' ' + H" :width="W" :height="H" aria-hidden="true">
        <rect v-for="(s, i) in g.gaps" :key="i" class="link-gap" :x="s.x" y="0" :width="s.w" :height="H"/>
        <path class="link-line" :d="g.line"/>
      </svg>
      <span v-if="text" class="link-now" :class="now.kind">{{ text }}</span>
      <span v-else class="link-now">Signal</span>
    </button>
  `,
};

/* The whole run: levels, silences, and the noise during them. */
export const LinkChart = {
  name: "LinkChart",
  setup() {
    const L = 34, T = 6, B = 18, H = 150;
    const box = ref(null);
    /* Drawn at the real width, so that text and lines keep their size. */
    const width = ref(600);
    let watcher = null;
    onMounted(() => {
      const measure = () => { if (box.value?.clientWidth) width.value = box.value.clientWidth; };
      measure();
      if (typeof ResizeObserver === "function") {
        watcher = new ResizeObserver(measure);
        watcher.observe(box.value);
      }
    });
    onUnmounted(() => watcher?.disconnect());

    const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
    const g = computed(() => {
      const all = linkHistory.value;
      const last = all[all.length - 1];
      const from = all.length ? Math.floor(all[0].t) : 0;
      const to = Math.max(from + 30, last ? last.t + last.dt : 0);
      const { lo, hi } = linkRange(all, { noise: true });
      const w = Math.max(60, width.value - L - 6), h = H - T - B;
      const levels = [];
      const step = hi - lo > 60 ? 20 : 10;
      for (let v = hi; v >= lo; v -= step) levels.push({ v, y: ((hi - v) / (hi - lo)) * h });
      const marks = timeTicks(from, to).map((t) => ({ x: ((t - from) / (to - from)) * w, text: mmss(t) }));
      return { ...linkPaths(all, { from, to, w, h, lo, hi }), w, h, levels, marks };
    });
    const sum = computed(() => linkSummary(linkHistory.value));
    const summary = computed(() => {
      const s = sum.value;
      const parts = s.heard
        ? [`weakest ${s.min}`, `average ${s.avg}`, `strongest ${s.max} dBm`]
        : ["no answer so far"];
      if (s.longest) parts.push(`longest silence ${s.longest} s`);
      if (s.resends) parts.push(`${s.resends} resent`);
      return parts.join(" · ").replaceAll("-", "−");
    });
    const heardNoise = computed(() => !!g.value.noise);
    return { L, T, H, box, width, g, summary, heardNoise };
  },
  template: /* html */ `
    <div class="link-chart" ref="box" aria-live="off">
      <svg :viewBox="'0 0 ' + width + ' ' + H" :width="width" :height="H" role="img"
           :aria-label="'Signal over the whole update: ' + summary">
        <g :transform="'translate(' + L + ' ' + T + ')'">
          <template v-for="l in g.levels" :key="l.v">
            <path class="link-grid" :d="'M0 ' + l.y + 'H' + g.w"/>
            <text class="link-tick" x="-6" :y="l.y + 4" text-anchor="end">{{ String(l.v).replace("-", "−") }}</text>
          </template>
          <text v-for="m in g.marks" :key="m.text" class="link-tick" :x="m.x" :y="g.h + 15"
                :text-anchor="m.x > g.w - 14 ? 'end' : m.x < 14 ? 'start' : 'middle'">{{ m.text }}</text>
          <rect v-for="(s, i) in g.gaps" :key="'g' + i" class="link-gap" :x="s.x" y="0" :width="s.w" :height="g.h"/>
          <path class="link-band" :d="g.band"/>
          <path class="link-line" :d="g.line"/>
          <path class="link-noise" :d="g.noise"/>
        </g>
      </svg>
      <div class="link-legend">
        <span><i class="key line"></i>Signal in dBm, weakest to strongest</span>
        <span><i class="key gap"></i>No answer</span>
        <span v-if="heardNoise"><i class="key noise"></i>Noise on the channel</span>
      </div>
      <div class="link-legend link-sum">{{ summary }}</div>
    </div>
  `,
};
