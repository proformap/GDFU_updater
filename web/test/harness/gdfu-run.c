/*
 * One whole DFU run on the host, driven by gdfu-sealed-run.test.mjs: the real
 * dfu_runner.c, transport_gdfu.c, gdfu_keys.c, gdfu_seal.c and gdfu_frame.c
 * against a node, with a client that answers requests for session keys.
 *
 * Replaced here: the radio (gdfu.c), the file system, the display and LED.
 * Time is simulated, so a five-minute wait costs nothing.
 *
 *   gdfu-run name=value ...   -> one line of name=value results
 */
#include <stdlib.h>
#include <zephyr/kernel.h>
#include <zephyr/random/random.h>

#include "app.h"
#include "battery.h"
#include "dfu_runner.h"
#include "dfu_status.h"
#include "dfu_transport.h"
#include "firmware_inspect.h"
#include "firmware_map.h"
#include "gdfu.h"
#include "gdfu_keys.h"
#include "gdfu-run.h"
#include "power_off.h"
#include "survey.h"

static struct {
	int with_key;       /* the run is started with a key */
	int node_key;       /* the node has one */
	int wrong;          /* the client derives from another key */
	int client;         /* how many requests the client answers; -1 = all */
	int think;          /* ms before its first answer */
	int size;           /* image bytes */
	int dat;            /* init packet bytes */
	int scan;           /* scan_timeout, s */
	int cut_at;         /* cut the link at this DATA frame; 0 = START; -1 = never */
	int cut_ms;
	int cut_data_only;  /* other frames still pass */
	int cut_times;
	int deaf_ms;        /* the node hears nothing this long, from the first START on */
	int loss;           /* random loss, percent of all frames */
	int seed;
	int stop_at;        /* the operator stops at this DATA frame; 0 = START */
	int stop_ms;        /* ...or this long after the first START went out */
	int again_ms;       /* ...and once more, this long after that; 0 = no */
	int stop_wait;      /* ... or while the run waits for keys */
	int flash_fail;     /* the node's flash fails at this image write, once */
	int forge;          /* a forged beacon says that the node has no key */
	int detailed;       /* the detailed log */
} o = { .with_key = 1, .node_key = 1, .client = -1, .think = 300, .size = 20000,
	.dat = 14, .cut_at = -1, .cut_times = 1, .seed = 1, .stop_at = -1, .stop_ms = -1 };

static int64_t s_now = 1;
static struct app_config s_cfg;
static int s_final = -1, s_resets, s_asked, s_offers, s_stale, s_data, s_starts;
static int s_plain, s_busy, s_nack16;

/* ---- air ---------------------------------------------------------------- */
static struct gdfu_beacon s_row;
static bool s_row_valid, s_armed, s_session, s_cancel, s_answered;
static struct gdfu_frame s_sent, s_answer;
static int64_t s_cut_until, s_deaf_until, s_stop_at;

static bool lost(int type)
{
	if (s_now < s_cut_until && (!o.cut_data_only || type == GDFU_PKT_DATA)) return true;
	return o.loss && rand() % 100 < o.loss;
}

void node_tx(const uint8_t *raw, size_t len)
{
	struct gdfu_frame f;

	if (gdfu_frame_decode(raw, len, &f) != GDFU_DECODE_OK) abort();
	if (lost(f.type)) return;
	if (f.type == GDFU_PKT_BEACON) {
		if (!s_armed || s_session) return;
		if (!s_row_valid) memset(&s_row, 0, sizeof(s_row));
		if (o.forge) f.length = 2, f.payload[1] = 0;
		s_row.target_id = f.target_id;
		s_row.board_id = gdfu_beacon_parse(&f, &s_row.auth);
		s_row.profile = f.profile;
		s_row.rssi = -50;
		s_row.last_seen = s_now;
		s_row_valid = true;
	} else if (s_session && f.session_id == s_sent.session_id &&
		   f.sequence == s_sent.sequence) {
		s_answer = f;
		s_answered = true;
		s_nack16 += f.type == GDFU_PKT_NACK && f.offset == GDFU_NACK_AUTH;
		s_busy += f.type == GDFU_PKT_NACK && f.offset == GDFU_NACK_BUSY;
	}
}

