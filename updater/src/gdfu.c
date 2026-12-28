/*
 * The GDFU radio's owner — see gdfu.h for who wants it and why one listener
 * serves two of them.
 */

#include "gdfu.h"
#include "dfu_status.h"
#include "link_meter.h"
#include "sx1262_gfsk.h"

#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <errno.h>
#include <stdio.h>
#include <string.h>

LOG_MODULE_REGISTER(gdfu, LOG_LEVEL_INF);

/* The listener only moves bytes between SPI and a table, but it logs, and on
 * this firmware a LOG_* can reach littlefs (notes/traps.md): sized for that,
 * not for its own frame. */
#define LISTEN_STACK_SIZE 3072
/* How long one listen call blocks. Short, so parking the listener for a
 * session never waits on a full beacon interval. */
#define LISTEN_SLICE_MS   500

static K_MUTEX_DEFINE(s_radio);        /* held by whoever is using the SX1262 */
static K_MUTEX_DEFINE(s_table_lock);
static K_SEM_DEFINE(s_wake, 0, 1);     /* listener: something changed */

static struct gdfu_beacon s_table[GDFU_TABLE_MAX];
static size_t s_rows;

static atomic_t s_find_armed;
static atomic_t s_session;             /* a session holds the radio */
static atomic_t s_cancel;
static int64_t  s_survey_until;        /* 0 = no survey */

/* What the listener configured the radio for, so it re-inits only when the
 * operator changed the profile — or after a session left it in another state. */
static uint8_t s_listen_profile;
static int8_t  s_listen_power;
static bool    s_radio_configured;

/* -1 unknown, 0 absent, 1 present */
static int s_present = -1;

uint32_t gdfu_profile_hz(uint8_t profile)
{
	switch (profile) {
	case GDFU_PROFILE_433: return 433175000u;
	case GDFU_PROFILE_868: return 864100000u;
	case GDFU_PROFILE_915: return 915000000u;
	default:               return 0;
	}
}

bool gdfu_radio_present(void)
{
	if (s_present >= 0) {
		return s_present == 1;
	}
	k_mutex_lock(&s_radio, K_FOREVER);
	if (s_present < 0) {
		int rc = sx1262_gfsk_init(gdfu_profile_hz(GDFU_PROFILE_868),
					  GDFU_TX_POWER_MIN);

		s_present = (rc == 0) ? 1 : 0;
		sx1262_gfsk_sleep();
		s_radio_configured = false;
		if (!s_present) {
			LOG_WRN("no SX1262 answered — GDFU is unavailable on "
				"this unit (rc=%d)", rc);
		}
	}
	k_mutex_unlock(&s_radio);
	return s_present == 1;
}

/* ---- Table ------------------------------------------------------------- */

static void table_note(uint32_t id, uint8_t board, uint8_t profile, int8_t rssi,
		       const struct gdfu_beacon_auth *auth)
{
	int64_t now = k_uptime_get();

	k_mutex_lock(&s_table_lock, K_FOREVER);
	struct gdfu_beacon *b = NULL;

	for (size_t i = 0; i < s_rows; i++) {
		if (s_table[i].target_id == id) {
			b = &s_table[i];
			break;
		}
	}
	if (b == NULL) {
		if (s_rows < GDFU_TABLE_MAX) {
			b = &s_table[s_rows++];
		} else {
			/* Full: the stalest row goes, as in the reference
			 * proxy. Insertion order of the rest is kept, because
			 * the client pages through this by offset. */
			size_t old = 0;

			for (size_t i = 1; i < s_rows; i++) {
				if (s_table[i].last_seen < s_table[old].last_seen) {
					old = i;
				}
			}
			memmove(&s_table[old], &s_table[old + 1],
				(s_rows - old - 1) * sizeof(s_table[0]));
			b = &s_table[s_rows - 1];
		}
		memset(b, 0, sizeof(*b));
		b->target_id = id;
		b->best = rssi;
		LOG_INF("heard GDFU target %08X (board %u, %s) at %d dBm", id,
			board, gdfu_board_name(board) ? gdfu_board_name(board) : "?",
			rssi);
		if (auth->complete) {
			LOG_INF("%08X needs a key, fingerprint %02X%02X%02X%02X", id,
				auth->fingerprint[0], auth->fingerprint[1],
				auth->fingerprint[2], auth->fingerprint[3]);
		} else if (auth->needed) {
			LOG_WRN("%08X needs a key, but its beacon has no "
				"challenge", id);
		}
	}
	b->board_id  = board;
	b->profile   = profile;
	b->rssi      = rssi;
	b->auth      = *auth;
	if (rssi > b->best) {
		b->best = rssi;
	}
	if (b->count < UINT16_MAX) {
		b->count++;
	}
	b->last_seen = now;
	k_mutex_unlock(&s_table_lock);
}

