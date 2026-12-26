/*
 * Bluetooth pairing with a PIN on the display (CONFIG_APP_BT_PAIRING).
 *
 * The board only says that it has a display. The client then has to ask its
 * user for the six digits. The host makes a new random PIN for every pairing.
 *
 * The PIN goes to the display and nowhere else: the log is readable over
 * Bluetooth and is kept in /lfs1.
 */

#include <zephyr/bluetooth/bluetooth.h>
#include <zephyr/bluetooth/conn.h>
#include <zephyr/bluetooth/hci.h>
#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>

#include "pairing.h"

LOG_MODULE_REGISTER(pairing, LOG_LEVEL_INF);

static struct k_spinlock s_lock;
/* The link the PIN belongs to. Only ever compared, never used, so it holds
 * no reference. */
static const struct bt_conn *s_conn;
static uint32_t s_pin;

static void pin_show(const struct bt_conn *conn, uint32_t pin)
{
	K_SPINLOCK(&s_lock) {
		s_conn = conn;
		s_pin = pin;
	}
	ui_redraw();
}

static void pin_hide(const struct bt_conn *conn)
{
	bool was_shown = false;

	K_SPINLOCK(&s_lock) {
		if (s_conn != NULL && s_conn == conn) {
			s_conn = NULL;
			s_pin = 0;
			was_shown = true;
		}
	}
	if (was_shown) {
		ui_redraw();
	}
}

bool pairing_pin_get(uint32_t *pin)
{
	bool shown = false;

	K_SPINLOCK(&s_lock) {
		shown = s_conn != NULL;
		*pin = s_pin;
	}
	return shown;
}

static void on_passkey_display(struct bt_conn *conn, unsigned int passkey)
{
	LOG_INF("pairing: PIN is on the display");
	pin_show(conn, passkey);
}

static void on_cancel(struct bt_conn *conn)
{
	LOG_INF("pairing: cancelled");
	pin_hide(conn);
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
	.cancel = on_cancel,
};

static void on_pairing_complete(struct bt_conn *conn, bool bonded)
{
	LOG_INF("pairing: complete, %s", bonded ? "bonded" : "not bonded");
	pin_hide(conn);
}

static void on_pairing_failed(struct bt_conn *conn, enum bt_security_err reason)
{
	LOG_WRN("pairing: failed, reason %d (%s)", reason,
		bt_security_err_to_str(reason));
	pin_hide(conn);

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
	pin_hide(conn);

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
