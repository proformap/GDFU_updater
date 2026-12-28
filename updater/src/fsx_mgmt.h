#pragma once

/*
 * fsx_mgmt — SMP "filesystem extensions" group.
 *
 * A custom mcumgr group that fills the gaps left by stock fs_mgmt
 * (group 8) — specifically: directory listing, mkdir, rmdir, move,
 * and statvfs. Runs alongside fs_mgmt; both are safe to enable at
 * the same time. Existing SMP clients (nRF Connect Device Manager,
 * AuTerm, mcumgr CLI) that don't know this group are unaffected —
 * they keep using fs_mgmt for upload/download as normal.
 *
 * Group ID: MGMT_GROUP_ID_PERUSER (64) — the canonical starting
 * point Zephyr reserves for vendor/application groups.
 *
 * Wire format is CBOR, same as every other SMP group.
 *
 * ---- Command reference ---------------------------------------
 *
 *   ID 0  READ   list      { path:tstr, off:uint?, count:uint? }
 *                      ->  { entries: [ { name:tstr, size:uint,
 *                                         type:uint }, ... ],
 *                            truncated:bool }
 *                          type: 0 = regular file, 1 = directory
 *                          `off`/`count` paginate large directories.
 *
 *   ID 1  WRITE  mkdir     { path:tstr }
 *                      ->  {}
 *
 *   ID 2  WRITE  rmdir     { path:tstr, recursive:bool? }
 *                      ->  {}
 *                          recursive=true also unlinks children
 *                          (equivalent to rm -rf).
 *
 *   ID 3  WRITE  move      { src:tstr, dst:tstr }
 *                      ->  {}
 *                          rename or move; both paths on same FS.
 *
 *   ID 4  READ   statvfs   { path:tstr }
 *                      ->  { bsize:uint, frsize:uint,
 *                            blocks:uint, bfree:uint }
 *                          bytes_free = frsize * bfree
 *                          bytes_total = frsize * blocks
 *
 * All handlers return standard MGMT_ERR_* codes for framing errors;
 * filesystem errors surface as an "rc" field via smp_add_cmd_err()
 * with the negated Zephyr errno as the value (matches how stock
 * fs_mgmt reports errors so clients handle them uniformly).
 */

#include <zephyr/mgmt/mcumgr/mgmt/mgmt_defines.h>

#define FSX_MGMT_GROUP_ID MGMT_GROUP_ID_PERUSER

/* Which application answers this group; the `app` field of CAPS. Held to
 * APP_ID in web/js/lib/smp-client.js by fsx-mgmt.test.mjs. Never change it:
 * deployed clients refuse a device whose ID they do not know. */
#define FSX_MGMT_APP_ID "gdfu-updater"

enum fsx_mgmt_cmd {
	FSX_MGMT_ID_LIST        = 0,
	FSX_MGMT_ID_MKDIR       = 1,
	FSX_MGMT_ID_RMDIR       = 2,
	FSX_MGMT_ID_MOVE        = 3,
	FSX_MGMT_ID_STATVFS     = 4,
	/* WRITE { path:tstr, addr:tstr? } — start a DFU of the `.zip` at
	 * `path`. Returns at once; the run happens on the dfu_runner thread and
	 * reports through the DFU status service.
	 *
	 * `path` empty or absent selects auto-flash (`ble_firmware_mapping`
	 * picks the package once a target is found).
	 *
	 * `addr` is optional and pins the run to one target: the `id` of a
	 * SCAN row, passed back verbatim (a GDFU target ID). `min_rssi` does
	 * not apply to a pinned run — the operator chose this one, and a weak
	 * target is usually why they went looking.
	 */
	FSX_MGMT_ID_TRIGGER_DFU = 5,

	/* STOP_DFU (write): end the run in progress and clear the status back
	 * to IDLE.
	 *
	 *   req: {}                     (no fields)
	 *   rsp: { "stopped": bool }    true if a run was actually ended
	 *
	 * `stopped: false` means nothing was running. That is not an error —
	 * the sticky DONE/FAILED from the previous run was still cleared — so
	 * a client may send this unconditionally whenever it wants a clean
	 * slate, without first asking whether a run is in flight.
	 */
	FSX_MGMT_ID_STOP_DFU    = 6,

	/* READ { path:tstr } — say what a file is, whether it is intact, and
	 * whether this build could flash it.
	 *
	 *   rsp: { "kind":uint, "transport":uint, "ok":bool, "flashable":bool,
	 *          "reason":tstr, "bytes":uint,
	 *          "devtype":uint }           (legacy packages)
	 *
	 * The client asks the same questions before uploading, because that is
	 * the only place a bad file can be refused before the transfer is
	 * spent. This is the authority afterwards: files also arrive over
	 * plain SMP (e.g. nRF Connect Device Manager), which will never run the
	 * web client's checks, and a file may predate them entirely.
	 *
	 * Reads the whole file to checksum it — roughly a second per 500 KB —
	 * and returns MGMT_ERR_EBUSY while a DFU is running, because it
	 * borrows the same archive handle the transfer is using.
	 */
	FSX_MGMT_ID_INSPECT     = 7,