void gdfu_table_clear(void)
{
	k_mutex_lock(&s_table_lock, K_FOREVER);
	s_rows = 0;
	k_mutex_unlock(&s_table_lock);
}

void gdfu_table_forget(uint32_t target_id)
{
	k_mutex_lock(&s_table_lock, K_FOREVER);
	for (size_t i = 0; i < s_rows; i++) {
		if (s_table[i].target_id == target_id) {
			memmove(&s_table[i], &s_table[i + 1],
				(s_rows - i - 1) * sizeof(s_table[0]));
			s_rows--;
			break;
		}
	}
	k_mutex_unlock(&s_table_lock);
}

size_t gdfu_table_get(struct gdfu_beacon *out, size_t max, size_t off, size_t *total)
{
	size_t n = 0;

	k_mutex_lock(&s_table_lock, K_FOREVER);
	if (total) {
		*total = s_rows;
	}
	for (size_t i = off; i < s_rows && n < max; i++) {
		out[n++] = s_table[i];
	}
	k_mutex_unlock(&s_table_lock);
	return n;
}

/* ---- Listener ---------------------------------------------------------- */

static bool survey_alive(void)
{
	return s_survey_until != 0 && k_uptime_get() < s_survey_until;
}

static bool want_listen(void)
{
	return !atomic_get(&s_session) &&
	       (atomic_get(&s_find_armed) || survey_alive());
}

static void listen_thread(void *a, void *b, void *c)
{
	ARG_UNUSED(a); ARG_UNUSED(b); ARG_UNUSED(c);
	static uint8_t buf[GDFU_MAX_FRAME_SIZE];
	static struct gdfu_frame f;
	int faults = 0;

	for (;;) {
		if (!want_listen()) {
			if (s_survey_until != 0 && !survey_alive()) {
				LOG_INF("survey: no client for %d ms — stopping",
					GDFU_SURVEY_IDLE_MS);
				s_survey_until = 0;
			}
			/* Nobody wants the radio: sleep it, then this thread. */
			if (!atomic_get(&s_session) &&
			    k_mutex_lock(&s_radio, K_NO_WAIT) == 0) {
				if (s_radio_configured) {
					sx1262_gfsk_sleep();
					s_radio_configured = false;
				}
				k_mutex_unlock(&s_radio);
			}
			k_sem_take(&s_wake, K_SECONDS(1));
			continue;
		}

		const struct app_config *cfg = app_config_current();

		k_mutex_lock(&s_radio, K_FOREVER);
		if (atomic_get(&s_session)) {
			k_mutex_unlock(&s_radio);
			continue;
		}
		if (!s_radio_configured || s_listen_profile != cfg->gdfu_profile ||
		    s_listen_power != cfg->gdfu_tx_power) {
			int rc = sx1262_gfsk_init(gdfu_profile_hz(cfg->gdfu_profile),
						  cfg->gdfu_tx_power);
			if (rc) {
				k_mutex_unlock(&s_radio);
				LOG_ERR("cannot start listening (rc=%d)", rc);
				k_sleep(K_SECONDS(2));
				continue;
			}
			s_radio_configured = true;
			s_listen_profile = cfg->gdfu_profile;
			s_listen_power = cfg->gdfu_tx_power;
		}

		int8_t rssi = 0;
		int n = sx1262_gfsk_recv(buf, sizeof(buf), LISTEN_SLICE_MS, &rssi, NULL);

		if (n == -EIO) {
			/* The reference proxy reports a receiver going deaf
			 * after long uptime; a full reinit is its cure and
			 * ours. A few in a row, not one, so a single SPI hiccup
			 * does not cost a recalibration. */
			if (++faults >= 3) {
				LOG_WRN("radio fault while listening — reinitialising");
				s_radio_configured = false;
				faults = 0;
			}
		} else {
			faults = 0;
		}
		k_mutex_unlock(&s_radio);

		if (n <= 0) {
			continue;
		}
		if (gdfu_frame_decode(buf, (size_t)n, &f) != GDFU_DECODE_OK ||
		    f.type != GDFU_PKT_BEACON || f.target_id == 0) {
			continue;
		}
		struct gdfu_beacon_auth auth;
		uint8_t board = gdfu_beacon_parse(&f, &auth);

		table_note(f.target_id, board, f.profile, rssi, &auth);
	}
}

