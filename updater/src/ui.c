/*
 * The on-device UI: a 128x64 monochrome display (or a larger panel, the
 * grid centred on it: the Heltec T096's 160x80 TFT, shown as 1-bit by
 * display_mono_tft.c) and either a five-way joystick or a single button.
 *
 * Three jobs, and only three, because they are the ones that let a GDFU run
 * happen with no phone at all:
 *
 *   TARGETS   the GDFU survey — board, target ID, signal
 *   FILES     the .zip files in /lfs1, the ones that look meant for the
 *             chosen board first
 *   RUN       progress while a run is live, then its result
 *
 * plus CONFIRM between FILES and RUN, because a joystick in a pocket is a
 * button that gets pressed, and START erases the target's application.
 *
 * And one thing that is not about a run: a "Power off" row at the end of
 * TARGETS (power_off.h), for a board on a battery with no switch. It has its
 * own confirmation, POWER, for the same pocket reason, and then OFF, which
 * says how to wake the board and asks for the key to be let go of: both
 * wake mechanisms are level-triggered, and the long press that chose the
 * row is still down. The row is last so a tap-tap-hold meant for a target
 * can at worst reach POWER, which still asks.
 *
 * With Bluetooth pairing (pairing.h) there is a "Paired devices" row before
 * it, whose screen, FORGET, forgets them all. It asks in the same way. The
 * digits of a pairing are drawn over whatever screen is up.
 *
 * **Nothing here is a second implementation of anything.** Targets come from
 * survey_get() — the rows the browser's scanner shows, ID already a pin —
 * a run is dfu_runner_start() with that pin, and progress is the dfu_status
 * snapshot the status characteristic carries. So a run started here looks
 * exactly like one started from the browser, to the browser, and the reverse:
 * a run the browser (or auto_flash) starts takes over the display too.
 *
 * Text only, 6x8 (ui_font.c): 21 columns by 8 rows. Logs are not shown —
 * 21 columns is too narrow for them to be read — but a failure names its
 * result, which is the line an operator acts on.
 *
 * **Two input models, chosen by the devicetree.**
 *
 *   joystick    (Wio Tracker L1) Up/Down move, Right or Press go forward,
 *               Left goes back; Press alone starts a run, Left twice stops
 *               one.
 *   one button  (Heltec V3/V4, T096) the board has one key, and its devicetree turns
 *               it into two codes with a `zephyr,input-longpress` node: a
 *               short press moves to the next row, wrapping; a long press
 *               selects, and is reported the moment the hold is long enough,
 *               before the release. Where the joystick has Left, the list
 *               has a "< Back" row (FILES), or a Cancel row (CONFIRM); a run
 *               stops with two long presses.
 *
 * A board gets the one-button model by declaring an enabled
 * `zephyr,input-longpress` node; the codes are read from it, so they are
 * named once. A board with a second key (the ThinkNode M1) gives it one of
 * those two codes in its gpio-keys node.
 *
 * **E-paper** (a display reporting SCREEN_INFO_EPD: the ThinkNode M1's
 * SSD1681). Every write there is a refresh: ~0.3-0.5 s partial, ~2 s full
 * with a black/white flash, and partial refreshes leave ghosts. So on
 * e-paper only, see push():
 *
 *   - a frame is sent only if it differs from the last one sent (a running
 *     signature of what was drawn, not a copy of the buffer);
 *   - a frame caused by a key goes at once; any other (a survey update,
 *     progress, the clock) at most every EPD_AUTO_MS, so a run refreshes
 *     every 2 s, not every 250 ms tick;
 *   - a full refresh clears the ghosts: the first frame, the frame that
 *     shows a run's result, and after EPD_PARTIALS partial ones (deferred
 *     past key-driven frames, so a button press never costs a flash);
 *   - it never blanks: it keeps its image unpowered, so the result of a run
 *     stays readable on the bench.
 *
 * This thread is the only caller of the display, at the lowest application
 * priority; a refresh blocks it (sleeping on the panel's BUSY line) and
 * nothing else. The radio is on another SPI bus, and GDFU's threads never
 * wait for this one.
 */

#include <zephyr/kernel.h>
#include <zephyr/device.h>
#include <zephyr/drivers/display.h>
#include <zephyr/display/cfb.h>
#include <zephyr/fs/fs.h>
#include <zephyr/input/input.h>
#include <zephyr/logging/log.h>
#include <zephyr/sys/util.h>

#include <ctype.h>
#include <stdarg.h>
#include <stdlib.h>
#include <strings.h>
#include <stdio.h>
#include <string.h>

#include "battery.h"
#include "config.h"
#include "dfu_runner.h"
#include "dfu_status.h"
#include "gdfu.h"
#include "survey.h"
#include "power_off.h"
#ifdef CONFIG_APP_BT_PAIRING
#include "pairing.h"
#endif

LOG_MODULE_REGISTER(ui, LOG_LEVEL_INF);

#define COLS        21
#define ROWS        8
#define ROW_H       8
#define LIST_ROWS   6           /* rows 1..6; 0 is the title, 7 the footer */
#define MAX_TARGETS 16
#define MAX_FILES   24
#define NAME_MAX_UI 48
#define BUNDLE_DIR  "/lfs1"

/* How often the screen is redrawn. Fast while a run is live so the bar
 * moves; the target list changes once a beacon interval (5 s) at most. */
#define TICK_RUN_MS  250
#define TICK_IDLE_MS 1000
/* Two presses of Left within this window stop a run: one is a slip. */
#define STOP_ARM_MS  3000
/* E-paper only: the least time between refreshes no key asked for, and
 * how many partial refreshes before a full one clears the ghosts
 * (Meshtastic's M1 build allows 10 fast refreshes in a row; this UI
 * changes a few characters at a time, so more). */
#define EPD_AUTO_MS  2000
#define EPD_PARTIALS 30

#define LONGPRESS_NODE DT_COMPAT_GET_ANY_STATUS_OKAY(zephyr_input_longpress)
#define ONE_BUTTON     DT_NODE_EXISTS(LONGPRESS_NODE)

