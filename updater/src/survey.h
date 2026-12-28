#pragma once

/*
 * The scanner, and the rule for who owns the radio: **a DFU beats a survey.**
 * A survey listens for GDFU beacons on the SX1262; a DFU needs the same
 * radio for the transfer, so survey_start() refuses while a run is active
 * and the runner stops any survey when it starts.
 *
 * The enum values and the row format are those of the parent project, so
 * the web client's scanner works unchanged.
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "gdfu_frame.h"

enum survey_kind {
	SURVEY_NONE = 0,
	/* 1 (Bluetooth) and 2 (WiFi) are the parent project's; not built. */
	/* GDFU targets' GFSK beacons, on the SX1262, when the module answered
	 * (survey_kinds_available()). A row's `id` is its pin, ready to hand
	 * back to TRIGGER_DFU. */
	SURVEY_GDFU = 3,
};

/* Flags on a row. */
#define SURVEY_F_DFU    BIT(0)   /* always set: a beacon is a bootloader waiting */
#define SURVEY_F_SECURE BIT(1)   /* parent project's (WiFi); never set here */
/* An automatic run would go for this row: its name matches a rule in
 * `ble_firmware_mapping` and it is on the configured profile. Computed on
 * the device so the client does not reimplement the mapping grammar. */
#define SURVEY_F_MATCH  BIT(2)
/* The target holds a node key and refuses an update that is not sealed with
 * it. This project's own bit, not the parent's. */
#define SURVEY_F_AUTH   BIT(3)

#define SURVEY_ID_MAX   32
#define SURVEY_NAME_MAX 33

/* One target heard. */
struct survey_row {
	char     id[SURVEY_ID_MAX];     /* the target's pin */
	char     name[SURVEY_NAME_MAX]; /* board name from the beacon */
	int8_t   rssi;
	int8_t   best;
	uint16_t count;
	uint8_t  channel;               /* the board ID from the beacon */
	uint8_t  flags;                 /* SURVEY_F_* */
	struct gdfu_beacon_auth auth;   /* from the latest beacon */
};

/* Start `kind`. Repeat calls refresh the idle watchdog — which is how a polling client keeps a
 * survey alive — and do **not** clear the table: `best` and the sighting count
 * are accumulated history and a poll must not throw them away.
 *
 * `reset` asks for the opposite, and exists because that accumulation is
 * exactly wrong for a manual refresh. A survey that has been running holds
 * devices that were heard once and may be long gone, each showing the signal
 * it had when it was last heard. Someone who presses Refresh is asking "what
 * is out there *now*", and answering with a minute of history — indefinitely,
 * since nothing ever ages out — makes the button look broken.
 *
 * Returns 0, -EBUSY if a DFU owns the radio, -ENOTSUP if this build has no
 * radio of that kind, or a driver errno. */
int survey_start(enum survey_kind kind, bool reset);

/* Stop whatever is running. Safe when nothing is. */
void survey_stop(void);

/* What is running now, SURVEY_NONE if nothing. */
enum survey_kind survey_active(void);

/* Which kinds this build could ever run, as a bitmask of `1 << survey_kind`.
 * Zero when the SX1262 did not answer at boot. */
uint8_t survey_kinds_available(void);

/* Copy up to `max` rows from `off`, in insertion order. `*total` receives how
 * many are held. Returns the number copied. */
size_t survey_get(struct survey_row *out, size_t max, size_t off, size_t *total);
