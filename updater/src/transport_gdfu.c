/*
 * gdfu — Nordic single-bank DFU over GFSK, to a target running the GDFU
 * bootloader. The third transport, and the first that does not use the
 * Bluetooth radio at all.
 *
 * ---- What a session is --------------------------------------------------
 *
 *   START         16-byte dfu_start_packet_t; the target erases every page
 *                 the image will cover *before* it ACKs — up to ~17 s
 *   SET_TX_POWER  raise the target's side of the link for this session
 *   DATA @0       the init packet (.dat), whole, in one frame
 *   DATA @n       image bytes, 192 per frame, stop-and-wait; offsets run on
 *                 from the init packet's length, they do not restart at 0
 *   FINISH        target checks the CRC16 from the init packet, activates,
 *                 ACKs, reboots into the application
 *
 * Everything is stop-and-wait: one frame in flight, the next sent only when
 * the last is ACKed. A lost ACK is retried with the **same sequence and
 * offset** — that is what the target recognises as a duplicate and re-ACKs
 * without writing; a fresh sequence at the same offset would be NACKed 6.
 *
 * ---- The payload ---------------------------------------------------------
 *
 * GDFU carries the legacy nrfutil package that BLE Legacy DFU uses — init
 * packet plus image, device type 0x52 — so the same `.zip` works for a
 * target by either route, and firmware_zip.c reads it.
 *
 * And the failure mode that matters most: single bank, no resume. START
 * erases the application, so a session that dies part-way leaves the target
 * in its bootloader with nothing to boot — still beaconing, so the next
 * attempt finds it and starts again from byte zero. Unlike a BLE target it
 * also gives up on its own after 30 s without valid traffic.
 *
 * ---- A target with a key --------------------------------------------------
 *
 * It accepts only START, DATA and ABORT sealed with session keys
 * (gdfu_seal.h). The client derives those from the node key and from the
 * challenge in the target's beacon, so each try waits for them (gdfu_keys.h)
 * before START. Every ended session voids its challenge: the target draws a
 * new one, its old beacon is forgotten here, and the next try asks again.
 */

#include <zephyr/app_version.h>
#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/random/random.h>
#include <zephyr/sys/__assert.h>
#include <errno.h>
#include <stdio.h>
#include <string.h>

#include "dfu_transport.h"
#include "dfu_status.h"
#include "firmware_map.h"
#include "firmware_zip.h"
#include "gdfu.h"
#include "gdfu_frame.h"
#include "gdfu_keys.h"
#include "gdfu_seal.h"

LOG_MODULE_REGISTER(transport_gdfu, LOG_LEVEL_INF);

/* How often find() looks at the table the listener keeps. */
#define POLL_MS 100

/* How long a try waits for the client's session keys. Long enough for a phone
 * to reconnect; the target keeps beaconing meanwhile. */
#define KEY_WAIT_MS (5 * 60 * 1000)

/* The shortest search for a target whose sealed session broke. If our ABORT
 * was lost it stays silent for up to 35 s: 30 for its idle clock, 5 for the
 * next beacon. Without this a short scan_timeout would end the run with no
 * application on the target. */
#define SEALED_REFIND_MS 45000u
static uint32_t s_sealed_broke;   /* target ID, 0 = none */

static bool gdfu_available(const struct app_config *cfg)
{
	ARG_UNUSED(cfg);
	/* A XIAO whose Wio-SX1262 is not fitted builds the same image as one
	 * whose module is. Answering false here keeps that board's search
	 * at Bluetooth's full cadence instead of slicing time to a radio that
	 * is not there. */
	return gdfu_radio_present();
}

static int gdfu_arm(const struct app_config *cfg)
{
	gdfu_cancel_clear();
	return gdfu_find_arm(cfg);
}

static void gdfu_disarm(void)
{
	gdfu_find_disarm();
}

/* Is this beacon the one we are looking for? */
static bool wanted(const struct gdfu_beacon *b, const struct app_config *cfg,
		   bool pinned, uint32_t pin_id, int64_t now)
{
	if (now - b->last_seen > GDFU_BEACON_TTL_MS) {
		return false;
	}
	if (b->profile != cfg->gdfu_profile) {
		/* Heard on our frequency but compiled for another profile —
		 * it will NACK our START with 2. Not a target, however close. */
		return false;
	}
	if (pinned) {
		return b->target_id == pin_id;
	}
	if (b->rssi < cfg->min_rssi) {
		return false;
	}
	/*
	 * The mapping is the filter, because a beacon carries no name for
	 * `ble_name` to match — only a target ID and a board ID. Every GDFU
	 * beacon is a target *in its bootloader*, which is the BLE equivalent
	 * of a peer advertising the DFU service; what stops this from flashing
	 * a stranger's node is that some rule has to name its board.
	 *
	 * An empty mapping accepts any: that only happens on an explicit flash
	 * (auto-flash refuses to start without a mapping), where the operator
	 * has already chosen the file and is looking for somewhere to put it.
	 */
	if (!cfg->ble_firmware_mapping[0]) {
		return true;
	}
	char name[DFU_TARGET_NAME_MAX];

	gdfu_target_name(name, sizeof(name), b->board_id, b->target_id);
	return firmware_map_name_matches(name, cfg->ble_firmware_mapping);
}