#if ONE_BUTTON
BUILD_ASSERT(DT_PROP_LEN(LONGPRESS_NODE, input_codes) == 1 &&
	     DT_NODE_HAS_PROP(LONGPRESS_NODE, short_codes),
	     "the one-button UI wants one key with a short and a long code");
/* What the board's longpress filter reports for its one key. */
#define KEY_NEXT ((uint16_t)DT_PROP_BY_IDX(LONGPRESS_NODE, short_codes, 0))
#define KEY_OK   ((uint16_t)DT_PROP_BY_IDX(LONGPRESS_NODE, long_codes, 0))
#define HOLD_MS  DT_PROP(LONGPRESS_NODE, long_delay_ms)
/* CONFIRM's two rows. Cancel first: the cursor starts there, so starting a
 * run takes a tap and then a hold, never a hold that went on too long. */
enum { CONFIRM_CANCEL, CONFIRM_START, CONFIRM_ROWS };
#endif

enum screen { S_TARGETS, S_FILES, S_CONFIRM, S_RUN, S_POWER, S_OFF, S_FORGET };

/* TARGETS ends with a "Power off" row where the build can power off. */
#define POWER_ROW IS_ENABLED(CONFIG_POWEROFF)
/* Before it, with pairing: "Paired devices", which leads to FORGET. */
#define PAIRED_ROW IS_ENABLED(CONFIG_APP_BT_PAIRING)

/* Not an input code: ui_power_off()'s request, through the same queue as the
 * keys so it is handled on this thread, between two frames, never in the
 * middle of one. */
#define KEY_POWER_OFF 0xFFFFu
/* ui_redraw()'s request: no key, only a frame without waiting for the tick. */
#define KEY_REDRAW    0xFFFEu

struct file_row {
	char     name[NAME_MAX_UI];
	uint32_t size;
	bool     match;            /* the name looks meant for the target */
};

static const struct device *const disp = DEVICE_DT_GET(DT_CHOSEN(zephyr_display));

K_MSGQ_DEFINE(s_keys, sizeof(uint16_t), 8, 2);

static enum screen s_screen;
static struct survey_row s_targets[MAX_TARGETS];
static size_t s_ntargets;
static struct file_row s_files[MAX_FILES];
static size_t s_nfiles;
static int s_sel;             /* cursor in the current list */
static int s_top;             /* first visible row of the list */
static struct survey_row s_target;   /* the one chosen on TARGETS */
static struct file_row s_file;       /* the one chosen on FILES */
static char s_note[COLS + 1];        /* one-shot message for the footer */
static int64_t s_note_until;
static int64_t s_stop_armed_until;
static bool s_blanked;
static int64_t s_last_key;
static bool s_survey_fresh = true;   /* next survey_start() resets the table */
/* For a rate that excludes START's erase: the first progress seen. */
static uint32_t s_rate_sent0;
static int64_t s_rate_t0;
/* Given once the last frame is on the panel; see ui_power_off(). */
static K_SEM_DEFINE(s_off_done, 0, 1);

static void on_input(struct input_event *evt, void *user_data)
{
	ARG_UNUSED(user_data);
	if (evt->type != INPUT_EV_KEY || evt->value == 0) {
		return;   /* presses only; a release is not an action */
	}
	uint16_t code = evt->code;

#if ONE_BUTTON
	/* Only the filter's two codes. The key's own press arrives too (the
	 * filter listens to it, it does not swallow it); taken as a key, it
	 * would wake a blank display and let the short code that follows on
	 * release act, and a wake is not an action. */
	if (code != KEY_NEXT && code != KEY_OK) {
		return;
	}
#endif
	(void)k_msgq_put(&s_keys, &code, K_NO_WAIT);
}
INPUT_CALLBACK_DEFINE(NULL, on_input, NULL);

/* ---- Drawing ----------------------------------------------------------- */

/* Where the 21x8 grid starts. 0,0 on a 128x64 panel, as it always was;
 * centred on a larger one (the T096's 160x80 TFT: 16,8). Set once, in
 * ui_thread(), from the display's own size. */
static uint16_t s_x0, s_y0;

/* E-paper: what the frame being drawn contains, as a running FNV-1a over
 * every drawing call's arguments. Equal signatures, equal frames: every
 * pixel ui.c sets goes through text(), textf(), invert_row() or the bar. */
static bool s_epd;
static uint32_t s_sig;

static void sig_mix(const void *p, size_t n)
{
	const uint8_t *b = p;

	for (size_t i = 0; i < n; i++) {
		s_sig = (s_sig ^ b[i]) * 16777619u;
	}
}

static void sig_int(int v)
{
	sig_mix(&v, sizeof(v));
}

static void draw_line(int row, const char *line)
{
	sig_int(row);
	sig_mix(line, strlen(line) + 1);
	cfb_print(disp, line, s_x0, s_y0 + row * ROW_H);
}

static void text(int row, const char *s)
{
	char line[COLS + 1];

	snprintf(line, sizeof(line), "%s", s);
	draw_line(row, line);
}

static void textf(int row, const char *fmt, ...)
{
	char line[COLS + 1];
	va_list ap;

	va_start(ap, fmt);
	vsnprintf(line, sizeof(line), fmt, ap);
	va_end(ap);
	draw_line(row, line);
}

static void invert_row(int row)
{
	sig_int(-1 - row);
	cfb_invert_area(disp, s_x0, s_y0 + row * ROW_H, COLS * 6, ROW_H);
}

static void note(const char *msg)
{
	snprintf(s_note, sizeof(s_note), "%s", msg);
	s_note_until = k_uptime_get() + 2500;
}

/* The footer: a pending note if there is one, otherwise `hint`. */
static void footer(const char *hint)
{
	text(ROWS - 1, k_uptime_get() < s_note_until ? s_note : hint);
}

/* ---- Names ------------------------------------------------------------- */

/* A board name that fits beside an 8-digit ID. Keyed on the board ID from
 * the beacon, which is the contract's own numbering (gdfu_frame.c); a board
 * newer than this table falls back to its name, cut. */
