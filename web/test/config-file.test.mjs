/*
 * Tests for the config.txt schema/parser against updater/src/config.c.
 * No dependencies — run with:  node web/test/config-file.test.mjs
 *
 * The FIRMWARE_DEFAULTS table below is a transcription of apply_defaults()
 * and the range checks in apply_kv(). If you change a default or a bound in
 * config.c, this file should fail until you update it too — that's the point.
 */
import { readFileSync } from "node:fs";
import {
  CONFIG_SCHEMA, CONFIG_MAX_BYTES, CONFIG_PATH, FIELDS,
  isConfigPath, canonicalUploadPath, parseMapping, serializeMapping,
  parseConfig, serializeConfig, encodedSize, defaults, validateField, advisories,
} from "../js/lib/config-file.js";

let bad = 0;
const t = (name, cond, extra = "") => {
  console.log(`${cond ? "  ok  " : "  FAIL"} ${name}${cond ? "" : "  " + extra}`);
  if (!cond) bad++;
};

/* --- defaults must match updater/src/config.c apply_defaults() --- */
const FIRMWARE_DEFAULTS = {
  ble_firmware_mapping: "",
  retries: 5, min_rssi: -75,
  retry_cooldown: 5, wedge_cooldown: 10, ble_tx_power: 8,
  scan_timeout: 0,
  /* config.c's apply_defaults(): 864.1 MHz, and GDFU's own 10 dBm. */
  gdfu_profile: 2, gdfu_tx_power: 10,
  link_rate: 1,
  /* Both default off: auto_flash arms the device at power-on, and
   * fast_charge doubles the current into somebody's cell. A wrong default
   * for either is a device that misbehaves in the field with a config.txt
   * that looks fine. */
  auto_flash: false, fast_charge: false,
};
const d = defaults();
t("schema has exactly the firmware keys",
  JSON.stringify(Object.keys(d).sort()) === JSON.stringify(Object.keys(FIRMWARE_DEFAULTS).sort()),
  Object.keys(d).join(","));
for (const [k, v] of Object.entries(FIRMWARE_DEFAULTS)) {
  t(`default ${k} = ${JSON.stringify(v)}`, d[k] === v, `got ${JSON.stringify(d[k])}`);
}

/* --- every schema key is one the firmware actually dispatches on ---------
 *
 * The table above is a *transcription* of apply_defaults(), which means it
 * agrees with config.c only for as long as someone keeps it agreeing. The
 * failure that slips through transcription is the one where the client grows
 * a key the firmware has never heard of: the editor offers it, validates it,
 * writes it into config.txt, the upload succeeds, and config.c's final
 * `else` logs it at LOG_DBG and drops it. Nothing anywhere says a word, and
 * the setting simply has no effect — which on `auto_flash` or `ext_antenna`
 * means a device that is not armed and an antenna that did not move.
 *
 * So read config.c and ask it, rather than trusting the table.
 */
{
  const src = readFileSync(new URL("../../updater/src/config.c", import.meta.url), "utf8");
  const handled = new Set([...src.matchAll(/strcmp\(key,\s*"([a-z0-9_]+)"\)/g)].map(m => m[1]));

  t("config.c dispatches on some keys at all", handled.size > 5, `${handled.size} found`);

  const missing = Object.keys(FIELDS).filter(k => !handled.has(k));
  t("every schema key is handled by config.c apply_kv()",
    missing.length === 0,
    `client offers but firmware ignores: ${missing.join(",")}`);

  /* And the other direction, allowing for deliberate aliases. A firmware key
   * with no schema entry is not broken — it just cannot be set from the UI,
   * which for a real knob is a bug and for an alias is the intent. Naming
   * them here means a new one has to be a decision. */
  const ALIASES = new Set(["tx_power"]);
  const unoffered = [...handled].filter(k => !FIELDS[k] && !ALIASES.has(k));
  t("every firmware key is offered by the client (aliases excepted)",
    unoffered.length === 0,
    `firmware accepts but client never writes: ${unoffered.join(",")}`);
}

/* --- a bootloader rule is half an update, and the advisory says so --------
 *
 * The client cannot open the files a glob matches, so the file name is the
 * only hint. A GDFU target keeps its name across a bootloader update, so
 * auto-flash cannot chain to an application rule; the advisory says to flash
 * bootloader packages by hand. */
{
  const withBl = (m) => advisories({ ...d, ble_firmware_mapping: m });
  const only = withBl("rak4631:*bootloader*.zip");
  t("a rule naming a bootloader package is flagged",
    only.some(s => /bootloader package/.test(s)), only.join(" | "));
  t("...and it says to flash it by hand", only.some(s => /by hand/.test(s)));
  t("an application-only mapping raises nothing about bootloaders",
    !withBl("rak4631:meshcore*.zip").some(s => /bootloader/.test(s)));
}

