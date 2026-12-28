/*
 * Reader for the device's live DFU status record — updater/src/dfu_status.h.
 *
 * The firmware publishes one small fixed-layout snapshot over its own GATT
 * service: what step a transfer is on, which attempt, how far through, and
 * which peer it is talking to. This module turns those bytes into something
 * renderable and nothing else — no BLE, no DOM — so the layout can be tested
 * against the C header without a browser or a device.
 *
 * The layout is transcribed from dfu_status.h and `dfu-status.test.mjs` reads
 * that header back to check every constant here still matches. A silent
 * disagreement between firmware and client is the failure mode that check
 * exists to prevent — the same reason config-file.test.mjs reads config.h.
 */

/* Service 8d53dc20 is SMP's UUID +3; the characteristic is SMP's char +4. */
export const DFU_STATUS_SERVICE = "8d53dc20-1db7-4cd3-868b-8a527460aa84";
export const DFU_STATUS_CHAR    = "da2e782c-fbce-4e01-ae9e-261174997c48";

export const PAYLOAD_VERSION = 1;
export const HEADER_LEN = 20;
/* One signal value: struct link_sample in updater/src/link_meter.h. */
export const LINK_VALUE_LEN = 10;
const LINK_F_START = 1;

/* enum dfu_status_state */
export const STATE = {
  IDLE: 0,
  SCANNING: 1,
  CONNECTING: 2,
  STARTING: 3,
  ENABLING: 4,
  UPLOADING: 5,
  VALIDATING: 6,
  DISCONNECTING: 7,
  COOLDOWN: 8,
  DONE: 9,
  FAILED: 10,
  /* Appended, not inserted — see the note in dfu_status.h. It happens
     between DISCONNECTING and DONE despite the number. */
  VERIFYING: 11,
  AWAITING_PIN: 12,
  AWAITING_KEY: 13,
};

/* enum dfu_status_result */
export const RESULT = {
  NONE: 0,
  OK: 1,
  NO_TARGET: 2,
  SCAN_ERROR: 3,
  BAD_BUNDLE: 4,
  CONNECT_FAILED: 5,
  SERVICE_MISSING: 6,
  CHAR_MISSING: 7,
  DISCONNECTED: 8,
  TIMEOUT: 9,
  REMOTE_ERROR: 10,
  FS_ERROR: 11,
  RETRIES_EXHAUSTED: 12,
  TARGET_REJECTED: 13,
  AUTH_REQUIRED: 14,
  AUTH_FAILED: 15,
  UNREACHABLE_TARGET: 16,
  NO_APP_RULE: 17,
  KEY_REQUIRED: 18,
  KEY_REFUSED: 19,
  KEY_TIMEOUT: 20,
  KEY_NOT_SET: 21,
};

/* Present tense, and phrased as what the device is doing rather than as the
 * enum name — this is the line a user reads to answer "is it working?". */
export const STATE_LABEL = {
  [STATE.IDLE]: "Idle",
  [STATE.SCANNING]: "Scanning for the target",
  [STATE.CONNECTING]: "Connecting",
  [STATE.STARTING]: "Starting DFU",
  [STATE.ENABLING]: "Rebooting the target into its bootloader",
  [STATE.UPLOADING]: "Uploading firmware",
  [STATE.VALIDATING]: "Validating",
  [STATE.DISCONNECTING]: "Activating and resetting",
  [STATE.COOLDOWN]: "Waiting before the next attempt",
  [STATE.DONE]: "Complete",
  [STATE.FAILED]: "Failed",
  [STATE.VERIFYING]: "Checking that the target is running the new firmware",
  /* Phrased as the thing the operator has to do, because it is the one
   * state that stops until somebody does it — and the target is showing
   * the answer only while this lasts. */
  [STATE.AWAITING_PIN]: "Waiting for the PIN shown on the target",
  [STATE.AWAITING_KEY]: "Waiting for this node's key",
};

