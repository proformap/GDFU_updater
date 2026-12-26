/*
 * Bluetooth pairing with a PIN on the display, or on the USB console of a board
 * without one (CONFIG_APP_BT_PAIRING).
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include <zephyr/bluetooth/gatt.h>

/* Without pairing nobody could open MCUmgr, and the services below would stay
 * open. Kconfig only warns when a board cannot have APP_BT_PAIRING. */
#if defined(CONFIG_MCUMGR_TRANSPORT_BT_PERM_RW_AUTHEN) && !defined(CONFIG_APP_BT_PAIRING)
#error "MCUmgr wants a paired client, but this board has no pairing (no display, no console?)"
#endif

/* Permissions for the updater's own GATT services. With pairing, the host
 * refuses every read, write and subscription until the link is encrypted with
 * a key from a PIN pairing. The MCUmgr service has its own setting for the
 * same, MCUMGR_TRANSPORT_BT_PERM_RW_AUTHEN.
 *
 * PAIRING_PERM_NOTIFY is for values that are only sent, never read. The host
 * checks it before each notification, so none leaves on an open link. */
#ifdef CONFIG_APP_BT_PAIRING
#define PAIRING_PERM_READ   BT_GATT_PERM_READ_AUTHEN
#define PAIRING_PERM_WRITE  BT_GATT_PERM_WRITE_AUTHEN
#define PAIRING_PERM_NOTIFY BT_GATT_PERM_READ_AUTHEN
#else
#define PAIRING_PERM_READ   BT_GATT_PERM_READ
#define PAIRING_PERM_WRITE  BT_GATT_PERM_WRITE
#define PAIRING_PERM_NOTIFY BT_GATT_PERM_NONE
#endif
#define PAIRING_CCC_PERM (PAIRING_PERM_READ | PAIRING_PERM_WRITE)

/* Register the pairing callbacks. Call after bt_enable(), before advertising.
 * If it fails, nobody can pair, so the protected services stay closed. */
int pairing_init(void);

/* Paired devices are kept over a restart with CONFIG_APP_BT_PAIRING_STORE.
 * Without it both calls do nothing.
 *
 * Before bt_enable(), which fails if the storage cannot be opened: opens it,
 * and erases it if it is unreadable. */
void pairing_store_open(void);
/* After bt_enable(), before advertising: Bluetooth is only ready then. */
void pairing_store_load(void);

/* How many devices are paired. */
int pairing_count(void);

/* Forget them all, here only: each phone or computer has to forget the updater
 * too. Closes a paired link. Returns at once and starts half a second later, so
 * that the answer to whoever asked over that link still gets out. */
void pairing_forget_all(void);

enum pairing_ask {
	PAIRING_ASK_NONE,      /* no pairing waits for anyone */
	PAIRING_ASK_PIN,       /* show the digits, the client's user types them */
	PAIRING_ASK_COMPARE,   /* show the digits, wait for pairing_answer() */
	PAIRING_ASK_WAIT,      /* answered here, not yet by the client */
};

/* What the display has to show now. digits: 0..999999. */
enum pairing_ask pairing_ask_get(uint32_t *digits);

/* The answer to PAIRING_ASK_COMPARE: are they the same? "No" ends the pairing
 * and closes the link. digits: the ones the user saw. If another pairing has
 * replaced them, or none is waiting, the answer is ignored. */
void pairing_answer(uint32_t digits, bool same);

/* ui.c: draw the next frame now instead of at the next tick. */
void ui_redraw(void);