static int gdfu_find(struct dfu_target *out, const struct app_config *cfg,
		     uint32_t timeout_ms, const char *pin)
{
	const bool pinned = (pin != NULL && pin[0] != '\0');
	uint32_t pin_id = 0;

	if (pinned && gdfu_pin_parse(pin, &pin_id) < 0) {
		/* A Bluetooth address or a BSSID: not ours. The runner tries
		 * the next transport on -EINVAL. */
		return -EINVAL;
	}
	if (gdfu_profile_hz(cfg->gdfu_profile) == 0) {
		LOG_ERR("gdfu_profile=%u is not a GDFU profile", cfg->gdfu_profile);
		return -EINVAL;
	}
	/* A pinned run never calls `arm`, so this is where its search starts —
	 * and the cancel latch is sticky: gdfu_cancel() sets it on *every* stop,
	 * including a stop of a run that never touched this radio. Left set,
	 * every pinned run after the first Stop of the boot returned -ECANCELED
	 * before listening at all, which the runner reports, accurately and
	 * uselessly, as "stopped by request". Not cleared on the unpinned path:
	 * `arm` did it once for the whole search, and a stop landing between two
	 * slices must still be seen here. */
	if (pinned) {
		gdfu_cancel_clear();
	}

	/* Armed already when the runner is alternating transports; armed here
	 * when this is the only one (a pinned run, or a board where nothing
	 * else could carry the file). Arming twice is harmless. */
	int rc = gdfu_find_arm(cfg);

	if (rc) {
		return rc;
	}

	const bool forever = (timeout_ms == 0);

	if (pinned && pin_id == s_sealed_broke) {
		timeout_ms = MAX(timeout_ms, SEALED_REFIND_MS);
	}
	int64_t until = k_uptime_get() + timeout_ms;

	for (;;) {
		if (gdfu_cancelled()) {
			return -ECANCELED;
		}

		struct gdfu_beacon rows[4];
		size_t total = 0;
		size_t off = 0;
		int64_t now = k_uptime_get();
		const struct gdfu_beacon *best = NULL;
		static struct gdfu_beacon pick;

		/* Strongest qualifying beacon, not the first: two repeaters in
		 * DFU mode on one mast is a real situation, and the closer one
		 * is the one the transfer is most likely to finish on. */
		for (;;) {
			size_t n = gdfu_table_get(rows, ARRAY_SIZE(rows), off, &total);

			if (n == 0) {
				break;
			}
			for (size_t i = 0; i < n; i++) {
				if (wanted(&rows[i], cfg, pinned, pin_id, now) &&
				    (best == NULL || rows[i].rssi > best->rssi)) {
					pick = rows[i];
					best = &pick;
				}
			}
			off += n;
		}

		if (best != NULL) {
			out->gdfu.target_id = best->target_id;
			out->gdfu.board_id  = best->board_id;
			out->gdfu.rssi      = best->rssi;
			out->gdfu.needs_key = best->auth.needed;
			gdfu_target_name(out->name, sizeof(out->name),
					 best->board_id, best->target_id);
			gdfu_pin_format(out->pin, sizeof(out->pin), best->target_id);
			LOG_INF("GDFU target %s at %d dBm", out->name, best->rssi);
			if (!pinned && !gdfu_board_name(best->board_id)) {
				LOG_WRN("its board ID (%u) is newer than this "
					"updater's table; mapping rules can still "
					"match 'board%u'", best->board_id,
					best->board_id);
			}
			return 0;
		}
		if (!forever && k_uptime_get() >= until) {
			return -ETIMEDOUT;
		}
		k_msleep(POLL_MS);
	}
}

/* ---- The session ------------------------------------------------------ */

struct session {
	struct gdfu_frame f;
	struct gdfu_frame reply;
	uint32_t seq;
	int64_t answered_at;   /* uptime of the last answer; 0 = none yet */
	bool sealed;
	bool detailed;
	struct gdfu_session_keys keys;   /* only while `sealed` */
	/* For the summary. Losses and silences leave out START, which has to
	 * wait for the erase. */
	struct {
		int64_t  begin;
		uint32_t start_ms, start_sent;   /* 0 = never answered */
		uint32_t losses, resends;
		uint32_t silences, longest_ms;
		uint32_t sent, total, data_ms;
	} st;
};

