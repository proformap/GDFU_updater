/*
 * The scanner: signal bands, the SCAN wire format, and the rule that only one
 * radio surveys at a time.
 *
 *   node web/test/scanner.test.mjs
 *
 * Pairs that have to agree and are checked nowhere else:
 *
 *   1. The RSSI thresholds and the sentence that explains them. The bands are
 *      the operator-facing point of the screen, and a legend that has drifted
 *      from the meter is worse than no legend — it teaches the wrong number
 *      with full confidence.
 *   2. The keys fsx_scan() encodes and the keys ScannerDialog reads. A client
 *      reading a field the firmware never sends renders `undefined` forever,
 *      silently, on a screen whose whole job is to report facts.
 *   3. `enum survey_kind` / `SURVEY_F_*` and the client's copies. These cross
 *      the wire as bare integers, so a renumber is invisible until a WiFi tab
 *      starts scanning Bluetooth.
 *   4. The page size the firmware caps a response at and the one the client
 *      asks for. Asking for more is harmless; asking while *believing* the
 *      answer is complete is how a device goes missing from a list that looks
 *      finished.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve, join } from "node:path";
import { RSSI_BANDS, rssiBand, SURVEY_KIND, SURVEY_FLAG, SmpClient, targetAuth }
  from "../js/lib/smp-client.js";
import { encode } from "../js/lib/cbor.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");

let bad = 0;
const t = (name, ok, extra = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${extra ? `  [${extra}]` : ""}`);
  if (!ok) bad++;
};

const dialog  = read("web/js/components/ScannerDialog.js");
const store   = read("web/js/store.js");
const client  = read("web/js/lib/smp-client.js");
const icons   = read("web/js/components/Icon.js");
const toolbar = read("web/js/components/FileToolbar.js");
const listing = read("web/js/components/FileListing.js");
const fsxC    = read("updater/src/fsx_mgmt.c");
const fsxH    = read("updater/src/fsx_mgmt.h");
const survH   = read("updater/src/survey.h");
const survC   = read("updater/src/survey.c");
const gdfuC   = read("updater/src/gdfu.c");
const gdfuH   = read("updater/src/gdfu.h");
const tpGdfu  = read("updater/src/transport_gdfu.c");
const runnerC = read("updater/src/dfu_runner.c");

/* --- 1. the bands ------------------------------------------------------- */

t("three bands, weakest last",
  RSSI_BANDS.length === 3 && RSSI_BANDS[2].min === -Infinity,
  RSSI_BANDS.map((b) => `${b.id}>=${b.min}`).join(" "));

/* The numbers themselves, pinned. Chosen for a transfer that cannot resume,
 * not copied from a phone's bars, so a later "-80 is fine really" has to be a
 * deliberate edit here rather than a quiet slide. */
t("excellent starts at -70 dBm", RSSI_BANDS[0].min === -70, `${RSSI_BANDS[0].min}`);
t("good starts at -75 dBm",      RSSI_BANDS[1].min === -75, `${RSSI_BANDS[1].min}`);
t("bands are ordered strongest first",
  RSSI_BANDS.every((b, i) => i === 0 || b.min < RSSI_BANDS[i - 1].min));

for (const [dbm, want] of [
  [-30, "excellent"], [-70, "excellent"], [-70.5, "good"],
  [-71, "good"], [-75, "good"], [-75.1, "poor"], [-90, "poor"],
]) {
  t(`${dbm} dBm is ${want}`, rssiBand(dbm).id === want, rssiBand(dbm).id);
}

/* The trap this hit during development: Number(null) and Number("") are both
 * 0, which is finite and stronger than every threshold — so a device nobody
 * had heard from rendered as an excellent signal. */
for (const v of [null, undefined, "", NaN, "-50", {}]) {
  t(`${JSON.stringify(v) ?? String(v)} is not treated as a signal`,
    rssiBand(v).id === "poor", rssiBand(v).id);
}

/* Each band has its own glyph, not only its own colour. Colour alone excludes
 * anyone who cannot separate red from green, on the one screen whose entire
 * output is a judgement about quality, so bar count carries it independently. */
t("every band has a distinct icon",
  new Set(RSSI_BANDS.map((b) => b.icon)).size === RSSI_BANDS.length,
  RSSI_BANDS.map((b) => b.icon).join(","));
for (const b of RSSI_BANDS) {
  t(`Icon.js defines ${b.icon}`, new RegExp(`\\n  ${b.icon}:`).test(icons), b.icon);
}
t("more signal means more bars",
  RSSI_BANDS[0].icon === "signal_cellular_alt" &&
  RSSI_BANDS[1].icon === "signal_cellular_alt_2_bar" &&
  RSSI_BANDS[2].icon === "signal_cellular_alt_1_bar");

/* --- the legend quotes the same numbers -------------------------------- */

const legend = dialog.slice(dialog.indexOf("scan-legend"));
for (const b of RSSI_BANDS.filter((x) => Number.isFinite(x.min))) {
  /* The UI writes a real minus sign; the source of truth writes ASCII. */
  t(`the legend names ${b.min}`,
    legend.includes(String(Math.abs(b.min))), `looking for ${Math.abs(b.min)}`);
}
t("the legend names every band",
  RSSI_BANDS.every((b) => new RegExp(b.label, "i").test(legend)));

/* --- 2. the wire format ------------------------------------------------- */

const handler = fsxC.slice(fsxC.indexOf("static int fsx_scan("));
const emitted = new Set(
  [...handler.matchAll(/zcbor_tstr_put_lit\(zse,\s*"([a-z_]+)"\)/g)].map((m) => m[1]));

