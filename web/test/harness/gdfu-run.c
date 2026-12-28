/*
 * One whole DFU run on the host, driven by gdfu-run.test.mjs: the real
 * dfu_runner.c, transport_gdfu.c and gdfu_frame.c against a small node.
 *
 * Replaced here: the radio (gdfu.c), the file system, the display and LED.
 * Time is simulated, so a minute of silence costs nothing.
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
#include "firmware_map.h"
#include "gdfu.h"
#include "gdfu-run.h"
#include "survey.h"

static struct {
	int size;           /* image bytes */
	int cut_at;         /* cut the link at this DATA frame; 0 = START; -1 = never */
	int cut_ms;
	int cut_type;       /* only frames of this type are lost; 0 = all */
	int cut_times;
	int deaf_ms;        /* the node hears nothing this long, from the first START on */
	int loss;           /* random loss, percent of all frames */
	int seed;
	int stop_at;        /* the operator stops at this DATA frame */
	int stop_ms;        /* ...or this long after the first START went out */
	int again_ms;       /* ...and once more, this long after that; 0 = no */
} o = { .size = 20000, .cut_at = -1, .cut_times = 1, .seed = 1, .stop_at = -1, .stop_ms = -1 };

static int64_t s_now = 1;
static struct app_config s_cfg;
static int s_final = -1, s_resets, s_data, s_starts, s_busy;

/* ---- air ---------------------------------------------------------------- */
static struct gdfu_beacon s_row;
static bool s_row_valid, s_armed, s_session, s_cancel, s_answered;
static struct gdfu_frame s_sent, s_answer;
static int64_t s_cut_until, s_deaf_until, s_stop_at;

static bool lost(int type)
{
	if (s_now < s_cut_until && (!o.cut_type || type == o.cut_type)) return true;
	return o.loss && rand() % 100 < o.loss;
}

void node_tx(const uint8_t *raw, size_t len)
{
	struct gdfu_frame f;

	if (gdfu_frame_decode(raw, len, &f) != GDFU_DECODE_OK) abort();
	if (lost(f.type)) return;
	if (f.type == GDFU_PKT_BEACON) {
		if (!s_armed || s_session) return;
		s_row.target_id = f.target_id;
		s_row.board_id = f.payload[0];
		s_row.profile = f.profile;
		s_row.rssi = -50;
		s_row.last_seen = s_now;
		s_row_valid = true;
	} else if (s_session && f.session_id == s_sent.session_id &&
		   f.sequence == s_sent.sequence) {
		s_answer = f;
		s_answered = true;
		s_busy += f.type == GDFU_PKT_NACK && f.offset == GDFU_NACK_BUSY;
	}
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
int gdfu_session_begin(const struct app_config *c) { (void)c; s_session = true; return 0; }
void gdfu_session_end(void) { s_session = false; }
void gdfu_cancel(void) { s_cancel = true; }
bool gdfu_cancelled(void) { return s_cancel; }
void gdfu_cancel_clear(void) { s_cancel = false; }

/* ---- the rest of the board ------------------------------------------------- */
static uint8_t image_byte(uint32_t i) { return (uint8_t)(i * 7 + (i >> 8) * 13 + 5); }
int firmware_zip_open(const char *p, struct firmware_bundle *b, char *e, size_t n)
{
	(void)p; (void)e; (void)n;
	memset(b, 0, sizeof(*b));
	b->type = FW_TYPE_APPLICATION;
	b->dat.size = 14;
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
bool firmware_map_name_matches(const char *a, const char *b) { (void)a; (void)b; return true; }
int firmware_map_resolve(const char *a, const char *b, const char *c, char *d, size_t e, char *f, size_t g)
{ (void)a; (void)b; (void)c; (void)d; (void)e; (void)f; (void)g; return -1; }
bool app_config_load(void) { return true; }
const struct app_config *app_config_current(void) { return &s_cfg; }
void battery_log_state(const char *w) { (void)w; }
void led_set_state(enum led_state s) { (void)s; }
void survey_stop(void) {}
bool power_off_pending(void);   /* only asked for where power-off exists (#4) */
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
		{ "size", &o.size }, { "cut_at", &o.cut_at }, { "cut_ms", &o.cut_ms },
		{ "cut_type", &o.cut_type }, { "cut_times", &o.cut_times },
		{ "deaf_ms", &o.deaf_ms }, { "loss", &o.loss }, { "seed", &o.seed },
		{ "stop_at", &o.stop_at }, { "stop_ms", &o.stop_ms },
		{ "again_ms", &o.again_ms },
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
	s_cfg.min_rssi = -100;
	s_cfg.gdfu_profile = GDFU_PROFILE_868;
	s_cfg.gdfu_tx_power = 14;
	node_begin();

	char pin[24];
	gdfu_pin_format(pin, sizeof(pin), node_id());

	int rc = dfu_runner_start("/lfs1/x.zip", pin);
	uint32_t len;
	const uint8_t *img = node_image(&len);
	int same = len == (uint32_t)o.size;

	for (uint32_t i = 0; same && i < len; i++) same = img[i] == image_byte(i);
	int64_t end = s_now;
	/* How long until the node can be found again? */
	s_armed = true;
	s_row_valid = false;
	while (!s_row_valid && s_now < end + 60000) advance(s_now + 100, NULL);
	int64_t free_at = s_row_valid ? s_now - end : -1;

	printf("rc=%d result=%d stopped=%d attempts=%d starts=%d busy=%d erases=%d "
	       "image=%d booted=%d ms=%lld free=%lld\n",
	       rc, s_final, s_resets, s_attempts, s_starts, s_busy, node_erases(), same,
	       node_activated(), (long long)end, (long long)free_at);
	return 0;
}