static const char *board_short(const struct survey_row *r)
{
	static const char *const tbl[] = {
		NULL, "T114", "ProMicro", "SolarP1", "RAK3401", "RAK4631",
		"XIAO", "XIAO Sense",
	};

	if (r->channel < ARRAY_SIZE(tbl) && tbl[r->channel]) {
		return tbl[r->channel];
	}
	return r->name;
}

/* Lower-case alphanumerics only: "RAK_3401_repeater" -> "rak3401repeater". */
static void squash(const char *in, char *out, size_t cap)
{
	size_t n = 0;

	for (; *in && n + 1 < cap; in++) {
		if (isalnum((unsigned char)*in)) {
			out[n++] = (char)tolower((unsigned char)*in);
		}
	}
	out[n] = '\0';
}

/* Does `file` look meant for the target? A hint for the eye and the sort
 * order, never a gate: MeshCore's file names are a convention, not a
 * contract, and the target's bootloader checks the package anyway. */
static bool file_matches(const char *file, const struct survey_row *t)
{
	char f[NAME_MAX_UI], b[24];

	squash(file, f, sizeof(f));
	squash(board_short(t), b, sizeof(b));
	return b[0] && strstr(f, b) != NULL;
}

static const char *state_str(uint8_t st)
{
	switch (st) {
	case DFU_STATUS_IDLE:          return "Idle";
	case DFU_STATUS_SCANNING:      return "Searching";
	case DFU_STATUS_CONNECTING:    return "Connecting";
	case DFU_STATUS_STARTING:      return "Starting";
	case DFU_STATUS_ENABLING:      return "Entering bootldr";
	case DFU_STATUS_UPLOADING:     return "Sending";
	case DFU_STATUS_VALIDATING:    return "Validating";
	case DFU_STATUS_DISCONNECTING: return "Activating";
	case DFU_STATUS_COOLDOWN:      return "Retry wait";
	case DFU_STATUS_DONE:          return "DONE";
	case DFU_STATUS_FAILED:        return "FAILED";
	case DFU_STATUS_VERIFYING:     return "Verifying";
	case DFU_STATUS_AWAITING_PIN:  return "PIN wanted";
	case DFU_STATUS_AWAITING_KEY:  return "Key wanted";
	default:                       return "?";
	}
}

static const char *result_str(uint8_t r)
{
	switch (r) {
	case DFU_STATUS_RESULT_OK:                 return "Target is booting";
	case DFU_STATUS_RESULT_NO_TARGET:          return "Target not found";
	case DFU_STATUS_RESULT_SCAN_ERROR:         return "Radio error";
	case DFU_STATUS_RESULT_BAD_BUNDLE:         return "Bad firmware file";
	case DFU_STATUS_RESULT_CONNECT_FAILED:     return "Connect failed";
	case DFU_STATUS_RESULT_SERVICE_MISSING:
	case DFU_STATUS_RESULT_CHAR_MISSING:       return "Not a DFU target";
	case DFU_STATUS_RESULT_DISCONNECTED:       return "Link lost";
	case DFU_STATUS_RESULT_TIMEOUT:            return "Target stopped answ.";
	case DFU_STATUS_RESULT_REMOTE_ERROR:       return "Target refused";
	case DFU_STATUS_RESULT_FS_ERROR:           return "File read error";
	case DFU_STATUS_RESULT_RETRIES_EXHAUSTED:  return "Retries exhausted";
	case DFU_STATUS_RESULT_TARGET_REJECTED:    return "Image CRC rejected";
	case DFU_STATUS_RESULT_AUTH_REQUIRED:      return "Target wants a PIN";
	case DFU_STATUS_RESULT_AUTH_FAILED:        return "PIN rejected";
	case DFU_STATUS_RESULT_UNREACHABLE_TARGET: return "Wrong kind of target";
	case DFU_STATUS_RESULT_NO_APP_RULE:        return "No app rule";
	case DFU_STATUS_RESULT_KEY_REQUIRED:       return "Node needs a key";
	case DFU_STATUS_RESULT_KEY_REFUSED:        return "Node refused the key";
	case DFU_STATUS_RESULT_KEY_TIMEOUT:        return "No key from web app";
	case DFU_STATUS_RESULT_KEY_NOT_SET:        return "Node has no key set";
	default:                                   return "";
	}
}

/* ---- Lists ------------------------------------------------------------- */

static void list_clamp(size_t n)
{
	if (n == 0) {
		s_sel = s_top = 0;
		return;
	}
	s_sel = CLAMP(s_sel, 0, (int)n - 1);
	if (s_sel < s_top) {
		s_top = s_sel;
	} else if (s_sel >= s_top + LIST_ROWS) {
		s_top = s_sel - LIST_ROWS + 1;
	}
}

static void poll_targets(void)
{
	enum survey_kind k = survey_active();

	/* Someone else's survey — the browser on the Bluetooth tab — is left
	 * alone: one kind replaces the other (survey.h), and taking the radio
	 * back once a second would make that tab useless while the display is
	 * on. Polling resumes when it ends. */
	if (k != SURVEY_NONE && k != SURVEY_GDFU) {
		s_ntargets = 0;
		return;
	}
	/* Polling *is* the keep-alive: the survey stops itself when nobody
	 * has asked for a while, which is what a blanked display wants. */
	int rc = survey_start(SURVEY_GDFU, s_survey_fresh);

	if (rc) {
		s_ntargets = 0;
		return;
	}
	s_survey_fresh = false;

	size_t total = 0;

	s_ntargets = survey_get(s_targets, MAX_TARGETS, 0, &total);
}

static int file_cmp(const void *a, const void *b)
{
	const struct file_row *x = a, *y = b;

	if (x->match != y->match) {
		return x->match ? -1 : 1;
	}
	return strcmp(x->name, y->name);
}

