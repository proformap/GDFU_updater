/*
 * /lfs1/config.txt — schema, parser, and serializer.
 *
 * This mirrors updater/src/config.c exactly. When you add a knob there
 * ("extend struct app_config + one line in apply_kv()"), add one entry to
 * CONFIG_SCHEMA here and the form builds itself.
 *
 * Two firmware behaviours drive the whole design of this file:
 *
 *  1. Out-of-range values are *silently ignored*. apply_kv() range-checks
 *     each key and simply doesn't assign when the check fails, so the
 *     firmware keeps the compile-time default. A bad value therefore looks
 *     identical to a missing one. We refuse to save instead.
 *
 *  2. The parser reads the file into a 1024-byte buffer (`read_all`, which
 *     caps at dst_sz - 1), so anything past 1023 bytes is truncated away
 *     without a word. Keys that fall off the end silently revert to
 *     defaults. We hard-check the encoded size before uploading.
 *
 * Unknown keys are preserved verbatim on save — config.c ignores them, and
 * planned future keys (e.g. ble_firmware_mapping) shouldn't be destroyed by
 * a round-trip through this editor.
 */

/* Canonical config path — lowercase, matching APP_CONFIG_PATH in config.h.
 * Everything that creates or updates the file uses this spelling and only
 * this spelling, so a case mismatch can't leave settings in a file the
 * firmware never reads.
 */
export const CONFIG_PATH = "/lfs1/config.txt";

/* config.c: `char blob[1024]` + read_all()'s `dst_sz - 1` cap. */
export const CONFIG_MAX_BYTES = 1023;

/* Is this path *the* config file — the one app_config_load() opens?
 *
 * An exact match rather than a loose basename test: a config.txt in some
 * other directory is an inert file the updater never reads, and routing it to
 * the editor would be a lie, since the editor loads and saves CONFIG_PATH
 * regardless of what was clicked.
 */
export const isConfigPath = (p) => p === CONFIG_PATH;

/* Would this upload land on the config file under the wrong spelling?
 * Returns the corrected path, or null when the upload isn't a config file.
 * Forces every config upload to the canonical lowercase name — dropping a
 * file named "CONFIG.TXT" (or any other casing) onto /lfs1 would otherwise
 * create a second file that the firmware ignores, with no error anywhere to
 * explain why the settings did nothing.
 */
export function canonicalUploadPath(dstPath) {
  if (dstPath === CONFIG_PATH) return null;                   // already right
  const slash = dstPath.lastIndexOf("/");
  const dir  = dstPath.slice(0, slash);
  const name = dstPath.slice(slash + 1);
  if (dir !== "/lfs1") return null;                           // not the config dir
  return name.toLowerCase() === "config.txt" ? CONFIG_PATH : null;
}

/* config.h: APP_CONFIG_MAPPING_MAX 192, snprintf → 191 usable. */
const MAPPING_MAX = 191;

/* Split a ble_firmware_mapping value the way firmware_map.c does: '|' between
 * rules, first ':' splitting name pattern from file glob, whitespace trimmed.
 * Returns { rules: [{name, file}], bad: [rawRule] }.
 */
export function parseMapping(value) {
  const rules = [];
  const bad = [];
  for (const raw of String(value ?? "").split("|")) {
    const rule = raw.trim();
    if (!rule) continue;
    const i = rule.indexOf(":");
    if (i < 0) { bad.push(rule); continue; }
    const name = rule.slice(0, i).trim();
    const file = rule.slice(i + 1).trim();
    if (!name || !file) { bad.push(rule); continue; }
    rules.push({ name, file });
  }
  return { rules, bad };
}

/* Inverse of parseMapping. Rows that are entirely blank are dropped; a row
 * with only one half filled is kept, so the editor's own validation is what
 * reports it rather than the value quietly changing under the operator.
 *
 * No spaces around the separator: firmware_map.c trims, so they would parse,
 * but the whole file has to fit 1023 bytes and this key is the longest one.
 */
export function serializeMapping(rules) {
  return (rules ?? [])
    .map(r => ({ name: String(r.name ?? "").trim(), file: String(r.file ?? "").trim() }))
    .filter(r => r.name || r.file)
    .map(r => `${r.name}:${r.file}`)
    .join("|");
}

/* The nRF52840 radio's TX ladder, in dBm. The controller clips anything
 * else silently; ble_tx_power.c logs the level actually selected. */