/* Probe at boot rather than on first use. The first caller is otherwise the
 * scanner's kinds query on the mcumgr thread — and if a session already holds
 * the radio by then, it would wait out the whole transfer for the lock. */
static int gdfu_probe(void)
{
	(void)gdfu_radio_present();
	return 0;
}
SYS_INIT(gdfu_probe, APPLICATION, 95);

K_THREAD_DEFINE(s_listener, LISTEN_STACK_SIZE, listen_thread, NULL, NULL, NULL,
		K_PRIO_PREEMPT(8), 0, 0);

int gdfu_find_arm(const struct app_config *cfg)
{
	ARG_UNUSED(cfg);
	if (!gdfu_radio_present()) {
		return -ENODEV;
	}
	atomic_set(&s_find_armed, 1);
	k_sem_give(&s_wake);
	return 0;
}

void gdfu_find_disarm(void)
{
	atomic_clear(&s_find_armed);
	k_sem_give(&s_wake);
}

int gdfu_survey_start(void)
{
	if (!gdfu_radio_present()) {
		return -ENODEV;
	}
	s_survey_until = k_uptime_get() + GDFU_SURVEY_IDLE_MS;
	k_sem_give(&s_wake);
	return 0;
}

void gdfu_survey_stop(void)
{
	s_survey_until = 0;
	k_sem_give(&s_wake);
}

bool gdfu_survey_active(void)
{
	return survey_alive();
}

/* ---- Signal during a session --------------------------------------------- */

/*
 * The web client gets every value. The log goes to flash, and each batch of
 * lines costs an erased block there, so it gets one line in this time. A
 * detailed run logs every value, several to a line.
 */
#define LINK_LOG_S      10
#define LINK_LOG_VALUES 5

/* Only touched by the thread that holds the session. */
static struct link_meter s_meter;
static uint32_t s_last_seq;
static bool     s_sent_any;
static char     s_link_line[160];
static size_t   s_link_len;
static unsigned s_link_values;
static bool     s_detailed;
static uint16_t s_line_from;            /* the window the open line began with */
static struct link_sum s_line, s_whole; /* that line, and the session */

static void link_log_flush(void)
{
	if (s_link_values && s_detailed) {
		LOG_INF("link %s", s_link_line);
	} else if (s_link_values) {
		link_sum_text(&s_line, s_link_line, sizeof(s_link_line));
		LOG_INF("link %u s: %s, %u resends", s_line_from / s_meter.rate,
			s_link_line, s_line.resends);
	}
	memset(&s_line, 0, sizeof(s_line));
	s_link_len = 0;
	s_link_values = 0;
}

static void link_log(const struct link_sample *v)
{
	if (!s_detailed) {
		if (s_link_values++ == 0) {
			s_line_from = v->at;
		}
		if ((uint16_t)(v->at - s_line_from) + 1u >= LINK_LOG_S * s_meter.rate) {
			link_log_flush();
		}
		return;
	}

	char *p = &s_link_line[s_link_len];
	size_t room = sizeof(s_link_line) - s_link_len;
	int n = 0;

	if (s_link_values == 0) {
		unsigned tenths = v->at * 10u / s_meter.rate;

		n = snprintf(p, room, "%u.%u s:", tenths / 10u, tenths % 10u);
	}
	if (v->answers) {
		n += snprintf(p + n, room - n, " %d/%d/%d", v->min, v->avg, v->max);
	} else if (v->noise) {
		n += snprintf(p + n, room - n, " n%d/%d", v->noise, v->noise_max);
	} else {
		n += snprintf(p + n, room - n, " -");
	}
	if (v->resends) {
		n += snprintf(p + n, room - n, "r%u", v->resends);
	}
	s_link_len += n;
	if (++s_link_values == LINK_LOG_VALUES) {
		link_log_flush();
	}
}

