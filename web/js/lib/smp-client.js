/*
 * BLE transport + SMP framing for the GDFU Updater.
 *
 * This module knows nothing about the DOM. It emits events instead of
 * touching UI:
 *   "log"          detail { msg, cls }   — human-readable progress/errors
 *   "disconnected"                       — GATT link dropped
 *   "stream"       detail { available }  — fsx_stream discovery result
 *   "dfustatus"    detail { status }     — live DFU progress from the device
 *   "phase"        detail { phase }      — how far connect() is (PHASE)
 *
 * Protocol layers, innermost first:
 *   ATT Write Command  →  SMP frame (8-B header + CBOR)  →  mgmt group/cmd
 * plus an optional side-channel (`fsx_stream`) for bulk file writes that
 * bypasses SMP's serialized request/response.
 */

import * as CBOR from "./cbor.js";
import { BATTERY_SERVICE, BATTERY_CHAR, parseBattery } from "./battery-status.js";
import {
  DFU_STATUS_SERVICE, DFU_STATUS_CHAR, parseDfuStatus,
} from "./dfu-status.js";
import { PHASE } from "./pairing.js";

export const SMP_SERVICE = "8d53dc1d-1db7-4cd3-868b-8a527460aa84";
export const SMP_CHAR    = "da2e7828-fbce-4e01-ae9e-261174997c48";

/* fsx_stream — optional fast-upload path. Bypasses SMP's serialized
 * request/response for large file writes. Callers fall back to SMP
 * fs_mgmt upload if the service isn't present.
 */
export const STREAM_SERVICE   = "8d53dc1e-1db7-4cd3-868b-8a527460aa84";
export const STREAM_CTRL_CHAR = "da2e7829-fbce-4e01-ae9e-261174997c48";
export const STREAM_DATA_CHAR = "da2e782a-fbce-4e01-ae9e-261174997c48";

/* Live log streaming — src/log_stream.c. Separate service so it can be absent
 * on older firmware without breaking discovery of the others. */
export const LOG_SERVICE = "8d53dc1f-1db7-4cd3-868b-8a527460aa84";
export const LOG_CHAR    = "da2e782b-fbce-4e01-ae9e-261174997c48";

/* Live DFU progress — src/dfu_status.h. Re-exported so callers have one
 * import for the transport; the layout and labels live in dfu-status.js. */
export { DFU_STATUS_SERVICE, DFU_STATUS_CHAR };
export { BATTERY_SERVICE, BATTERY_CHAR } from "./battery-status.js";

export const STREAM_OP = {
  START: 0x01, FINISH: 0x02, ABORT: 0x03,
  READY: 0x81, DONE: 0x82, ACK: 0x83, ERROR: 0x8F,
};

export const MGMT_OP = { READ_REQ: 0, READ_RSP: 1, WRITE_REQ: 2, WRITE_RSP: 3 };

export const GRP = {
  OS: 0, IMG: 1, FS: 8,
  FSX: 64,                        // MGMT_GROUP_ID_PERUSER
};

/* NB: stock fs_mgmt has NO delete opcode in this NCS. IDs 0-4 are
 * FILE (upload/download), STAT, HASH_CHECKSUM, SUPPORTED_HASH_CHECKSUM,
 * OPENED_FILE (close). Deletion goes through our fsx_mgmt.rmdir with
 * recursive=false, which invokes fs_unlink() and works on plain files.
 */
export const FS_ID  = { FILE: 0, STAT: 1 };
/* img_mgmt (group 1). STATE reads the slot table and writes test/confirm
 * flags; UPLOAD streams an image into the spare slot. */
export const IMG_ID = { STATE: 0, UPLOAD: 1, ERASE: 5 };

/* mcumgr's generic result codes (mgmt_defines.h, enum mcumgr_err_t). "rc=1"
 * on its own is unactionable, and this layer is where a user meets it. */
const MGMT_ERR = [
  "ok", "unknown error", "out of memory", "invalid argument", "timeout",
  "not found", "bad state", "response too large", "not supported",
  "corrupt", "busy", "access denied", "protocol version too old",
  "protocol version too new",
];

/* Group-specific codes, sent alongside rc in an `err` map. Far more precise
 * than the generic rc, and mcumgr sends both — reading only rc throws the
 * useful half away. img_mgmt.h, enum img_mgmt_err_code_t. */
const GRP_ERR = {
  /* enum img_mgmt_err_code_t, img_mgmt.h — index is the enum value. Order
   * matters and is asserted against the header by mcuboot-image.test.mjs. */
  [1 /* IMG */]: [
    "ok",
    "unknown error",
    "flash config query failed",
    "no image in that slot",
    "image has no TLVs",
    "invalid TLV",
    "image has multiple hash TLVs",
    "invalid TLV size",
    "image has no hash TLV",
    "no free slot",
    "flash area open failed",
    "flash area read failed",
    "flash write failed",
    "flash erase failed",
    "invalid slot",
    "out of memory",
    "flash context already set",
    "flash context not set",
    "flash area device is null",
    "invalid page offset",
    "invalid offset",
    "invalid length",
    "invalid image header",
    "invalid image header magic — is this a signed image?",
    "invalid hash",
    "invalid flash address",
    "could not read the image version",
    "the running version is newer",
    "an image is already pending",
    "invalid image vector table",
    "image too large for the slot",
    "image data overran the declared length",
    "confirmation denied",
    "cannot mark the running slot for test — the uploaded image is identical " +
      "to the one already running, so there is nothing to swap",
    "active slot not known",
  ],
  /* enum fs_mgmt_err_code_t, fs_mgmt.h, also in enum order and asserted
   * against the header by fsx-mgmt.test.mjs. */
  [8 /* FS */]: [
    "ok",
    "unknown error",
    "invalid file name",
    "no such file",
    "that is a directory",
    "the file could not be opened",
    "seek failed",
    "read failed",
    "truncate failed",
    "delete failed",
    "write failed",
    "invalid offset",
    "offset is past the end of the file",
    "no such checksum type",
    "no such mount point",
    "the file system is read-only",
    "the file is empty",
    "the file could not be closed",
  ],
  /* Our own group: a positive errno, as Zephyr numbers them. */
  [64 /* FSX */]: {
    2: "no such file or directory",
    5: "input/output error",
    16: "busy",
    17: "already exists",
    22: "invalid argument",
    28: "no space left",
    90: "the directory is not empty",
    134: "not supported",
  },
};
/* FS_MGMT_ERR_FILE_NOT_FOUND */
export const FS_ERR_NOT_FOUND = 3;

/* Is this answer a refusal? There are two forms: a bare `rc`, and from
 * protocol version 1 on `err: { group, rc }` **without** an `rc` next to it.
 * Only the first was looked at once, and reading a file that was gone then
 * gave an empty file instead of an error. */
export const isSmpError = (body) =>
  !!body && typeof body === "object" && (!!body.rc || !!body.err?.rc);