static void load_files(void)
{
	struct fs_dir_t dir;
	struct fs_dirent ent;

	s_nfiles = 0;
	fs_dir_t_init(&dir);
	if (fs_opendir(&dir, BUNDLE_DIR) != 0) {
		return;
	}
	while (s_nfiles < MAX_FILES && fs_readdir(&dir, &ent) == 0 && ent.name[0]) {
		size_t len = strlen(ent.name);

		/* GDFU carries the legacy nrfutil package and nothing else. */
		if (ent.type != FS_DIR_ENTRY_FILE || len < 5 ||
		    strcasecmp(&ent.name[len - 4], ".zip") != 0 ||
		    len >= NAME_MAX_UI) {
			continue;
		}
		struct file_row *f = &s_files[s_nfiles++];

		memcpy(f->name, ent.name, len + 1);
		f->size = ent.size;
		f->match = file_matches(f->name, &s_target);
	}
	fs_closedir(&dir);
	qsort(s_files, s_nfiles, sizeof(s_files[0]), file_cmp);
}

/* ---- Screens ----------------------------------------------------------- */

/* TARGETS' rows: the targets, then "Paired devices", then "Power off". */
static size_t target_rows(void)
{
	return s_ntargets + (PAIRED_ROW ? 1 : 0) + (POWER_ROW ? 1 : 0);
}

static bool is_paired_row(int row)
{
	return PAIRED_ROW && row == (int)s_ntargets;
}

static bool is_power_row(int row)
{
	return POWER_ROW && row == (int)s_ntargets + (PAIRED_ROW ? 1 : 0);
}

/* The text of a row after the targets, and the footer that goes with it. */
static void draw_extra_row(int at, int row)
{
#ifdef CONFIG_APP_BT_PAIRING
	if (is_paired_row(row)) {
		textf(at, " Paired devices: %d", pairing_count());
		return;
	}
#endif
	text(at, " Power off");
}

static void extra_footer(void)
{
	if (is_paired_row(s_sel)) {
		footer(ONE_BUTTON ? "hold: forget them" : ">forget them");
	} else {
		footer(ONE_BUTTON ? "hold: power off" : ">power off");
	}
}

static void draw_targets(void)
{
	const struct app_config *cfg = app_config_current();
	struct battery_status bat;
	char bat_s[8] = "";

	if (battery_last(&bat)) {
		snprintf(bat_s, sizeof(bat_s), "%u%%", bat.percent);
	}
	textf(0, "GDFU %3uMHz%10s",
	      (unsigned)(gdfu_profile_hz(cfg->gdfu_profile) / 1000000u), bat_s);

	if (s_ntargets == 0) {
		enum survey_kind k = survey_active();

		if (k != SURVEY_NONE && k != SURVEY_GDFU) {
			text(2, "Radio busy: the");
			text(3, "browser is scanning");
		} else {
			text(2, "Listening for GDFU");
			text(3, "beacons...");
			text(4, "Target: 'start ota'");
		}
		int n = (int)target_rows();

		if (n > 0) {
			/* Only the rows after the targets, at the bottom. */
			list_clamp(n);
			for (int i = 0; i < n; i++) {
				draw_extra_row(LIST_ROWS + 1 - n + i, i);
			}
			invert_row(LIST_ROWS + 1 - n + s_sel);
			extra_footer();
			return;
		}
		footer(ONE_BUTTON ? "tap=next hold=select" : "");
		return;
	}
	list_clamp(target_rows());
	for (int i = 0; i < LIST_ROWS && s_top + i < (int)target_rows(); i++) {
		int row = s_top + i;

		if (row >= (int)s_ntargets) {
			draw_extra_row(1 + i, row);
		} else {
			const struct survey_row *r = &s_targets[row];

			/* "gdfu:7BEB7A0C" -> the 8 digits */
			textf(1 + i, "%-11.11s %s", board_short(r), r->id + 5);
		}
		if (row == s_sel) {
			invert_row(1 + i);
		}
	}
	if (s_sel >= (int)s_ntargets) {
		extra_footer();
		return;
	}
	const struct survey_row *r = &s_targets[s_sel];
	char hint[32];   /* text() cuts it to the panel */

	snprintf(hint, sizeof(hint), ONE_BUTTON ? "%d dBm  x%u  hold:ok" : "%d dBm  x%u  >file",
		 r->rssi, r->count);
	footer(hint);
}

/* FILES' rows: the files, and on a one-button board a last "< Back" row,
 * which stands in for the joystick's Left. */
static size_t file_rows(void)
{
	return s_nfiles + (ONE_BUTTON ? 1 : 0);
}

static bool on_back_row(void)
{
	return ONE_BUTTON && s_sel == (int)s_nfiles;
}

static void draw_files(void)
{
	textf(0, "File for %s", board_short(&s_target));
	if (s_nfiles == 0) {
		text(2, "No .zip in /lfs1.");
		text(3, "Upload one from the");
		text(4, "browser first.");
		if (ONE_BUTTON) {
			s_sel = 0;   /* the Back row, the only one */
			text(6, " < Back");
			invert_row(6);
			footer("hold: back");
		} else {
			footer("<back");
		}
		return;
	}
	list_clamp(file_rows());
	for (int i = 0; i < LIST_ROWS && s_top + i < (int)file_rows(); i++) {
		int row = s_top + i;

		if (row == (int)s_nfiles) {
			text(1 + i, " < Back");
		} else {
			const struct file_row *f = &s_files[row];

			textf(1 + i, "%c%s", f->match ? '*' : ' ', f->name);
		}
		if (row == s_sel) {
			invert_row(1 + i);
		}
	}
	if (on_back_row()) {
		footer("hold: back");
		return;
	}
	char hint[32];   /* text() cuts it to the panel */

	snprintf(hint, sizeof(hint), ONE_BUTTON ? "%u KB  hold: select" : "%u KB  <back  >ok",
		 (unsigned)(s_files[s_sel].size / 1024u));
	footer(hint);
}

static void draw_confirm(void)
{
	size_t len = strlen(s_file.name);

	text(0, "Flash this file:");
	/* The whole name, wrapped: on this screen it is the thing being
	 * checked, and the list cut it to 20 columns. */
	for (int i = 0; i < 3 && (size_t)i * COLS < len; i++) {
		textf(1 + i, "%.*s", COLS, s_file.name + i * COLS);
	}
	textf(4, "to %s %s", board_short(&s_target), s_target.id + 5);
#if ONE_BUTTON
	s_sel = CLAMP(s_sel, 0, CONFIRM_ROWS - 1);
	text(5, " Cancel");
	text(6, " START");
	invert_row(s_sel == CONFIRM_START ? 6 : 5);
	footer("tap=next hold=select");
#else
	text(6, "Press: START");
	footer("<cancel");
#endif
}

