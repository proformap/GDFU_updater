/*
 * Bluetooth pairing with a PIN on the display (CONFIG_APP_BT_PAIRING).
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include <zephyr/bluetooth/gatt.h>

/* Subscriptions that send a value at once. A bonded client keeps them, so an
 * open one sends right after a reconnect, just when encryption starts. The
 * ESP32-S3 controller can drop the link then (0x3d). With pairing they wait
 * for the encrypted link. */
#ifdef CONFIG_APP_BT_PAIRING
#define PAIRING_CCC_PERM (BT_GATT_PERM_READ | BT_GATT_PERM_WRITE_AUTHEN)
#else
#define PAIRING_CCC_PERM (BT_GATT_PERM_READ | BT_GATT_PERM_WRITE)
#endif

/* Register the pairing callbacks. Call after bt_enable(), before advertising.
 * If it fails, nobody can pair, so the protected services stay closed. */
int pairing_init(void);

/* The PIN to show now, 0..999999. False when no pairing waits for one. */
bool pairing_pin_get(uint32_t *pin);

/* ui.c: draw the next frame now instead of at the next tick. */
void ui_redraw(void);