/* How long a DATA frame waits for its ACK before it is sent again — and why
 * it is NOT the contract's 2 s.
 *
 * In a session the bootloader listens in windows of GDFU_DATA_ACK_TIMEOUT_MS,
 * re-arming its radio (standby, packet params, SetRx) each time one expires
 * — and a frame on air across that re-arm is lost. Its window starts when it
 * finishes an ACK; our resend clock starts at the same exchange. With both at
 * 2 s every resend arrives *at the target's window boundary*, the one moment
 * it is guaranteed deaf, and only the few ms per cycle the two clocks differ
 * by walk it clear. On hardware (2026-12-07, Wio Tracker L1 -> RAK3401 at
 * 2 m) that was 24 loss episodes over two runs and **not one single miss**:
 * every first loss — random, ~0.5% of frames — was followed by 1-3 more
 * deterministic ones, 4-8 s each, about a third of the transfer time.
 *
 * A short wait puts resends inside the target's window, at most one of every
 * four near its edge. An ACK comes back in ~20 ms (the target's flash was
 * erased at START, so a DATA write is a few ms), so 450 ms costs nothing in
 * correctness — a resend that overtakes a slow ACK is a duplicate, re-ACKed. */
#define DATA_RESEND_MS   450u

/* How long one frame of an open session is tried — and why it is NOT the
 * contract's 5 x 2 s.
 *
 * Near the edge of its range a target can miss every frame for a while and
 * then hear again. On hardware (2026-12-25, Heltec V3 -> SenseCAP Solar P1,
 * beacons at -85 to -94 dBm) such stretches lasted from 1.4 s to more than
 * 10 s, and one ended a transfer whose session the target still held open.
 * Giving up costs the application on the target and a start from byte zero,
 * so this stays just below the target's idle clock: time for our ABORT before
 * the target ends the session by itself. */
#define SESSION_PATIENCE_MS 25000u
#define SESSION_TRIES(ms)   (SESSION_PATIENCE_MS / (ms))
BUILD_ASSERT(SESSION_PATIENCE_MS + GDFU_DATA_ACK_TIMEOUT_MS < GDFU_SESSION_TIMEOUT_MS);

/* SET_TX_POWER and FINISH: answered at once, or after a CRC check. */
#define CONTROL_RESEND_MS   1000u

/* START is answered only after the erase, but that is no reason to be silent
 * until then: one START per answer window (15 s) is five chances in 75 s, and
 * in the same test 14 of 17 went unheard. A target that is erasing does not
 * hear a repeat, and one that is done re-ACKs it without erasing again. */
#define START_RESEND_MS     1000u

/* ABORT normally goes out twice. After a stop during START the target may be
 * erasing, and hears nothing until it is done: ~85 ms a page (gdfu_frame.h),
 * taken as 100, and a second on top. */
#define ABORT_RESEND_MS     1000u
#define ABORT_MS            GDFU_DATA_ACK_TIMEOUT_MS
#define ABORT_ERASE_MS(bytes) (((bytes) + 4095u) / 4096u * 100u + 1000u)

/* The least time between an answer and our next new frame. After ACKing a
 * new DATA frame the target writes it to flash and only then re-arms its
 * receiver (TCXO start included); a frame whose preamble arrives before that
 * is lost. A duplicate is re-ACKed without a write, so it is ready sooner —
 * which is why a sender with no gap loses exactly every second frame. The
 * nRF52840 updaters never showed it: reading the next chunk from LittleFS on
 * external flash took longer than the gap. An ESP32-S3 reads internal flash
 * through the cache and was on air first (XIAO ESP32S3 -> RAK3401: every odd
 * DATA frame needed one 450 ms resend). */
#define TARGET_TURNAROUND_MS 10

/* A silence this long gets its own lines in the log. Shorter ones are only
 * counted: on a weak link they come several a second, and most end with the
 * first resend. */
#define SILENCE_MS 3000u

/* One frame that was not answered at once, whether or not it was in the end. */
static void note_loss(struct session *s, unsigned resends, uint32_t ms)
{
	s->st.losses++;
	s->st.resends += resends;
	s->st.silences += ms >= SILENCE_MS;
	s->st.longest_ms = MAX(s->st.longest_ms, ms);
}

/* Send `s->f` until it is answered, `tries` transmissions of `timeout_ms`
 * each. The frame — sequence included — is identical every time, which is
 * what makes a retransmission a duplicate the target re-ACKs rather than a
 * new frame at an old offset.
 *
 * 0 = ACK, >0 = the NACK code, <0 = errno (timeout after every try,
 * cancelled, radio fault). */