static void link_value(const struct link_sample *v)
{
	dfu_status_link(v, s_meter.rate);
	link_log(v);
}

static void link_tick(void)
{
	struct link_sample v;

	if (link_meter_tick(&s_meter, dfu_status_elapsed_ms(), &v)) {
		link_value(&v);
	}
}

static void link_noise(int8_t dbm)
{
	link_meter_noise(&s_meter, dbm);
	link_sum_noise(&s_line, dbm);
	link_sum_noise(&s_whole, dbm);
}

static void link_begin(uint8_t rate, bool detailed)
{
	link_meter_init(&s_meter, rate);
	s_sent_any = false;
	s_detailed = detailed;
	s_link_len = 0;
	s_link_values = 0;
	memset(&s_line, 0, sizeof(s_line));
	memset(&s_whole, 0, sizeof(s_whole));
	if (s_meter.rate && !detailed) {
		LOG_INF("link: every %d s, weakest/average/strongest answer",
			LINK_LOG_S);
	} else if (s_meter.rate) {
		LOG_INF("link: %u a second, weakest/average/strongest dBm of the "
			"answers; n = average/peak noise when none came; r = resends",
			s_meter.rate);
	}
}

static void link_end(void)
{
	struct link_sample v;

	if (link_meter_flush(&s_meter, &v)) {
		link_value(&v);
	}
	link_log_flush();
}

/* ---- Sessions ---------------------------------------------------------- */

void gdfu_session_signal(char *buf, size_t len)
{
	if (s_meter.rate) {
		link_sum_text(&s_whole, buf, len);
	} else {
		snprintf(buf, len, "not measured");
	}
}

int gdfu_session_begin(const struct app_config *cfg, bool detailed)
{
	uint32_t hz = gdfu_profile_hz(cfg->gdfu_profile);

	if (hz == 0) {
		return -EINVAL;
	}
	atomic_set(&s_session, 1);
	/* Wake a listener blocked in recv so it lets go of the lock now rather
	 * than at the end of its slice. */
	sx1262_gfsk_cancel();
	k_mutex_lock(&s_radio, K_FOREVER);

	/* Always a full init, even if the listener had it configured: the
	 * session should start from a known chip state, and 30 ms is nothing
	 * against a transfer. */
	int rc = sx1262_gfsk_init(hz, cfg->gdfu_tx_power);

	s_radio_configured = false;   /* the listener re-inits after us */
	if (rc) {
		k_mutex_unlock(&s_radio);
		atomic_clear(&s_session);
		k_sem_give(&s_wake);
	} else {
		link_begin(cfg->link_rate, detailed);
	}
	return rc;
}

/*
 * Power-off's half: take the radio for good and put the chip to sleep.
 *
 * The same moves as a session — mark it taken so the listener stays parked,
 * wake a listener blocked in recv, then wait for the lock — except that
 * nothing ever gives the radio back. Nothing needs to: the next thing that
 * happens to this firmware is a cold boot, and leaving the lock held is what
 * guarantees no thread re-initialises the SX1262 in the half-second between
 * here and the SoC going off.
 *
 * The lock is waited on with a bound rather than forever. The callers have
 * already refused to power off during a DFU, so the only holder left is the
 * listener inside one 500 ms slice; if it is somehow stuck, putting the chip
 * to sleep under it is still better than not powering off at all. Sleep is a
 * single SPI command and the listener's next recv simply fails.
 *
 * A radio that never answered at boot (a XIAO without its Wio-SX1262) has
 * no pins configured and nothing to put to sleep; sx1262_gfsk_sleep() is a
 * no-op then, which is the right answer.
 */