/* --- the seeded starter file must agree with apply_defaults() -------------
 *
 * updater/src/storage.c writes a config.txt on a fresh filesystem, so it is a
 * second, independent copy of the defaults. These two have drifted before
 * (storage.c seeded retries=5 while config.c compiled 3), which makes a fresh
 * device behave differently from one whose config was deleted.
 *
 * Keys the seeded file omits are fine — parseConfig fills them from the
 * defaults, which is exactly what the firmware does. Only a key that is
 * present *and disagrees* fails here.
 */
{
  const src = new URL("../../updater/src/storage.c", import.meta.url);
  let seeded = null;
  try {
    const text = readFileSync(src, "utf8");
    const block = text.match(/kDefaultConfig\[\]\s*=\s*([\s\S]*?);/)?.[1] ?? "";
    seeded = [...block.matchAll(/"((?:[^"\\]|\\.)*)"/g)]
      .map(m => m[1].replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\"/g, '"'))
      .join("");
  } catch { /* outside the repo — skip */ }

  if (!seeded) {
    console.log("  skip  storage.c not readable; seeded config not cross-checked");
  } else {
    const seededValues = parseConfig(seeded).values;
    const drift = CONFIG_SCHEMA
      .filter(f => JSON.stringify(seededValues[f.key]) !== JSON.stringify(d[f.key]))
      .map(f => `${f.key}: seeded ${JSON.stringify(seededValues[f.key])} vs default ${JSON.stringify(d[f.key])}`);
    t("storage.c's seeded config.txt agrees with apply_defaults()",
      drift.length === 0, drift.join("; "));
  }
}

/* --- serialize → parse round trip --- */
const vals = { ...d, ble_firmware_mapping: "rak4631:rak*.zip", retries: 3, ble_tx_power: 0 };
const text = serializeConfig(vals, []);
const back = parseConfig(text);
t("round-trips unchanged", JSON.stringify(back.values) === JSON.stringify(vals),
  JSON.stringify(back.values));
t("default file fits the 1023 B buffer", encodedSize(serializeConfig(d, [])) <= CONFIG_MAX_BYTES,
  `${encodedSize(serializeConfig(d, []))} B`);
t("realistic file fits", encodedSize(text) <= CONFIG_MAX_BYTES, `${encodedSize(text)} B`);

/* --- parser mirrors config.c --- */
const p = parseConfig([
  "# comment", "; other comment", "", "   ",
  "  retries = 3  ",                // whitespace trimmed both sides
  "auto_flash=yes",                 // parse_bool: first char
  "fast_charge=T",
  "no_equals_here",                 // skipped
  "key_from_a_newer_build=42",      // unknown → preserved verbatim
  "min_rssi=5",                     // out of range → firmware ignores
].join("\n"));
t("trims whitespace around key and value", p.values.retries === 3, String(p.values.retries));
t("parse_bool accepts 'yes'", p.values.auto_flash === true);
t("parse_bool accepts 'T'", p.values.fast_charge === true);
t("preserves unknown keys", p.unknown.length === 1 && p.unknown[0] === "key_from_a_newer_build=42",
  JSON.stringify(p.unknown));
t("out-of-range key reported as ignored", p.ignored.length === 1 && p.ignored[0].key === "min_rssi",
  JSON.stringify(p.ignored));
t("out-of-range key keeps firmware default",
  p.values.min_rssi === FIRMWARE_DEFAULTS.min_rssi, String(p.values.min_rssi));
t("unknown keys survive re-serialization",
  serializeConfig(p.values, p.unknown).includes("key_from_a_newer_build=42"));

/* --- bool false must serialize as 0, not "" --- */
t("bool false serializes as 0", serializeConfig(d, []).includes("auto_flash=0"));
t("bool true serializes as 1", serializeConfig({ ...d, auto_flash: true }, []).includes("auto_flash=1"));