/* Each of these is a real dead end someone has to act on, so they name the
 * thing to go and change where there is one. */
export const RESULT_LABEL = {
  [RESULT.NONE]: "",
  [RESULT.OK]: "the target was flashed and rebooted",
  [RESULT.NO_TARGET]: "no GDFU target was heard — check gdfu_profile, " +
    "min_rssi and ble_firmware_mapping",
  [RESULT.SCAN_ERROR]: "the GDFU radio could not start listening",
  [RESULT.BAD_BUNDLE]: "the bundle could not be read, or ble_firmware_mapping " +
    "matched nothing",
  [RESULT.CONNECT_FAILED]: "the target did not accept a session",
  [RESULT.SERVICE_MISSING]: "the target does not expose Nordic Legacy DFU",
  [RESULT.CHAR_MISSING]: "the target's DFU service is missing a characteristic",
  [RESULT.DISCONNECTED]: "the target stopped answering mid-transfer",
  [RESULT.TIMEOUT]: "the target stopped responding",
  [RESULT.REMOTE_ERROR]: "the target rejected the transfer",
  [RESULT.FS_ERROR]: "the bundle could not be read from flash",
  [RESULT.RETRIES_EXHAUSTED]: "every attempt failed",
  [RESULT.TARGET_REJECTED]: "the whole image was delivered, but the target is " +
    "still in its bootloader — it rejected the image, most likely on its own " +
    "CRC check. Re-check that the bundle matches this target and try again.",
  /* The parent project's BLE pairing results; this firmware never sends
   * them, but a label keeps an unexpected one readable. */
  [RESULT.AUTH_REQUIRED]: "the target needs a PIN (BLE pairing is not in " +
    "this build)",
  [RESULT.AUTH_FAILED]: "the target rejected the PIN",
  /* Distinct from SCAN_ERROR on purpose: the radio worked, the choice did
   * not. Naming it as a radio failure is Trap 10's mistake — a message about
   * the hardware for a mistake about which row was picked. */
  [RESULT.UNREACHABLE_TARGET]: "that target ID could not be used — pick " +
    "the target again from the scanner",
  /* A failure although the bootloader package went in, because the run's
   * job was a working repeater and the target now has nothing to boot. */
  [RESULT.NO_APP_RULE]: "the bootloader package was delivered, which erased " +
    "the target's application — and ble_firmware_mapping picked the " +
    "bootloader again for it. The target is waiting in GDFU with nothing to " +
    "boot: flash its application by hand from the file list",
  [RESULT.KEY_REQUIRED]: "this node needs a key — it only accepts an update " +
    "sealed with its key, and refused this one before erasing anything. Pick " +
    "it under Scan, which asks for the key",
  [RESULT.KEY_REFUSED]: "the node refused this update twice — if the key is " +
    "right, the link was too weak: the node changes its challenge every " +
    "minute. Move closer and start again",
  /* No "nothing was erased" here: this can end a retry. */
  [RESULT.KEY_TIMEOUT]: "the updater got no key in time — keep this page " +
    "open and connected, and start the update again",
  [RESULT.KEY_NOT_SET]: "you gave a key, but this node does not ask for one, " +
    "so nothing was sent — scan again, or update it without a key",
};

/* Results the operator can answer by supplying a PIN. Named rather than
 * compared inline: two call sites already ask this question and a third
 * spelling of it is where the two would drift. */
export const NEEDS_PIN = new Set([RESULT.AUTH_REQUIRED, RESULT.AUTH_FAILED]);

/* States in which the device is actively working. DONE and FAILED are sticky
 * — they stay until the next run — so "is a DFU happening" cannot be "is the
 * state non-idle" either.
 *
 * Defined by exclusion rather than as a range. It was `>= SCANNING &&
 * <= COOLDOWN`, which quietly assumed the working states are numerically below
 * the terminal ones — and they are not, because new states are *appended* to
 * keep the wire format stable. VERIFYING is 11, above FAILED, and the range
 * form would have reported a running transfer as inactive. */
