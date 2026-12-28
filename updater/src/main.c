/*
 * GDFU updater — application entry point.
 *
 *   main.c        boot, Bluetooth management link, auto-flash at power-on
 *   led.c         LED patterns, driven off enum led_state
 *   storage.c     LittleFS bring-up and first-boot config.txt
 *   dfu_runner.c  the DFU run, on its own thread
 *   transport_gdfu.c, gdfu.c, sx1262_gfsk.c   GDFU over the SX1262
 *
 * Bluetooth is only the management link: the web client (or any SMP client)
 * connects to us to upload packages, edit config, read logs and start runs.
 * Targets are reached over GDFU only.
 */

#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/bluetooth/bluetooth.h>
#include <zephyr/bluetooth/conn.h>
#include <zephyr/bluetooth/gatt.h>
#include <zephyr/bluetooth/hci.h>
#include <zephyr/bluetooth/uuid.h>
#include <zephyr/mgmt/mcumgr/transport/smp_bt.h>

#include <zephyr/drivers/hwinfo.h>
#include <zephyr/app_version.h>

#include "app.h"
#include "crash_record.h"
#include "freeze_watch.h"
#include "selfconfirm.h"
#include "config.h"
#include "ble_tx_power.h"
#include "battery.h"
#include "battery_status.h"
#include "dfu_runner.h"
#ifdef CONFIG_APP_BT_PAIRING
#include "pairing.h"
#endif

LOG_MODULE_REGISTER(app, LOG_LEVEL_INF);

/*
 * Advertising payload split into ad (primary) + sd (scan response):
 *   ad = flags + SMP service UUID     — matched by nRF Connect Device
 *                                       Manager's filter; without the
 *                                       UUID here the app never shows
 *                                       our peripheral in its list.
 *   sd = complete local name          — moved out of ad so the 128-bit
 *                                       UUID fits comfortably.
 *
 * SMP service UUID (little-endian byte order):
 *   8D53DC1D-1DB7-4CD3-868B-8A527460AA84
 */
static const struct bt_data ad[] = {
	BT_DATA_BYTES(BT_DATA_FLAGS, (BT_LE_AD_GENERAL | BT_LE_AD_NO_BREDR)),
	BT_DATA_BYTES(BT_DATA_UUID128_ALL,
		0x84, 0xaa, 0x60, 0x74, 0x52, 0x8a, 0x8b, 0x86,
		0xd3, 0x4c, 0xb7, 0x1d, 0x1d, 0xdc, 0x53, 0x8d),
};

static const struct bt_data sd[] = {
	BT_DATA(BT_DATA_NAME_COMPLETE, CONFIG_BT_DEVICE_NAME,
		sizeof(CONFIG_BT_DEVICE_NAME) - 1),
};

/* Target connection parameters we actively request after connect.
 *
 * Empirically macOS negotiates to the *upper* end of any range we offer, so
 * the range should be pushed as low as the central will accept. 6-12 units
 * (7.5-15 ms) is what Apple's own Bluetooth Accessory Design Guidelines list
 * as the acceptable fast range for peripherals. Unlike the "advertised
 * preferred params" mechanism (CONFIG_BT_PERIPHERAL_PREF_*), an active
 * bt_conn_le_param_update() request goes through L2CAP signaling with a
 * proper accept/reject/negotiate handshake — a rejection is safe and doesn't
 * drop the link.
 *
 * Latency 0 = no slave-latency (we always listen every event).
 * Timeout 400 (4 s) = long enough that a distant peer briefly out of range
 * doesn't kill the link.
 */
/* 6-12 range (7.5-15 ms) — empirically the fastest interval macOS will
 * agree to. Asking for anything tighter (e.g. 6-6) causes macOS to
 * reject and counter-negotiate up to 30 ms instead of down. Keep the
 * lower bound at 6 so an Android central (which routinely accepts
 * 7.5 ms) gets the fastest possible interval without a code change.
 */
static const struct bt_le_conn_param s_fast_param =
	BT_LE_CONN_PARAM_INIT(6, 12, 0, 400);