for (const k of ["kind", "kinds", "scanning", "total", "entries", "truncated",
                 "id", "name", "rssi", "best", "n", "ch", "fl", "chal", "fp"]) {
  t(`fsx_scan emits "${k}"`, emitted.has(k), [...emitted].join(","));
}
t("fsx_scan no longer emits the pre-WiFi key names",
  !emitted.has("addr") && !emitted.has("dfu"));

for (const k of ["id", "name", "rssi", "best", "n", "fl"]) {
  t(`ScannerDialog reads "${k}"`, new RegExp(`\\b(e|r)\\.${k}\\b`).test(dialog), k);
}
t("the store reads scanning/entries/kinds",
  /\.scanning\b/.test(store) && /\.entries\b/.test(store) && /\.kinds\b/.test(store));

/* The id is the firmware's own rendering and goes back untouched: the GDFU
 * transport parses the same pin format the survey wrote. */
t("survey ids are the GDFU transport's pin format",
  /gdfu_pin_format/.test(survC) && /gdfu_pin_parse/.test(tpGdfu));
t("the client sends the id back verbatim",
  (store.match(/fsxTriggerDfu\(p\.path, p\.addr, (true|false), detailed\)/g) ?? []).length === 2 &&
  !/\b(addr|id)\s*\.\s*(replace|toUpperCase|toLowerCase|split)/.test(dialog + store));

/* --- 3. the one radio ---------------------------------------------------- */

/* Read out of the header rather than written down: the numbers are the
 * parent project's wire format. */
{
  const m = /SURVEY_GDFU\s*=\s*(\d+)/.exec(survH);
  t("survey.h's SURVEY_GDFU matches the client's",
    m && Number(m[1]) === SURVEY_KIND.GDFU, m?.[1]);
}
t("the flag bits agree",
  /SURVEY_F_DFU\s+BIT\(0\)/.test(survH) && SURVEY_FLAG.DFU === 1 &&
  /SURVEY_F_SECURE\s+BIT\(1\)/.test(survH) && SURVEY_FLAG.SECURE === 2 &&
  /SURVEY_F_MATCH\s+BIT\(2\)/.test(survH) && SURVEY_FLAG.MATCH === 4 &&
  /SURVEY_F_AUTH\s+BIT\(3\)/.test(survH) && SURVEY_FLAG.AUTH === 8);

/* "Would auto-flash have gone for this?" is answered on the device, where
 * the mapping grammar lives. A client copy would be a drift pair. */
t("the match flag is computed on the device",
  /SURVEY_F_MATCH/.test(survC) && /firmware_map_name_matches/.test(survC));
