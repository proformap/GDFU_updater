/*
 * A node for gdfu-run.c: the target's half of the protocol, only as much as a
 * sender can notice. The bootloader is the reference, this is a stand-in.
 */
#include "gdfu-run.h"

#include <stdbool.h>
#include <stdlib.h>
#include <string.h>

#include "gdfu_frame.h"

#define ID 0x01020304u
static bool open_;
static int erases, activated;
static int64_t next_beacon, seen;
static int64_t erased_at;            /* 0 = not erasing; deaf until then */
static struct gdfu_frame start;      /* answered when the erase is done */
static uint64_t sid;
static uint32_t confirmed, last_seq, last_off, flashed, declared;
static bool has_last;
static uint8_t image[1 << 20];

static void advertise(void)
{
	open_ = false;
	next_beacon = sim_uptime();
}

void node_begin(void) { advertise(); }
uint32_t node_id(void) { return ID; }
int node_erases(void) { return erases; }
int node_activated(void) { return activated; }
const uint8_t *node_image(uint32_t *len) { *len = flashed; return image; }

static void send(struct gdfu_frame *f)
{
	uint8_t raw[GDFU_MAX_FRAME_SIZE];
	int n = gdfu_frame_encode(f, raw, sizeof(raw));

	if (n < 0) abort();
	node_tx(raw, (size_t)n);
}

static void answer(const struct gdfu_frame *to, uint8_t type, uint32_t offset)
{
	struct gdfu_frame f = { .type = type, .profile = to->profile, .target_id = ID,
				.session_id = to->session_id, .sequence = to->sequence,
				.offset = offset };
	send(&f);
}

int64_t node_next(void)
{
	if (erased_at) return erased_at;
	return activated ? INT64_MAX : open_ ? seen + GDFU_SESSION_TIMEOUT_MS : next_beacon;
}

void node_tick(void)
{
	if (erased_at) {
		erased_at = 0;
		seen = sim_uptime();
		answer(&start, GDFU_PKT_ACK, 0);
		return;
	}
	if (open_) {
		advertise();
		return;
	}
	struct gdfu_frame f = { .type = GDFU_PKT_BEACON, .profile = GDFU_PROFILE_868,
				.target_id = ID, .length = 1, .payload = { 3 } };
	send(&f);
	next_beacon = sim_uptime() + GDFU_BEACON_INTERVAL_MS;
}

void node_rx(const uint8_t *raw, size_t len)
{
	struct gdfu_frame f;

	if (gdfu_frame_decode(raw, len, &f) != GDFU_DECODE_OK || f.target_id != ID) return;
	if (erased_at) return;
	if (activated) {   /* its first answer was lost */
		if (f.type == GDFU_PKT_FINISH && f.session_id == sid)
			answer(&f, GDFU_PKT_ACK, confirmed);
		return;
	}
	if (f.type == GDFU_PKT_START) {
		if (open_) {
			if (f.session_id == sid) seen = sim_uptime();
			answer(&f, f.session_id == sid ? GDFU_PKT_ACK : GDFU_PKT_NACK,
			       f.session_id == sid ? confirmed : GDFU_NACK_BUSY);
			return;
		}
		if (f.length != GDFU_START_PAYLOAD_LEN) {
			answer(&f, GDFU_PKT_NACK, GDFU_NACK_IMAGE_META);
			return;
		}
		memcpy(&declared, &f.payload[12], 4);
		open_ = true;
		sid = f.session_id;
		confirmed = flashed = 0;
		has_last = false;
		erases++;
		start = f;
		erased_at = sim_uptime() + 100 + (declared + 4095) / 4096 * 85;
		return;
	}
	if (!open_ || f.session_id != sid) {
		answer(&f, GDFU_PKT_NACK, GDFU_NACK_SESSION);
		return;
	}
	seen = sim_uptime();

	switch (f.type) {
	case GDFU_PKT_SET_TX_POWER:
		answer(&f, confirmed ? GDFU_PKT_NACK : GDFU_PKT_ACK, confirmed ? GDFU_NACK_SEQUENCE : 0);
		return;
	case GDFU_PKT_DATA:
		if (has_last && f.sequence == last_seq && f.offset == last_off) {
			answer(&f, GDFU_PKT_ACK, confirmed);
			return;
		}
		if (f.offset != confirmed) {
			answer(&f, GDFU_PKT_NACK, GDFU_NACK_SEQUENCE);
			return;
		}
		if (f.offset) {
			if (f.length % 4 || flashed + f.length > sizeof(image)) abort();
			memcpy(&image[flashed], f.payload, f.length);
			flashed += f.length;
		}
		confirmed += f.length;
		last_seq = f.sequence;
		last_off = f.offset;
		has_last = true;
		answer(&f, GDFU_PKT_ACK, confirmed);
		return;
	case GDFU_PKT_FINISH:
		if (flashed != declared) {
			answer(&f, GDFU_PKT_NACK, GDFU_NACK_SEQUENCE);
			return;
		}
		answer(&f, GDFU_PKT_ACK, confirmed);
		activated = 1;
		return;
	case GDFU_PKT_ABORT:
		answer(&f, GDFU_PKT_ACK, 0);
		advertise();
		return;
	}
}
