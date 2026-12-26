/*
 * Bluetooth pairing with a PIN on the display (CONFIG_APP_BT_PAIRING).
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include <zephyr/bluetooth/gatt.h>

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

/* The PIN to show now, 0..999999. False when no pairing waits for one. */
bool pairing_pin_get(uint32_t *pin);

/* ui.c: draw the next frame now instead of at the next tick. */
void ui_redraw(void);