/* How the board comes back, in the panel's 21 columns. */
static void wake_lines(int row)
{
	const char *key = power_off_wake_label();

	if (key != NULL) {
		textf(row, "Wake: %s", key);
		text(row + 1, "  or RESET");
	} else {
		text(row, "Wake: RESET only");
	}
}

/* Why the last "Power off" was refused, shown on POWER itself for a few
 * seconds. Not a footer note: the refusal must be impossible to miss, and a
 * jump back to TARGETS looked exactly like nothing having happened. */
#define POWER_REFUSED_MS 4000
static const char *s_refused[2];
static int64_t s_refused_until;

static void draw_power(void)
{
	text(0, "Power off?");
	wake_lines(1);
	if (k_uptime_get() < s_refused_until) {
		text(3, s_refused[0]);
		text(4, s_refused[1]);
		invert_row(3);
		invert_row(4);
	}
#if ONE_BUTTON
	s_sel = CLAMP(s_sel, 0, CONFIRM_ROWS - 1);
	text(5, " Cancel");
	text(6, " Power off");
	invert_row(s_sel == CONFIRM_START ? 6 : 5);
	footer("tap=next hold=select");
#else
	text(6, "Press: power off");
	footer("<cancel");
#endif
}

#ifdef CONFIG_APP_BT_PAIRING
static void draw_forget(void)
{
	text(0, "Forget all devices?");
	textf(1, "Paired: %d", pairing_count());
	text(2, "Then forget the");
	text(3, "updater there too.");
#if ONE_BUTTON
	s_sel = CLAMP(s_sel, 0, CONFIRM_ROWS - 1);
	text(5, " Cancel");
	text(6, " Forget all");
	invert_row(s_sel == CONFIRM_START ? 6 : 5);
	footer("tap=next hold=select");
#else
	text(6, "Press: forget all");
	footer("<cancel");
#endif
}
#endif

static void draw_off(void)
{
	text(0, "Powering off...");
	wake_lines(2);
	if (power_off_wake_label() != NULL) {
		text(5, "Release the button.");
	}
}

static void draw_run(const struct dfu_status_view *v)
{
	bool done = !v->running &&
		    (v->state == DFU_STATUS_DONE || v->state == DFU_STATUS_FAILED);

	if (v->retries > 1 && v->attempt > 0 && !done) {
		textf(0, "%-14s %u/%u", state_str(v->state), v->attempt, v->retries);
	} else {
		text(0, state_str(v->state));
	}
	/* "GDFU wiscore_rak3401 7BEB7A0C": the prefix says nothing here. */
	text(1, strncmp(v->name, "GDFU ", 5) == 0 ? v->name + 5 : v->name);
	text(2, v->file);

	if (done) {
		text(4, result_str(v->result));
		textf(5, "after %u:%02u", (unsigned)(v->elapsed_ms / 60000u),
		      (unsigned)(v->elapsed_ms / 1000u % 60u));
		footer("Press: back");
		return;
	}

	/* The bar: an outline across the panel, filled to the percentage. */
	const int x0 = s_x0, y0 = s_y0 + 4 * ROW_H, w = COLS * 6, h = ROW_H - 1;
	struct cfb_position a = { x0, y0 }, b = { x0 + w - 1, y0 + h - 1 };

	cfb_draw_rect(disp, &a, &b);
	sig_int(-100 - (int)MIN(v->percent, 100u));
	if (v->percent > 0) {
		cfb_invert_area(disp, x0 + 1, y0 + 1,
				(uint16_t)((w - 2) * MIN(v->percent, 100u) / 100u),
				(uint16_t)(h - 2));
	}

	if (v->total > 0) {
		textf(5, "%3u%%  %u/%u KB", v->percent, (unsigned)(v->sent / 1024u),
		      (unsigned)(v->total / 1024u));
	}
	/* Rate over the transfer only: elapsed_ms includes the search and
	 * START's erase, which would make every run look slow. */
	if (v->state == DFU_STATUS_UPLOADING && v->sent > 0) {
		int64_t now = k_uptime_get();

		if (s_rate_t0 == 0 || v->sent < s_rate_sent0) {
			s_rate_t0 = now;
			s_rate_sent0 = v->sent;
		}
		int64_t ms = now - s_rate_t0;

		if (ms > 1000) {
			uint32_t bps = (uint32_t)((v->sent - s_rate_sent0) * 1000u / ms);

			textf(6, "%u.%u KB/s  %u:%02u", bps / 1024u, bps % 1024u * 10u / 1024u,
			      (unsigned)(v->elapsed_ms / 60000u),
			      (unsigned)(v->elapsed_ms / 1000u % 60u));
		}
	}
	bool armed = k_uptime_get() < s_stop_armed_until;

	if (ONE_BUTTON) {
		footer(armed ? "hold again: STOP" : "hold twice: stop");
	} else {
		footer(armed ? "<again: STOP" : "<<: stop");
	}
}

/* ---- Keys -------------------------------------------------------------- */

static void enter_screen(enum screen s)
{
	s_screen = s;
	s_sel = s_top = 0;
}

static void start_run(void)
{
	char path[sizeof(BUNDLE_DIR) + NAME_MAX_UI];

	snprintf(path, sizeof(path), BUNDLE_DIR "/%s", s_file.name);
	int rc = dfu_runner_start(path, s_target.id, false, false);

	if (rc) {
		LOG_WRN("start %s -> %s: rc=%d", path, s_target.id, rc);
		note(rc == -EBUSY ? "Busy - try again" : "Could not start");
		return;
	}
	LOG_INF("started from the display: %s -> %s", s_file.name, s_target.id);
	s_rate_t0 = 0;
	enter_screen(S_RUN);
}

/* POWER's "yes". The off sequence runs on power_off.c's thread; this one
 * keeps drawing OFF until ui_power_off() asks for the last frame. */