int node_flash_fails(void)
{
	static int writes;

	return o.flash_fail && ++writes == o.flash_fail;
}

/* ---- the client ----------------------------------------------------------- */
static void client(void)
{
	static struct gdfu_key_request w;
	static int64_t since;
	struct gdfu_key_request cur;

	if (!gdfu_keys_wanted(&cur)) {
		since = 0;
		return;
	}
	if (!since) {            /* reads the challenge once, then thinks */
		w = cur;
		since = s_now;
		s_asked++;
		if (o.stop_wait) dfu_runner_stop();
	}
	if (o.client >= 0 && s_offers >= o.client) return;
	if (s_now - since < (s_offers || s_stale ? 300 : o.think)) return;

	struct gdfu_session_keys k = { .target_id = w.target_id };

	memcpy(k.challenge, w.challenge, 16);
	sys_rand_get(k.nonce, sizeof(k.nonce));
	node_derive(k.challenge, k.nonce, k.target_id, k.seal.enc, k.seal.mac);
	if (o.wrong) k.seal.mac[0] ^= 1;
	int rc = gdfu_keys_offer(&k);

	if (rc == 0) s_offers++;
	else if (rc == -ESTALE) s_stale++, since = 0;
	else abort();
}

/* ---- time ------------------------------------------------------------------- */
int64_t sim_uptime(void) { return s_now; }

static void advance(int64_t until, const bool *stop)
{
	while (!(stop && *stop)) {
		int64_t t = node_next();

		if (t > until) {
			if (until > s_now) s_now = until;
			return;
		}
		if (t > s_now) s_now = t;
		node_tick();
	}
}

void sim_sleep(int64_t ms)
{
	if (s_now > 3 * 3600 * 1000) { fprintf(stderr, "never ends\n"); exit(3); }
	advance(s_now + ms, NULL);
	client();
}

/* ---- gdfu.c --------------------------------------------------------------- */
int gdfu_send(const struct gdfu_frame *f)
{
	uint8_t raw[GDFU_MAX_FRAME_SIZE];
	int n = gdfu_frame_encode(f, raw, sizeof(raw));
	static uint32_t seen = UINT32_MAX;

	if (n < 0) abort();
	if (f->type == GDFU_PKT_START) {
		s_starts++;
		if (o.stop_ms >= 0 && !s_stop_at) s_stop_at = s_now + o.stop_ms;
		s_data = 0;
		seen = f->sequence;
		s_plain += f->length != GDFU_SEAL_START_LEN;
		if (o.stop_at == 0) dfu_runner_stop();
	}
	if (f->type == GDFU_PKT_DATA && f->sequence != seen) {
		seen = f->sequence;
		if (++s_data == o.cut_at && o.cut_times-- > 0) s_cut_until = s_now + o.cut_ms;
		if (s_data == o.stop_at) dfu_runner_stop();
	}
	advance(s_now + 9, NULL);   /* air time */
	if (o.deaf_ms && !s_deaf_until) s_deaf_until = s_now + o.deaf_ms;
	if (!lost(f->type) && s_now >= s_deaf_until) {
		/* At START: it arrives, its answer does not. */
		if (f->type == GDFU_PKT_START && o.cut_at == 0 && o.cut_times-- > 0)
			s_cut_until = s_now + o.cut_ms;
		node_rx(raw, (size_t)n);
	}
	return 0;
}

int gdfu_exchange(const struct gdfu_frame *f, uint32_t timeout_ms, struct gdfu_frame *reply)
{
	if (s_cancel) return -ECANCELED;
	s_sent = *f;
	s_answered = false;
	int64_t until = s_now + timeout_ms;

	gdfu_send(f);
	if (s_stop_at > 0 && s_stop_at <= until && !s_cancel) {
		advance(s_stop_at, &s_answered);
		if (s_now >= s_stop_at) {
			s_stop_at = o.again_ms ? s_now + o.again_ms : -1;
			o.again_ms = 0;
			dfu_runner_stop();
		}
	}
	if (s_cancel) return -ECANCELED;   /* at once, not at `until` */
	advance(until, &s_answered);
	if (!s_answered) return -ETIMEDOUT;
	*reply = s_answer;
	return 0;
}