/* --- validation mirrors apply_kv range checks --- */
const cases = [
  ["retries", 0, true], ["retries", 1, false], ["retries", 255, false], ["retries", 256, true],
  ["min_rssi", -128, true], ["min_rssi", -127, false], ["min_rssi", 0, false], ["min_rssi", 1, true],
  ["retry_cooldown", 601, true], ["retry_cooldown", 600, false],
  ["wedge_cooldown", 601, true], ["wedge_cooldown", 600, false],
  ["scan_timeout", 65536, true], ["scan_timeout", 65535, false],
  ["retries", 1.5, true], ["retries", "", true], ["retries", "abc", true],
];
for (const [key, v, shouldFail] of cases) {
  const err = validateField(FIELDS[key], v);
  t(`validate ${key}=${JSON.stringify(v)} ${shouldFail ? "rejected" : "accepted"}`,
    shouldFail ? !!err : !err, err || "");
}

/* ble_tx_power must only ever default to a level the nRF52840 implements —
 * an off-list level is one the controller silently clips. */
t("ble_tx_power default is an implemented level", !validateField(FIELDS.ble_tx_power, FIELDS.ble_tx_power.def));
t("ble_tx_power=0 accepted", !validateField(FIELDS.ble_tx_power, 0));
t("ble_tx_power=8 accepted", !validateField(FIELDS.ble_tx_power, 8));
t("ble_tx_power=1 rejected (off-list)", !!validateField(FIELDS.ble_tx_power, 1));
t("ble_tx_power=9 rejected (above the ceiling)", !!validateField(FIELDS.ble_tx_power, 9));

t("a parent-project key is kept verbatim, not offered",
  FIELDS.prn === undefined &&
  parseConfig("prn=32\n").unknown.includes("prn=32"));

/* --- advisories --- */
/* The defaults are the measured-good configuration and must not trip any
 * advisory — an advisory that fires on a fresh device is just noise. */
t("shipped defaults raise no advisories", advisories(d).length === 0,
  JSON.stringify(advisories(d)));
t("min_rssi=-127 warns", advisories({ ...d, min_rssi: -127 }).some(s => /any signal/.test(s)));
{
  const c = readFileSync(new URL("../../updater/src/config.c", import.meta.url), "utf8");
  const g = CONFIG_SCHEMA.find(e => e.key === "gdfu_tx_power");
  t("gdfu_tx_power range matches apply_kv (10..22)",
    g.min === 10 && g.max === 22 && /n >= 10 && n <= 22\) c->gdfu_tx_power/.test(c));
  const pr = CONFIG_SCHEMA.find(e => e.key === "gdfu_profile");
  t("gdfu_profile offers exactly apply_kv's 1..3",
    JSON.stringify(pr.options.map(o => o.value)) === "[1,2,3]" &&
    /n >= 1 && n <= 3\) c->gdfu_profile/.test(c));
}

/* --- canonical path is lowercase, matching APP_CONFIG_PATH in config.h ---
 *
 * Read the firmware header and compare literally. A silent disagreement here
 * is the exact failure this rename exists to prevent: the client would write
 * a file the firmware never opens, and nothing would report an error.
 */
t("canonical path is lowercase", CONFIG_PATH === "/lfs1/config.txt", CONFIG_PATH);