/* ---- Advertising is a retry loop -------------------------------------------
 *
 * bt_le_adv_start() at boot and after each disconnect can fail, and a device
 * that stops advertising can only be recovered by a power cycle, which the
 * operator of a drone-carried updater cannot do. So starting it is a work item
 * that reschedules itself until it succeeds.
 */
#define ADV_RETRY_MS 1000

/* With CONFIG_BT_PRIVACY the host would advertise a changing address. Keep the
 * fixed one, so clients still recognise the board. */
#ifdef CONFIG_BT_PRIVACY
#define ADV_PARAM BT_LE_ADV_PARAM(BT_LE_ADV_OPT_CONN | BT_LE_ADV_OPT_USE_IDENTITY, \
				  BT_GAP_ADV_FAST_INT_MIN_1, \
				  BT_GAP_ADV_FAST_INT_MAX_1, NULL)
#else
#define ADV_PARAM BT_LE_ADV_CONN_FAST_1
#endif

static int adv_start_raw(void)
{
	int rc = bt_le_adv_start(ADV_PARAM, ad, ARRAY_SIZE(ad),
				 sd, ARRAY_SIZE(sd));
	return rc == -EALREADY ? 0 : rc;
}

static void adv_restart_fn(struct k_work *work);
static K_WORK_DELAYABLE_DEFINE(s_adv_restart, adv_restart_fn);
/* So a retry that takes a while is one warning and one recovery line, rather
 * than one of each per second for the length of a DFU. */
static bool s_adv_failing;

static void adv_restart_fn(struct k_work *work)
{
	ARG_UNUSED(work);

	int rc = adv_start_raw();

	if (rc == 0) {
		if (s_adv_failing) {
			LOG_INF("advertising again");
			s_adv_failing = false;
		}
		return;
	}
	if (!s_adv_failing) {
		LOG_WRN("adv start rc=%d — retrying every %d ms until it takes",
			rc, ADV_RETRY_MS);
		s_adv_failing = true;
	}
	k_work_reschedule(&s_adv_restart, K_MSEC(ADV_RETRY_MS));
}

static void request_fast_params(struct bt_conn *conn)
{
	int rc = bt_conn_le_param_update(conn, &s_fast_param);

	if (rc && rc != -EALREADY) {
		LOG_WRN("conn param update rc=%d", rc);
	}
}

static void on_connected(struct bt_conn *conn, uint8_t err)
{
	if (err) {
		LOG_WRN("connect failed err=0x%02x", err);
		return;
	}
	LOG_INF("peer connected");

	/* A peer reaching us proves the path any future update would need, so
	 * this is where a freshly swapped image earns its confirmation. With
	 * pairing that path includes the PIN: see on_security_changed(). */
	if (!IS_ENABLED(CONFIG_APP_BT_PAIRING)) {
		selfconfirm_peer_connected();
	}

	/* A link does not inherit the advertising power. */
	ble_tx_power_apply_conn(conn, app_config_current()->ble_tx_power);

	/* A connectable advertiser stops when a peer connects, and
	 * on_disconnected() schedules a fresh start; a pending retry here would
	 * start advertising mid-session. */
	k_work_cancel_delayable(&s_adv_restart);

	if (!IS_ENABLED(CONFIG_APP_BT_PAIRING)) {
		request_fast_params(conn);
	}
}

#ifdef CONFIG_APP_BT_PAIRING
/* Usually the client has asked for both already. */
static void request_fast_link(struct bt_conn *conn)
{
	struct bt_conn_info info;
	int rc = bt_conn_get_info(conn, &info);

	if (rc) {
		LOG_WRN("conn info rc=%d", rc);
		return;
	}
	if (info.le.phy->tx_phy != BT_GAP_LE_PHY_2M ||
	    info.le.phy->rx_phy != BT_GAP_LE_PHY_2M) {
		rc = bt_conn_le_phy_update(conn, BT_CONN_LE_PHY_PARAM_2M);
		LOG_INF("asked for 2M PHY rc=%d", rc);
	}
	if (info.le.data_len->tx_max_len < BT_GAP_DATA_LEN_MAX) {
		rc = bt_conn_le_data_len_update(conn, BT_LE_DATA_LEN_PARAM_MAX);
		LOG_INF("asked for long packets rc=%d", rc);
	}
}