size_t gdfu_table_get(struct gdfu_beacon *out, size_t max, size_t off, size_t *total)
{
	if (total) *total = s_row_valid;
	if (!s_row_valid || off || !max) return 0;
	*out = s_row;
	return 1;
}
void gdfu_table_forget(uint32_t id) { if (s_row.target_id == id) s_row_valid = false; }
bool gdfu_radio_present(void) { return true; }
uint32_t gdfu_profile_hz(uint8_t p) { return p; }
int gdfu_find_arm(const struct app_config *c) { (void)c; s_armed = true; return 0; }
void gdfu_find_disarm(void) { s_armed = false; }
int gdfu_session_begin(const struct app_config *c, bool d)
{ (void)c; if (d != !!o.detailed) abort(); s_session = true; return 0; }
void gdfu_session_signal(char *b, size_t n) { snprintf(b, n, "-90/-85/-80 dBm"); }
void gdfu_session_end(void) { s_session = false; }
void gdfu_cancel(void) { s_cancel = true; }
bool gdfu_cancelled(void) { return s_cancel; }
void gdfu_cancel_clear(void) { s_cancel = false; }

/* ---- wiping: every place keys were wiped must still be clean at the end ---- */
static struct gdfu_seal_keys *s_wiped[8];
#undef gdfu_seal_wipe
void gdfu_seal_wipe(struct gdfu_seal_keys *k);
void run_seal_wipe(struct gdfu_seal_keys *k)
{
	int i = 0;

	while (i < 8 && s_wiped[i] && s_wiped[i] != k) i++;
	if (i == 8) abort();
	s_wiped[i] = k;
	gdfu_seal_wipe(k);
}

/* ---- the rest of the board ------------------------------------------------- */
static uint8_t image_byte(uint32_t i) { return (uint8_t)(i * 7 + (i >> 8) * 13 + 5); }
/* With REAL_PACKAGE the package comes from a file, through firmware_zip.c and
 * firmware_inspect.c (package-check.test.mjs). */
#ifndef REAL_PACKAGE
int firmware_inspect_for_run(const char *p, struct fw_inspect *out)
{
	(void)p;
	memset(out, 0, sizeof(*out));
	out->ok = true;
	return 0;
}
int firmware_zip_open(const char *p, struct firmware_bundle *b, char *e, size_t n)
{
	(void)p; (void)e; (void)n;
	memset(b, 0, sizeof(*b));
	b->type = FW_TYPE_APPLICATION;
	b->dat.size = (uint32_t)o.dat;
	b->bin.size = (uint32_t)o.size;
	return 0;
}
int firmware_zip_read(const struct zip_entry *e, uint32_t off, void *buf, uint32_t len)
{
	for (uint32_t i = 0; i < len; i++)
		((uint8_t *)buf)[i] = e->size == (uint32_t)o.size ? image_byte(off + i) : 0xD0;
	return (int)len;
}
void firmware_zip_close(void) {}
#endif
bool firmware_map_name_matches(const char *a, const char *b) { (void)a; (void)b; return true; }
int firmware_map_resolve(const char *a, const char *b, const char *c, char *d, size_t e, char *f, size_t g)
{ (void)a; (void)b; (void)c; (void)d; (void)e; (void)f; (void)g; return -1; }
bool app_config_load(void) { return true; }
const struct app_config *app_config_current(void) { return &s_cfg; }
void battery_log_state(const char *w) { (void)w; }
void led_set_state(enum led_state s) { (void)s; }
void survey_stop(void) {}
bool power_off_pending(void) { return false; }
void sys_rand_get(void *p, size_t n) { while (n--) ((uint8_t *)p)[n] = (uint8_t)(rand() >> 7); }
extern const struct dfu_transport dfu_transport_gdfu;
const struct dfu_transport *const *dfu_transport_list(size_t *n)
{
	static const struct dfu_transport *const list[] = { &dfu_transport_gdfu };
	*n = 1;
	return list;
}
static int s_attempts;
void dfu_status_begin(uint8_t r) { (void)r; }
void dfu_status_bundle(const char *p) { (void)p; }
void dfu_status_attempt(uint8_t a) { s_attempts = a; }
void dfu_status_set_state(enum dfu_status_state s) { (void)s; }
void dfu_status_target(const char *n) { (void)n; }
void dfu_status_progress(uint8_t p, uint32_t s, uint32_t t) { (void)p; (void)s; (void)t; }
void dfu_status_finish(enum dfu_status_result r) { s_final = r; }
void dfu_status_reset(void) { s_resets++; }

