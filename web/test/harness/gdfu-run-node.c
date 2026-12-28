/*
 * A node for gdfu-run.c: the target's half of the protocol, only as much as a
 * sender can notice. The bootloader is the reference, this is a stand-in.
 *
 * Its key derivation is not the real one. The updater never derives keys, so
 * it only matters that challenge and nonce both go into them. Tags are checked
 * by sealing again with gdfu_seal.c, which gdfu-seal.test.mjs holds to the
 * protocol's vectors.
 */
#include "gdfu-run.h"

#include <stdbool.h>
#include <stdlib.h>
#include <string.h>

#include "gdfu_seal.h"

#define ID 0x01020304u
static bool has_key, open_;
static int erases, activated;
static uint8_t challenge[2][16];
static int64_t next_beacon, challenge_at, seen;
static int64_t erased_at;            /* 0 = not erasing; deaf until then */
static struct gdfu_frame start;      /* answered when the erase is done */
static uint64_t sid;
static uint32_t confirmed, last_seq, last_off, flashed, declared;
static bool has_last;
static uint8_t image[1 << 20];
static struct gdfu_seal_keys keys;

static void draw(uint8_t c[16]) { for (int i = 0; i < 16; i++) c[i] = (uint8_t)(rand() >> 7); }

static void advertise(void)
{
	open_ = false;
	draw(challenge[0]);
	memcpy(challenge[1], challenge[0], 16);   /* no earlier one counts */
	next_beacon = sim_uptime();
}

void node_begin(int k)
{
	has_key = k;
	challenge_at = sim_uptime();
	advertise();
}

uint32_t node_id(void) { return ID; }
int node_erases(void) { return erases; }
int node_activated(void) { return activated; }
const uint8_t *node_image(uint32_t *len) { *len = flashed; return image; }

void node_derive(const uint8_t c[16], const uint8_t nonce[8], uint32_t id,
		 uint8_t enc[16], uint8_t mac[16])
{
	for (int i = 0; i < 16; i++) {
		enc[i] = (uint8_t)(c[i] ^ nonce[i % 8] ^ 0x11 ^ id);
		mac[i] = (uint8_t)(c[15 - i] ^ nonce[i % 8] ^ 0x22);
	}
}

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
	if (sim_uptime() - challenge_at >= 120000) {
		memcpy(challenge[1], challenge[0], 16);
		draw(challenge[0]);
		challenge_at = sim_uptime();
	}
	struct gdfu_frame f = { .type = GDFU_PKT_BEACON, .profile = GDFU_PROFILE_868,
				.target_id = ID, .length = 2, .payload = { 3, 1 } };
	if (has_key) {
		f.length = GDFU_AUTH_BEACON_LEN;
		f.payload[1] |= GDFU_CAP_AUTH;
		memcpy(&f.payload[2], challenge[0], 16);
		memcpy(&f.payload[18], "\1\2\3\4", 4);
	}
	send(&f);
	next_beacon = sim_uptime() + GDFU_BEACON_INTERVAL_MS;
}

static bool start_ok(const struct gdfu_frame *f)
{
	uint8_t again[GDFU_SEAL_START_LEN];

	if (f->length != GDFU_SEAL_START_LEN) return false;
	for (int i = 0; i < 2; i++) {
		node_derive(challenge[i], &f->payload[20], ID, keys.enc, keys.mac);
		gdfu_seal_start(&keys, f->payload, f->payload[16], &f->payload[20], again);
		if (!memcmp(again, f->payload, sizeof(again))) return true;
	}
	return false;
}

/* CTR undoes itself; sealing the result again must give the same bytes. */
static bool data_open(struct gdfu_frame *f)
{
	uint8_t plain[GDFU_MAX_PAYLOAD], again[GDFU_MAX_PAYLOAD];
	int n = f->length - (int)GDFU_SEAL_TAG_LEN;

	if (n <= 0) return false;
	gdfu_seal_data(&keys, f->offset, f->payload, (size_t)n, plain, sizeof(plain));
	gdfu_seal_data(&keys, f->offset, plain, (size_t)n, again, sizeof(again));
	if (memcmp(again, f->payload, f->length)) return false;
	memcpy(f->payload, plain, (size_t)n);
	return true;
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
			if (!has_key && f.session_id == sid) seen = sim_uptime();
			answer(&f, f.session_id == sid ? GDFU_PKT_ACK : GDFU_PKT_NACK,
			       f.session_id == sid ? confirmed : GDFU_NACK_BUSY);
			return;
		}
		if (has_key ? !start_ok(&f) : f.length != GDFU_START_PAYLOAD_LEN) {
			answer(&f, GDFU_PKT_NACK, has_key ? GDFU_NACK_AUTH : GDFU_NACK_IMAGE_META);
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
	if (!has_key) seen = sim_uptime();
	uint32_t air = f.length;

	switch (f.type) {
	case GDFU_PKT_SET_TX_POWER:
		answer(&f, confirmed ? GDFU_PKT_NACK : GDFU_PKT_ACK, confirmed ? GDFU_NACK_SEQUENCE : 0);
		return;
	case GDFU_PKT_DATA:
		if (has_key && !data_open(&f)) return;   /* in silence */
		if (has_last && f.sequence == last_seq && f.offset == last_off) {
			answer(&f, GDFU_PKT_ACK, confirmed);
			return;
		}
		if (f.offset != confirmed) {
			answer(&f, GDFU_PKT_NACK, GDFU_NACK_SEQUENCE);
			return;
		}
		if (f.offset) {
			uint32_t n = air - (has_key ? GDFU_SEAL_TAG_LEN : 0);

			if (node_flash_fails()) {
				answer(&f, GDFU_PKT_NACK, GDFU_NACK_FLASH);
				advertise();
				return;
			}
			if (n % 4 || flashed + n > sizeof(image)) abort();
			memcpy(&image[flashed], f.payload, n);
			flashed += n;
		}
		confirmed += air;
		last_seq = f.sequence;
		last_off = f.offset;
		has_last = true;
		seen = sim_uptime();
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
		if (has_key) {
			uint8_t tag[GDFU_SEAL_TAG_LEN];

			gdfu_seal_abort(&keys, tag);
			if (f.length != sizeof(tag) || memcmp(tag, f.payload, sizeof(tag))) {
				answer(&f, GDFU_PKT_NACK, GDFU_NACK_AUTH);
				return;
			}
		}
		answer(&f, GDFU_PKT_ACK, 0);
		advertise();
		return;
	}
}