/* With pairing, only once the link is encrypted: nothing the board asks for
 * should run into the start of encryption. */
static void on_security_changed(struct bt_conn *conn, bt_security_t level,
				enum bt_security_err err)
{
	if (err == BT_SECURITY_ERR_SUCCESS && level >= BT_SECURITY_L2) {
		request_fast_link(conn);
		request_fast_params(conn);
	}
	/* The level the protected services ask for. */
	if (err == BT_SECURITY_ERR_SUCCESS && level >= BT_SECURITY_L3) {
		selfconfirm_peer_connected();
	}
}
#endif

static void on_disconnected(struct bt_conn *conn, uint8_t reason)
{
	LOG_INF("peer disconnected reason=0x%02x", reason);
	/* On the system workqueue: not from inside a host callback. */
	k_work_reschedule(&s_adv_restart, K_NO_WAIT);
}

/* Called when the negotiated LE connection parameters (interval, latency,
 * timeout) actually change — either as a result of our bt_conn_le_param_update
 * request or a spontaneous update from the central. `interval` is in units of
 * 1.25 ms — divide by 0.8 to get ms, e.g. 24 → 30 ms.
 */
static void on_le_param_updated(struct bt_conn *conn, uint16_t interval,
				uint16_t latency, uint16_t timeout)
{
	ARG_UNUSED(conn);
	LOG_INF("LE conn params updated: interval=%u (%u.%u ms), latency=%u, timeout=%u ms",
		interval, interval * 125 / 100, (interval * 125 / 10) % 10,
		latency, timeout * 10);
}

/* Fires when the ATT MTU is negotiated (usually right after the client
 * connects and sends an ATT_EXCHANGE_MTU_REQ). Prints what we ended up
 * with — 244 is our declared max, but the client's OS caps this and we
 * can't force it higher. Chunk size on the fast-upload path scales
 * directly with (MTU - 3), so this is the second-biggest throughput
 * knob after connection interval.
 */
static void on_att_mtu_updated(struct bt_conn *conn, uint16_t tx, uint16_t rx)
{
	ARG_UNUSED(conn);
	LOG_INF("ATT MTU updated: tx=%u rx=%u (max data per write = %u B)",
		tx, rx, (tx > 3 ? tx - 3 : 0));
}

/* PHY and Data Length are the two knobs that decide how many connection
 * events a 244 B firmware packet costs. Log both: "tx=251" here means one
 * ATT packet fits in a single link-layer PDU, "tx=27" means it fragments
 * into ~10 and DLE didn't take.
 */
static void on_le_phy_updated(struct bt_conn *conn,
			      struct bt_conn_le_phy_info *param)
{
	ARG_UNUSED(conn);
	LOG_INF("LE PHY updated: tx=%uM rx=%uM", param->tx_phy, param->rx_phy);
}

static void on_le_data_len_updated(struct bt_conn *conn,
				   struct bt_conn_le_data_len_info *info)
{
	ARG_UNUSED(conn);
	LOG_INF("LE data len updated: tx=%u B/%u us rx=%u B/%u us",
		info->tx_max_len, info->tx_max_time,
		info->rx_max_len, info->rx_max_time);
}

static struct bt_gatt_cb gatt_callbacks = {
	.att_mtu_updated = on_att_mtu_updated,
};

BT_CONN_CB_DEFINE(conn_callbacks) = {
	.connected           = on_connected,
	.disconnected        = on_disconnected,
	.le_param_updated    = on_le_param_updated,
	.le_phy_updated      = on_le_phy_updated,
	.le_data_len_updated = on_le_data_len_updated,
#ifdef CONFIG_APP_BT_PAIRING
	.security_changed    = on_security_changed,
#endif
};