static int exchange(struct session *s, uint32_t timeout_ms, unsigned tries)
{
	int rc = -ETIMEDOUT;

	if (s->answered_at) {
		int64_t wait = s->answered_at + TARGET_TURNAROUND_MS - k_uptime_get();

		if (wait > 0) {
			k_msleep((int32_t)wait);
		}
	}
	const int64_t begin = k_uptime_get();
	bool silent = false;

	for (unsigned i = 0; i < tries; i++) {
		rc = gdfu_exchange(&s->f, timeout_ms, &s->reply);

		const uint32_t ms = (uint32_t)(k_uptime_get() - begin);

		if (rc == 0) {
			s->answered_at = k_uptime_get();
			if (i > 0) {
				note_loss(s, i, ms);
			}
			if (silent) {
				LOG_INF("answered again after %u.%u s, %u resends",
					ms / 1000u, ms / 100u % 10u, i);
			} else if (i > 0 && s->detailed) {
				LOG_INF("frame type %u seq %u answered after %u "
					"resend%s", s->f.type, s->f.sequence, i,
					i == 1 ? "" : "s");
			}
			return s->reply.type == GDFU_PKT_ACK ? 0 : (int)s->reply.offset;
		}
		if (rc != -ETIMEDOUT || i + 1 == tries) {
			if (i > 0) {
				note_loss(s, i, ms);
			}
			return rc;
		}
		if (!s->detailed) {
			if (!silent && ms >= SILENCE_MS) {
				LOG_WRN("no answer for %u.%u s (frame type %u, "
					"%u of %u B sent), still trying",
					ms / 1000u, ms / 100u % 10u, s->f.type,
					s->st.sent, s->st.total);
				silent = true;
			}
			continue;
		}
		/* Once per loss, not once per try: at DATA_RESEND_MS a bad
		 * patch is a screenful of identical lines otherwise. */
		if (i == 0) {
			LOG_WRN("no answer to frame type %u seq %u in %u ms — "
				"resending (up to %u tries)", s->f.type,
				s->f.sequence, timeout_ms, tries);
		}
	}
	return rc;
}

/* The same for START. Repeats go out for as long as the contract's first four
 * windows; after the last one a whole window is left for the erase, so that a
 * target which hears only that one still gets to answer. */
static int exchange_start(struct session *s, uint32_t answer_ms)
{
	const int64_t begin = k_uptime_get();
	const int64_t last_at = begin + (int64_t)answer_ms * (GDFU_MAX_RETRIES - 1u);
	bool warned = false;

	for (unsigned sent = 1;; sent++) {
		const bool last = k_uptime_get() >= last_at;
		int rc = gdfu_exchange(&s->f, last ? answer_ms : START_RESEND_MS,
				       &s->reply);
		const int64_t now = k_uptime_get();

		if (rc == 0) {
			s->answered_at = now;
			s->st.start_ms = (uint32_t)(now - begin);
			s->st.start_sent = sent;
			LOG_INF("START answered after %u ms, sent %u time%s",
				(unsigned)(now - begin), sent, sent == 1 ? "" : "s");
			return s->reply.type == GDFU_PKT_ACK ? 0 : (int)s->reply.offset;
		}
		if (rc != -ETIMEDOUT || last) {
			return rc;
		}
		/* Before that the target may just be erasing. */
		if (!warned && now - begin >= answer_ms) {
			LOG_WRN("no answer to START in %u ms — still sending it",
				answer_ms);
			warned = true;
		}
	}
}

static void frame_init(struct session *s, const struct dfu_target *t,
		       const struct app_config *cfg, uint8_t type)
{
	uint64_t sid = s->f.session_id;

	memset(&s->f, 0, sizeof(s->f));
	s->f.type       = type;
	s->f.profile    = cfg->gdfu_profile;
	s->f.target_id  = t->gdfu.target_id;
	s->f.session_id = sid;
	s->f.sequence   = s->seq++;
}

static const char *nack_str(int code)
{
	switch (code) {
	case GDFU_NACK_PROFILE:    return "profile mismatch — set gdfu_profile to the profile its bootloader was built for";
	case GDFU_NACK_SESSION:    return "wrong or expired session";
	case GDFU_NACK_MALFORMED:  return "malformed frame";
	case GDFU_NACK_SEQUENCE:   return "sequence/offset mismatch";
	case GDFU_NACK_IMAGE_META: return "image metadata, size or board refused";
	case GDFU_NACK_IMAGE_CRC:  return "image CRC check failed";
	case GDFU_NACK_FLASH:      return "flash error on the target";
	case GDFU_NACK_RADIO:      return "target radio fault";
	case GDFU_NACK_BUSY:       return "target busy with another session";
	case GDFU_NACK_AUTH:       return "this node needs a key";
	default:                   return "unknown";
	}
}