	/* READ {} — what this build is and can do.
	 *
	 *   rsp: { "app":tstr, "transports":uint, "paired":uint? }
	 *
	 * `app` is FSX_MGMT_APP_ID: which application this is. This firmware
	 * and its parent, Drone MeshCore Updater, share the SMP service, the
	 * board names and this command group, but not their transports, and
	 * each web client refuses the other's devices by this field. The parent
	 * answers "drone-meshcore-updater"; its builds before the field existed
	 * answer without it, so a missing `app` is the parent, never this.
	 *
	 * `transports` is a bitmask of enum fw_transport_id. It exists so the
	 * client does not keep its own copy of the transport table.
	 *
	 * `paired` is how many devices are paired. Only firmware with Bluetooth
	 * pairing (CONFIG_APP_BT_PAIRING) sends it, and that firmware answers
	 * nobody else. So it also says that this link is protected; without it,
	 * the link is open to anyone nearby.
	 */
	FSX_MGMT_ID_CAPS        = 8,

	/* SCAN (write): survey the air and report what the radio can hear.
	 *
	 *   req: { "on":bool, "kind":uint?, "reset":bool?, "off":uint?,
	 *          "count":uint? }
	 *   rsp: { "kind":uint, "kinds":uint, "scanning":bool, "total":uint,
	 *          "truncated":bool,
	 *          "entries": [ { "id":tstr, "name":tstr, "rssi":int,
	 *                         "best":int, "n":uint, "ch":uint,
	 *                         "fl":uint }, ... ] }
	 *
	 * `kind` is enum survey_kind; only 3 (GDFU beacons) exists in this
	 * build. `kinds` is the bitmask of kinds this device can run, 0 when
	 * the SX1262 did not answer at boot.
	 *
	 * **No survey runs during a DFU**: the transfer needs the radio, so
	 * asking during a run returns EBUSY.
	 *
	 * `reset` empties the table before scanning. A poll must not do that —
	 * `best` and the sighting count are accumulated history — but a manual
	 * refresh must, or it answers "what is out there now" with everything
	 * heard since the survey began, none of which ever ages out.
	 *
	 * A **write**, not a read, because asking is what starts the radio.
	 * One command arms, polls and disarms: `on:true` starts or refreshes,
	 * `on:false` stops. A running survey also stops itself if nobody polls
	 * for a few seconds, so a browser tab that closes cannot leave the
	 * radio scanning until the next reboot.
	 *
	 * Nothing is filtered by `min_rssi`: a survey exists to show why an
	 * automatic search found nothing, and the weak target is the
	 * interesting one.
	 *
	 * `rssi` is the latest beacon and `best` the strongest of the survey.
	 * `n` counts beacons, `ch` is the board ID and `fl` is SURVEY_F_*.
	 *
	 * Entries come back in **insertion order** and the client sorts them;
	 * see survey_get() for why signal order would corrupt pagination.
	 */
	FSX_MGMT_ID_SCAN        = 9,

	/* Reserved: SUBMIT_PIN, BLE pairing, not in this build. Kept so the
	 * other IDs match the parent project. */
	FSX_MGMT_ID_SUBMIT_PIN  = 10,

	/* READ {} — the battery, on a board that can measure one.
	 *
	 *   rsp: { "src":uint, "mv":uint, "pct":uint,
	 *          "chg":bool?, "ext":bool? }
	 *
	 * `src` is enum battery_source: 0 none, 1 resistor divider, 2 PMIC. Zero
	 * is the whole answer — `mv` and `pct` are absent — and it is a hardware
	 * fact rather than a failure, so it comes back as a successful response
	 * and not an error. Three of the six boards are in that state.
	 *
	 * `chg` (charging now) and `ext` (external power attached) are **absent
	 * when the board cannot tell**, which is not the same as false and must
	 * not be rendered as it. A bare divider sees a voltage and nothing else:
	 * a full cell on USB and a full cell on its own read identically, so
	 * guessing would put a plug icon on a device that is running itself flat.
	 * Only the nPM1300 boards answer these.
	 *
	 * `pct` is inferred from `mv` against a LiPo curve and sags under load —
	 * see battery.h. Both are sent because the voltage is the one a
	 * multimeter can contradict, and a divider ratio is the one part of this
	 * that no test can check.
	 *
	 * A read, and cheap: a few milliseconds of ADC or I2C. Safe to poll, but
	 * there is nothing to poll *for* during a DFU — the client asks on
	 * connect and on a timer, not per progress notification.
	 */
	FSX_MGMT_ID_BATTERY     = 11,

	/* FORGET (write): forget every paired device, the caller included. The
	 * ID is this project's choice, not the parent's; 12 and 13 are left
	 * free for a power-off and for the keys of protected targets.
	 *
	 *   req: {}   rsp: {}
	 *
	 * The answer comes first, then the link closes. Each phone or computer
	 * has to forget the updater too before it can pair again. ENOTSUP on
	 * firmware without pairing, and on firmware older than this command.
	 */
	FSX_MGMT_ID_FORGET      = 14,
};

/* Directory entry type constants used in `list` response. */
enum fsx_entry_type {
	FSX_ENTRY_FILE = 0,
	FSX_ENTRY_DIR  = 1,
};