static int bt_ready(void)
{
#ifdef CONFIG_APP_BT_PAIRING
	pairing_store_open();
#endif
	int rc = bt_enable(NULL);
	if (rc) {
		LOG_ERR("bt_enable rc=%d", rc);
		return rc;
	}
	bt_gatt_cb_register(&gatt_callbacks);
#ifdef CONFIG_APP_BT_PAIRING
	pairing_store_load();
	(void)pairing_init();
#endif
	rc = adv_start_raw();
	if (rc) {
		/* Not fatal: auto_flash and the rest still work, and the retry
		 * puts the device on the air when the controller allows. */
		LOG_ERR("adv start rc=%d — will keep trying", rc);
		s_adv_failing = true;
		k_work_reschedule(&s_adv_restart, K_MSEC(ADV_RETRY_MS));
	}
	/* After advertising starts: some controllers set power per advertising
	 * instance and refuse it before one exists. */
	ble_tx_power_apply_global(app_config_current()->ble_tx_power);
	LOG_INF("BLE up, %s as '%s'",
		s_adv_failing ? "NOT yet advertising" : "advertising",
		CONFIG_BT_DEVICE_NAME);
	selfconfirm_ble_ready();
	return 0;
}

/*
 * Say why we are running, once, at boot.
 *
 * This device has no console in the field, so the log file is the only
 * place "it restarted" can be read afterwards.
 *
 * Read together with src/crash_record.c: a Zephyr fault reboots rather than
 * halting, and reports RESET_SOFTWARE on the way back, because our own handler
 * called sys_reboot(). **The dump itself is not in the log file** — the
 * filesystem backend switches itself off at LOG_PANIC(), so what a fault says
 * goes to the console and nowhere else. crash_record_report() below is what
 * survives instead. RESET_BROWNOUT and RESET_WATCHDOG mean something else got
 * there first and there will be no record at all.
 */
static void log_reset_cause(void)
{
	static const struct {
		uint32_t bit;
		const char *name;
	} k_causes[] = {
		{ RESET_POR,            "power-on"       },
		{ RESET_PIN,            "reset pin"      },
		{ RESET_SOFTWARE,       "software"       },
		{ RESET_DEBUG,          "debugger"       },
		{ RESET_LOW_POWER_WAKE, "low-power wake" },
		{ RESET_WATCHDOG,       "WATCHDOG"       },
		{ RESET_BROWNOUT,       "BROWNOUT"       },
		{ RESET_CPU_LOCKUP,     "CPU LOCKUP"     },
		{ RESET_SECURITY,       "security"       },
		{ RESET_TEMPERATURE,    "temperature"    },
	};
	/* Bits that mean the previous run did not end on purpose. */
	const uint32_t bad = RESET_WATCHDOG | RESET_BROWNOUT | RESET_CPU_LOCKUP;

	uint32_t cause = 0;

	/* Not every part has a driver, and that is not an error worth a line. */
	if (hwinfo_get_reset_cause(&cause) != 0) {
		return;
	}
	/* Latched in hardware across resets: without this every later boot
	 * inherits the first one's answer. */
	(void)hwinfo_clear_reset_cause();

	char buf[96];
	size_t n = 0;

	for (size_t i = 0; i < ARRAY_SIZE(k_causes) && n < sizeof(buf); i++) {
		if ((cause & k_causes[i].bit) == 0) {
			continue;
		}
		int w = snprintk(buf + n, sizeof(buf) - n, "%s%s",
				 (n > 0) ? ", " : "", k_causes[i].name);
		if (w < 0) {
			break;
		}
		n += (size_t)w;
	}

	LOG_INF("reset cause: %s (0x%08x)", (n > 0) ? buf : "unknown", cause);

	if (cause & bad) {
		LOG_WRN("the previous run ended unexpectedly — a Zephyr fault "
			"would have left a record; anything else (a brownout, a "
			"watchdog) leaves nothing but this line");
	}
}