export const TX_POWER_LEVELS = [-40, -20, -16, -12, -8, -4, 0, 2, 3, 4, 5, 6, 7, 8];

/* The default for one field. Kept as a function (and the `board` arguments
 * below) because the parent project's defaults move per SoC; every board here
 * is an nRF52840, so none do. */
export const defFor = (field, _board = null) => field.def;

export const CONFIG_SCHEMA = [
  {
    section: "Target selection",
    key: "ble_firmware_mapping",
    label: "ble_firmware_mapping",
    title: "Per-target firmware rules",
    type: "text",
    def: "",
    maxLength: MAPPING_MAX,
    placeholder: "rak4631:rak4631*.zip | xiao:xiao_*.zip",
    /* Rendered by MappingEditor rather than as a raw string. The stored type
     * is still plain text — this only tells the dialog which control to use. */
    editor: "mapping",
    desc: `"name:fileglob" rules separated by "|" and tried in order; the first
           whose name appears in the target's GDFU name ("GDFU <board> <id>")
           wins. The key keeps its parent project's name. Globs resolve
           against /lfs1, and the last match by name wins, so v2 beats v1. Used by
           Auto flash only — flashing a named file always sends that file.`,
    check: (v) => {
      const { bad } = parseMapping(v);
      return bad.length
        ? `incomplete rule(s): ${bad.join(", ")} — each needs both a name ` +
          `fragment and a file pattern, or the firmware discards it silently`
        : null;
    },
    note: (v) => {
      const { rules, bad } = parseMapping(v);
      if (bad.length) return `unusable rule(s) ignored by the firmware: ${bad.join(", ")} — each needs "name:fileglob"`;
      if (!rules.length) return "empty — Auto flash has nothing to choose from and will refuse to run";
      return `${rules.length} rule(s): ` +
             rules.map(r => `"${r.name}" → ${r.file}`).join(", ");
    },
  },
  {
    key: "min_rssi",
    label: "min_rssi",
    title: "Minimum signal strength",
    type: "int",
    def: -75,
    min: -127,
    max: 0,
    unit: "dBm",
    desc: `Ignore GDFU beacons weaker than this. A marginal link does not fail
           slowly — it fails mid-image and costs a whole retry. -127 accepts
           anything. Does not apply to a target picked in the scanner.`,
  },
  {
    key: "scan_timeout",
    label: "scan_timeout",
    title: "Scan timeout",
    type: "int",
    def: 0,
    min: 0,
    max: 65535,
    unit: "s",
    desc: `How long to look for a target. 0 never gives up, which is the default and
           what an unattended flight wants. Giving up does not consume a DFU
           retry.`,
    note: (v) => (Number(v) === 0 ? "0 = scan forever" : null),
  },
  {
    key: "auto_flash",
    label: "auto_flash",
    title: "Flash automatically at power-on",
    type: "bool",
    def: false,
    desc: `Start looking for a target as soon as the radio is up, with no browser and
           nobody to press anything — the only route that does not need a client in
           range. Needs a mapping rule: armed without one, the device logs an error
           at boot and flashes nothing. It will flash any target the mapping
           matches, including one you did not intend to be near.`,
  },

  {
    section: "Radio",
    key: "fast_charge",
    label: "fast_charge",
    title: "Charge the battery faster",
    type: "bool",
    def: false,
    desc: `Use the higher of the two charge currents the board's charger offers —
           100 mA instead of 50 mA on the XIAO nRF52840. Only some boards can
           choose; on one that cannot, this is accepted and logged as unsupported.
           Off is the charger's own default. Leave it off for a very small cell,
           where 100 mA may be more than 1C.`,
  },

  {
    key: "ble_tx_power",
    label: "ble_tx_power",
    title: "Bluetooth transmit power",
    type: "select",
    def: 8,
    options: TX_POWER_LEVELS.map(v => ({ value: v, label: `${v > 0 ? "+" : ""}${v} dBm` })),
    desc: `Applied to the Bluetooth management link to this page: advertising and
           the connection. The nRF52840 stops at +8. The ESP32-S3 boards
           (XIAO ESP32S3, Heltec WSL3) have no such command in Espressif's
           controller: the setting is accepted, logged as unsupported, and the
           radio runs at its built-in level. It has nothing to do with the
           GDFU transfer, which uses gdfu_tx_power.`,
  },

  {
    key: "gdfu_profile",
    label: "gdfu_profile",
    title: "GDFU frequency",
    type: "select",
    def: 2,
    options: [
      { value: 1, label: "1 — 433.175 MHz" },
      { value: 2, label: "2 — 864.100 MHz" },
      { value: 3, label: "3 — 915.000 MHz" },
    ],
    desc: `Which frequency the GDFU radio listens and transmits on. A GDFU bootloader
           is built for one profile and never hears another, so a mismatch looks
           exactly like "no target found" — set it to what the targets were built
           with.`,
  },

  {
    key: "gdfu_tx_power",
    label: "gdfu_tx_power",
    title: "GDFU transmit power",
    type: "int",
    def: 10,
    min: 10,
    max: 22,
    unit: "dBm",
    desc: `The SX1262's own output, before any external amplifier. Also sent to the
           target once it accepts the transfer, which is the only way to raise its
           side of the link. 10 is the protocol's default; going higher is a
           regulatory decision for your band, not a speed setting. On the Heltec
           V4 and T096 the front end adds about 10-13 dB: 10 here is roughly
           20-23 dBm at the antenna. The Station G2's PA adds about 20 dB: 10 is
           about 30-31 dBm (1 W) when the PA is powered (15 V USB-PD or a 9-19 V
           supply), and the updater's own radio is held at 19 there, the PA's
           limit; the target is still told the number set here.`,
  },

  {
    key: "link_rate",
    label: "link_rate",
    title: "Signal values per second",
    type: "int",
    def: 1,
    min: 0,
    max: 5,
    desc: `How often this page gets a value for the signal of the link while a
           node is being updated. The log gets one line every 10 seconds, or
           every value if you tick the detailed log. Each value sums up all answers since the
           last: weakest, average and strongest. When none came, it is the noise
           on the channel. Only this updater's side is measured, not how well
           the node hears it. 0 turns it off. Older firmware ignores this.`,
  },

  {
    section: "Retry behaviour",
    key: "retries",
    label: "retries",
    title: "DFU attempts",
    type: "int",
    def: 5,
    min: 1,
    max: 255,
    desc: `How many times to attempt the DFU before giving up. config.txt is re-read
           before every attempt, so a corrected file uploaded mid-run applies to
           the next one.`,
  },
  {
    key: "retry_cooldown",
    label: "retry_cooldown",
    title: "Cooldown after a rejected attempt",
    type: "int",
    def: 5,
    min: 0,
    max: 600,
    unit: "s",
    desc: `Pause after an attempt the target was awake for but did not accept: no
           session, or the image rejected.`,
  },
  {
    key: "wedge_cooldown",
    label: "wedge_cooldown",
    title: "Cooldown after a lost session",
    type: "int",
    def: 10,
    min: 0,
    max: 600,
    unit: "s",
    desc: `Pause after a timeout or a target that stopped answering mid-image,
           giving its bootloader time to time out the old session before the
           next attempt.`,
  },
];

