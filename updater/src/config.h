#pragma once

/*
 * Configuration loaded from /lfs1/config.txt.
 *
 * Read when storage is mounted and again before every DFU attempt, so an
 * edited file applies to the next attempt without a reboot.
 *
 * Adding a key: a field here, a default in apply_defaults(), a branch in
 * apply_kv() (config.c), an entry in web/js/lib/config-file.js.
 * config-file.test.mjs checks the last two agree.
 */

#include <zephyr/kernel.h>
#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Lowercase, everywhere: LittleFS is case-sensitive, so "CONFIG.TXT" is a
 * file this firmware never reads. config-file.test.mjs checks the client
 * uses the same path. */
#define APP_CONFIG_PATH   "/lfs1/config.txt"

/* Several "name:file" rules; bounded well under the 1023-byte parse buffer
 * so a long mapping cannot push other keys off the end of the file. */
#define APP_CONFIG_MAPPING_MAX 192

struct app_config {
	/* Rules mapping a target's name to the package to send it, so one
	 * updater can carry several and pick per target. A GDFU target is
	 * named "GDFU <board> <TARGETID>":
	 *
	 *   ble_firmware_mapping=rak4631:rak4631*.zip | xiao_nrf52840:xiao*.zip
	 *
	 * Rules are '|'-separated and tried in order; the first whose name part
	 * is a substring of the target's name wins. The file part is a glob
	 * ('*', '?') resolved against /lfs1; if several files match, the
	 * lexicographically greatest wins. Used only by auto-flash (trigger_dfu
	 * with no path).
	 *
	 * The `ble_` prefix is the parent project's name for the key, kept so a
	 * config.txt works on both. */
	char     ble_firmware_mapping[APP_CONFIG_MAPPING_MAX];

	/* DFU attempts before giving up. */
	uint8_t  retries;

	/* Minimum beacon RSSI (dBm) for an automatic search to take a target.
	 * -127 = no minimum. Does not apply to a pinned target. */
	int8_t   min_rssi;

	/* Seconds between attempts after a failure where the target is known
	 * to be awake (no session, image rejected). */
	uint16_t retry_cooldown;

	/* Seconds between attempts after any other failure (timeout, the target
	 * stopped answering), giving its bootloader time to time out the old
	 * session. */
	uint16_t wedge_cooldown;

	/* Bluetooth advertising/connection power in dBm, for the management
	 * link to the web client. The nRF52840 ladder tops out at +8 and the
	 * controller clips anything else; ble_tx_power.c logs the level
	 * actually selected. Accepted range -40..20. */
	int8_t   ble_tx_power;

	/* How long one search lasts, in seconds. 0 = forever (the drone
	 * default). On expiry the run ends with NO_TARGET. */
	uint16_t scan_timeout;

	/* Start an auto-flash at power-on, with no client. Needs
	 * ble_firmware_mapping; main() logs an error at boot if it is empty.
	 *
	 * With scan_timeout=0 the search never ends, so the device stays busy
	 * and the scanner is unavailable until Stop. */
	bool     auto_flash;

	/* Charge at the higher current where the board's charger offers one
	 * (XIAO nRF52840: 100 mA instead of 50). Off by default: the right
	 * current depends on the cell fitted. */
	bool     fast_charge;

	/* GDFU frequency profile: 1 = 433.175 MHz, 2 = 864.100 MHz,
	 * 3 = 915.000 MHz. Must match the targets' bootloaders, which are
	 * built for one profile; a mismatch looks exactly like "no target
	 * found". Default 2: every supported board has an 868/915 MHz front
	 * end. */
	uint8_t  gdfu_profile;

	/* GFSK transmit power, dBm, 10..22, before any external PA. Used for
	 * this radio and sent to the target in SET_TX_POWER after START (a
	 * target otherwise transmits at a compiled-in 10 dBm). Default 10, the
	 * protocol's own; raising it is a regulatory decision for the band. */
	int8_t   gdfu_tx_power;

	/* Signal values a second during a transfer, 0..5, for the web client
	 * and a detailed log (link_meter.h). 0 = do not measure. */
	uint8_t  link_rate;
};

/* Reset to defaults, then overlay config.txt if present. Returns true if
 * the file was found and parsed, false if defaults are in use. */
bool app_config_load(void);

/* The loaded config. Valid for the life of the process. */
const struct app_config *app_config_current(void);

#ifdef __cplusplus
}
#endif