int main(void)
{
	/* The version comes from updater/VERSION via APP_VERSION_TWEAK_STRING,
	 * which is the same value imgtool stamps into the MCUboot image header —
	 * so this line and the web client's slot table always agree about which
	 * firmware is running. */
	LOG_INF("GDFU updater %s booting", APP_VERSION_EXTENDED_STRING);
	log_reset_cause();
	/* Immediately after, so the two lines read as one story: why we
	 * restarted, and what killed the run that restarted us. */
	crash_record_report();
	freeze_watch_start();

	led_init();
	led_set_state(LED_STATE_IDLE);

	int rc = storage_init();
	if (rc) {
		LOG_ERR("storage_init rc=%d — halting", rc);
		led_set_state(LED_STATE_DONE_FAIL);
		return rc;
	}

	/* Before Bluetooth, so ble_tx_power applies as the radio comes up. */
	bool cfg_loaded = app_config_load();
	const struct app_config *cfg = app_config_current();
	LOG_INF("cfg %s: gdfu_profile=%u gdfu_tx_power=%d retries=%u "
		"min_rssi=%d retry_cooldown=%u wedge_cooldown=%u "
		"scan_timeout=%u ble_tx_power=%d link_rate=%u",
		cfg_loaded ? "loaded" : "(defaults)",
		cfg->gdfu_profile, cfg->gdfu_tx_power, cfg->retries,
		cfg->min_rssi, cfg->retry_cooldown, cfg->wedge_cooldown,
		cfg->scan_timeout, cfg->ble_tx_power, cfg->link_rate);
	LOG_INF("cfg: auto_flash=%d fast_charge=%d (%s)",
		cfg->auto_flash, cfg->fast_charge,
		battery_charge_current_selectable() ? "selectable"
						   : "fixed on this board");

	/* One line at boot, before anything spends the cell. On a board with no
	 * battery hardware this says so once rather than staying quiet, because
	 * "no battery line in the log" and "battery hardware that failed to
	 * initialise" would otherwise look the same in a log read afterwards —
	 * which is the only way this device's logs are ever read. */
	/* Before the battery is asked anything, and before the radio: this is a
	 * charger setting, so it should be right for the whole of the run rather
	 * than corrected after the first reading. Silently a no-op on a board
	 * whose charge current is fixed. */
	battery_charge_current_apply(cfg->fast_charge);

	battery_log_state("boot");

	/* Start sampling, and publish changes over GATT. Before bt_ready(), and
	 * that is fine in both directions: the service is registered statically
	 * by BT_GATT_SERVICE_DEFINE whatever happens here, and all this does is
	 * schedule the first sample — which is wanted early, so the boot line
	 * above is not the only reading a client can get for the next 10 s. */
	battery_status_init();

	rc = bt_ready();
	if (rc) {
		led_set_state(LED_STATE_DONE_FAIL);
		return rc;
	}

	/*
	 * Unattended operation: power-on is the trigger.
	 *
	 * Every other route into a DFU needs a client in Bluetooth range of
	 * the updater, or someone at the Wio Tracker's joystick. This one
	 * needs nobody.
	 *
	 * The mapping check is here rather than left to dfu_runner_start()
	 * because the failure is otherwise invisible in exactly the situation
	 * this feature is for: no client, no console, and a device that looks
	 * armed. An empty mapping means auto-flash has no way to choose a
	 * bundle, so it would refuse — silently, at the far end of a flight.
	 */
	if (cfg->auto_flash) {
		if (cfg->ble_firmware_mapping[0] == '\0') {
			LOG_ERR("auto_flash is set but ble_firmware_mapping is "
				"empty — there is no rule saying which bundle "
				"goes to which target, so nothing will be "
				"flashed. Set a mapping, or clear auto_flash.");
			led_set_state(LED_STATE_DONE_FAIL);
		} else {
			rc = dfu_runner_start(NULL, NULL, false, false);
			if (rc) {
				LOG_ERR("auto_flash: dfu_runner_start rc=%d", rc);
			} else {
				LOG_INF("auto_flash: armed, searching for a "
					"target matching '%s'",
					cfg->ble_firmware_mapping);
			}
		}
	}

	/* All work now happens off the main thread:
	 *   - SMP + fsx_stream run in their own transports and workqueues
	 *   - DFU sequence runs on dfu_runner's dedicated thread, kicked
	 *     off by an explicit TRIGGER_DFU write from the client
	 * Main just idles — Zephyr's cooperative scheduler makes an
	 * infinite sleep loop the standard "nothing to do here" pattern.
	 */
	while (true) {
		k_sleep(K_SECONDS(60));
	}
	return 0;
}