export function isActive(state) {
  return state !== STATE.IDLE && !isTerminal(state);
}

export function isTerminal(state) {
  return state === STATE.DONE || state === STATE.FAILED;
}

/* The newest signal values, after the names: { rate, samples }, oldest first.
 * Null when there are none, which is also what firmware from before them
 * sends. A block cut short is null too: a level made of half a value would
 * look like a real one. */
function parseLink(bytes, dv, at) {
  const rate = bytes[at], count = bytes[at + 1];
  if (!rate || !count || bytes.length < at + 2 + count * LINK_VALUE_LEN) return null;
  const samples = [];
  for (let i = 0; i < count; i++) {
    const o = at + 2 + i * LINK_VALUE_LEN;
    samples.push({
      at: dv.getUint16(o, true),
      min: dv.getInt8(o + 2),
      avg: dv.getInt8(o + 3),
      max: dv.getInt8(o + 4),
      noise: dv.getInt8(o + 5),
      noisePeak: dv.getInt8(o + 6),
      answers: bytes[o + 7],
      resends: bytes[o + 8],
      starting: (bytes[o + 9] & LINK_F_START) !== 0,
    });
  }
  return { rate, samples };
}

/* `bytes` is a Uint8Array of the notification or read value.
 *
 * Throws on a payload this client cannot read. Refusing is the point: the
 * version byte exists so a mismatch produces one clear message instead of a
 * plausible-looking record assembled out of fields that moved.
 */
export function parseDfuStatus(bytes) {
  if (!bytes || bytes.length < HEADER_LEN) {
    throw new Error(`DFU status payload is ${bytes?.length ?? 0} B, ` +
                    `expected at least ${HEADER_LEN}`);
  }
  const version = bytes[0];
  if (version !== PAYLOAD_VERSION) {
    throw new Error(`DFU status payload version ${version}; this client ` +
                    `understands version ${PAYLOAD_VERSION}. Update the ` +
                    `web app, or the firmware.`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const state = bytes[1];
  const result = bytes[3];
  const fileLen = bytes[6];
  const nameLen = bytes[7];

  /* Names follow the header in declaration order: target, then bundle. A
   * short read is treated as an empty name rather than throwing — the header
   * is the part worth being strict about. */
  const dec = new TextDecoder("utf-8", { fatal: false });
  const nameEnd = Math.min(HEADER_LEN + nameLen, bytes.length);
  const fileEnd = Math.min(nameEnd + fileLen, bytes.length);
  const target = dec.decode(bytes.subarray(HEADER_LEN, nameEnd));
  const file = dec.decode(bytes.subarray(nameEnd, fileEnd));

  return {
    version,
    state,
    stateLabel: STATE_LABEL[state] ?? `state ${state}`,
    percent: bytes[2],
    result,
    resultLabel: RESULT_LABEL[result] ?? `result ${result}`,
    attempt: bytes[4],
    retries: bytes[5],
    sent: dv.getUint32(8, true),
    total: dv.getUint32(12, true),
    elapsedMs: dv.getUint32(16, true),
    target,
    file,
    link: parseLink(bytes, dv, HEADER_LEN + nameLen + fileLen),
    active: isActive(state),
    terminal: isTerminal(state),
    ok: state === STATE.DONE,
  };
}

/* The record a client shows before the device has said anything — a firmware
 * without the service, or a connection where nothing has run yet. Same shape
 * as a parsed record so the UI never has to null-check its fields. */
export function idleStatus() {
  return {
    version: PAYLOAD_VERSION,
    state: STATE.IDLE,
    stateLabel: STATE_LABEL[STATE.IDLE],
    percent: 0,
    result: RESULT.NONE,
    resultLabel: "",
    attempt: 0,
    retries: 0,
    sent: 0,
    total: 0,
    elapsedMs: 0,
    target: "",
    file: "",
    link: null,
    active: false,
    terminal: false,
    ok: false,
  };
}