void gdfu_radio_off(void)
{
	gdfu_survey_stop();
	gdfu_find_disarm();
	atomic_set(&s_session, 1);
	sx1262_gfsk_cancel();
	if (k_mutex_lock(&s_radio, K_MSEC(2 * LISTEN_SLICE_MS)) != 0) {
		LOG_WRN("radio lock not released in time — sleeping it anyway");
	}
	sx1262_gfsk_sleep();
	s_radio_configured = false;
	LOG_INF("SX1262 asleep for power-off");
}

void gdfu_session_end(void)
{
	link_end();
	sx1262_gfsk_sleep();
	s_radio_configured = false;
	k_mutex_unlock(&s_radio);
	atomic_clear(&s_session);
	k_sem_give(&s_wake);
}

int gdfu_send(const struct gdfu_frame *f)
{
	uint8_t raw[GDFU_MAX_FRAME_SIZE];
	int n = gdfu_frame_encode(f, raw, sizeof(raw));

	if (n < 0) {
		return -EINVAL;
	}
	/* Longest frame is 226 B + 9 B of PHY overhead at 80 kbit/s: ~24 ms.
	 * 200 ms is a stuck chip, not a slow one. */
	return sx1262_gfsk_send(raw, (size_t)n, 200);
}

int gdfu_exchange(const struct gdfu_frame *f, uint32_t timeout_ms,
		  struct gdfu_frame *reply)
{
	static uint8_t raw[GDFU_MAX_FRAME_SIZE];

	if (atomic_get(&s_cancel)) {
		return -ECANCELED;
	}
	const bool measure = s_meter.rate != 0;

	const bool resend = s_sent_any && f->sequence == s_last_seq;

	link_tick();
	link_meter_sent(&s_meter, f->type == GDFU_PKT_START, resend);
	s_line.resends += resend;
	s_sent_any = true;
	s_last_seq = f->sequence;

	int rc = gdfu_send(f);

	if (rc) {
		return rc == -ETIMEDOUT ? -EIO : rc;
	}

	int64_t until = k_uptime_get() + timeout_ms;

	for (;;) {
		if (atomic_get(&s_cancel)) {
			return -ECANCELED;
		}
		int64_t left = until - k_uptime_get();

		if (left <= 0) {
			return -ETIMEDOUT;
		}
		/* In short slices, not one wait for the whole window: the
		 * driver's cancel flag is cleared at the start of every receive,
		 * so a stop landing *between* two receives would otherwise be
		 * swallowed and cost up to a START window (15 s+). Re-arming RX
		 * every 200 ms costs nothing — a frame in flight completes
		 * within one slice. */
		int8_t dbm = 0;
		int n = sx1262_gfsk_recv(raw, sizeof(raw), (uint32_t)MIN(left, 200),
					 measure ? &dbm : NULL,
					 measure ? link_noise : NULL);

		link_tick();

		if (n == -EAGAIN || n == -ECANCELED) {
			continue;   /* the loop head decides: deadline or stop */
		}
		if (n < 0) {
			return -EIO;
		}
		if (gdfu_frame_decode(raw, (size_t)n, reply) != GDFU_DECODE_OK) {
			continue;
		}
		/* Not noted into the table even when it is another target's
		 * beacon: with link_rate 0 this receive does not ask for RSSI,
		 * and a row with a made-up signal would be the strongest one in
		 * a later search. */
		if ((reply->type == GDFU_PKT_ACK || reply->type == GDFU_PKT_NACK) &&
		    reply->target_id == f->target_id &&
		    reply->session_id == f->session_id &&
		    reply->sequence == f->sequence) {
			link_meter_answer(&s_meter, dbm);
			/* START's answer comes at the target's own power, so
			 * in an average it would look like a better link. */
			if (f->type != GDFU_PKT_START) {
				link_sum_answer(&s_line, dbm);
				link_sum_answer(&s_whole, dbm);
			}
			return 0;
		}
		/* A late answer to an earlier frame, or another session's
		 * traffic: not ours, keep listening. */
	}
}

void gdfu_cancel(void)
{
	atomic_set(&s_cancel, 1);
	sx1262_gfsk_cancel();
}

bool gdfu_cancelled(void)
{
	return atomic_get(&s_cancel) != 0;
}

void gdfu_cancel_clear(void)
{
	atomic_clear(&s_cancel);
}
