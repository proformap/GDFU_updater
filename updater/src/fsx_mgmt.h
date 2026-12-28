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
	/* WRITE { path:tstr, addr:tstr?, key:bool?, detail:bool? } — start a DFU of
	 * the `.zip` at `path`. Returns at once; the run happens on the dfu_runner thread and
	 * reports through the DFU status service.
	 *
	 * `path` empty or absent selects auto-flash (`ble_firmware_mapping`
	 * picks the package once a target is found).
	 *
	 * `addr` is optional and pins the run to one target: the `id` of a
	 * SCAN row, passed back verbatim (a GDFU target ID). `min_rssi` does
	 * not apply to a pinned run — the operator chose this one, and a weak
	 * target is usually why they went looking.
	 *
	 * `key:true` says that the client holds the target's node key and will
	 * answer every request for session keys (SESSION_KEY below). The run
	 * then sends nothing unsealed. Needs `addr`; `err` EINVAL without it.
	 * **Firmware from before SESSION_KEY ignores `key` and would start an
	 * unsealed run**, so a client reads SESSION_KEY first.
	 *
	 * `detail:true` logs every loss and every signal value, for this run
	 * only. Firmware from before it ignores it, and always logs every loss.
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
	 *                         "fl":uint, "chal":bstr?,
	 *                         "fp":bstr? }, ... ] }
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
	 * `chal` (16 bytes) and `fp` (4) come only from a target that holds a
	 * node key: the challenge its next update must be sealed for, and the
	 * fingerprint of that key. Both are from its latest beacon and public.
	 * SURVEY_F_AUTH without them is a beacon that was too short, and such a
	 * target cannot be updated either. `fp` of all zeros means that the
	 * target has no valid key left.
	 *
	 * A response may hold fewer rows than `count`, because rows with a
	 * challenge are longer: follow `truncated`, never the row count.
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

	/* POWER_OFF (write): switch the board off, to the lowest-power state
	 * its SoC has, until a key or RESET wakes it.
	 *
	 *   req: {}                     (no fields)
	 *   rsp: { "delay_ms":uint, "wake":tstr? }
	 *
	 * **ID 12 is this project's choice, not the parent's.** Drone MeshCore
	 * Updater's table ends at BATTERY (11) and has no power-off; 12 is simply
	 * the next free number. If the parent later gives 12 to something else,
	 * one of the two must move, because the IDs are kept in step (SUBMIT_PIN
	 * above is reserved for exactly that reason).
	 *
	 * The response goes out first; the board goes off `delay_ms` later
	 * (POWER_OFF_DELAY_MS, plus however long the wake key is held down —
	 * see power_off.c), dropping the link with "remote device powered off".
	 * A client should treat the disconnect that follows as the success it
	 * asked for, not as a lost link. `wake` names the key that wakes it
	 * ("PRG"); absent, only RESET does.
	 *
	 * Refused with MGMT_ERR_EBUSY — a bare `rc`, as INSPECT does, so every
	 * client sees a refusal rather than a success carrying an `err` map —
	 * while:
	 *
	 *   - a DFU runs: a target cut off mid-transfer is left in its
	 *     bootloader, which is the one thing a power-off must not cause;
	 *   - an SMP client is running a SCAN: one polled within the survey's
	 *     own idle window (GDFU_SURVEY_IDLE_MS). Somebody is watching that
	 *     table; they stop it (SCAN `on:false`) and ask again;
	 *   - a transfer is moving: a file upload (fs_mgmt or fsx_stream) or an
	 *     image upload (img_mgmt) accepted a chunk within
	 *     POWER_OFF_TRANSFER_QUIET_MS (power_off.h). Once a power-off is
	 *     pending the reverse holds too: new chunks are refused.
	 *
	 * The display's own background listening is *not* a scan in that
	 * sense. The idle TARGETS screen polls the survey every second, so
	 * refusing for it would refuse every power-off on a board with a
	 * screen; power-off simply stops it.
	 *
	 * MGMT_ERR_ENOTSUP on a build without CONFIG_POWEROFF. Firmware older
	 * than this command answers the same for an unknown ID, which a client
	 * can show as "this firmware cannot power off".
	 */
	FSX_MGMT_ID_POWER_OFF   = 12,

	/* SESSION_KEY: the keys for one try of a sealed update. 13 is this
	 * project's choice, like 12.
	 *
	 * **The node key itself never comes here.** Without
	 * CONFIG_APP_BT_PAIRING this link is not encrypted. The client derives K_enc and K_mac from the
	 * node key, the target's challenge and a random nonce, and sends only
	 * those. Whoever overhears them can disturb or replace that one try.
	 *
	 * READ {} — does the run need keys now, and for what?
	 *
	 *   rsp: { "wanted":bool, "id":tstr?, "chal":bstr?, "fp":bstr? }
	 *
	 * The three others come only with `wanted:true` and are the SCAN row's:
	 * `chal` is the challenge to derive from, `fp` the fingerprint to check
	 * the node key against first. DFU_STATUS_AWAITING_KEY in the status
	 * record is the cue to ask. The target draws a new challenge every two
	 * minutes and after every broken session, so read right before writing.
	 *
	 * WRITE { "id":tstr, "chal":bstr16, "nonce":bstr8, "enc":bstr16,
	 *         "mac":bstr16 }
	 *
	 *   rsp: { "taken":bool }
	 *
	 * `id` and `chal` as read; `nonce` random and new for every write.
	 * `taken:false` is not an error: no run is waiting, or the challenge has
	 * passed. Read again. A missing field or a wrong length is EINVAL.
	 *
	 * The keys stay in RAM, are used for one try and wiped. Every retry
	 * asks again.
	 */
	FSX_MGMT_ID_SESSION_KEY = 13,

	/* FORGET (write): forget every paired device, the caller included. 14
	 * is this project's choice, like 12.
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