static void start_power_off(void)
{
	int rc = power_off_request();

	if (rc) {
		/* Stays on POWER, with the reason over the wake lines, so the
		 * same row can be chosen again once it has passed. Which of the
		 * two is asked again here; power_off_request() refuses for
		 * either, and the person holding the board wants to know which
		 * one to wait for. */
		bool transfer = power_off_transfer_busy();
		bool run = dfu_runner_busy();

		LOG_WRN("power-off refused: rc=%d (%s)", rc,
			run ? "DFU running" : transfer ? "transfer running" : "unsupported");
		if (rc != -EBUSY) {
			s_refused[0] = " Power-off is not";
			s_refused[1] = " in this build.";
		} else {
			/* Neither, with -EBUSY: the one that refused ended in
			 * the instant since. Still worth a retry. */
			s_refused[0] = run      ? " Not now: a flash"
				     : transfer ? " Not now: an upload"
						: " Not now: busy";
			s_refused[1] = " is running. Retry.";
		}
		s_refused_until = k_uptime_get() + POWER_REFUSED_MS;
		return;
	}
	LOG_INF("power-off chosen on the display");
	enter_screen(S_OFF);
}

#ifdef CONFIG_APP_BT_PAIRING
/* FORGET's "yes". */
static void forget_devices(void)
{
	LOG_INF("forgetting all paired devices, chosen on the display");
	pairing_forget_all();
	enter_screen(S_TARGETS);
	note("All forgotten");
}
#endif

/* Two presses within STOP_ARM_MS: the first arms, the second stops. */
static void stop_press(void)
{
	if (k_uptime_get() < s_stop_armed_until) {
		dfu_runner_stop();
		s_stop_armed_until = 0;
		note("Stopping...");
	} else {
		s_stop_armed_until = k_uptime_get() + STOP_ARM_MS;
	}
}

#if ONE_BUTTON
/* Short press: the next row, wrapping. Long press: select it. Every action
 * the joystick has is a row here or a long press; see the file comment. */
static void on_key_one(uint16_t code, const struct dfu_status_view *v)
{
	bool running = v->running || dfu_runner_busy();
	int n = s_screen == S_TARGETS ? (int)target_rows()
	      : s_screen == S_FILES   ? (int)file_rows()
	      : s_screen == S_CONFIRM ? CONFIRM_ROWS
	      : s_screen == S_POWER   ? CONFIRM_ROWS
	      : s_screen == S_FORGET  ? CONFIRM_ROWS : 0;

	if (s_screen == S_OFF) {
		return;   /* on its way; nothing left to choose */
	}
	if (code == KEY_NEXT) {
		if (s_screen == S_RUN) {
			if (!running) {   /* the result: any press leaves it */
				s_survey_fresh = true;
				enter_screen(S_TARGETS);
			}
		} else if (n > 0) {
			s_sel = (s_sel + 1) % n;
		}
		return;
	}
	if (code != KEY_OK) {
		return;
	}
	switch (s_screen) {
	case S_TARGETS:
		if (is_paired_row(s_sel)) {
			enter_screen(S_FORGET);
		} else if (is_power_row(s_sel)) {
			enter_screen(S_POWER);
		} else if (s_ntargets > 0) {
			s_target = s_targets[CLAMP(s_sel, 0, (int)s_ntargets - 1)];
			enter_screen(S_FILES);
			load_files();
		}
		break;
	case S_FILES:
		if (on_back_row() || s_nfiles == 0) {
			enter_screen(S_TARGETS);
		} else {
			s_file = s_files[s_sel];
			enter_screen(S_CONFIRM);
		}
		break;
	case S_CONFIRM:
		if (s_sel == CONFIRM_START) {
			start_run();
		} else {
			enter_screen(S_FILES);
			load_files();
		}
		break;
	case S_RUN:
		if (running) {
			stop_press();
		} else {
			s_survey_fresh = true;
			enter_screen(S_TARGETS);
		}
		break;
	case S_POWER:
		if (s_sel == CONFIRM_START) {
			start_power_off();
		} else {
			enter_screen(S_TARGETS);
		}
		break;
	case S_FORGET:
#ifdef CONFIG_APP_BT_PAIRING
		if (s_sel == CONFIRM_START) {
			forget_devices();
			break;
		}
#endif
		enter_screen(S_TARGETS);
		break;
	case S_OFF:
		break;
	}
}
#endif

static void on_key(uint16_t code, const struct dfu_status_view *v)
{
#if ONE_BUTTON
	on_key_one(code, v);
#else
	int n = s_screen == S_TARGETS ? (int)target_rows()
	      : s_screen == S_FILES   ? (int)s_nfiles : 0;

	if (s_screen == S_OFF) {
		return;   /* on its way; nothing left to choose */
	}
	switch (code) {
	case INPUT_KEY_UP:
		s_sel = MAX(s_sel - 1, 0);
		return;
	case INPUT_KEY_DOWN:
		s_sel = MIN(s_sel + 1, MAX(n - 1, 0));
		return;
	default:
		break;
	}

	bool fwd = code == INPUT_KEY_RIGHT || code == INPUT_KEY_ENTER;
	bool back = code == INPUT_KEY_LEFT;

	switch (s_screen) {
	case S_TARGETS:
		if (fwd && is_paired_row(s_sel)) {
			enter_screen(S_FORGET);
		} else if (fwd && is_power_row(s_sel)) {
			enter_screen(S_POWER);
		} else if (fwd && s_ntargets > 0) {
			s_target = s_targets[s_sel];
			enter_screen(S_FILES);
			load_files();
		}
		break;
	case S_FILES:
		if (back) {
			enter_screen(S_TARGETS);
		} else if (fwd && s_nfiles > 0) {
			s_file = s_files[s_sel];
			enter_screen(S_CONFIRM);
		}
		break;
	case S_CONFIRM:
		/* Enter only — Right is how you got here, and a run should
		 * take a deliberate press, not a joystick held over. */
		if (code == INPUT_KEY_ENTER) {
			start_run();
		} else if (back) {
			enter_screen(S_FILES);
			load_files();
		}
		break;
	case S_RUN:
		if (v->running || dfu_runner_busy()) {
			if (back) {
				stop_press();
			}
		} else if (fwd || back) {
			s_survey_fresh = true;
			enter_screen(S_TARGETS);
		}
		break;
	case S_POWER:
		/* Enter only, as CONFIRM: Right is how you got here. */
		if (code == INPUT_KEY_ENTER) {
			start_power_off();
		} else if (back) {
			enter_screen(S_TARGETS);
		}
		break;
	case S_FORGET:
#ifdef CONFIG_APP_BT_PAIRING
		if (code == INPUT_KEY_ENTER) {
			forget_devices();
			break;
		}
#endif
		if (back) {
			enter_screen(S_TARGETS);
		}
		break;
	case S_OFF:
		break;
	}
#endif
}