int main(int argc, char **argv)
{
	static const struct { const char *name; int *v; } opt[] = {
		{ "with_key", &o.with_key }, { "node_key", &o.node_key }, { "wrong", &o.wrong },
		{ "client", &o.client }, { "think", &o.think }, { "size", &o.size }, { "dat", &o.dat },
		{ "scan", &o.scan }, { "cut_at", &o.cut_at }, { "cut_ms", &o.cut_ms },
		{ "deaf_ms", &o.deaf_ms },
		{ "cut_data_only", &o.cut_data_only }, { "cut_times", &o.cut_times },
		{ "loss", &o.loss }, { "seed", &o.seed }, { "stop_at", &o.stop_at },
		{ "stop_ms", &o.stop_ms }, { "again_ms", &o.again_ms },
		{ "stop_wait", &o.stop_wait }, { "flash_fail", &o.flash_fail }, { "forge", &o.forge },
		{ "detailed", &o.detailed },
	};
	for (int i = 1; i < argc; i++) {
		char *eq = strchr(argv[i], '=');
		size_t k = 0;

		if (!eq) return 2;
		*eq = 0;
		while (k < ARRAY_SIZE(opt) && strcmp(opt[k].name, argv[i])) k++;
		if (k == ARRAY_SIZE(opt)) return 2;
		*opt[k].v = atoi(eq + 1);
	}
	srand((unsigned)o.seed);
	s_cfg.retries = 5;
	s_cfg.retry_cooldown = 5;
	s_cfg.wedge_cooldown = 10;
	s_cfg.scan_timeout = (uint16_t)o.scan;
	s_cfg.min_rssi = -100;
	node_begin(o.node_key);

	char pin[24];
	s_cfg.gdfu_profile = GDFU_PROFILE_868;
	s_cfg.gdfu_tx_power = 14;
	gdfu_pin_format(pin, sizeof(pin), node_id());

	int rc = dfu_runner_start(getenv("PACKAGE") ? getenv("PACKAGE") : "/lfs1/x.zip", pin, o.with_key, o.detailed);
	uint32_t len;
	const uint8_t *img = node_image(&len);
	int same = len == (uint32_t)o.size, clean = 1, places = 0;

	for (uint32_t i = 0; same && i < len; i++) same = img[i] == image_byte(i);
	for (int i = 0; i < 8 && s_wiped[i]; i++, places++)
		for (size_t j = 0; j < sizeof(*s_wiped[i]); j++)
			if (((uint8_t *)s_wiped[i])[j]) clean = 0;
	int64_t end = s_now;
	/* How long until the node can be found again? */
	s_armed = true;
	s_row_valid = false;
	while (!s_row_valid && s_now < end + 60000) advance(s_now + 100, NULL);
	int64_t free_at = s_row_valid ? s_now - end : -1;

	printf("rc=%d result=%d stopped=%d attempts=%d asked=%d offers=%d stale=%d starts=%d "
	       "plain=%d busy=%d nack16=%d erases=%d image=%d booted=%d wiped=%d places=%d "
	       "ms=%lld free=%lld\n",
	       rc, s_final, s_resets, s_attempts, s_asked, s_offers, s_stale, s_starts,
	       s_plain, s_busy, s_nack16, node_erases(), same, node_activated(), clean, places,
	       (long long)end, (long long)free_at);
	return 0;
}