/* Flat key → descriptor lookup. */
export const FIELDS = Object.fromEntries(CONFIG_SCHEMA.map(f => [f.key, f]));

export function defaults(board = null) {
  return Object.fromEntries(CONFIG_SCHEMA.map(f => [f.key, defFor(f, board)]));
}

/* config.c parse_bool(): only the first character is inspected. */
function parseBool(v) {
  return /^[1tTyY]/.test(v);
}

/* Per-field validation, mirroring apply_kv()'s range checks. Returns an
 * error string, or null when the value would be accepted by the firmware.
 */
export function validateField(field, value, board = null) {
  if (field.type === "text") {
    const len = new TextEncoder().encode(String(value ?? "")).length;
    if (len > field.maxLength) {
      return `too long — ${len} B, firmware truncates at ${field.maxLength}`;
    }
    /* Structured text keys carry their own grammar. A rule the firmware
     * cannot parse is discarded silently, which is the same failure mode as
     * an out-of-range number, so it is blocked the same way. */
    return field.check ? field.check(value) : null;
  }
  if (field.type === "bool") return null;

  const n = Number(value);
  if (value === "" || value === null || !Number.isFinite(n)) {
    return "not a number — firmware would fall back to the default";
  }
  if (!Number.isInteger(n)) {
    return "must be a whole number (atoi truncates)";
  }
  if (field.type === "select") {
    if (!field.options.some(o => o.value === n)) {
      return `not an allowed level — the SoftDevice would clip it silently`;
    }
    return null;
  }
  if (n < field.min || n > field.max) {
    return `out of range ${field.min}…${field.max} — firmware would ignore it ` +
           `and keep ${defFor(field, board)}`;
  }
  return null;
}