t("the client never re-implements the name grammar",
  !/split\(\s*["'`]\|["'`]\s*\)/.test(dialog + store));
t("whether there is a radio comes from what the device reports",
  /scanKinds/.test(dialog) && /survey_kinds_available/.test(survC));

/* --- not during a DFU --------------------------------------------------- */

t("survey_start refuses while a run is in flight",
  /dfu_runner_busy\(\)[\s\S]{0,120}-EBUSY/.test(survC));
t("and the runner stops a survey that beat it to the radio",
  /survey_stop\(\)/.test(runnerC));
/* --- pacing and the manual controls ------------------------------------ */

/* Polling IS the keep-alive (survey.h), so the period must stay under the
 * firmware's idle timeout or the scan stops between refreshes. */
const pollMs = Number(/const SCAN_POLL_MS = (\d+)/.exec(store)?.[1]);
/* In gdfu.h since POWER_OFF reads the same window (fsx_mgmt.c). */
const bleIdle = Number(/#define GDFU_SURVEY_IDLE_MS\s+(\d+)/.exec(gdfuH)?.[1]);
t("the poll is paced for clicking, not just watching",
  pollMs >= 2000 && pollMs <= 3000, `${pollMs} ms`);
t("and stays under the firmware's idle timeout",
  pollMs < bleIdle, `poll=${pollMs} idle=${bleIdle}`);

t("auto-refresh can be turned off", /setScanAuto/.test(store) && /scanAuto/.test(dialog));
/* One press must produce results. The first poll only arms the survey, so
 * without a second the operator sees an empty table and presses again. */
t("a manual refresh polls twice",
  /export function refreshScan[\s\S]{0,900}pollScan\(\{ reset: true \}\)[\s\S]{0,200}setTimeout/.test(store));
t("the reset reaches the wire format",
  /"reset"/.test(fsxC) && /reset/.test(survH) &&
  /survey_start\(enum survey_kind kind, bool reset\)/.test(survC));
t("a page request never carries reset",
  /fsxScan\(true, kind, entries\.length, 12, false\)/.test(client));
t("matching rows sort above merely close ones",
  /b\.match - a\.match/.test(dialog));
t("matching rows are highlighted",
  /hit: r\.match/.test(dialog) && /\.scan-row\.hit/.test(read("web/css/config.css")));

/* --- no <td> may be turned into a flex or grid box -----------------------
 *
 * A table cell given `display: flex` stops being a table-cell. It no longer
 * stretches to the row's height and no longer takes the column's width, so it
 * draws its own bottom border higher than the rest of the row's and stopping
 * short of the next column — a hairline misalignment that reads as a
 * rendering glitch and that no functional test can see. It shipped on the
 * signal column, where the flex was on the <td> itself.
 *
 * The fix is always the same: put the flex on a wrapper *inside* the cell. So
 * the rule worth enforcing is structural — collect the classes this component
 * puts on a <td>, and require none of them to be given an inner display type.
 */
{
  const css = read("web/css/config.css");
  const cellClasses = new Set();
  for (const m of dialog.matchAll(/<td\b[^>]*\bclass="([^"{}]+)"/g)) {
    for (const c of m[1].split(/\s+/)) if (c) cellClasses.add(c);
  }
  t("the scanner table has classed cells to check", cellClasses.size > 0,
    [...cellClasses].join(","));

  const offenders = [...cellClasses].filter((c) => {
    /* The rule block for `.c`, ignoring rules where it is only an ancestor. */
    const re = new RegExp(`(^|[,}])\\s*[^{}]*\\.${c}\\s*\\{([^}]*)\\}`, "g");
    for (const m of css.matchAll(re)) {
      if (/display:\s*(flex|grid|inline-flex|inline-grid)/.test(m[2])) return true;
    }
    return false;
  });
  t("no class used on a <td> is given display:flex/grid",
    offenders.length === 0,
    `${offenders.join(",")} — put the flex on a wrapper inside the cell`);
}

t("the toolbar button is disabled during a run",
  /disabled="!connected \|\| dfuActive"/.test(toolbar));
t("the disabled button says why", /scanTitle/.test(toolbar));
t("an open panel closes when a run starts",
  /watch\(dfuActive[\s\S]{0,500}closeScanner\(\)/.test(store));
t("the scan button uses the radar icon", /name="radar"/.test(toolbar));
t("Icon.js defines radar", /\n  radar:/.test(icons));

/* --- the icon stacks are pure CSS -------------------------------------
 *
 * The obvious way to animate an icon is a timer that swaps its name. That
 * re-renders forever, for decoration, on a page that is often mid-DFU — and
 * keeps running whether or not anyone is looking. Every frame is rendered
 * instead and only opacity moves, which also means it stops dead under
 * prefers-reduced-motion rather than merely looking calmer.
 */
{
  const cyc = read("web/js/components/IconCycle.js");
  const css = read("web/css/base.css");
  t("IconCycle runs no timer",
    !/setInterval|setTimeout|requestAnimationFrame/.test(cyc));
  t("it renders every frame and animates opacity",
    /v-for/.test(cyc) && /opacity/.test(css));
  t("it rests on the complete glyph, not a partial one",
    /\.icon:last-child \{ opacity: 1/.test(css));
  t("reduced motion stops it", /prefers-reduced-motion[\s\S]{0,200}icon-cycle/.test(css));
  /* A keyframe percentage cannot come from a custom property, so each frame
     count needs its own set. Only two exist; anything else must render
     static rather than wrong. */
  for (const n of [2, 3]) {
    t(`a ${n}-frame cycle has keyframes`, new RegExp(`cycle-${n}[\\s\\S]{0,200}cyc${n}`).test(css));
  }
  const header = read("web/js/components/AppHeader.js");
  /* One toggle, not a Connect/Disconnect pair. Both words and both glyphs
     still have to be there — the glyph is what stops the swap reading as the
     same button with different text — but they now hang off `connected`. */
  /* Counted by what the handlers *do*, not by how many buttons the header
     has — it grew an Install button and the old count-everything form broke
     without anything being wrong. */
  const clicks = [...header.matchAll(/@click="([^"]+)"/g)].map((m) => m[1]);
  t("the connection control is a single toggle",
    clicks.filter((c) => /toggle|connect/i.test(c)).length === 1, clicks.join(", "));
  t("it swaps both its word and its glyph on `connected`",
    /connected \? 'bluetooth_disabled' : 'bluetooth'/.test(header) &&
    /connected \? "Disconnect" : "Connect"/.test(header));
  /* The gap between the picker closing and the device answering is a second
     or two in which a toggle still says "Connect" and still takes a press. */
  t("and reports the connect in flight",
    /connecting \? "Connecting…"/.test(header) &&
    /:disabled="connecting/.test(header));
  t("the connection indicator is a glyph, not a dot",
    /bluetooth_connected/.test(header) && !/class="dot"/.test(header));
  const layout = read("web/css/layout.css");
  t("and it still pulses when connected",
    /header\.connected \.dot-icon[\s\S]{0,120}animation: pulse/.test(layout));
  /* The header wraps on a phone and puts .theme-ctl at the *left*, where
     right-aligning the menu to it hangs most of it off the screen. Observed:
     labels cut in half, swatches gone. Neither grep nor jsdom sees this — the
     menu renders perfectly, at a negative x — so the rule itself is the only
     thing there is to hold on to. */
  t("the palette menu opens leftward on a narrow screen",
    /@media \(max-width: 640px\)[\s\S]{0,1600}\.theme-menu \{[^}]*left: 0[^}]*right: auto/.test(layout));
  t("and can never be wider than the screen",
    /\.theme-menu \{[\s\S]{0,200}max-width: calc\(100vw/.test(layout));

  /* table-layout: fixed takes its column widths from the *header* row, so an
     `em` there resolves against the th's 11px and not the 13px of the cells
     below. Written as 9em the actions column came out 99px instead of 117,
     and the 89px Flash button overflowed its cell — which is what put it hard
     against the edge of the screen. Measured in a real engine; the units are
     the part a reader would "tidy" back. */
  const cfg = read("web/css/config.css");
  const fixedCols = [...cfg.matchAll(/\.scan-table th:(?:nth-child\(2\)|last-child)[^{]*\{([^}]*)\}/g)]
    .map((m) => m[1]).filter((d) => /width:/.test(d));
  /* A matched row draws its accent edge as an inset shadow on the name cell,
     so that cell's left padding is what keeps the stripe off the first letter
     of the device name. They were set in different places and read as
     unrelated: zeroing the padding to line the column up with the lede put
     the stripe through the "X" of XIAO_NRF52_OTA — the one row in the table
     anybody is looking for. */
  {
    const stripe = Number(/\.scan-row\.hit td:first-child \{[^}]*inset (\d+)px/
      .exec(cfg)?.[1]);
    const pad = Number(/\.scan-table th:first-child, \.scan-table td\.scan-name \{ padding-left: (\d+)px/
      .exec(cfg)?.[1]);
    t("the name cell's padding clears the matched-row stripe",
      Number.isFinite(stripe) && Number.isFinite(pad) && pad >= stripe + 4,
      `stripe ${stripe}px, padding ${pad}px`);
  }

  /* A row that spans every column, next to a column hidden with display:none,
     is a trap: removing a header cell removes the column, and the colspan
     then invents one back — auto-width, placed last, taking an equal share of
     the leftover. Every ordinary row stopped 87px short of the picker under
     it. So the count has to match and the hiding has to collapse rather than
     remove. */
  {
    const heads = (dialog.match(/<th>/g) || []).length;
    const spans = [...dialog.matchAll(/colspan="(\d+)"/g)].map((m) => Number(m[1]));
    t("every colspan covers exactly the columns that exist",
      heads > 0 && spans.length > 0 && spans.every((n) => n === heads),
      `${heads} columns, colspans ${spans.join(",")}`);
    t("...and no scanner column is removed with display:none",
      !/\.scan-table[^{]*\{[^}]*display:\s*none/.test(cfg),
      /(\.scan-table[^{]*)\{[^}]*display:\s*none/.exec(cfg)?.[1] ?? "");
  }

  t("the scanner's fixed columns are sized in px, not em",
    fixedCols.length === 2 && fixedCols.every((d) => /width:\s*\d+px/.test(d)),
    fixedCols.map((d) => d.trim()).join(" | "));
  /* Same class of check, same reason: the wrapped header lays out fine at any
     position, so only the rules say which position was intended. */
  t("the wrapped header breaks at one known place",
    /@media \(max-width: 640px\)[\s\S]{0,900}header \.grow \{ flex-basis: 100%/.test(layout));
  t("and keeps the action at the far end of its row",
    /@media \(max-width: 640px\)[\s\S]{0,1400}header \.conn \{ margin-left: auto/.test(layout));

  /* --- the listing's rules must not reach the scanner's table -----------
   *
   * layout.css styles the file listing, and it did so with bare `table`,
   * `thead th` and `tbody tr` selectors — correct right up until a second
   * table existed. The scanner's inherited the lot. The worst of it was
   * `tbody tr { display: grid; grid-template-columns: 1fr }` in the narrow
   * block, which turns every cell into its own full-width row: on a phone the
   * scanner rendered as a stack of one-cell rows, with a header reading only
   * "SIGNAL" (layout.css hides th:nth-child(2), config.css hides the third),
   * borders on cells that should not have had them, and most of the width
   * unused. Nothing in config.css was wrong, which is what made it hard to
   * place.
   *
   * jsdom cannot see this — it has no layout engine, and the markup is valid
   * either way — so the selectors are the only thing there is to hold. */
  {
    /* Selectors only: everything before a { that is not inside a block. */
    const decls = layout.replace(/\/\*[\s\S]*?\*\//g, "")
                        .replace(/\{[^{}]*\}/g, "{}");
    const sels = [...decls.matchAll(/(^|[};])\s*([^{};@]+?)\s*\{/gm)]
      .flatMap((m) => m[2].split(",").map((x) => x.trim()))
      .filter(Boolean);
    /* Deliberately generic: a glyph beside a word centres the same way in
       any table, and the scanner's Flash button wants it too. */
    const SHARED = ["td.actions button:has(.icon)", ".flash-step button:has(.icon)"];
    const leaks = sels.filter((sel) =>
      !SHARED.includes(sel) && /^(table|thead|tbody|td|tr)\b/.test(sel));
    t("no listing rule is written against a bare table selector",
      leaks.length === 0, leaks.join(" | "));
    t("the listing table is the thing they are scoped to",
      /class="file-table"/.test(read("web/js/components/FileListing.js")));
    /* A display:grid row is no longer a table-row, so it is sized against the
       columns the *header* cells define — their horizontal padding comes off
       every body row and pushes that row's own content inward. It cost the
       listing 28px of width on a phone: the actions ended 40px from the edge
       of the screen against a 22px inset on the left. Whoever restores that
       padding for symmetry with the desktop rule will not see why the buttons
       drifted, so it is written down here as well as in the comment. */
    t("the narrow listing header carries no horizontal padding",
      /@media \(max-width: 640px\)[\s\S]{0,2600}\.file-table thead th \{ padding-left: 0; padding-right: 0/.test(layout));
  }

  /* The user's order: what you are looking *for* first, the judgement about
     it second. */
  {
    const heads = [...dialog.matchAll(/<th>([\s\S]*?)<\/th>/g)].map((m) => m[1].trim());
    t("the board is the first column", /Board/.test(heads[0] ?? ""), heads[0]);
    t("the signal meter is the second", heads[1] === "Signal", heads[1]);
    const cells = [...dialog.matchAll(/<td class="(scan-name|scan-sig-cell|scan-id|actions)"/g)]
      .map((m) => m[1]);
    t("and the cells are in the same order as the headers",
      cells.join(",") === "scan-name,scan-sig-cell,scan-id,actions", cells.join(","));
  }
}

/* --- every dialog closes the same three ways ---------------------------
 *
 * The scanner shipped with a footer Close and nothing else: no ✕ where the
 * other dialogs put one, and no Escape — which turned out to be true of all of
 * them. Checked across the whole set rather than on the one that was reported,
 * because fixing a consistency complaint on a single component is how the next
 * inconsistency gets made.
 */
{
  const DIALOGS = ["ConfigDialog", "FlashDialog", "LogViewer", "ScannerDialog"];
  for (const name of DIALOGS) {
    const src = read(`web/js/components/${name}.js`);
    t(`${name} has a ✕ in its header`,
      /cfg-head[\s\S]{0,600}✕/.test(src));
    t(`${name} closes on Escape`, /onEscape\(/.test(src));
    /* Through the component's own close, never by emitting past it: that is
     * where "discard unsaved changes?" and "not while a flash is running"
     * live, and a helper that bypassed them would be worse than no Escape. */
    /* `[^)]*` does not work here: the first argument is an arrow function and
     * contains its own parenthesis, so it never reaches the second. */
    t(`${name} routes Escape through its own close`,
      /onEscape\([^;]*?,\s*(?:\(\)\s*=>\s*)?(close\(\)|closeScanner|emit\()/.test(src),
      name);
  }
  const helper = read("web/js/lib/dialog.js");
  t("the Escape helper checks the dialog is open", /isOpen\(\)/.test(helper));
  t("and removes its listener again", /removeEventListener/.test(helper));
}

/* --- the file listing's icon actions ------------------------------------ */

for (const [icon, verb] of [["trash", "remove"], ["drive_file_rename", "rename"]]) {
  t(`Icon.js defines ${icon}`, new RegExp(`\\n  ${icon}:`).test(icons));
  t(`the listing uses ${icon} for ${verb}`,
    new RegExp(`name="${icon}"`).test(listing));
}
t("both are icon-only", (listing.match(/class="icon-only/g) ?? []).length >= 2);
/* An icon with no text needs a name for anything that is not a pair of eyes. */
t("icon-only actions carry an accessible name",
  (listing.match(/:aria-label="'(Rename|Delete) '/g) ?? []).length === 2);

/* --- 4. paging ---------------------------------------------------------- */

const cap = Number(/#define\s+FSX_SCAN_MAX_ENTRIES\s+(\d+)/.exec(fsxC)?.[1]);
/* Matched loosely on purpose: pinning the whole parameter list meant adding
 * `reset` silently turned this check into `NaN === 12`, which fails noisily —
 * but the same shape of edit could just as easily have made it vacuous. */
const asked = Number(/fsxScan\([^)]*\bcount = (\d+)/.exec(client)?.[1]);
t("firmware declares a per-response cap", Number.isFinite(cap), `${cap}`);
t("the client asks for exactly the cap", asked === cap, `client=${asked} firmware=${cap}`);
t("the client follows `truncated` rather than assuming one page",
  /fsxScanAll/.test(client) && /truncated/.test(client));

/* The firmware ends a page before the first row that would not fit, by these
 * three numbers. One too small and a full page fails as a whole. Measured
 * here on the largest row there can be; the firmware's encoder writes
 * containers with an open end, one byte more than ours. */
{
  const num = (n) => Number(new RegExp(`#define\\s+${n}\\s+(\\d+)`).exec(fsxC)?.[1]);
  const plain = { id: "", name: "", rssi: -128, best: -128, n: 65535, ch: 255, fl: 255 };
  const auth = { chal: new Uint8Array(16), fp: new Uint8Array(4) };
  const size = (o) => encode(o).length + 1;
  /* A text of 24..255 bytes has one more length byte than an empty one. */
  t("FSX_SCAN_ROW_BYTES covers the largest row", num("FSX_SCAN_ROW_BYTES") >= size(plain) + 2,
    `${num("FSX_SCAN_ROW_BYTES")} for ${size(plain) + 2}`);
  t("FSX_SCAN_AUTH_BYTES covers challenge and fingerprint",
    num("FSX_SCAN_AUTH_BYTES") >= size({ ...plain, ...auth }) - size(plain),
    `${num("FSX_SCAN_AUTH_BYTES")}`);
  t("FSX_SCAN_TAIL_BYTES covers the end of the answer",
    num("FSX_SCAN_TAIL_BYTES") >= size({ truncated: false }), `${num("FSX_SCAN_TAIL_BYTES")}`);
  t("`truncated` counts the rows sent, not the rows read",
    /zcbor_bool_put\(zse, \(off \+ sent\) < total\)/.test(handler));
}

/* So a page can be shorter than `count`. Driven through the real client. */
{
  const table = Array.from({ length: 16 }, (_, i) => ({ id: `gdfu:${i}` }));
  const c = Object.create(SmpClient.prototype);
  const offs = [];
  c.request = async (_op, _grp, _id, { off }) => {
    offs.push(off);
    const page = table.slice(off, off + 7);
    return { total: 16, entries: page, truncated: off + page.length < 16 };
  };
  const r = await c.fsxScanAll(true, SURVEY_KIND.GDFU);
  t("the client collects short pages without a gap or a repeat",
    r.entries.map((e) => e.id).join() === table.map((e) => e.id).join() &&
    offs.join() === "0,7,14", offs.join());
}

/* --- a target's node key -------------------------------------------------- */
{
  const chal = Uint8Array.from({ length: 16 }, (_, i) => 0x10 + i);
  const fp = Uint8Array.of(0x10, 0x6f, 0x7a, 0x0f);
  const a = targetAuth({ fl: 1 | 8, chal, fp });
  t("a target with a key gives its challenge and fingerprint",
    a?.fingerprint === "106F7A0F" && a.challenge.join() === chal.join(), JSON.stringify(a));
  chal[0] = 0;
  t("...as a copy, not a view into the receive buffer", a.challenge[0] === 0x10);
  t("one without a key gives null, also with stray fields",
    targetAuth({ fl: 1 }) === null && targetAuth({ fl: 1, chal, fp }) === null &&
    targetAuth(undefined) === null);
  t("a key without a usable challenge says so",
    [{}, { chal }, { chal: chal.subarray(1), fp }, { chal, fp: "106F7A0F" }].every((x) => {
      const r = targetAuth({ fl: 9, ...x });
      return r && r.challenge === null && r.fingerprint === null;
    }));
  t("every beacon replaces the challenge, so the scan shows the latest",
    /b->auth\s*=\s*\*auth;/.test(gdfuC) && /r->auth\s*=\s*tmp\[i\]\.auth;/.test(survC));
}

/* --- the survey cannot outlive the client ------------------------------- */

/* Both halves matter and they fail differently: without the firmware timeout
 * a closed tab leaves the radio scanning until reboot; without the client's
 * stop the panel closes and the scan runs on for the timeout. */
t("the GDFU survey stops when nobody polls",
  /SURVEY_IDLE_MS/.test(gdfuC));
t("closing the panel stops the poll timer",
  /clearInterval/.test(store) && /closeScanner/.test(store));
/* The handler body, not a character window around the word "disconnected".
 * The window was 700 and broke the first time an unrelated line was added to
 * the same handler — a proximity heuristic measures how *near* the call is,
 * where the claim is only that it is *in* there. */
const disconnectHandler = (() => {
  const i = store.indexOf('smp.addEventListener("disconnected"');
  if (i < 0) return "";
  const j = store.indexOf("\n});", i);
  return j < 0 ? store.slice(i) : store.slice(i, j);
})();
t("the disconnect handler was found", disconnectHandler.length > 0);
t("disconnecting stops it too", /closeScanner\(\)/.test(disconnectHandler));
t("a DFU and a survey cannot share the radio", /EBUSY/.test(survC));

/* --- manual mode -------------------------------------------------------- */

t("TRIGGER_DFU accepts an optional addr", /"addr"/.test(fsxC));
t("the contract documents it", /addr:tstr\?/.test(fsxH));
t("a pinned run bypasses the signal filter",
  /pinned/.test(tpGdfu) && /min_rssi/.test(tpGdfu));
t("the flash button is never hidden",
  /<button[^>]*flashBlocked/.test(dialog) && !/<button[^>]*v-if[^>]*flashBlocked/.test(dialog));
t("it is disabled with a reason instead",
  /:disabled="!!flashBlocked\(r\)"/.test(dialog) &&
  /:title="flashBlocked\(r\)"/.test(dialog));
for (const [what, re] of [
  ["a run already in progress", /dfuActive\.value\) return "/],
  ["a radio the device does not have", /supported\.value\)/],
]) {
  t(`flashBlocked explains ${what}`, re.test(dialog));
}
t("the picker offers .zip packages only",
  /transportForName\(e\.name\) === TRANSPORT\.GDFU/.test(dialog));

/* --- the template actually renders -------------------------------------
 *
 * Everything above is grep, which proves both sides use the same words and
 * nothing about whether the screen works. A Vue template is compiled at
 * runtime, so a mistyped directive is not a syntax error here — it is a blank
 * panel and a console warning no source check can see.
 *
 * Rendered with fixture rows and a stubbed setup, because the real one needs
 * the store and a live connection. That still exercises the part most likely
 * to break: every binding name in the markup must exist on what setup()
 * returns, which is exactly the pair that drifts when a field is renamed. */
let JSDOM;
try {
  ({ JSDOM } = await import("jsdom"));
} catch {
  console.log("  skip  jsdom not installed (npm install --no-save jsdom)");
  console.log(bad ? `\n${bad} FAILURES` : "\nall scanner tests passed");
  process.exit(bad ? 1 : 0);
}

async function renderWith(over) {
  const dom = new JSDOM("<!doctype html><div id=app></div>", { pretendToBeVisual: true });
  /* defineProperty rather than assignment: modern node ships a real
   * globalThis.navigator with only a getter, so a plain assign throws. */
  for (const k of ["window", "document", "navigator", "HTMLElement", "SVGElement",
                   "Node", "Element", "MouseEvent", "requestAnimationFrame"]) {
    Object.defineProperty(globalThis, k, {
      configurable: true, writable: true, value: dom.window[k],
    });
  }
  const warnings = [];
  const realWarn = console.warn, realErr = console.error;
  console.warn = (...a) => warnings.push(a.join(" "));
  console.error = (...a) => warnings.push(a.join(" "));

  const Vue = await import("../js/vue.js");
  const Comp = (await import("../js/components/ScannerDialog.js")).default;

  const base = {
    scannerOpen: true, scanning: true, scanError: "", dfuActive: false,
    picking: "", scanRefreshing: false,
    closeScanner() {}, togglePick() {}, pick() {},
    setScanAuto() {}, refreshScan() {}, scanAuto: true,
    fmtSize: (n) => `${n} B`, RSSI_BANDS, hasGdfu: true,
    candidates: [{ name: "fw.zip", full: "/lfs1/fw.zip", size: 100, info: null }],
    rows: [],
    flashBlocked: () => "", supported: true,
  };
  const app = Vue.createApp({ ...Comp, setup: () => ({ ...base, ...over }) });
  let err = null;
  try { app.mount(dom.window.document.getElementById("app")); }
  catch (e) { err = e; }
  console.warn = realWarn; console.error = realErr;
  return { html: dom.window.document.getElementById("app").innerHTML, warnings, err };
}

const gdfuRows = [
  { id: "gdfu:1A2B3C4D", name: "GDFU rak4631 1A2B3C4D", label: "GDFU rak4631 1A2B3C4D",
    rssi: -62, best: -60, n: 12, ch: 3, fl: 5, match: true,
    band: "excellent", bandLabel: "Excellent", bandIcon: "signal_cellular_alt" },
  { id: "gdfu:00C0FFEE", name: "GDFU xiao_nrf52840 00C0FFEE", label: "GDFU xiao_nrf52840 00C0FFEE",
    rssi: -88, best: -85, n: 3, ch: 6, fl: 1, match: false,
    band: "poor", bandLabel: "Poor", bandIcon: "signal_cellular_alt_1_bar" },
];

{
  const { html, warnings, err } = await renderWith({ rows: gdfuRows });
  t("the dialog compiles and mounts", !err, err?.message ?? "");
  t("no Vue warnings while rendering", warnings.length === 0, warnings[0] ?? "");
  t("one table row per target",
    (html.match(/class="scan-row/g) ?? []).length === 2,
    String((html.match(/class="scan-row/g) ?? []).length));
  t("the target is named", html.includes("GDFU rak4631 1A2B3C4D"));
  t("signal is printed in dBm", html.includes("-62") && html.includes("-88"));
  t("the band reaches the row class",
    /scan-row[^"]*excellent/.test(html) && /scan-row[^"]*poor/.test(html));
  t("a matched row is highlighted", /scan-row[^"]*hit/.test(html));
  t("a signal glyph is drawn per row", (html.match(/<svg/g) ?? []).length >= 2);
  t("the target ID is shown", html.includes("gdfu:1A2B3C4D"));
  t("the column says Target ID", html.includes("Target ID"));
  t("the legend names gdfu_profile", html.includes("gdfu_profile"));
  t("there are no tabs", !html.includes('role="tab"'));
  t("a target offers a flash button", html.includes("Flash"));
  t("no radio warning while the device has one", !html.includes("no SX1262"));
}

{
  const { html, err } = await renderWith({
    rows: gdfuRows, picking: "gdfu:1A2B3C4D",
  });
  t("an open picker mounts", !err, err?.message ?? "");
  t("...its button reads Cancel", html.includes("Cancel"));
  t("...and it offers the .zip", html.includes("fw.zip"));
}

{
  const { html, err } = await renderWith({
    rows: [], hasGdfu: false, supported: false,
  });
  t("a device without the radio still renders", !err, err?.message ?? "");
  t("...and says why nothing can be heard", html.includes("no SX1262"));
}

{
  const { html } = await renderWith({
    rows: gdfuRows, flashBlocked: () => "This updater reports no SX1262 radio.",
  });
  t("a blocked button stays, disabled with its reason",
    /<button[^>]*\sdisabled[^>]*title="This updater reports no SX1262 radio\."/.test(html));
}

/* Runs after the render section on purpose. Vue's runtime-dom resolves
 * `document` when it is first imported, so importing it before jsdom has
 * installed the globals leaves it holding null and every later mount fails
 * with "Cannot read properties of null". */
/* --- the file row's four actions render as asked ------------------------
 *
 * flash and check keep their words and gain a glyph; rename and delete are
 * glyph-only. Rendered rather than grepped, because "keep the label" is a
 * claim about what reaches the screen — a source check would pass just as
 * happily on a label the template had stopped emitting.
 */
{
  const dom = new JSDOM("<!doctype html><div id=app></div>", { pretendToBeVisual: true });
  for (const k of ["window", "document", "navigator", "HTMLElement", "SVGElement",
                   "Node", "Element", "MouseEvent", "requestAnimationFrame"]) {
    Object.defineProperty(globalThis, k, {
      configurable: true, writable: true, value: dom.window[k],
    });
  }
  const Vue = await import("../js/vue.js");
  const store = await import("../js/store.js");
  const fw = await import("../js/lib/firmware-image.js");
  const FileListing = (await import("../js/components/FileListing.js")).default;

  /* The listing renders an empty-state row unless it believes there is a
   * device, so all three have to be set or nothing below exists to inspect. */
  store.connected.value = true;
  store.listError.value = "";
  store.path.value = "/lfs1";
  store.deviceTransports.value = [fw.TRANSPORT.GDFU];
  store.entries.value = [{ name: "repeater.zip", size: 1024, type: 0 }];

  const app = Vue.createApp(FileListing);
  app.mount(dom.window.document.getElementById("app"));
  const html = dom.window.document.getElementById("app").innerHTML;
  const btns = [...dom.window.document.querySelectorAll("td.actions button")];
  const byText = (re) => btns.find((b) => re.test(b.textContent));

  t("the row offers all four actions", btns.length === 4, String(btns.length));

  for (const [label, icon] of [["Flash", "bolt_boost"], ["Check", "search_check_2"]]) {
    const b = byText(new RegExp(`^\\s*${label}\\s*$`));
    t(`${label} keeps its label`, !!b, btns.map((x) => x.textContent.trim()).join("|"));
    t(`${label} also carries an icon`, !!b?.querySelector("svg"));
    t(`${label} uses ${icon}`,
      new RegExp(icon === "bolt_boost" ? "m520-120" : "M570-390").test(b?.innerHTML ?? ""),
      icon);
  }

  /* The other two are the opposite call and must stay wordless — a label
     there would undo the icon-only decision without anything noticing. */
  const wordless = btns.filter((b) => b.textContent.trim() === "");
  t("rename and delete stay icon-only", wordless.length === 2, String(wordless.length));
  t("...and still carry accessible names",
    wordless.every((b) => /^(Rename|Delete) /.test(b.getAttribute("aria-label") ?? "")),
    wordless.map((b) => b.getAttribute("aria-label")).join("|"));

  t("every action button has exactly one glyph",
    btns.every((b) => b.querySelectorAll("svg").length === 1));

  /* --- the listing is grouped, not alphabetical ------------------------
   *
   * Alphabetical sorts by the least interesting thing a file has, and on a
   * real device it interleaved the three kinds and buried config.txt in the
   * middle of the logs. The order is the order of the work: the file you
   * edit, the files you flash, the files you read when a flash went wrong.
   *
   * Rendered rather than reasoned about: the comparator is a closure inside
   * the component, so what reaches the screen is the only thing that can be
   * asked. The input below is deliberately in an order that is wrong on both
   * counts — kinds interleaved, and LOG.0010 ahead of LOG.0009. */
  store.entries.value = [
    { name: "LOG.0010", size: 32, type: 0 },
    { name: "b-repeater.zip", size: 64, type: 0 },
    { name: "LOG.0009", size: 32, type: 0 },
    { name: "config.txt", size: 128, type: 0 },
    { name: "a-repeater.zip", size: 64, type: 0 },
    { name: "notes.txt", size: 8, type: 0 },
    { name: "sub", size: 0, type: 1 },
  ];
  await Vue.nextTick();
  const order = [...dom.window.document.querySelectorAll("td.name")]
    .map((td) => td.textContent.trim().replace(/\s+.*$/, ""));
  const EXPECT = ["config.txt", "sub", "a-repeater.zip", "b-repeater.zip",
                  "notes.txt", "LOG.0009", "LOG.0010"];
  t("config.txt is first", order[0] === "config.txt", order.join(" "));
  t("then the flashable files, by name",
    order.slice(2, 4).join() === "a-repeater.zip,b-repeater.zip", order.join(" "));
  t("then the logs, last and in index order",
    order.slice(-2).join() === "LOG.0009,LOG.0010", order.join(" "));
  t("the whole order", order.join(" ") === EXPECT.join(" "), order.join(" "));

  store.entries.value = [];
  store.connected.value = false;
}

/* --- Refresh actually refreshes ----------------------------------------
 *
 * The bug: pressing Refresh left the previous rows on screen for a second or
 * two and then replaced them with the device's *accumulated* table — which
 * keeps everything heard since the survey began, none of it ageing out, each
 * row showing the signal it had when it was last heard. Pressing twice quickly
 * was worse: the first press's settle timer landed after the second had
 * cleared the table and refilled it with the earlier sweep.
 *
 * None of that is visible to a source grep, so this drives the real store
 * against a fake device and watches what goes out on the wire.
 */
{
  const store = await import("../js/store.js");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const calls = [];
  const stale = [{ id: "OLD", name: "gone", rssi: -95, best: -60, n: 40, ch: 0, fl: 0 }];
  store.smp.fsxScanAll = async (on, kind, reset) => {
    calls.push({ on, kind, reset });
    await sleep(30);
    return {
      kind, kinds: 1 << SURVEY_KIND.GDFU, scanning: true, total: 1, truncated: false,
      entries: [{ id: "NEW", name: "here", rssi: -50, best: -50, n: 1, ch: 0, fl: 0 }],
    };
  };
  store.connected.value = true;
  store.scannerOpen.value = true;
  store.scanEntries.value = stale;

  store.refreshScan();
  /* Synchronously, before any await: the press has to change the screen at
   * once or it reads as having done nothing. */
  t("Refresh empties the table immediately",
    store.scanEntries.value.length === 0, String(store.scanEntries.value.length));
  t("Refresh says it is working", store.scanRefreshing.value === true);

  await sleep(60);
  t("the first request tells the device to reset",
    calls[0]?.reset === true, JSON.stringify(calls[0]));

  await sleep(1700);
  t("the settle poll does not reset again",
    calls[1]?.reset === false, JSON.stringify(calls[1]));
  t("Refresh reports finished", store.scanRefreshing.value === false);
  t("the table holds only what the new sweep found",
    store.scanEntries.value.length === 1 && store.scanEntries.value[0].id === "NEW",
    JSON.stringify(store.scanEntries.value.map((e) => e.id)));

  /* Two presses, the second while the first's settle poll is still pending.
   *
   * The gap matters. Twenty milliseconds apart, a stale timer and a cancelled
   * one produce the *same* sequence of requests — the second settle poll is
   * dropped as a duplicate either way — so the bug hides. Spacing the presses
   * past the settle delay is what makes the uncancelled timer observable: it
   * fires on its own, and its completion clears `scanRefreshing` while the
   * second sweep is still running, re-enabling the button mid-scan. */
  calls.length = 0;
  store.refreshScan();
  await sleep(1200);
  store.refreshScan();
  t("a second press empties the table again",
    store.scanEntries.value.length === 0, String(store.scanEntries.value.length));

  await sleep(800);   /* past when the *first* press's settle would have fired */
  t("the first press's settle poll was cancelled",
    calls.filter((c) => c.reset === false).length === 0, JSON.stringify(calls));
  t("and Refresh is still reported as running",
    store.scanRefreshing.value === true, String(store.scanRefreshing.value));

  await sleep(1200);  /* past the second press's settle */
  t("both resets reached the device, neither dropped",
    calls.filter((c) => c.reset === true).length === 2, JSON.stringify(calls));
  t("exactly one settle poll ran",
    calls.filter((c) => c.reset === false).length === 1, JSON.stringify(calls));
  t("Refresh reports finished once, at the end",
    store.scanRefreshing.value === false);

  store.closeScanner();
  store.connected.value = false;
}

console.log(bad ? `\n${bad} FAILURES` : "\nall scanner tests passed");
process.exit(bad ? 1 : 0);
