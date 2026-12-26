/*
 * Bluetooth pairing with a PIN on the display, or on the USB console of a board
 * without one (CONFIG_APP_BT_PAIRING).
 *
 * The board only says that it has a display. The client then has to ask its
 * user for the six digits. The host makes a new random PIN for every pairing.
 *
 * With CONFIG_APP_BT_PAIRING_CONFIRM it says that it has a yes/no key too. Both
 * sides then show the same digits, and both users have to agree.
 *
 * The PIN goes to the display or the console and nowhere else: the log is
 * readable over Bluetooth and is kept in /lfs1.
 */

#include <zephyr/bluetooth/bluetooth.h>
#include <zephyr/bluetooth/conn.h>
#include <zephyr/bluetooth/hci.h>
#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#ifdef CONFIG_APP_BT_PAIRING_USB_PIN
#include <stdio.h>
#include <zephyr/drivers/uart.h>
#endif
#ifdef CONFIG_APP_BT_PAIRING_STORE
#include <zephyr/settings/settings.h>
#include <zephyr/storage/flash_map.h>
#endif

#include "pairing.h"

LOG_MODULE_REGISTER(pairing, LOG_LEVEL_INF);

static struct k_spinlock s_lock;
/* The link the digits belong to. Holds a reference. */
static struct bt_conn *s_conn;
static enum pairing_ask s_ask;
static uint32_t s_digits;
static bool s_same;

#ifdef CONFIG_APP_BT_PAIRING_USB_PIN
#define PIN_WHERE "USB console"

/* Again while the client waits: whoever opens the port late still sees it, and
 * a USB port nobody reads drops text once its buffer is full. */
#define USB_REPEAT K_SECONDS(3)

/* Straight to the port. printk() would do for the console alone, but here it
 * feeds the log (CONFIG_LOG_PRINTK). */
static void usb_show(struct k_work *work)
{
	static const struct device *const port = DEVICE_DT_GET(DT_CHOSEN(zephyr_console));
	uint32_t digits;
	char line[64];

	if (pairing_ask_get(&digits) != PAIRING_ASK_PIN || !device_is_ready(port)) {
		return;
	}
	snprintf(line, sizeof(line), "\r\n*** Bluetooth pairing PIN: %06u ***\r\n",
		 (unsigned int)digits);
	for (const char *c = line; *c != '\0'; c++) {
		uart_poll_out(port, *c);
	}
	k_work_reschedule(k_work_delayable_from_work(work), USB_REPEAT);
}

static K_WORK_DELAYABLE_DEFINE(s_usb_work, usb_show);

static void show_now(void)
{
	k_work_reschedule(&s_usb_work, K_NO_WAIT);
}
#else
#define PIN_WHERE "display"

static void show_now(void)
{
	ui_redraw();
}
#endif

static void ask_show(struct bt_conn *conn, enum pairing_ask ask, uint32_t digits)
{
	struct bt_conn *old = NULL;

	(void)bt_conn_ref(conn);
	K_SPINLOCK(&s_lock) {
		old = s_conn;
		s_conn = conn;
		s_ask = ask;
		s_digits = digits;
	}
	if (old != NULL) {
		bt_conn_unref(old);
	}
	show_now();
}

static void ask_hide(struct bt_conn *conn)
{
	bool was_shown = false;

	K_SPINLOCK(&s_lock) {
		if (s_conn != NULL && s_conn == conn) {
			s_conn = NULL;
			s_ask = PAIRING_ASK_NONE;
			s_digits = 0;
			was_shown = true;
		}
	}
	if (was_shown) {
		bt_conn_unref(conn);
		show_now();
	}
}

enum pairing_ask pairing_ask_get(uint32_t *digits)
{
	enum pairing_ask ask = PAIRING_ASK_NONE;

	K_SPINLOCK(&s_lock) {
		ask = s_ask;
		*digits = s_digits;
	}
	return ask;
}

/* On the system workqueue: the host calculates the pairing's last check in
 * this call, and the UI thread's stack is not sized for that. */
static void send_answer(struct k_work *work)
{
	struct bt_conn *conn = NULL;
	bool same = false;

	ARG_UNUSED(work);
	K_SPINLOCK(&s_lock) {
		if (s_conn != NULL && s_ask == PAIRING_ASK_WAIT) {
			conn = bt_conn_ref(s_conn);
			same = s_same;
		}
	}
	if (conn == NULL) {
		return;   /* the client gave up in the meantime */
	}

	int rc = same ? bt_conn_auth_passkey_confirm(conn) : bt_conn_auth_cancel(conn);

	LOG_INF("pairing: %s on the board rc=%d", same ? "confirmed" : "refused", rc);
	bt_conn_unref(conn);
}

static K_WORK_DEFINE(s_answer_work, send_answer);

void pairing_answer(uint32_t digits, bool same)
{
	bool asked = false;

	K_SPINLOCK(&s_lock) {
		if (s_ask == PAIRING_ASK_COMPARE && s_digits == digits) {
			s_ask = PAIRING_ASK_WAIT;
			s_same = same;
			asked = true;
		}
	}
	if (asked) {
		k_work_submit(&s_answer_work);
	}
}

static void on_passkey_display(struct bt_conn *conn, unsigned int passkey)
{
	LOG_INF("pairing: PIN is on the " PIN_WHERE);
	ask_show(conn, PAIRING_ASK_PIN, passkey);
}

#ifdef CONFIG_APP_BT_PAIRING_CONFIRM
static void on_passkey_confirm(struct bt_conn *conn, unsigned int passkey)
{
	LOG_INF("pairing: code is on the display, waiting for the button");
	ask_show(conn, PAIRING_ASK_COMPARE, passkey);
}
#endif