/* Cross-field advisories: correct per-key, but a combination the measured
 * data says will bite. Non-blocking — these are warnings, not errors.
 */
export function advisories(values, _board = null) {
  const out = [];

  /* A bootloader package is half an update: the target's single-bank
   * bootloader receives it into the application region, so the application
   * is erased. The runner then looks the same target up again for an
   * application — but a GDFU target has the same name before and after, so
   * the mapping picks the same bootloader package and the run stops with
   * NO_APP_RULE. Only the file name hints that a rule is a bootloader: the
   * client never opens the files a glob will match. */
  const { rules } = parseMapping(values.ble_firmware_mapping);
  const bl = rules.filter(r => /bootloader|sd_bl|softdevice/i.test(r.file));
  if (bl.length) {
    out.push(`ble_firmware_mapping rule${bl.length > 1 ? "s" : ""} ` +
             `${bl.map(r => `"${r.name}:${r.file}"`).join(", ")} look${bl.length > 1 ? "" : "s"} ` +
             `like a bootloader package. Flashing one erases the target's ` +
             `application, and a GDFU target has the same name afterwards, ` +
             `so auto-flash cannot find a different rule for the application ` +
             `and stops with "no application rule". Flash bootloader ` +
             `packages by hand from the file list, then the application.`);
  }

  if (Number(values.min_rssi) === -127) {
    out.push(`min_rssi=-127 accepts any signal strength, including links too ` +
             `weak to complete a transfer.`);
  }
  return out;
}

/* Parse config.txt text into { values, unknown, ignored }.
 *
 *  values   every schema key, defaults overlaid with what the file supplied
 *  unknown  verbatim "key=value" lines this build doesn't know about, kept
 *           so a save doesn't destroy them
 *  ignored  keys present in the file whose value the firmware would reject
 *           (so the UI can say "this line is doing nothing")
 */
export function parseConfig(text, board = null) {
  const values = defaults(board);
  const unknown = [];
  const ignored = [];

  for (const rawLine of text.split("\n")) {
    /* config.c trims whitespace and CR, then skips blanks and #/; comments. */
    const line = rawLine.trim();
    if (line === "" || line[0] === "#" || line[0] === ";") continue;

    const eq = line.indexOf("=");
    if (eq < 0) continue;              // no '=' → config.c skips the line
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();

    const field = FIELDS[key];
    if (!field) { unknown.push(`${key}=${val}`); continue; }

    if (field.type === "text") {
      values[key] = val.slice(0, field.maxLength);
    } else if (field.type === "bool") {
      values[key] = parseBool(val);
    } else {
      const n = parseInt(val, 10);
      const err = validateField(field, Number.isNaN(n) ? val : n);
      if (err) {
        /* Firmware would leave the default in place — reflect that here so
         * the form shows what the device is actually running.
         */
        ignored.push({ key, value: val, reason: err });
      } else {
        values[key] = n;
      }
    }
  }
  return { values, unknown, ignored };
}

/* Render values back to config.txt.
 *
 * Deliberately terse: with a 1023-byte parse ceiling, a per-key comment
 * block would push the tail keys off the end of the buffer and silently
 * revert them to defaults.
 */
export function serializeConfig(values, unknown = []) {
  const lines = [
    "# config.txt — GDFU updater",
    `# written by the web client ${new Date().toISOString().replace(/\.\d+Z$/, "Z")}`,
    "",
  ];
  for (const field of CONFIG_SCHEMA) {
    const v = values[field.key];
    if (field.type === "bool")      lines.push(`${field.key}=${v ? 1 : 0}`);
    else if (field.type === "text") lines.push(`${field.key}=${v ?? ""}`);
    else                            lines.push(`${field.key}=${v}`);
  }
  if (unknown.length) {
    lines.push("", "# keys this client doesn't know — preserved verbatim");
    lines.push(...unknown);
  }
  return lines.join("\n") + "\n";
}

export function encodedSize(text) {
  return new TextEncoder().encode(text).length;
}