{
  const hdr = new URL("../../updater/src/config.h", import.meta.url);
  let firmwarePath = null;
  try {
    const src = readFileSync(hdr, "utf8");
    firmwarePath = src.match(/#define\s+APP_CONFIG_PATH\s+"([^"]+)"/)?.[1] ?? null;
  } catch { /* running outside the repo — skip rather than fail */ }

  if (firmwarePath === null) {
    console.log("  skip  config.h not readable; firmware path not cross-checked");
  } else {
    t("client path matches APP_CONFIG_PATH in config.h",
      firmwarePath === CONFIG_PATH, `config.h says ${firmwarePath}`);
  }
}
/* isConfigPath: the one file the firmware opens, nothing else. */
t("matches the canonical path",          isConfigPath(CONFIG_PATH));
t("rejects the uppercase spelling",      !isConfigPath("/lfs1/CONFIG.TXT"));
t("rejects a copy in another directory", !isConfigPath("/lfs1/backup/config.txt"));
t("rejects a similar name",              !isConfigPath("/lfs1/config.txt.bak"));
t("rejects the bare filename",           !isConfigPath("config.txt"));
t("rejects a mixed-case variant",        !isConfigPath("/lfs1/Config.txt"));

/* canonicalUploadPath: every config upload is forced to lowercase. */
t("redirects uppercase upload",
  canonicalUploadPath("/lfs1/CONFIG.TXT") === CONFIG_PATH);
t("redirects mixed-case upload",
  canonicalUploadPath("/lfs1/Config.Txt") === CONFIG_PATH);
t("leaves an already-canonical upload alone",
  canonicalUploadPath(CONFIG_PATH) === null);
t("ignores config.txt in another directory",
  canonicalUploadPath("/lfs1/backup/CONFIG.TXT") === null);
t("ignores unrelated uploads",
  canonicalUploadPath("/lfs1/firmware.zip") === null);
t("ignores a similar name",
  canonicalUploadPath("/lfs1/config.txt.bak") === null);

/* --- ble_firmware_mapping parsing, mirroring firmware_map.c ------------- */
{
  const m = parseMapping("RAK:rak4631*.zip | XIAO : xiao_*.zip ");
  t("splits rules on '|'", m.rules.length === 2, JSON.stringify(m.rules));
  t("trims whitespace around both halves",
    m.rules[1].name === "XIAO" && m.rules[1].file === "xiao_*.zip",
    JSON.stringify(m.rules[1]));
  t("no malformed rules", m.bad.length === 0);
}
{
  const m = parseMapping("good:a.zip | missing-colon | :nofile | noglob: | ");
  t("keeps the usable rule", m.rules.length === 1 && m.rules[0].name === "good");
  t("flags rules with no colon",     m.bad.includes("missing-colon"));
  t("flags rules with an empty half", m.bad.includes(":nofile") && m.bad.includes("noglob:"));
  t("ignores empty segments",        m.rules.length + m.bad.length === 4,
    JSON.stringify(m));
}
{
  /* A file glob may legitimately contain a colon-free path; only the FIRST
   * colon splits, so a name containing ':' would break — check the split
   * point matches firmware_map.c's strchr(rule, ':'). */
  const m = parseMapping("a:b:c.zip");
  t("splits on the first colon only",
    m.rules[0].name === "a" && m.rules[0].file === "b:c.zip",
    JSON.stringify(m.rules[0]));
}
/* serializeMapping is the editor's half of the round trip: the UI works on
 * rows and the file stores one packed string, so anything parseMapping
 * accepts has to survive being written back out. */
{
  const src = "RAK:rak4631*.zip|XIAO:xiao_*.zip|4631_DFU:rak*.zip";
  t("serialize(parse(x)) === x",
    serializeMapping(parseMapping(src).rules) === src,
    serializeMapping(parseMapping(src).rules));
  t("normalises spacing away",
    serializeMapping(parseMapping(" RAK : a.zip | XIAO : b.zip ").rules)
      === "RAK:a.zip|XIAO:b.zip");
  t("drops entirely blank rows",
    serializeMapping([{ name: "", file: "" }, { name: "A", file: "a.zip" }]) === "A:a.zip");
  t("keeps a half-filled row so validation can report it",
    serializeMapping([{ name: "A", file: "" }]) === "A:");
  t("empty list serializes to the empty default",
    serializeMapping([]) === FIELDS.ble_firmware_mapping.def);
  t("tolerates undefined", serializeMapping(undefined) === "");
}

/* A rule the firmware can't parse is discarded silently — the same failure
 * mode as an out-of-range int, so the editor blocks it the same way. */
t("half-filled rule rejected",
  !!validateField(FIELDS.ble_firmware_mapping, "RAK:"));
t("colon-less rule rejected",
  !!validateField(FIELDS.ble_firmware_mapping, "RAK"));
t("well-formed rules accepted",
  !validateField(FIELDS.ble_firmware_mapping, "RAK:rak*.zip|XIAO:xiao*.zip"));
t("empty mapping accepted (it is the default)",
  !validateField(FIELDS.ble_firmware_mapping, ""));

t("mapping field is a text input", FIELDS.ble_firmware_mapping.type === "text");
t("mapping field asks for the rule editor",
  FIELDS.ble_firmware_mapping.editor === "mapping");
t("mapping default is empty (auto-flash refuses rather than guesses)",
  FIELDS.ble_firmware_mapping.def === "");
t("mapping length cap matches APP_CONFIG_MAPPING_MAX-1",
  FIELDS.ble_firmware_mapping.maxLength === 191);
t("over-long mapping rejected",
  !!validateField(FIELDS.ble_firmware_mapping, "x".repeat(192)));

/* A realistic two-rule config must still fit the parse buffer. */
{
  const withMap = { ...d, ble_firmware_mapping: "RAK:rak4631*.zip | XIAO:xiao_*.zip" };
  const size = encodedSize(serializeConfig(withMap, []));
  t("config with mapping fits the 1023 B buffer", size <= CONFIG_MAX_BYTES, `${size} B`);
}

/* --- oversize guard --- */
const huge = Array.from({ length: 60 }, (_, i) => `unknown_key_${i}=some_value_here`);
t("oversize file detected", encodedSize(serializeConfig(d, huge)) > CONFIG_MAX_BYTES);

/* --- the narrow-screen editor -------------------------------------------
 *
 * Two rules that only exist on a phone, so nothing else in this suite can see
 * them, and jsdom cannot either — it has no layout engine, and the markup is
 * valid whichever way these fall.
 */
{
  const rd = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
  const css = rd("../css/config.css");
  const map = rd("../js/components/MappingEditor.js");
  const narrow = css.slice(css.indexOf("@media (max-width: 640px)",
                                       css.indexOf(".map-rule")));

  /* The values keep the right margin they hold on a desktop. Left-aligned,
     every row restarts at the left edge and they stop forming a column. */
  t("the control column is end-justified on a narrow screen",
    /\.cfg-row \.ctl \{[^}]*justify-self: stretch[^}]*justify-content: flex-end/s
      .test(narrow));
  t("and a text field takes the whole line",
    /\.cfg-row input\[type=text\] \{[^}]*flex: 1 1 100%/.test(narrow));

  /* An arrow means "these two, in this direction" and needs them side by
     side. Once a rule stacks, it points at nothing — so there is a word that
     replaces it, and exactly one of the pair may ever be visible. */
  t("a mapping rule carries both the arrow and its stacked stand-in",
    /class="arrow"/.test(map) && /class="lead lead-file"/.test(map));
  t("the stand-in is hidden by default",
    /\.map-rule \.lead-file \{ display: none; \}/.test(css));
  t("and they swap on a narrow screen",
    /\.map-rule \.arrow \{ display: none; \}/.test(narrow) &&
    /\.map-rule \.lead-file \{ display: block; \}/.test(narrow));
  t("each field gets a label of its own above it",
    /\.map-rule \.lead \{ flex: 1 1 100%; \}/.test(narrow));

  /* The unit belongs to the setting's name, not to the box. Trailing the
     input its width varies per row — "dBm", "ms", "s" — so every field
     started at a different left edge and a column of numbers that should be
     scannable was ragged. Measured: with it moved, every number input shares
     one left and one right edge at 360, 390 and 900. */
  const dlg = rd("../js/components/ConfigDialog.js");
  t("the unit is rendered beside the title",
    /\{\{ f\.title \}\}<span class="unit" v-if="f\.unit">/.test(dlg));
  t("and no longer trails the input",
    !/<span class="unit" v-if="f\.unit">\{\{ f\.unit \}\}<\/span>/.test(dlg));
  t("its style follows it into the label",
    /\.cfg-row label \.unit \{/.test(css) && !/\.cfg-row \.ctl \.unit \{/.test(css));
  /* The key moves into the disclosure rather than being dropped: a title, a
     monospace key and an (i) do not share a line at 360px, but the key is
     what you grep config.txt for, and the (i) button's tooltip does not exist
     on a touch screen. Exactly one of the two copies may be visible. */
  t("the key has a second home in the disclosure",
    /class="key-echo">\{\{ f\.label \}\}/.test(dlg));
  t("...hidden while the title line has room",
    /\.cfg-help \.key-echo \{ display: none; \}/.test(css));
  t("...and they swap on a narrow screen",
    /\.cfg-row label \.key \{ display: none; \}/.test(narrow) &&
    /\.cfg-help \.key-echo \{\s*display: block/.test(narrow));

  /* The path is one fixed string that never changes, so in the header it is
     furniture — but it is not furniture in "reading …" or "no … on the
     device", which are the two places it tells you something. */
  t("the header no longer repeats the config path",
    !/<span class="path">\{\{ CONFIG_PATH \}\}<\/span>/.test(dlg));
  t("...and it still names the file where that is the point",
    (dlg.match(/\{\{ CONFIG_PATH \}\}/g) || []).length >= 2);

  /* Every unit in the schema has to read as a parenthetical after a title. */
  for (const f of CONFIG_SCHEMA.filter((x) => x.unit)) {
    t(`  "${f.title} (${f.unit})" reads`, /^[a-zA-Z]{1,4}$/.test(f.unit), f.unit);
  }
}

console.log(bad ? `\n${bad} FAILURES` : "\nall config-file tests passed");
process.exit(bad ? 1 : 0);