/* Human-readable text for an SMP failure. `body.err` is `{ group, rc }`. */
export function describeSmpError(group, cmd, body) {
  const rc = body?.rc;
  const g = body?.err?.group;
  const grc = body?.err?.rc;
  const specific = (g !== undefined && GRP_ERR[g]?.[grc]) || null;
  const generic = rc === undefined ? null : MGMT_ERR[rc] ?? `rc=${rc}`;
  const detail = specific && generic ? `${specific} (${generic})`
    : specific ?? generic ?? `error ${grc}`;
  return `${detail} [group ${group}, cmd ${cmd}]`;
}
export const OS_ID  = { ECHO: 0, RESET: 5, INFO: 7 };
/* MGMT_ERR_ENOTSUP: the device has no such command. */
const MGMT_ERR_ENOTSUP = 8;
/* Zephyr's errno, as the firmware's `err` maps carry it. */
const ERRNO_EBUSY = 16;
export const FSX_ID = {
  LIST: 0, MKDIR: 1, RMDIR: 2, MOVE: 3, STATVFS: 4, TRIGGER_DFU: 5, STOP_DFU: 6,
  INSPECT: 7, CAPS: 8, SCAN: 9, SUBMIT_PIN: 10, BATTERY: 11, POWER_OFF: 12,
  SESSION_KEY: 13, FORGET: 14,
};

/* enum battery_source in updater/src/battery.h. Bare ints on the wire, so a
 * renumber on one side is invisible until a device reports the wrong kind of
 * measurement; battery.test.mjs holds the two together. */
export const BATTERY_SOURCE = { NONE: 0, DIVIDER: 1, PMIC: 2 };


/* Link quality bands, in dBm. The thresholds are the operator-facing point of
 * the scanner, so they live here rather than in a component: they are quoted
 * in the panel's legend, drive the meter's colour, and are asserted by
 * scanner.test.mjs. `min` is inclusive.
 *
 * These describe a *DFU*, not a connection. Legacy DFU streams a few hundred
 * KB with no resume (a loss costs the whole image), so the bar is set where a
 * transfer completes first time rather than where a link merely establishes —
 * which is why -75 is already the bottom of "workable" and not, as a phone
 * would report it, still perfectly good. */
export const RSSI_BANDS = [
  { id: "excellent", min: -70,       label: "Excellent", icon: "signal_cellular_alt" },
  { id: "good",      min: -75,       label: "Good",      icon: "signal_cellular_alt_2_bar" },
  { id: "poor",      min: -Infinity, label: "Poor",      icon: "signal_cellular_alt_1_bar" },
];

/* enum survey_kind in updater/src/survey.h. Numerically stable: on the wire.
 * 1 (BLE) and 2 (WiFi) are the parent project's and are not built here. */
export const SURVEY_KIND = { GDFU: 3 };

/* SURVEY_F_* in the same header. One bitfield rather than two optional keys,
 * because the two radios have different interesting properties and a client
 * renders one extra column per tab. */
export const SURVEY_FLAG = { DFU: 1, SECURE: 2, MATCH: 4, AUTH: 8 };

/* What a SCAN row says about the target's node key: null when it needs none,
 * else `{ challenge, fingerprint }` — 16 bytes, and 8 hex digits as the
 * password entry and INFO_UF2.TXT write them. Both are null when the beacon
 * did not carry them; an update is then not possible.
 *
 * Null is also the answer for updater firmware from before this field, so it
 * does not prove that a target has no key. */