/* ---- The thread -------------------------------------------------------- */

static void set_blank(bool on)
{
	if (on != s_blanked) {
		s_blanked = on;
		if (on) {
			display_blanking_on(disp);
		} else {
			display_blanking_off(disp);
		}
	}
}

/* E-paper state for push(). */
static uint32_t s_epd_sig;          /* signature of the frame on the panel */
static bool s_epd_shown;            /* has any frame been sent */
static int64_t s_epd_last;          /* when the last frame was sent */
static int s_epd_partials;          /* partial refreshes since the last full */
static bool s_epd_full_due = true;  /* the first frame is a full refresh */

/* Send the frame just drawn. Anything but e-paper: always, as before. */
static void push(bool by_key)
{
	if (!s_epd) {
		cfb_framebuffer_finalize(disp);
		return;
	}
	int64_t now = k_uptime_get();

	if (s_epd_shown && s_sig == s_epd_sig) {
		return;   /* nothing changed: no refresh */
	}
	if (!by_key && s_epd_shown && now - s_epd_last < EPD_AUTO_MS) {
		return;   /* drawn again next tick, and sent once allowed */
	}
	bool full = s_epd_full_due || (!by_key && s_epd_partials >= EPD_PARTIALS);

	if (full) {
		/* The SSD16xx's full refresh: with blanking on, a write only
		 * fills the controller's RAM; turning blanking off refreshes
		 * the whole panel with the full waveform. */
		display_blanking_on(disp);
		cfb_framebuffer_finalize(disp);
		display_blanking_off(disp);
		s_epd_partials = 0;
		s_epd_full_due = false;
	} else {
		cfb_framebuffer_finalize(disp);   /* partial refresh */
		s_epd_partials++;
	}
	s_epd_sig = s_sig;
	s_epd_shown = true;
	s_epd_last = now;
}

/*
 * power_off.c's step 6, run on this thread: the last frame, then nothing.
 *
 * An LCD or OLED is blanked — the SSD1306's "display off", the T096's
 * backlight through its wrapper — because a lit panel on a board that is
 * otherwise off is the drain this whole feature exists to remove, and on a
 * board whose panel rail stays up through System OFF it is all that turns it
 * off. E-paper keeps its image unpowered, so it gets a final full refresh
 * saying the board is off and how to wake it, which then stays readable on
 * a dead board for as long as anyone cares to look.
 *
 * Never returns: power_off.c holds the radio and the rails from here on, and
 * a frame drawn after this would be drawn on a panel whose power is about to
 * go, if it has not gone already.
 */
static void ui_shutdown(void)
{
	if (s_epd && !s_blanked) {
		cfb_framebuffer_clear(disp, false);
		s_sig = 2166136261u;
		sig_int(S_OFF);
		text(0, "Powered off.");
		wake_lines(2);
		s_epd_full_due = true;
		push(true);
	} else if (!s_epd) {
		display_blanking_on(disp);
		s_blanked = true;
	}
	LOG_INF("display released for power-off");
	k_sem_give(&s_off_done);
	for (;;) {
		k_sleep(K_FOREVER);
	}
}

void ui_power_off(void)
{
	uint16_t code = KEY_POWER_OFF;

	/* Keys still queued mean nothing now, and a full queue must not drop
	 * this one. */
	k_msgq_purge(&s_keys);
	if (k_msgq_put(&s_keys, &code, K_MSEC(100)) != 0) {
		LOG_WRN("display did not take the power-off request");
		return;
	}
	/* An e-paper full refresh is ~2 s; give it room, but do not let a
	 * stuck display keep the board on. */
	if (k_sem_take(&s_off_done, K_SECONDS(5)) != 0) {
		LOG_WRN("display did not finish in time — powering off anyway");
	}
}

#ifdef CONFIG_APP_BT_PAIRING
void ui_redraw(void)
{
	uint16_t code = KEY_REDRAW;

	/* A full queue means a frame is due anyway. */
	(void)k_msgq_put(&s_keys, &code, K_NO_WAIT);
}

/* A press that began before the code was there is not an answer to it. */
#define PAIR_KEY_DELAY_MS 1000

static int64_t s_compare_since;   /* 0: no code to compare on the screen */
static uint32_t s_compare_digits; /* the code on the screen */

static void draw_pairing(enum pairing_ask ask, uint32_t digits)
{
	text(0, "Bluetooth pairing");
	textf(2, "   %s: %03u %03u", ask == PAIRING_ASK_PIN ? " PIN" : "Code",
	      (unsigned int)(digits / 1000), (unsigned int)(digits % 1000));
	invert_row(2);
	switch (ask) {
	case PAIRING_ASK_PIN:
		text(4, "Type it on the phone");
		text(5, "or computer.");
		break;
	case PAIRING_ASK_COMPARE:
		text(4, "Same code on the");
		text(5, "phone or computer?");
		footer(ONE_BUTTON ? "hold: yes    tap: no" : "press: yes  left: no");
		break;
	default:
		text(4, "Now answer on the");
		text(5, "phone or computer.");
		break;
	}
}

static void pairing_key(uint16_t code)
{
	if (s_compare_since == 0 ||
	    k_uptime_get() - s_compare_since < PAIR_KEY_DELAY_MS) {
		return;
	}
#if ONE_BUTTON
	bool yes = code == KEY_OK, no = code == KEY_NEXT;
#else
	bool yes = code == INPUT_KEY_ENTER, no = code == INPUT_KEY_LEFT;
#endif
	if (yes || no) {
		pairing_answer(s_compare_digits, yes);
	}
}
#endif