static void on_cancel(struct bt_conn *conn)
{
	LOG_INF("pairing: cancelled");
	ask_hide(conn);
}

/* A link whose pairing failed is closed. Clients leave it open otherwise,
 * half a minute and longer, and this board cannot be found meanwhile.
 *
 * Not at once: the host calls pairing_failed() before it tells the client why
 * pairing failed, and that message has to get out first. */
#define CLOSE_DELAY K_MSEC(200)

static struct bt_conn *s_failed;   /* holds a reference */

static struct bt_conn *failed_swap(struct bt_conn *conn)
{
	struct bt_conn *old = NULL;

	K_SPINLOCK(&s_lock) {
		old = s_failed;
		s_failed = conn;
	}
	return old;
}

static void close_failed(struct k_work *work)
{
	struct bt_conn *conn = failed_swap(NULL);

	ARG_UNUSED(work);
	if (conn != NULL) {
		int rc = bt_conn_disconnect(conn, BT_HCI_ERR_AUTH_FAIL);

		LOG_INF("pairing: failed, closing the link rc=%d", rc);
		bt_conn_unref(conn);
	}
}

static K_WORK_DELAYABLE_DEFINE(s_close_work, close_failed);

static const struct bt_conn_auth_cb auth_cb = {
	.passkey_display = on_passkey_display,
#ifdef CONFIG_APP_BT_PAIRING_CONFIRM
	.passkey_confirm = on_passkey_confirm,
#endif
	.cancel = on_cancel,
};

static void on_pairing_complete(struct bt_conn *conn, bool bonded)
{
	LOG_INF("pairing: complete, %s", bonded ? "bonded" : "not bonded");
	ask_hide(conn);
}

static void on_pairing_failed(struct bt_conn *conn, enum bt_security_err reason)
{
	LOG_WRN("pairing: failed, reason %d (%s)", reason,
		bt_security_err_to_str(reason));
	ask_hide(conn);

	struct bt_conn *old = failed_swap(bt_conn_ref(conn));

	if (old != NULL) {
		bt_conn_unref(old);
	}
	k_work_reschedule(&s_close_work, CLOSE_DELAY);
}

static struct bt_conn_auth_info_cb auth_info_cb = {
	.pairing_complete = on_pairing_complete,
	.pairing_failed = on_pairing_failed,
};

static void on_security_changed(struct bt_conn *conn, bt_security_t level,
				enum bt_security_err err)
{
	ARG_UNUSED(conn);
	if (err) {
		LOG_WRN("link security: level %d, error %d (%s)", level, err,
			bt_security_err_to_str(err));
	} else {
		LOG_INF("link security: level %d", level);
	}
}

static void on_disconnected(struct bt_conn *conn, uint8_t reason)
{
	ARG_UNUSED(reason);
	ask_hide(conn);

	/* The client was faster. Give the reference back now: while it is held
	 * the connection cannot be reused and the board cannot advertise. */
	bool ours = false;

	K_SPINLOCK(&s_lock) {
		if (s_failed != NULL && s_failed == conn) {
			s_failed = NULL;
			ours = true;
		}
	}
	if (ours) {
		(void)k_work_cancel_delayable(&s_close_work);
		bt_conn_unref(conn);
	}
}

BT_CONN_CB_DEFINE(pairing_conn_cb) = {
	.security_changed = on_security_changed,
	.disconnected = on_disconnected,
};

#ifdef CONFIG_APP_BT_PAIRING_STORE
/* Without this, an unreadable partition would leave the board without
 * Bluetooth. It holds nothing but the pairings. */
void pairing_store_open(void)
{
	const struct flash_area *fa;
	int rc = settings_subsys_init();

	if (rc == 0) {
		return;
	}
	LOG_WRN("pairings: storage unreadable rc=%d, erasing it", rc);
	rc = flash_area_open(PARTITION_ID(storage_partition), &fa);
	if (rc == 0) {
		rc = flash_area_erase(fa, 0, fa->fa_size);
		flash_area_close(fa);
	}
	if (rc == 0) {
		rc = settings_subsys_init();
	}
	if (rc) {
		LOG_ERR("pairings: no storage rc=%d", rc);
	}
}

void pairing_store_load(void)
{
	int rc = settings_load();

	if (rc || !bt_is_ready()) {
		LOG_ERR("pairings: load rc=%d, Bluetooth %sready", rc,
			bt_is_ready() ? "" : "not ");
		return;
	}
	LOG_INF("pairings: %d remembered", pairing_count());
}
#else
void pairing_store_open(void) { }
void pairing_store_load(void) { }
#endif

static void count_bond(const struct bt_bond_info *info, void *user_data)
{
	ARG_UNUSED(info);
	(*(int *)user_data)++;
}

int pairing_count(void)
{
	int n = 0;

	bt_foreach_bond(BT_ID_DEFAULT, count_bond, &n);
	return n;
}

/* On the system workqueue: closes links and writes flash, and the UI thread's
 * stack is not sized for that. */
static void forget_all(struct k_work *work)
{
	ARG_UNUSED(work);

	int rc = bt_unpair(BT_ID_DEFAULT, BT_ADDR_LE_ANY);

	LOG_INF("pairings: all forgotten rc=%d, %d left", rc, pairing_count());
	show_now();
}

static K_WORK_DELAYABLE_DEFINE(s_forget_work, forget_all);

void pairing_forget_all(void)
{
	k_work_schedule(&s_forget_work, K_MSEC(500));
}

int pairing_init(void)
{
	int rc = bt_conn_auth_cb_register(&auth_cb);

	if (rc == 0) {
		rc = bt_conn_auth_info_cb_register(&auth_info_cb);
	}
	if (rc) {
		LOG_ERR("pairing callbacks rc=%d: nobody can pair", rc);
	}
	return rc;
}