/* Seal the DATA payload in place, for a target with a key. Once per frame: a
 * resend repeats the sealed bytes. */
static void seal_data(struct session *s)
{
	if (s->sealed) {
		int n = gdfu_seal_data(&s->keys.seal, s->f.offset, s->f.payload,
				       s->f.length, s->f.payload, sizeof(s->f.payload));

		__ASSERT_NO_MSG(n > 0);
		s->f.length = (uint16_t)n;
	}
}

static const char *end_str(enum dfu_result r)
{
	switch (r) {
	case DFU_OK:                 return "passed";
	case DFU_CONNECT_FAILED:     return "no session";
	case DFU_TIMEOUT:            return "broke off, no answer";
	case DFU_DISCONNECTED_EARLY: return "stopped";
	case DFU_TARGET_REJECTED:    return "refused after the CRC check";
	case DFU_KEY_REFUSED:        return "key refused (NACK 16)";
	case DFU_KEY_REQUIRED:       return "node needs a key (NACK 16)";
	case DFU_FS_ERROR:           return "file error";
	default:                     return "error";
	}
}

/* What a try was like, in numbers: enough to compare links and radios without
 * the lines in between. Names no node and no key. */
static void log_summary(const struct session *s, enum dfu_result r, int8_t scan_dbm,
			const char *signal, const struct app_config *cfg)
{
	const uint32_t s10 = (uint32_t)(k_uptime_get() - s->st.begin) / 100u;
	const uint32_t ms = s->st.data_ms;
	char start[56] = "START never answered";

	if (s->st.start_sent) {
		snprintf(start, sizeof(start), "START answered after %u.%u s (%u sent)",
			 s->st.start_ms / 1000u, s->st.start_ms / 100u % 10u,
			 s->st.start_sent);
	}
	LOG_INF("summary: %s, %u.%u s, scan %d dBm, %s", end_str(r), s10 / 10u,
		s10 % 10u, scan_dbm, start);
	LOG_INF("summary: %u of %u B, %u B/s, %u losses, %u resends, longest "
		"silence %u.%u s, %u of 3 s or more", s->st.sent, s->st.total,
		ms ? (unsigned)((uint64_t)s->st.sent * 1000u / ms) : 0u,
		s->st.losses, s->st.resends, s->st.longest_ms / 1000u,
		s->st.longest_ms / 100u % 10u, s->st.silences);
	LOG_INF("summary: answers %s; %d dBm both ways, profile %u, %s, updater %s",
		signal, cfg->gdfu_tx_power, cfg->gdfu_profile,
		s->sealed ? "with key" : "no key", APP_VERSION_EXTENDED_STRING);
}

/* Best effort: put the target back to beaconing now rather than after its
 * 30 s session timeout — which would otherwise turn our own next attempt into
 * a NACK 14 (busy). Repeated for `for_ms`, until any answer: a target that has
 * no such session says so with a NACK. A second stop ends it. */
static void send_abort(struct session *s, const struct dfu_target *t,
		       const struct app_config *cfg, uint32_t for_ms)
{
	const int64_t until = k_uptime_get() + for_ms;
	int rc;

	frame_init(s, t, cfg, GDFU_PKT_ABORT);
	if (s->sealed) {
		gdfu_seal_abort(&s->keys.seal, s->f.payload);
		s->f.length = GDFU_SEAL_TAG_LEN;
	}
	gdfu_cancel_clear();   /* a stop is exactly when this should go out */
	do {
		rc = gdfu_exchange(&s->f, ABORT_RESEND_MS, &s->reply);
	} while (rc == -ETIMEDOUT && k_uptime_get() < until);
}

/* Wait for session keys for the target's current challenge. The listener is
 * still running here, so a challenge the target draws meanwhile is passed on. */
static enum dfu_result wait_for_keys(const struct dfu_target *t,
				     struct gdfu_session_keys *out)
{
	const int64_t until = k_uptime_get() + KEY_WAIT_MS;
	enum dfu_result r = DFU_KEY_TIMEOUT;

