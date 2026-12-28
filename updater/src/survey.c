#include "survey.h"
#include "dfu_runner.h"
#include "config.h"
#include "gdfu.h"
#include "firmware_map.h"

#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <stdio.h>
#include <string.h>

LOG_MODULE_REGISTER(survey, LOG_LEVEL_INF);

static enum survey_kind s_kind;

uint8_t survey_kinds_available(void)
{
	/* Asked of the radio, not the build: the XIAO nRF52840 + Wio image is
	 * the same whether or not the module is plugged in, and a tab that can
	 * only ever show an empty table looks broken. */
	return gdfu_radio_present() ? BIT(SURVEY_GDFU) : 0;
}

void survey_stop(void)
{
	gdfu_survey_stop();
	s_kind = SURVEY_NONE;
}

int survey_start(enum survey_kind kind, bool reset)
{
	/* The runner also stops surveys when it starts, because a DFU triggered
	 * a moment after this check must still win. */
	if (dfu_runner_busy()) {
		return -EBUSY;
	}
	if (kind != SURVEY_GDFU || !(survey_kinds_available() & BIT(kind))) {
		return -ENOTSUP;
	}
	if (reset) {
		survey_stop();
	}
	/* Starting a survey that was not running clears its table. */
	if (s_kind != SURVEY_GDFU) {
		gdfu_table_clear();
	}
	int rc = gdfu_survey_start();
	if (rc == 0) {
		s_kind = kind;
	}
	return rc;
}

enum survey_kind survey_active(void)
{
	/* Asked of the radio: the idle watchdog stops a survey without telling
	 * this file. */
	return gdfu_survey_active() ? SURVEY_GDFU : SURVEY_NONE;
}

size_t survey_get(struct survey_row *out, size_t max, size_t off, size_t *total)
{
	if (total) *total = 0;
	const struct app_config *cfg = app_config_current();

	switch (s_kind) {
	case SURVEY_GDFU: {
		struct gdfu_beacon tmp[4];
		size_t written = 0;
		size_t held = 0;
		while (written < max) {
			size_t n = gdfu_table_get(tmp, MIN(ARRAY_SIZE(tmp), max - written),
						  off + written, &held);
			if (n == 0) break;
			for (size_t i = 0; i < n; i++) {
				struct survey_row *r = &out[written + i];
				const char *board = gdfu_board_name(tmp[i].board_id);
				char full[64];

				memset(r, 0, sizeof(*r));
				gdfu_pin_format(r->id, sizeof(r->id), tmp[i].target_id);
				/* The board alone: the target ID is already the
				 * row's id, and the whole runner name would not
				 * fit in 32 characters. */
				if (board) {
					snprintf(r->name, sizeof(r->name), "%s", board);
				} else {
					snprintf(r->name, sizeof(r->name), "board %u",
						 tmp[i].board_id);
				}
				r->rssi    = tmp[i].rssi;
				r->best    = tmp[i].best;
				r->count   = tmp[i].count;
				r->channel = tmp[i].board_id;
				r->flags   = SURVEY_F_DFU;
				r->auth    = tmp[i].auth;
				if (r->auth.needed) {
					r->flags |= SURVEY_F_AUTH;
				}
				/* "Would auto-flash go for this?" — against the
				 * same name the runner will use, so the answer
				 * cannot differ from what a run then does. */
				gdfu_target_name(full, sizeof(full), tmp[i].board_id,
						 tmp[i].target_id);
				if (cfg != NULL && tmp[i].profile == cfg->gdfu_profile &&
				    firmware_map_name_matches(full, cfg->ble_firmware_mapping)) {
					r->flags |= SURVEY_F_MATCH;
				}
			}
			written += n;
		}
		if (total) *total = held;
		return written;
	}
	default:
		return 0;
	}
}
