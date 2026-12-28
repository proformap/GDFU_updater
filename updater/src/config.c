/*
 * config.txt parser — line-based `key=value` with `#`/`;` comments and
 * trimmed whitespace. Reads the whole file in one go (it is capped at
 * 1023 bytes) and walks it line by line.
 *
 * Design notes:
 *  - Defaults live in apply_defaults(). Unknown keys are ignored so the
 *    file survives forwards/backwards compatibility with older builds.
 *  - Every key parses via a small handler function — adding a knob is
 *    "extend struct app_config + one line in apply_kv()" and nothing else.
 *  - Uses fs_read one line at a time (no fs_file_gets in this Zephyr
 *    revision, so we buffer + split ourselves).
 */

#include "config.h"

#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/fs/fs.h>
#include <stdlib.h>
#include <string.h>
#include <ctype.h>

LOG_MODULE_REGISTER(app_config, LOG_LEVEL_INF);

static struct app_config s_current;

/* ---- defaults ---------------------------------------------------------- */
static void apply_defaults(struct app_config *c)
{
	memset(c, 0, sizeof(*c));
	/* Empty: auto-flash refuses to run rather than guess which package
	 * goes to which board. */
	c->ble_firmware_mapping[0] = '\0';
	c->retries        = 5;
	/* -75 dBm: a beacon heard at -90 does not mean a 500 KB transfer will
	 * complete, and refusing up front is cheaper than a failed attempt. */
	c->min_rssi       = -75;
	c->retry_cooldown = 5;
	c->wedge_cooldown = 10;
	c->ble_tx_power   = 8;
	c->scan_timeout   = 0;
	c->auto_flash     = false;
	c->fast_charge    = false;
	c->gdfu_profile   = 2;
	c->gdfu_tx_power  = 10;
	c->link_rate      = 1;
}

/* ---- small string helpers --------------------------------------------- */
/* In-place trim of leading + trailing whitespace (including CR/LF). */
static void trim(char *s)
{
	size_t n = strlen(s);
	while (n > 0 && (s[n - 1] == ' ' || s[n - 1] == '\t' ||
			 s[n - 1] == '\r' || s[n - 1] == '\n')) {
		s[--n] = '\0';
	}
	size_t lead = 0;
	while (s[lead] == ' ' || s[lead] == '\t') lead++;
	if (lead) memmove(s, s + lead, n - lead + 1);
}

static bool parse_bool(const char *v)
{
	return v[0] == '1' || v[0] == 't' || v[0] == 'T' ||
	       v[0] == 'y' || v[0] == 'Y';
}

/* ---- key dispatch ----------------------------------------------------- */
static void apply_kv(struct app_config *c, const char *key, const char *val)
{
	if (!strcmp(key, "ble_firmware_mapping")) {
		snprintf(c->ble_firmware_mapping,
			 sizeof(c->ble_firmware_mapping), "%s", val);
		return;
	}
	/* Out-of-range values are ignored and the default stays; the web
	 * editor blocks them before they are written. */
	int n = atoi(val);
	if (!strcmp(key, "retries")) {
		if (n >= 1 && n <= 255) c->retries = (uint8_t)n;
	} else if (!strcmp(key, "min_rssi")) {
		if (n >= -127 && n <= 0) c->min_rssi = (int8_t)n;
	} else if (!strcmp(key, "retry_cooldown")) {
		if (n >= 0 && n <= 600) c->retry_cooldown = (uint16_t)n;
	} else if (!strcmp(key, "wedge_cooldown")) {
		if (n >= 0 && n <= 600) c->wedge_cooldown = (uint16_t)n;
	} else if (!strcmp(key, "ble_tx_power")) {
		if (n >= -40 && n <= 20) c->ble_tx_power = (int8_t)n;
	} else if (!strcmp(key, "scan_timeout")) {
		if (n >= 0 && n <= 65535) c->scan_timeout = (uint16_t)n;
	} else if (!strcmp(key, "auto_flash")) {
		c->auto_flash = parse_bool(val);
	} else if (!strcmp(key, "fast_charge")) {
		c->fast_charge = parse_bool(val);
	} else if (!strcmp(key, "gdfu_profile")) {
		/* The three profiles the RF contract defines. */
		if (n >= 1 && n <= 3) c->gdfu_profile = (uint8_t)n;
	} else if (!strcmp(key, "gdfu_tx_power")) {
		/* The target's SET_TX_POWER range: it NACKs outside 10..22. */
		if (n >= 10 && n <= 22) c->gdfu_tx_power = (int8_t)n;
	} else if (!strcmp(key, "link_rate")) {
		if (n >= 0 && n <= 5) c->link_rate = (uint8_t)n;
	} else {
		/* Includes the parent project's BLE/WiFi keys, so one
		 * config.txt can be shared. */
		LOG_DBG("ignoring unknown key '%s'", key);
	}
}

/* ---- file → lines helper ---------------------------------------------- */
/* Read the whole file into `dst`, chunked. Fails on files > `dst_sz - 1`
 * bytes (config.txt is expected to be <2 KB, we cap smaller). Returns
 * bytes read on success or -errno on failure.
 */
static int read_all(const char *path, char *dst, size_t dst_sz)
{
	struct fs_file_t f;
	fs_file_t_init(&f);
	int rc = fs_open(&f, path, FS_O_READ);
	if (rc < 0) return rc;

	ssize_t total = 0;
	while ((size_t)total < dst_sz - 1) {
		ssize_t n = fs_read(&f, &dst[total], (dst_sz - 1) - total);
		if (n < 0) { fs_close(&f); return (int)n; }
		if (n == 0) break;
		total += n;
	}
	fs_close(&f);
	dst[total] = '\0';
	return (int)total;
}

/* ---- entry points ----------------------------------------------------- */
bool app_config_load(void)
{
	apply_defaults(&s_current);

	char blob[1024];
	int n = read_all(APP_CONFIG_PATH, blob, sizeof(blob));
	if (n < 0) {
		LOG_INF("%s not present (rc=%d) — using defaults", APP_CONFIG_PATH, n);
		return false;
	}
	if (n == 0) {
		LOG_INF("%s is empty — using defaults", APP_CONFIG_PATH);
		return false;
	}

	/* Walk lines in place. picolibc lacks strsep(), so hand-roll:
	 * find each '\n', null-terminate at it, process the segment, advance.
	 * `blob` is already null-terminated at `blob[n]`.
	 */
	char *line = blob;
	while (line < &blob[n]) {
		char *nl = strchr(line, '\n');
		if (nl) *nl = '\0';

		trim(line);
		if (line[0] != '\0' && line[0] != '#' && line[0] != ';') {
			char *eq = strchr(line, '=');
			if (eq) {
				*eq = '\0';
				char *key = line;
				char *val = eq + 1;
				trim(key);
				trim(val);
				apply_kv(&s_current, key, val);
			}
		}

		if (!nl) break;
		line = nl + 1;
	}
	LOG_INF("loaded %s", APP_CONFIG_PATH);
	return true;
}

const struct app_config *app_config_current(void)
{
	return &s_current;
}