static void ui_thread(void *a, void *b, void *c)
{
	ARG_UNUSED(a);
	ARG_UNUSED(b);
	ARG_UNUSED(c);

	if (!device_is_ready(disp)) {
		/* A display marked zephyr,deferred-init (the ThinkNode M1's
		 * e-paper, whose driver can wait on its BUSY line for ever) is
		 * brought up here, where only this thread waits on it. */
		LOG_INF("display: bringing up %s", disp->name);
		int rc = device_init(disp);

		if (rc != 0 && rc != -EALREADY) {
			LOG_ERR("display init failed (%d)", rc);
		}
	}
	if (!device_is_ready(disp)) {
		LOG_ERR("display not ready — no on-device UI this boot");
		return;
	}
	{
		struct display_capabilities caps;

		display_get_capabilities(disp, &caps);
		s_epd = (caps.screen_info & SCREEN_INFO_EPD) != 0;
	}
	display_blanking_on(disp);   /* hide the controller's stale RAM */
	if (cfb_framebuffer_init(disp)) {
		LOG_ERR("framebuffer init failed — no on-device UI this boot");
		return;
	}
	cfb_framebuffer_set_font(disp, 0);   /* the only one: ui_font.c */
	{
		int w = cfb_get_display_parameter(disp, CFB_DISPLAY_WIDTH);
		int h = cfb_get_display_parameter(disp, CFB_DISPLAY_HEIGHT);

		s_x0 = w > 128 ? (uint16_t)((w - 128) / 2) : 0;
		s_y0 = h > 64 ? (uint16_t)((h - 64) / 2) : 0;
	}
	if (s_epd) {
		/* The driver cleared the panel at init (a full refresh), and
		 * the first frame is another: clearing here would be a third. */
		cfb_framebuffer_clear(disp, false);
	} else {
		cfb_framebuffer_clear(disp, true);
		display_blanking_off(disp);
	}
	s_last_key = k_uptime_get();
#if ONE_BUTTON
	LOG_INF("display UI up: one button (tap = next, hold %d ms = select)%s", HOLD_MS,
		s_epd ? ", e-paper" : "");
#else
	LOG_INF("display UI up: joystick%s", s_epd ? ", e-paper" : "");
#endif

	bool was_busy = false;

	for (;;) {
		struct dfu_status_view v;
		uint16_t code;
		bool busy = dfu_runner_busy();
		int tick = (busy || s_screen == S_RUN) ? TICK_RUN_MS : TICK_IDLE_MS;
		bool key = k_msgq_get(&s_keys, &code, K_MSEC(tick)) == 0;

		busy = dfu_runner_busy();
		dfu_status_get(&v);

		if (key && code == KEY_POWER_OFF) {
			ui_shutdown();
		}

		/* A run starting or ending — from here, the browser or
		 * auto_flash — is worth waking up for and owns the screen. */
		if (busy != was_busy) {
			s_last_key = k_uptime_get();
			if (busy) {
				s_rate_t0 = 0;
				enter_screen(S_RUN);
			} else {
				/* The result stays on an e-paper panel: give it a
				 * clean one. */
				s_epd_full_due = true;
			}
			was_busy = busy;
		}
#ifdef CONFIG_APP_BT_PAIRING
		uint32_t digits;
		enum pairing_ask ask = pairing_ask_get(&digits);

		if (key && ask == PAIRING_ASK_COMPARE && code != KEY_REDRAW) {
			pairing_key(code);
			ask = pairing_ask_get(&digits);
			key = false;
		}
		if (key && (ask != PAIRING_ASK_NONE || code == KEY_REDRAW)) {
			key = false;   /* the digits hide what a key would act on */
		}
		if (ask != PAIRING_ASK_COMPARE) {
			s_compare_since = 0;
		}
		if (ask != PAIRING_ASK_NONE) {
			s_last_key = k_uptime_get();
			if (s_blanked) {
				set_blank(false);
			}
		}
#endif
		if (key) {
			s_last_key = k_uptime_get();
			if (s_blanked) {
				set_blank(false);   /* a wake is not an action */
			} else {
				on_key(code, &v);
			}
		}
		if (!busy && !s_epd && CONFIG_APP_UI_BLANK_S > 0 &&
		    k_uptime_get() - s_last_key > CONFIG_APP_UI_BLANK_S * 1000LL) {
			set_blank(true);
		}
		if (s_blanked) {
			continue;   /* and the survey, unpolled, stops itself */
		}

		if (s_screen == S_TARGETS) {
			poll_targets();
		}
		cfb_framebuffer_clear(disp, false);
		s_sig = 2166136261u;
		sig_int(s_screen);
#ifdef CONFIG_APP_BT_PAIRING
		if (ask != PAIRING_ASK_NONE) {
			draw_pairing(ask, digits);
			push(true);
			if (ask == PAIRING_ASK_COMPARE &&
			    (s_compare_since == 0 || s_compare_digits != digits)) {
				s_compare_since = k_uptime_get();
				s_compare_digits = digits;
			}
			continue;
		}
#endif
		switch (s_screen) {
		case S_TARGETS: draw_targets(); break;
		case S_FILES:   draw_files();   break;
		case S_CONFIRM: draw_confirm(); break;
		case S_RUN:     draw_run(&v);   break;
		case S_POWER:   draw_power();   break;
		case S_OFF:     draw_off();     break;
		case S_FORGET:
#ifdef CONFIG_APP_BT_PAIRING
			draw_forget();
#endif
			break;
		}
		push(key);
	}
}

/* 4 KB: this thread reaches fs_opendir/fs_readdir, and a thread here that
 * can reach fs_* needs several KB beyond what its own code wants (CLAUDE.md,
 * "Four threads have overflowed"). Low priority: it only draws. */
K_THREAD_DEFINE(ui_tid, 4096, ui_thread, NULL, NULL, NULL,
		K_LOWEST_APPLICATION_THREAD_PRIO, 0, 1000);