export function targetAuth(row) {
  if (!((row?.fl ?? 0) & SURVEY_FLAG.AUTH)) return null;
  const { chal, fp } = row;
  if (chal?.length !== 16 || fp?.length !== 4) return { challenge: null, fingerprint: null };
  return {
    challenge: Uint8Array.from(chal),
    fingerprint: Array.from(fp, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase(),
  };
}

/* Which band an RSSI falls in. Anything that is not a number reads as the
 * weakest band rather than throwing: a row with no sighting yet must still
 * render, and the safe direction to be wrong is pessimistic.
 *
 * `Number(dbm)` alone is not that test — `Number(null)` and `Number("")` are
 * both 0, which is finite, above every threshold, and would paint a device
 * nobody has heard from as an excellent signal. */
export function rssiBand(dbm) {
  const weakest = RSSI_BANDS[RSSI_BANDS.length - 1];
  if (typeof dbm !== "number" || !Number.isFinite(dbm)) return weakest;
  return RSSI_BANDS.find((b) => dbm >= b.min) ?? weakest;
}

/* enum fw_transport_id in updater/src/firmware_inspect.h, as a bitmask.
 * Bits 1 and 2 are the parent project's BLE and WiFi. */
export const TRANSPORT_BIT = { GDFU: 4 };

/* enum fw_kind, same file. Numerically stable: these cross the wire.
 * 3 and 4 (ESP32 images) are the parent project's. */
/* Which application a device runs: the `app` field of fsxCaps(). Must equal
 * FSX_MGMT_APP_ID in updater/src/fsx_mgmt.h (fsx-mgmt.test.mjs).
 *
 * This client and the parent project's, Drone MeshCore Updater, find devices
 * by the same SMP service and the boards carry the same names, but the
 * firmware flashes targets over different transports. Connecting to the
 * other app's device would offer controls that send the wrong commands, so
 * each client refuses the other's. The parent's firmware answers
 * PARENT_APP_ID; its older builds answer CAPS without `app`, or have no CAPS
 * at all, and both of those are the parent too: no build of this app ever
 * shipped without the field. */
export const APP_ID = "gdfu-updater";
export const PARENT_APP_ID = "drone-meshcore-updater";
export const PARENT_URL = "https://recrof.github.io/drone_meshcore_updater/";

/* null when `caps` (fsxCaps()'s answer, or null if the command failed) is this
 * app's device; otherwise the reason to refuse it, for the status log. */
export function foreignAppReason(caps) {
  const app = caps?.app;
  if (app === APP_ID) return null;
  const what = app === undefined || app === PARENT_APP_ID
    ? "Drone MeshCore Updater firmware"
    : `firmware that calls itself "${app}"`;
  return `this device runs ${what}, not GDFU Updater. Use ${PARENT_URL} ` +
         "for it, or put GDFU Updater on it with Flash updater (USB).";
}

export const FW_KIND = { UNKNOWN: 0, NORDIC_ZIP: 1, NCS_ZIP: 2 };

/* Chunk size for the stock-SMP upload fallback. */
const SMP_UPLOAD_CHUNK = 800;

/* Largest single Bluetooth write. */
const MAX_FRAG = 240;

/* Image pieces whose whole message fits in one write. The first one also
 * carries the length and the hash. */
const ONE_WRITE_FIRST = 160;
const ONE_WRITE_NEXT  = 200;

/* An image upload starts with an erase that keeps the updater silent for up to
 * a second. A new link may give up after 720 ms. The updater asks for 4000 ms
 * 5 s after the connect (CONFIG_BT_CONN_PARAM_UPDATE_TIMEOUT), so wait past it. */
const STEADY_MS = 8000;

/* An iPhone or iPad. An iPad calls itself a Mac, but has a touch screen. */
export function isIos(nav = globalThis.navigator) {
  return /iPhone|iPad|iPod/.test(nav?.userAgent ?? "") ||
    (/Macintosh/.test(nav?.userAgent ?? "") && nav.maxTouchPoints > 1);
}

/* SMP protocol version to declare in the header. See the note where the
 * header is built — version 1 is what preserves group-specific error codes. */
const SMP_VERSION = 1;

/* How long connect({ again: true }) waits for the link. A browser may wait for
 * a device it knows without end. */
const AGAIN_MS = 20000;

export class SmpClient extends EventTarget {
  constructor() {
    super();
    this.device = null;
    this.char = null;
    /* In Bluefy on an iPhone a message split over several writes got no answer
     * (27 December 2026, first piece of an image, twice), while messages of
     * one write work. So images go in pieces of one write there: slower. */
    this.oneWrite = isIos();
    this.linkedAt = null;          // when the current link came up
    this.mtu = 20;                 // conservative default; grows on first write
    this.pending = new Map();      // seq -> { resolve, reject, timeout }
    this.seq = 0;
    this.rxBuf = new Uint8Array(0);

    this.streamCtrl = null;
    this.streamData = null;
    this.streamMaxWrite = 20;
    this.streamPending = null;     // resolver awaiting next CTRL notification
    this.streamAckedBytes = 0;

    this.logChar = null;           // live log stream, while subscribed
    this._logSink = null;
    this._onLogValue = null;

    this.dfuStatusChar = null;     // live DFU progress, subscribed on connect
    this.batteryChar = null;       // battery changes, subscribed on connect
    this._onDfuStatusValue = null;
    this._dfuStatusWarned = false;
    this.streamAckResolver = null;

    this.phase = PHASE.CHOOSE;
    this._lost = null;             // rejects a connect() whose link dropped
    this._try = 0;                 // counts connect() calls, see _open()
    this._onGone = () => this._gone();

    /* Serializes the writeValueWithoutResponse fragment stream when
     * multiple SMP requests are in flight concurrently. Without this,
     * two callers' fragments would interleave on L2CAP and the peer
     * would see a fragment mid-frame parsed as a new packet header
     * (the `unknown channel ID 0x00xx` warnings from earlier). Chained
     * promises + `.catch()` swallowing means a failed write doesn't
     * poison the queue for later requests.
     */
    this.writeQueue = Promise.resolve();
  }

  /* ---- event helpers ---- */
  log(msg, cls = "") {
    this.dispatchEvent(new CustomEvent("log", { detail: { msg, cls } }));
  }

  get connected() { return !!this.char; }

  /* ---- connection ---- */
  _setPhase(phase) {
    this.phase = phase;
    this.dispatchEvent(new CustomEvent("phase", { detail: { phase } }));
  }

  _gone() {
    this.log("disconnected", "err");
    this.char = null;
    this.streamCtrl = null;
    this.streamData = null;
    /* Drop the handle without calling stopNotifications — the link is gone
     * and the call would only throw. The firmware disables its backend on
     * disconnect anyway. */
    this.logChar = null;
    this._logSink = null;
    this.dfuStatusChar = null;
    this._onDfuStatusValue = null;
    this.batteryChar = null;
    this._onBatteryValue = null;
    this._lost?.(new Error("the updater closed the connection"));
    this.dispatchEvent(new CustomEvent("disconnected"));
  }

  /* On failure `phase` says how far it got; the caller then disconnects.
   *
   * `again` goes straight to the updater of the last connection, without the
   * browser's list. An updater that is still connected does not advertise, so
   * the list cannot show it: macOS keeps the link while the computer sleeps,
   * but the browser believes it has ended. */
  async connect({ again = false } = {}) {
    if (!again || !this.device) {
      this._setPhase(PHASE.CHOOSE);
      this.device = await navigator.bluetooth.requestDevice({
        filters: [{ services: [SMP_SERVICE] }],
        optionalServices: [SMP_SERVICE, STREAM_SERVICE, LOG_SERVICE,
                           DFU_STATUS_SERVICE, BATTERY_SERVICE],
      });
    }
    /* The same function every time: the browser hands out the same device
     * object again, and a new listener per try would report one lost link
     * several times. */
    this.device.addEventListener("gattserverdisconnected", this._onGone);

    /* An updater closes the link after a failed pairing. Not every browser is
     * known to end the call that was waiting for it. */
    const lost = new Promise((_, reject) => { this._lost = reject; });
    const mine = ++this._try;
    let timer = null;
    try {
      return await Promise.race([this._open(mine, () => clearTimeout(timer)), lost,
        ...(again ? [new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`no answer in ${AGAIN_MS / 1000} s`));
            this._try++;
            /* Newer browsers end the attempt with this. _open() sees to the
             * others. */
            this.device.gatt.disconnect();
          }, AGAIN_MS);
        })] : [])]);
    } finally {
      clearTimeout(timer);
      this._lost = null;
    }
  }

  async _open(mine, linked) {
    this._setPhase(PHASE.LINK);
    const gatt = await this.device.gatt.connect();
    if (mine !== this._try) {
      /* Given up on, and here after all. Nobody would use this link, and it
       * would keep the updater from being found. Not when a newer connect()
       * is on its way: that one shares it. */
      if (!this._lost && !this.char) gatt.disconnect();
      throw new Error("too late");
    }
    linked();
    this.gatt = gatt;
    this.linkedAt = Date.now();
    const svc = await gatt.getPrimaryService(SMP_SERVICE);
    const char = await svc.getCharacteristic(SMP_CHAR);
    /* The first thing an updater with pairing refuses to a stranger. The
     * browser then asks for the code, and this waits until that is done. */
    this._setPhase(PHASE.PAIR);
    await char.startNotifications();
    if (!gatt.connected) throw new Error("the updater closed the connection");
    this._setPhase(PHASE.SETUP);
    this.char = char;
    this.char.addEventListener("characteristicvaluechanged",
      (e) => this._onNotify(e.target.value));

    /* Optional: discover the fsx_stream service. Absent on stock SMP
     * firmwares, present on ours — used to route large uploads through
     * a byte-stream path that beats SMP's ~20 KB/s ceiling.
     */
    this.streamCtrl = null;
    this.streamData = null;
    this.streamMaxWrite = 20;
    this.streamPending = null;
    try {
      const streamSvc = await gatt.getPrimaryService(STREAM_SERVICE);
      this.streamCtrl = await streamSvc.getCharacteristic(STREAM_CTRL_CHAR);
      this.streamData = await streamSvc.getCharacteristic(STREAM_DATA_CHAR);
      await this.streamCtrl.startNotifications();
      this.streamCtrl.addEventListener("characteristicvaluechanged",
        (e) => this._onStreamNotify(e.target.value));
      this.log("fsx_stream service found — fast upload enabled", "ok");
    } catch {
      this.log("fsx_stream absent, using SMP for uploads (slower)");
    }
    this.dispatchEvent(new CustomEvent("stream", {
      detail: { available: this.hasStream() },
    }));

    /* Subscribed for the whole session, unlike the log stream. It costs one
     * notification per step and answers the question a connected browser
     * otherwise cannot: is this device in the middle of a DFU right now? */
    this._dfuStatusWarned = false;
    await this.startDfuStatus();

    this._setPhase(PHASE.READY);
    return this.device.name || "(unnamed)";
  }

  disconnect() {
    if (this.device?.gatt?.connected) this.device.gatt.disconnect();
  }

  hasStream() { return !!(this.streamCtrl && this.streamData); }

  /* ---- fsx_stream notifications ---- */
  _onStreamNotify(dv) {
    const bytes = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
    const op = bytes[0];
    /* ACKs are asynchronous flow-control signals — never gate a CTRL
     * request (START/FINISH) on them. Track the newest ACKed byte count
     * in a field so the upload loop can consult it.
     */
    if (op === STREAM_OP.ACK) {
      if (bytes.length >= 5) {
        const dv2 = new DataView(bytes.buffer, bytes.byteOffset);
        this.streamAckedBytes = dv2.getUint32(1, true);
        if (this.streamAckResolver) {
          const r = this.streamAckResolver; this.streamAckResolver = null; r();
        }
      }
      return;
    }
    /* READY / DONE / ERROR: turn-based replies to a CTRL request. */
    if (this.streamPending) {
      const cb = this.streamPending;
      this.streamPending = null;
      cb(bytes);
    }
  }

  /* Resolves the next time an ACK notification arrives (or immediately if
   * the current ACKed count is already >= `target`). Used by the upload
   * loop to throttle when it's flown too far ahead.
   */
  streamWaitForAck(target, timeoutMs = 15000) {
    if ((this.streamAckedBytes ?? 0) >= target) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const to = setTimeout(() => {
        this.streamAckResolver = null;
        reject(new Error("stream ACK timeout — link stalled?"));
      }, timeoutMs);
      this.streamAckResolver = () => { clearTimeout(to); resolve(); };
    });
  }

  /* Fire a control frame and wait for the next CTRL notification.
   * Deliberately simple — the stream protocol is strictly turn-based on
   * CTRL (START → READY, FINISH → DONE), so one pending resolver is enough.
   */
  async streamCtrlCmd(frame, timeoutMs = 15000) {
    if (!this.streamCtrl) throw new Error("stream service not available");
    const p = new Promise((resolve, reject) => {
      const to = setTimeout(() => {
        this.streamPending = null;
        reject(new Error("stream ctrl timeout"));
      }, timeoutMs);
      this.streamPending = (bytes) => { clearTimeout(to); resolve(bytes); };
    });
    await this.streamCtrl.writeValueWithResponse(frame);
    return p;
  }

  /* ---- SMP notification reassembly ---- */
  _onNotify(dv) {
    const chunk = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
    // Concatenate into the reassembly buffer.
    const merged = new Uint8Array(this.rxBuf.length + chunk.length);
    merged.set(this.rxBuf); merged.set(chunk, this.rxBuf.length);
    this.rxBuf = merged;

    // We might have zero, one, or multiple complete SMP messages queued.
    while (this.rxBuf.length >= 8) {
      const hdr = this._parseHdr(this.rxBuf);
      const total = 8 + hdr.length;
      if (this.rxBuf.length < total) return;   // wait for more fragments
      const payload = this.rxBuf.subarray(8, total);
      this.rxBuf = this.rxBuf.subarray(total);
      this._deliver(hdr, payload);
    }
  }

  _parseHdr(buf) {
    return {
      op:     buf[0] & 0x07,
      flags:  buf[1],
      length: (buf[2] << 8) | buf[3],
      group:  (buf[4] << 8) | buf[5],
      seq:    buf[6],
      cmd:    buf[7],
    };
  }

  _deliver(hdr, payload) {
    const p = this.pending.get(hdr.seq);
    if (!p) return;
    this.pending.delete(hdr.seq);
    clearTimeout(p.timeout);
    try {
      const body = CBOR.decode(payload);
      if (isSmpError(body)) {
        const err = new Error(describeSmpError(hdr.group, hdr.cmd, body));
        err.rc = body.rc;
        err.groupRc = body.err?.rc;
        p.reject(err);
      } else {
        p.resolve(body ?? {});
      }
    } catch (e) {
      p.reject(e);
    }
  }

  async request(op, group, cmd, body = {}) {
    if (!this.char) throw new Error("not connected");
    const cbor = CBOR.encode(body);
    const seq = (this.seq++) & 0xff;

    const hdr = new Uint8Array(8);
    /*
     * Byte 0 is [res:3][version:2][op:3]. Declaring **version 1** is what
     * makes group-specific errors readable.
     *
     * With CONFIG_MCUMGR_SMP_SUPPORT_ORIGINAL_PROTOCOL=y the device writes
     * `err: {group, rc}` and then, if the client spoke version 0, rewrites it
     * to a bare legacy `rc` on the way out — collapsing every img_mgmt reason
     * into rc=1, "unknown error". Sending version 1 keeps the detail, turning
     * "unknown error" into "setting test to active denied".
     *
     * Safe against older firmware: a device that does not understand version 1
     * answers MGMT_ERR_UNSUPPORTED_TOO_NEW, which is a clear message rather
     * than a wrong one.
     */
    hdr[0] = (op & 0x07) | (SMP_VERSION << 3);
    hdr[1] = 0;
    hdr[2] = (cbor.length >> 8) & 0xff;
    hdr[3] = cbor.length & 0xff;
    hdr[4] = (group >> 8) & 0xff;
    hdr[5] = group & 0xff;
    hdr[6] = seq;
    hdr[7] = cmd;

    const frame = new Uint8Array(8 + cbor.length);
    frame.set(hdr); frame.set(cbor, 8);

    const p = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(seq);
        reject(new Error(`timeout waiting for seq ${seq} (group ${group}, cmd ${cmd})`));
      }, 15000);
      this.pending.set(seq, { resolve, reject, timeout });
    });

    /* Zephyr's SMP characteristic advertises WRITE_WITHOUT_RESPONSE +
     * NOTIFY, no plain WRITE property, so we MUST use write-without-
     * response — writeValueWithResponse fails with "GATT operation failed
     * for unknown reason" on this peer.
     *
     * Chrome's writeValueWithoutResponse doesn't auto-fragment beyond a
     * single ATT Write Command, so we fragment the SMP frame here into
     * MTU-sized pieces. The device's MCUMGR_TRANSPORT_BT_REASSEMBLY config
     * stitches them back together based on the SMP header's length field.
     *
     * Chrome doesn't expose the negotiated ATT MTU to script, so we pick a
     * safe default. MAX_FRAG was bumped from 180 → 240 to send bigger ATT
     * WriteCmds and therefore fewer per-chunk Chrome calls: each
     * writeValueWithoutResponse on macOS has ~10 ms of platform-Bluetooth
     * queue latency, so 4 fragments-per-chunk instead of 5 saves ~10 ms per
     * round-trip. The 240 B cap is comfortably under the ~244 B Chrome
     * typically negotiates for ATT MTU minus the 3 B header.
     *
     * Push our fragment stream to the write queue so overlapping requests
     * (upload pipelining) don't interleave fragments on the L2CAP layer.
     */
    const doWrites = async () => {
      for (let i = 0; i < frame.length; i += MAX_FRAG) {
        /* A copy, not a view: a browser that ignores a view's offset would
         * send the start of the message again. */
        const piece = frame.slice(i, i + MAX_FRAG);
        await this.char.writeValueWithoutResponse(piece);
        if (i + MAX_FRAG < frame.length) {
          await new Promise(r => setTimeout(r, 1));
        }
      }
    };
    const myWrite = this.writeQueue.then(doWrites, doWrites);
    /* Keep the chain alive but don't propagate errors — a failed write for
     * request A shouldn't block requests B, C from writing.
     */
    this.writeQueue = myWrite.catch(() => {});
    await myWrite;
    return p;
  }

  /* ---- convenience wrappers ---- */
  fsxList(path, off = 0, count = 32) {
    return this.request(MGMT_OP.READ_REQ, GRP.FSX, FSX_ID.LIST, { path, off, count });
  }
  fsxMkdir(path) {
    return this.request(MGMT_OP.WRITE_REQ, GRP.FSX, FSX_ID.MKDIR, { path });
  }
  fsxRmdir(path, recursive = false) {
    return this.request(MGMT_OP.WRITE_REQ, GRP.FSX, FSX_ID.RMDIR, { path, recursive });
  }
  fsxMove(src, dst) {
    return this.request(MGMT_OP.WRITE_REQ, GRP.FSX, FSX_ID.MOVE, { src, dst });
  }
  fsxStatvfs(path) {
    return this.request(MGMT_OP.READ_REQ, GRP.FSX, FSX_ID.STATVFS, { path });
  }
  /* What is this file, is it intact, and could this device flash it?
   *
   * Resolves to { kind, transport, ok, flashable, reason, bytes, devtype,
   * name, version, chip }. The device reads the whole file to checksum it, so
   * this is not free — call it when a file arrives or when the user asks
   * about one, not while rendering a list. It answers MGMT_ERR_EBUSY (10)
   * during a DFU, which the caller should treat as "ask later", not "bad
   * file". */
  fsxInspect(path) {
    return this.request(MGMT_OP.READ_REQ, GRP.FSX, FSX_ID.INSPECT, { path });
  }
  /* Which transports this build has, as a bitmask of TRANSPORT_BIT.
   *
   * Asked rather than tabulated. The client used to carry its own copy of the
   * firmware's transport table, kept honest by a test; a copy that cannot
   * exist cannot drift. Firmware without this command answers with an error,
   * which the caller reads as "Bluetooth only" — every build ever shipped has
   * had BLE, and that assumption warns rather than falsely reassures. */
  fsxCaps() {
    return this.request(MGMT_OP.READ_REQ, GRP.FSX, FSX_ID.CAPS, {});
  }
  /* Forget every paired device. The updater answers first, then closes this
   * link. Error code 8 (not supported): firmware without pairing. */
  fsxForget() {
    return this.request(MGMT_OP.WRITE_REQ, GRP.FSX, FSX_ID.FORGET, {});
  }
  /* Read the battery, on a board that has one to read.
   *
   * Resolves to `{ src, mv, pct, chg?, ext? }`. `src` of BATTERY_SOURCE.NONE
   * is a complete, successful answer — this board cannot measure a battery —
   * and `mv`/`pct` are then absent. Three of the six boards are in that state
   * and it is a hardware fact, so it must not be rendered as a failure.
   *
   * **`chg` and `ext` are absent when the device cannot tell, and absent is
   * not false.** A resistor divider sees a voltage and nothing else: a full
   * cell on USB reads exactly like a full cell running itself flat. Only the
   * nPM1300 boards answer them. Render a missing one as unknown — showing "on
   * battery" for a device that is plugged in is a worse lie than showing
   * nothing, because it is the one an operator would act on.
   *
   * Firmware predating this command answers with an error, which the caller
   * reads the same as "no battery hardware": older builds genuinely could not
   * report one, so the two are the same fact from the outside.
   */
  fsxBattery() {
    return this.request(MGMT_OP.READ_REQ, GRP.FSX, FSX_ID.BATTERY, {});
  }
  /* Start a run. `addr` is optional and switches to manual mode: reach that
   * exact target (a GDFU target ID, as fsxScan() returned it) instead of
   * taking whatever passes the mapping and `min_rssi`. Pass it back verbatim:
   * the string format is the firmware's own.
   *
   * `withKey` promises session keys for every try (fsxKeyWanted(), then
   * fsxOfferKeys()), and the run sends nothing unsealed. Firmware from before
   * SESSION_KEY would ignore the flag and send the update unsealed, so it is
   * asked first and refused here.
   *
   * `detailed` asks for a detailed log of this run. Older firmware ignores it.
   *
   * Rejects when the run did not start. */
  async fsxTriggerDfu(path, addr = "", withKey = false, detailed = false) {
    const req = { path };
    if (detailed) req.detail = true;
    if (addr) req.addr = addr;
    if (withKey) {
      try {
        await this.fsxKeyWanted();
      } catch (e) {
        if (e.rc !== MGMT_ERR_ENOTSUP) throw e;
        throw new Error("this updater's firmware cannot use a key yet — update it first");
      }
      req.key = true;
    }
    try {
      return await this.request(MGMT_OP.WRITE_REQ, GRP.FSX, FSX_ID.TRIGGER_DFU, req);
    } catch (e) {
      if (e.groupRc === undefined) throw e;
      throw new Error(e.groupRc === ERRNO_EBUSY
        ? "the updater is busy with another run"
        : `the updater did not start: ${e.message}`);
    }
  }
  /* Is a run waiting for session keys? Resolves to null, or to
   * `{ id, challenge, fingerprint }` with the last two as targetAuth() has
   * them. The status record's STATE.AWAITING_KEY is the cue to ask. */
  async fsxKeyWanted() {
    const r = await this.request(MGMT_OP.READ_REQ, GRP.FSX, FSX_ID.SESSION_KEY, {});
    if (!r?.wanted) return null;
    return { id: r.id, ...targetAuth({ fl: SURVEY_FLAG.AUTH, chal: r.chal, fp: r.fp }) };
  }
  /* Hand over the session keys for one try: `id` and `challenge` from
   * fsxKeyWanted(), a `nonce` of 8 new random bytes, and `enc` and `mac`
   * derived from the node key and those. **Never the node key itself**: this
   * link is not encrypted.
   *
   * Resolves to false when the challenge has passed or no run is waiting: ask
   * fsxKeyWanted() again and derive new ones. */
  async fsxOfferKeys({ id, challenge, nonce, enc, mac }) {
    for (const [name, b, n] of [["challenge", challenge, 16], ["nonce", nonce, 8],
                                ["enc", enc, 16], ["mac", mac, 16]]) {
      if (!(b instanceof Uint8Array) || b.length !== n) throw new Error(`${name} must be ${n} bytes`);
    }
    const r = await this.request(MGMT_OP.WRITE_REQ, GRP.FSX, FSX_ID.SESSION_KEY,
                                 { id, chal: challenge, nonce, enc, mac });
    return r?.taken === true;
  }
  /* Survey the air. Resolves to
   * `{ kind, kinds, scanning, total, truncated,
   *    entries: [{ id, name, rssi, best, n, ch, fl, chal?, fp? }] }`.
   * `chal` and `fp` belong to a target with a node key: see targetAuth().
   *
   * `kind` selects the radio (SURVEY_KIND). `kinds` comes back as the bitmask
   * of radios this build has (GDFU only where the SX1262 answered at boot),
   * rather than a board table kept here — the same reasoning as fsxCaps().
   * Only one survey runs at a time and none during a DFU.
   *
   * A write, because asking is what starts the radio. Calling it repeatedly
   * with `on: true` is how a client keeps the survey alive — the firmware
   * stops one that nobody has polled for a few seconds, so an abandoned tab
   * cannot leave the radio scanning. Call once with `on: false` when done.
   *
   * Answers MGMT_ERR_EBUSY (10) while a DFU owns the radio. */
  fsxScan(on = true, kind = SURVEY_KIND.BLE, off = 0, count = 12, reset = false) {
    return this.request(MGMT_OP.WRITE_REQ, GRP.FSX, FSX_ID.SCAN,
                        { on, kind, off, count, reset });
  }
  /* Every entry the survey holds, following `truncated` across pages.
   *
   * The firmware caps a response at what fits one SMP buffer, so a busy room
   * needs more than one round trip. Only the first request arms the scan;
   * the rest are pure reads of the same table. */
  async fsxScanAll(on = true, kind = SURVEY_KIND.BLE, reset = false) {
    /* Only the first request may carry `reset`. The follow-ups below are
     * pages of the same table, and a reset on one of them would empty it
     * halfway through reading it. */
    const first = await this.fsxScan(on, kind, 0, 12, reset);
    const entries = [...(first.entries ?? [])];
    let guard = 8;
    while (first.truncated && entries.length < (first.total ?? 0) && guard-- > 0) {
      const more = await this.fsxScan(true, kind, entries.length, 12, false);
      const got = more.entries ?? [];
      if (!got.length) break;
      entries.push(...got);
      if (!more.truncated) break;
    }
    return { ...first, entries };
  }
  /* Stop a run and clear the status back to IDLE. Resolves to
   * `{ stopped: bool }` — false meaning nothing was running, which is a
   * normal outcome and not an error, so callers never have to check first. */
  fsxStopDfu() {
    return this.request(MGMT_OP.WRITE_REQ, GRP.FSX, FSX_ID.STOP_DFU, {});
  }
  /* --- live log stream ------------------------------------------------
   *
   * Subscribing is what switches the firmware backend on; it emits nothing
   * while nobody is listening. Notifications carry raw text, split at
   * whatever boundary fits an ATT payload — NOT at line boundaries — so the
   * caller has to reassemble. Doing that here keeps every consumer from
   * getting it subtly wrong.
   */
  async startLogStream(onText) {
    if (this.logChar) return true;
    if (!this.gatt?.connected) throw new Error("not connected");
    try {
      const svc = await this.gatt.getPrimaryService(LOG_SERVICE);
      this.logChar = await svc.getCharacteristic(LOG_CHAR);
    } catch {
      /* Firmware predating log_stream.c. Not an error — the viewer offers to
       * re-read the file instead. */
      this.logChar = null;
      return false;
    }
    this._logSink = onText;
    this._onLogValue = (e) => {
      const text = new TextDecoder("utf-8", { fatal: false })
        .decode(e.target.value.buffer ?? e.target.value);
      this._logSink?.(text);
    };
    this.logChar.addEventListener("characteristicvaluechanged", this._onLogValue);
    await this.logChar.startNotifications();
    this.log("live log stream started", "ok");
    return true;
  }

  async stopLogStream() {
    const c = this.logChar;
    if (!c) return;
    this.logChar = null;
    this._logSink = null;
    try { await c.stopNotifications(); } catch { /* link already gone */ }
    if (this._onLogValue) c.removeEventListener("characteristicvaluechanged", this._onLogValue);
    this._onLogValue = null;
  }

  /* --- live DFU status -------------------------------------------------
   *
   * Unlike the log stream, this is subscribed for the whole session: it is
   * cheap (one small notification per step, throttled by the firmware) and
   * it is the only thing that tells a connected browser whether the device
   * is mid-transfer. Absent on firmware predating src/dfu_status.c, which is
   * not an error — the UI simply shows nothing.
   */
  async startDfuStatus() {
    if (this.dfuStatusChar) return true;
    if (!this.gatt?.connected) throw new Error("not connected");
    try {
      const svc = await this.gatt.getPrimaryService(DFU_STATUS_SERVICE);
      this.dfuStatusChar = await svc.getCharacteristic(DFU_STATUS_CHAR);
    } catch {
      this.dfuStatusChar = null;
      return false;
    }
    this._onDfuStatusValue = (e) => this._emitDfuStatus(e.target.value);
    this.dfuStatusChar.addEventListener("characteristicvaluechanged",
      this._onDfuStatusValue);
    await this.dfuStatusChar.startNotifications();

    /* Read once. A DFU can sit in one state for most of a minute, so a
     * browser that connects mid-transfer would otherwise show nothing at all
     * until the step changed. This is why the characteristic is readable. */
    try {
      this._emitDfuStatus(await this.dfuStatusChar.readValue());
    } catch { /* notifications will fill it in */ }
    return true;
  }

  /*
   * Subscribe to battery changes.
   *
   * Subscribed for the whole session like the DFU status, and for the same
   * reason: it is cheap. The firmware only notifies when the reading actually
   * moves — a charger in or out, or a voltage step past its threshold — so on
   * a device sitting still this is silent for hours.
   *
   * Absent on firmware predating src/battery_status.c, which is not an error:
   * the caller falls back to polling fsxBattery(), which is what every build
   * before this one did.
   */
  async startBatteryStatus() {
    if (this.batteryChar) return true;
    if (!this.gatt?.connected) throw new Error("not connected");
    try {
      const svc = await this.gatt.getPrimaryService(BATTERY_SERVICE);
      this.batteryChar = await svc.getCharacteristic(BATTERY_CHAR);
    } catch {
      this.batteryChar = null;
      return false;
    }
    this._onBatteryValue = (e) => this._emitBattery(e.target.value);
    this.batteryChar.addEventListener("characteristicvaluechanged", this._onBatteryValue);
    await this.batteryChar.startNotifications();

    /* The firmware pushes the current reading on subscribe, so no read is
     * needed here — but one costs nothing and closes the gap if that ever
     * changes. The characteristic is readable precisely so this works. */
    try {
      this._emitBattery(await this.batteryChar.readValue());
    } catch { /* the subscribe push will fill it in */ }
    return true;
  }

  async stopBatteryStatus() {
    const c = this.batteryChar;
    if (!c) return;
    this.batteryChar = null;
    try { await c.stopNotifications(); } catch { /* link already gone */ }
    if (this._onBatteryValue) {
      c.removeEventListener("characteristicvaluechanged", this._onBatteryValue);
    }
    this._onBatteryValue = null;
  }

  _emitBattery(dv) {
    /* parseBattery returns null for "no battery hardware", an unknown version
     * or a short record. All three mean the same thing to a UI — show
     * nothing — so they are one event with a null payload rather than three
     * cases the caller has to learn. */
    let battery = null;
    try {
      battery = parseBattery(dv);
    } catch { battery = null; }
    this.dispatchEvent(new CustomEvent("battery", { detail: battery }));
  }

  async stopDfuStatus() {
    const c = this.dfuStatusChar;
    if (!c) return;
    this.dfuStatusChar = null;
    try { await c.stopNotifications(); } catch { /* link already gone */ }
    if (this._onDfuStatusValue) {
      c.removeEventListener("characteristicvaluechanged", this._onDfuStatusValue);
    }
    this._onDfuStatusValue = null;
  }

  _emitDfuStatus(dv) {
    const bytes = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
    let status;
    try {
      status = parseDfuStatus(bytes);
    } catch (e) {
      /* Once per connection. A version mismatch would otherwise repeat the
       * same message for every notification of a whole transfer. */
      if (!this._dfuStatusWarned) {
        this._dfuStatusWarned = true;
        this.log(e.message, "err");
      }
      return;
    }
    this.dispatchEvent(new CustomEvent("dfustatus", { detail: { status } }));
  }

  /* Which board is this?
   *
   * `format: "i"` asks os_mgmt's info command for the hardware platform alone,
   * and since Zephyr 4.3 that is the **full board target** — "rak4631/nrf52840",
   * "xiao_ble/nrf52840/wio" — the same string the build knows itself
   * by. No custom protocol, and nRF Connect Device Manager can read it too.
   *
   * This is what stops a cross-board update. MCUboot validates an image's
   * signature, not its architecture, and every board here signs with the same
   * key, so an image for the wrong part verifies, swaps in, and fails to boot.
   * Nothing on the device side can catch that; the client has to.
   *
   * Returns null on firmware without CONFIG_MCUMGR_GRP_OS_INFO rather than
   * throwing — that is an older build, not an error.
   */
  async osBoard() {
    try {
      const r = await this.request(MGMT_OP.READ_REQ, GRP.OS, OS_ID.INFO, { format: "i" });
      const out = (r?.output ?? "").trim();
      return out || null;
    } catch {
      return null;
    }
  }

  /* Standard mcumgr OS group reset. Available whenever the firmware is built
   * with CONFIG_REBOOT=y, which registers OS_MGMT_ID_RESET. */
  osReset() {
    return this.request(MGMT_OP.WRITE_REQ, GRP.OS, OS_ID.RESET, {});
  }
  /* Switch the updater off until its wake key or RESET (fsx_mgmt.h,
   * FSX_MGMT_ID_POWER_OFF). Resolves to `{ delay_ms, wake? }` — `wake` names
   * the key, absent when only RESET wakes the board — and the link drops
   * `delay_ms` later, which is the outcome asked for, not a lost link.
   *
   * Rejects with rc 10 (busy) while a DFU runs or this client's scan is
   * running, and rc 8 (not supported) from firmware that predates it. */
  fsxPowerOff() {
    return this.request(MGMT_OP.WRITE_REQ, GRP.FSX, FSX_ID.POWER_OFF, {});
  }
  /* --- img_mgmt: updating this device's own firmware -------------------
   *
   * MCUboot does not do BLE DFU — it is a bootloader that swaps slots at
   * reset. The over-the-air half is this group riding the same SMP transport
   * everything else here uses.
   *
   * The sequence, and why it is four steps rather than one:
   *
   *   1. imgUpload()      streams the signed image into the spare slot
   *   2. imgSetPending()  marks it "test": MCUboot swaps it in on next boot
   *   3. osReset()        reboot into it
   *   4. imgConfirm()     make it permanent
   *
   * Step 4 is the safety net and must stay a separate, deliberate act. An
   * image that boots but never gets confirmed is **reverted** by MCUboot on
   * the following reset, so an update that comes up broken enough to lose
   * Bluetooth undoes itself. Confirming during step 2 would throw that away.
   */
  imgState() {
    return this.request(MGMT_OP.READ_REQ, GRP.IMG, IMG_ID.STATE, {});
  }

  /* `hash` is the image's SHA-256 as reported by imgState(). Omitting it
   * confirms the currently running image, which is how step 4 works after a
   * reboot has already made the new image active. */
  imgSetState(hash, confirm) {
    const req = { confirm: !!confirm };
    if (hash) req.hash = hash;
    return this.request(MGMT_OP.WRITE_REQ, GRP.IMG, IMG_ID.STATE, req);
  }
  imgSetPending(hash) { return this.imgSetState(hash, false); }
  imgConfirm(hash = null) { return this.imgSetState(hash, true); }
  imgErase(slot = 1) {
    return this.request(MGMT_OP.WRITE_REQ, GRP.IMG, IMG_ID.ERASE, { slot });
  }

  imgUploadChunk(off, data, total, sha) {
    const req = { image: 0, off, data };
    if (off === 0) {
      req.len = total;
      /* Lets the target detect a resumed or mismatched upload itself rather
       * than trusting our offset bookkeeping. */
      if (sha) req.sha = sha;
    }
    return this.request(MGMT_OP.WRITE_REQ, GRP.IMG, IMG_ID.UPLOAD, req);
  }

  /**
   * Stream a signed image into the spare slot.
   *
   * Always plain SMP, never fsx_stream: that service writes to the
   * filesystem, and this has to land in a flash partition through the
   * device's own image manager. Roughly 10 KB/s, so ~30 s for a 280 KB image.
   *
   * The target dictates progress — it replies with the offset it wants next,
   * which is how a rejected or re-sent chunk self-corrects.
   */
  async imgUpload(bytes, onProgress = null) {
    const sha = await sha256(bytes);
    const wait = this.linkedAt === null ? 0 : this.linkedAt + STEADY_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, Math.min(wait, STEADY_MS)));
    let off = 0;
    let stalls = 0;
    while (off < bytes.length) {
      const size = !this.oneWrite ? SMP_UPLOAD_CHUNK : off === 0 ? ONE_WRITE_FIRST : ONE_WRITE_NEXT;
      const slice = bytes.subarray(off, Math.min(off + size, bytes.length));
      const r = await this.imgUploadChunk(off, slice, bytes.length, off === 0 ? sha : null);
      const next = typeof r.off === "number" ? r.off : off + slice.length;
      /* A target that keeps asking for the same offset will otherwise spin
       * here forever, looking like a very slow upload. */
      if (next <= off) {
        if (++stalls > 3) {
          throw new Error(`upload stuck at offset ${off} — the target keeps asking for the same chunk`);
        }
      } else {
        stalls = 0;
      }
      off = next;
      if (onProgress) onProgress(off / bytes.length);
    }
    return off;
  }

  fsUploadChunk(name, off, data, len /* total file len, only on off==0 */) {
    const req = { name, off, data };
    if (off === 0) req.len = len;
    return this.request(MGMT_OP.WRITE_REQ, GRP.FS, FS_ID.FILE, req);
  }
  fsDownloadChunk(name, off) {
    return this.request(MGMT_OP.READ_REQ, GRP.FS, FS_ID.FILE, { name, off });
  }

  /* ---- whole-file helpers -----------------------------------------
   * These are the API the UI actually wants. Unlike the old inline
   * versions they *throw* on failure rather than logging and returning,
   * so callers can distinguish "saved" from "silently didn't".
   * ------------------------------------------------------------------ */

  /* Read an entire file. `onProgress(fraction 0..1)` is optional and only
   * fires once the peer has told us the total length.
   */
  async readFile(path, onProgress = null) {
    let off = 0;
    let total = null;
    const parts = [];
    for (;;) {
      const r = await this.fsDownloadChunk(path, off);
      if (r.data) parts.push(r.data);
      if (total === null && typeof r.len === "number") total = r.len;
      const nread = r.data ? r.data.length : 0;
      off += nread;
      if (total !== null && onProgress) onProgress(Math.min(1, off / total));
      if (total !== null && off >= total) break;
      if (nread === 0) break;
    }
    const merged = new Uint8Array(parts.reduce((n, c) => n + c.length, 0));
    let p = 0; for (const c of parts) { merged.set(c, p); p += c.length; }
    return merged;
  }

  /* Write an entire file, preferring fsx_stream when the peer offers it. */
  async writeFile(path, bytes, onProgress = null) {
    return this.hasStream()
      ? this._writeFileStream(path, bytes, onProgress)
      : this._writeFileSmp(path, bytes, onProgress);
  }

  /* --------- fast path: fsx_stream ---------
   * 1. START on CTRL, wait for READY (gets max_data_per_write from server).
   * 2. Fire DATA writes as fast as Chrome's write queue accepts them; each
   *    write carries up to max_data bytes of raw file content. No per-chunk
   *    ACK — BLE LL guarantees in-order delivery.
   * 3. FINISH on CTRL, wait for DONE.
   */
  async _writeFileStream(path, buf, onProgress) {
    /* Reset ACK tracking for this session so a stale value from a previous
     * upload doesn't confuse the throttle.
     */
    this.streamAckedBytes = 0;
    this.streamAckResolver = null;
    try {
      /* Build START frame: op(1) | name_len(1) | name | total(u32-le) */
      const nameBytes = new TextEncoder().encode(path);
      if (nameBytes.length > 128) throw new Error("path too long");
      const start = new Uint8Array(1 + 1 + nameBytes.length + 4);
      start[0] = STREAM_OP.START;
      start[1] = nameBytes.length;
      start.set(nameBytes, 2);
      new DataView(start.buffer).setUint32(2 + nameBytes.length, buf.length, true);

      const ready = await this.streamCtrlCmd(start);
      if (ready[0] !== STREAM_OP.READY || ready[1] !== 0) {
        throw new Error(`stream START rejected (op=0x${ready[0].toString(16)} rc=${ready[1]})`);
      }
      const readyDv = new DataView(ready.buffer, ready.byteOffset);
      const maxWrite    = readyDv.getUint16(2, true);
      const ackInterval = readyDv.getUint32(4, true);
      this.streamMaxWrite = maxWrite;

      /* Send window: how far ahead of the last ACK we're allowed to fly.
       * Larger = better link utilisation but higher risk of Chrome's
       * platform queue overflowing (writes silently dropped). 2× the
       * server's ACK interval means we'll queue up to ~2 ACK-worths of data
       * before pausing for an ACK — sits nicely between "always blocked"
       * and "flooding the queue."
       */
      const WINDOW = ackInterval * 2;

      let off = 0;
      while (off < buf.length) {
        /* Backpressure: don't get more than WINDOW bytes ahead of the last
         * ACK. When we're at the ceiling, wait for the next ACK before
         * firing more writes.
         */
        if (off - this.streamAckedBytes >= WINDOW) {
          await this.streamWaitForAck(off - WINDOW + ackInterval);
        }
        const slice = buf.slice(off, off + maxWrite);   /* a copy, as in request() */
        await this.streamData.writeValueWithoutResponse(slice);
        off += slice.length;
        if (onProgress) onProgress(off / buf.length);
      }

      /* FINISH → DONE. The device flushes the file, unlinks on failure,
       * arms the DFU state machine if the path ends in .zip.
       * Long timeout: the last few writes may still be draining.
       */
      const done = await this.streamCtrlCmd(new Uint8Array([STREAM_OP.FINISH]), 30000);
      const written = done[0] === STREAM_OP.DONE
        ? new DataView(done.buffer, done.byteOffset).getUint32(2, true) : null;
      if (written !== null && written !== buf.length) {
        /* A short write means the file on flash is truncated — that is
         * data loss, not a warning. Surface it as a failure so callers
         * don't report success for a corrupt file. Asked before `rc`, which
         * newer firmware sets as well, having deleted the file.
         */
        throw new Error(`short write: server stored ${written} of ${buf.length} B (lost fragment)`);
      }
      if (written === null || done[1] !== 0) {
        throw new Error(`stream FINISH failed (op=0x${done[0].toString(16)} rc=${done[1]})`);
      }
      return written;
    } catch (e) {
      /* Best-effort ABORT so the server-side session doesn't linger. */
      try {
        await this.streamCtrl.writeValueWithoutResponse(new Uint8Array([STREAM_OP.ABORT]));
      } catch { /* ignore — link may already be gone */ }
      throw e;
    }
  }

  /* --------- fallback: stock SMP fs_mgmt ---------
   * Sequential 800-B chunks via SMP FILE/UPLOAD. Kept as fallback for any
   * peer that doesn't advertise the fsx_stream service (e.g. stock Zephyr
   * smp_svr sample).
   */
  async _writeFileSmp(path, buf, onProgress) {
    let off = 0;
    while (off < buf.length) {
      const slice = buf.subarray(off, Math.min(off + SMP_UPLOAD_CHUNK, buf.length));
      const r = await this.fsUploadChunk(path, off, slice, buf.length);
      if (typeof r.off === "number") off = r.off;
      else off += slice.length;
      if (onProgress) onProgress(off / buf.length);
    }
    return off;
  }
}

/* SHA-256 as a Uint8Array. Web Crypto needs a secure context, which Web
 * Bluetooth already requires, so this is always available here. */
async function sha256(bytes) {
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(d);
}