	dfu_status_set_state(DFU_STATUS_AWAITING_KEY);
	LOG_INF("%s needs a key — waiting for session keys", t->name);
	while (k_uptime_get() < until) {
		struct gdfu_beacon b;

		if (gdfu_cancelled()) {
			r = DFU_DISCONNECTED_EARLY;
			break;
		}
		for (size_t i = 0; gdfu_table_get(&b, 1, i, NULL) == 1; i++) {
			if (b.target_id == t->gdfu.target_id && b.auth.complete) {
				struct gdfu_key_request q = { .target_id = b.target_id };

				memcpy(q.challenge, b.auth.challenge, sizeof(q.challenge));
				memcpy(q.fingerprint, b.auth.fingerprint,
				       sizeof(q.fingerprint));
				gdfu_keys_ask(&q);
				break;
			}
		}
		if (gdfu_keys_take(out)) {
			return DFU_OK;
		}
		k_msleep(POLL_MS);
	}
	gdfu_keys_close();
	if (r == DFU_KEY_TIMEOUT) {
		LOG_ERR("no session keys in %d s", KEY_WAIT_MS / 1000);
	}
	return r;
}

static enum dfu_result gdfu_run(const struct dfu_target *t,
				const struct dfu_payload *payload,
				const struct app_config *cfg)
{
	const struct firmware_bundle *b = &payload->zip;

	/* ---- Refuse what the target would refuse, before erasing anything */
	if ((b->type & FW_TYPE_APPLICATION) &&
	    (b->type & (FW_TYPE_SOFTDEVICE | FW_TYPE_BOOTLOADER))) {
		LOG_ERR("GDFU sends an application or a SoftDevice/bootloader, "
			"never both in one session — this package is both");
		return DFU_REMOTE_ERROR;
	}
	const uint32_t max_plain = payload->with_key ? GDFU_SEAL_MAX_PLAIN
						     : GDFU_MAX_PAYLOAD;

	if (b->dat.size == 0 || b->dat.size > max_plain) {
		LOG_ERR("init packet is %u bytes; GDFU carries it in one frame "
			"of at most %u", b->dat.size, max_plain);
		return DFU_REMOTE_ERROR;
	}
	if (b->bin.size == 0 || (b->bin.size & 3u)) {
		/* The target's DFU core requires word-aligned sizes and NACKs 8
		 * otherwise — after the START round trip, so say it now. */
		LOG_ERR("image is %u bytes; GDFU needs a multiple of 4", b->bin.size);
		return DFU_REMOTE_ERROR;
	}

	uint32_t sd = 0, bl = 0, app = 0;

	if (b->type & FW_TYPE_APPLICATION) {
		app = b->bin.size;
	} else if ((b->type & FW_TYPE_SOFTDEVICE) && (b->type & FW_TYPE_BOOTLOADER)) {
		sd = b->sd_size;
		bl = b->bl_size;
	} else if (b->type & FW_TYPE_SOFTDEVICE) {
		sd = b->bin.size;
	} else {
		bl = b->bin.size;
	}

	static struct session s;

	memset(&s, 0, sizeof(s));
	if (payload->with_key) {
		if (!t->gdfu.needs_key) {
			LOG_ERR("%s asks for no key. Nothing was sent: with a key "
				"at hand an update never goes out unsealed", t->name);
			return DFU_KEY_NOT_SET;
		}
		enum dfu_result kr = wait_for_keys(t, &s.keys);

		if (kr != DFU_OK) {
			return kr;
		}
		s.sealed = true;
	}

	s.detailed = payload->detailed;

	int rc = gdfu_session_begin(cfg, s.detailed);

	if (rc) {
		gdfu_seal_wipe(&s.keys.seal);
		LOG_ERR("radio would not come up for the session (rc=%d)", rc);
		return DFU_CONNECT_FAILED;
	}

	enum dfu_result result = DFU_REMOTE_ERROR;
	bool started = false;
	uint32_t abort_ms = ABORT_MS;

	do {
		sys_rand_get(&s.f.session_id, sizeof(s.f.session_id));
	} while (s.f.session_id == 0);

	/* ---- START */
	dfu_status_set_state(DFU_STATUS_STARTING);
	frame_init(&s, t, cfg, GDFU_PKT_START);
	gdfu_start_payload(s.f.payload, b->type, sd, bl, app);
	s.f.length = GDFU_START_PAYLOAD_LEN;
	if (s.sealed) {
		uint8_t plain[GDFU_START_PAYLOAD_LEN];

		memcpy(plain, s.f.payload, sizeof(plain));
		s.f.length = (uint16_t)gdfu_seal_start(&s.keys.seal, plain, 0,
						       s.keys.nonce, s.f.payload);
	}

	uint32_t start_ms = gdfu_start_ack_timeout_ms(b->bin.size);

	LOG_INF("START to %s: mode 0x%02x, %u bytes — the target erases "
		"before it answers, allowing %u ms", t->name, b->type,
		b->bin.size, start_ms);

	s.st.begin = k_uptime_get();
	s.st.total = b->bin.size;

	int64_t busy_until = k_uptime_get() + GDFU_SESSION_TIMEOUT_MS + 5000;

	for (;;) {
		rc = exchange_start(&s, start_ms);
		/* Sealed: the challenge is void once that session ends, so
		 * waiting with this START is no use. */
		if (rc != GDFU_NACK_BUSY || k_uptime_get() > busy_until || s.sealed) {
			break;
		}
		/* An earlier session of ours (or someone's) is still open
		 * there and clears on its own after 30 s. Waiting it out is
		 * cheaper than failing the attempt into a cooldown. */
		LOG_WRN("target is busy with a previous session — waiting for "
			"it to time out");
		if (gdfu_cancelled()) {
			rc = -ECANCELED;
			break;
		}
		k_sleep(K_SECONDS(5));
	}
	if (rc < 0) {
		LOG_ERR("no answer to START (rc=%d)", rc);
		result = (rc == -ECANCELED) ? DFU_DISCONNECTED_EARLY
		       : (rc == -EIO) ? DFU_REMOTE_ERROR : DFU_CONNECT_FAILED;
		/* The target may have heard it all the same: it is still
		 * erasing, or its answer was lost. Then a session is open. */
		started = rc != -EIO;
		if (rc == -ECANCELED) {
			abort_ms = MAX(ABORT_MS, ABORT_ERASE_MS(b->bin.size));
		}
		goto out;
	}
	if (rc > 0) {
		LOG_ERR("START refused: NACK %d (%s)", rc,
			s.sealed && rc == GDFU_NACK_AUTH
				? "wrong key, or its challenge ran out" : nack_str(rc));
		if (rc == GDFU_NACK_AUTH) {
			result = s.sealed ? DFU_KEY_REFUSED : DFU_KEY_REQUIRED;
		} else if (rc == GDFU_NACK_BUSY && s.sealed) {
			result = DFU_CONNECT_FAILED;
		}
		goto out;   /* nothing was erased: no ABORT needed */
	}
	started = true;

	/* ---- SET_TX_POWER — only after this ACK is the link symmetric */
	frame_init(&s, t, cfg, GDFU_PKT_SET_TX_POWER);
	s.f.payload[0] = (uint8_t)cfg->gdfu_tx_power;
	s.f.length = 1;
	rc = exchange(&s, CONTROL_RESEND_MS, SESSION_TRIES(CONTROL_RESEND_MS));
	if (rc != 0) {
		LOG_ERR("SET_TX_POWER %d dBm: %s", cfg->gdfu_tx_power,
			rc > 0 ? nack_str(rc) : "no answer");
		result = rc > 0 ? DFU_REMOTE_ERROR : DFU_TIMEOUT;
		goto out;
	}

	/* ---- Init packet, whole, at offset 0 */
	dfu_status_set_state(DFU_STATUS_UPLOADING);
	frame_init(&s, t, cfg, GDFU_PKT_DATA);
	if (firmware_zip_read(&b->dat, 0, s.f.payload, b->dat.size) != (int)b->dat.size) {
		result = DFU_FS_ERROR;
		goto out;
	}
	s.f.length = (uint16_t)b->dat.size;
	s.f.offset = 0;
	seal_data(&s);
	/* On air, so tags included: where the image starts, and where each
	 * frame's offset comes from. */
	uint32_t offset = s.f.length;

	rc = exchange(&s, DATA_RESEND_MS, SESSION_TRIES(DATA_RESEND_MS));
	if (rc != 0 || s.reply.offset != offset) {
		LOG_ERR("init packet: %s", rc > 0 ? nack_str(rc) :
			rc < 0 ? "no answer" : "target confirmed the wrong offset");
		result = rc < 0 ? DFU_TIMEOUT : DFU_REMOTE_ERROR;
		goto out;
	}

	/* ---- Image */
	const uint32_t total = b->bin.size;
	uint32_t sent = 0;
	uint8_t last_pct = 0xFF;
	int64_t t0 = k_uptime_get();

	dfu_status_progress(0, 0, total);
	while (sent < total) {
		uint32_t remaining = total - sent;
		uint16_t len = MIN(gdfu_data_chunk_len(remaining), (uint16_t)max_plain);
		uint32_t take = MIN((uint32_t)len, remaining);

		frame_init(&s, t, cfg, GDFU_PKT_DATA);
		if (firmware_zip_read(&b->bin, sent, s.f.payload, take) != (int)take) {
			result = DFU_FS_ERROR;
			goto out;
		}
		/* The image is word-aligned (checked above), so this pads
		 * nothing in practice; it is here because the contract says
		 * the sender pads, and a zip with a ragged image is not one
		 * this transport should send garbage after. */
		memset(&s.f.payload[take], 0xFF, len - take);
		s.f.length = len;
		s.f.offset = offset;
		seal_data(&s);

		rc = exchange(&s, DATA_RESEND_MS, SESSION_TRIES(DATA_RESEND_MS));
		if (rc != 0) {
			LOG_ERR("image @%u: %s", sent, rc > 0 ? nack_str(rc) :
				rc == -ECANCELED ? "stopped" : "no answer after "
				"every retry");
			result = rc == -ECANCELED ? DFU_DISCONNECTED_EARLY
			       : rc < 0 ? DFU_TIMEOUT : DFU_REMOTE_ERROR;
			goto out;
		}
		if (s.reply.offset != s.f.offset + s.f.length) {
			LOG_ERR("target confirmed offset %u, expected %u",
				s.reply.offset, s.f.offset + s.f.length);
			goto out;
		}
		offset += s.f.length;
		sent += take;
		s.st.sent = sent;
		s.st.data_ms = (uint32_t)(k_uptime_get() - t0);

		uint8_t pct = (uint8_t)((uint64_t)sent * 100u / total);

		if (pct != last_pct) {
			last_pct = pct;
			dfu_status_progress(pct, sent, total);
			if (pct % 10 == 0) {
				int64_t ms = k_uptime_get() - t0;

				LOG_INF("%u%% (%u/%u) %u B/s", pct, sent, total,
					ms > 0 ? (unsigned)((uint64_t)sent * 1000u / ms) : 0);
			}
		}
	}

	/* ---- FINISH */
	dfu_status_set_state(DFU_STATUS_VALIDATING);
	frame_init(&s, t, cfg, GDFU_PKT_FINISH);
	rc = exchange(&s, CONTROL_RESEND_MS, SESSION_TRIES(CONTROL_RESEND_MS));
	if (rc == 0) {
		LOG_INF("FINISH acknowledged — %s is booting the new image", t->name);
		started = false;   /* nothing to abort: the target has rebooted */
		result = DFU_OK;
		/* Its pre-flash beacon is not evidence of anything now, and
		 * a bootloader-chain pass must wait for a *fresh* one. */
		gdfu_table_forget(t->gdfu.target_id);
		goto out;
	}
	if (rc == GDFU_NACK_IMAGE_CRC) {
		LOG_ERR("the target received every byte and its CRC check "
			"failed — retrying from the start");
		started = false;   /* the target has already recovered */
		result = DFU_TARGET_REJECTED;
		goto out;
	}
	if (rc == GDFU_NACK_IMAGE_META) {
		LOG_ERR("FINISH refused: %s. For a bootloader package this means "
			"it is not a GDFU build for this board and profile — the "
			"target refuses one that would cost it its radio DFU",
			nack_str(rc));
		started = false;
		goto out;
	}
	LOG_ERR("FINISH: %s", rc > 0 ? nack_str(rc) : "no answer");
	result = rc > 0 ? DFU_REMOTE_ERROR : DFU_TIMEOUT;

out:
	if (started) {
		send_abort(&s, t, cfg, abort_ms);
	}
	if (s.sealed) {
		gdfu_seal_wipe(&s.keys.seal);
		/* Its challenge may be void. Only a beacon heard after this
		 * names one that is good. */
		gdfu_table_forget(t->gdfu.target_id);
		s_sealed_broke = result == DFU_OK ? 0 : t->gdfu.target_id;
	}

	char signal[48];

	gdfu_session_signal(signal, sizeof(signal));
	gdfu_session_end();
	log_summary(&s, result, t->gdfu.rssi, signal, cfg);
	return result;
}

static void gdfu_abort(void)
{
	gdfu_cancel();
}

static void gdfu_release(struct dfu_target *t)
{
	ARG_UNUSED(t);
	/* run() owns and returns the radio on every path; find() leaves only
	 * the listener armed, which the runner's disarm() — or this, on a
	 * pinned run that never armed — puts away. */
	gdfu_find_disarm();
}

const struct dfu_transport dfu_transport_gdfu = {
	.name = "gdfu",
	.available = gdfu_available,
	.find = gdfu_find,
	.run = gdfu_run,
	/* No verify(): unlike a Legacy DFU peer, a GDFU target checks the
	 * CRC *before* it answers FINISH and NACKs 9 on a mismatch, so an ACK
	 * already means "validated and activated". There is nothing left that
	 * a second look could overturn. */
	.verify = NULL,
	.abort = gdfu_abort,
	.release = gdfu_release,
	.arm = gdfu_arm,
	.disarm = gdfu_disarm,
};
