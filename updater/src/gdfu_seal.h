#pragma once

/*
 * GDFU authenticated transfer: sealing START, DATA and ABORT payloads.
 *
 * A target that holds a node key only accepts payloads tagged with session
 * keys derived from it. The web client derives those keys, this module uses
 * them. **The node key itself never comes here**: the management link is open
 * Bluetooth, so nothing in this interface takes it or derives from it.
 *
 * Only payload contents change. The frame around them is gdfu_frame.h's, and
 * its header (session ID, sequence, flags) is not covered by the tags.
 *
 *   tag(type, offset, body) = CMAC(K_mac, type[1] || offset[4] || body)[0..7]
 *
 *   START  start[16] || flags[1] || 00 x 3 || nonce[8] || tag(2, 0, first 28)
 *   DATA   AES-128-CTR(K_enc, plain) || tag(4, offset, encrypted bytes)
 *   ABORT  tag(10, 0, empty)
 *
 * No Zephyr headers, like gdfu_frame.h: gdfu-seal.test.mjs compiles this
 * exact file on the host and holds it to the protocol's vectors. A wrong byte
 * here shows up on air only as NACK 16 or as silence.
 */

#include "gdfu_frame.h"

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define GDFU_SEAL_KEY_LEN    16u
#define GDFU_SEAL_NONCE_LEN  8u
#define GDFU_SEAL_TAG_LEN    8u
#define GDFU_SEAL_START_LEN  36u
/* Plain bytes one DATA frame can carry once the tag has taken its share. */
#define GDFU_SEAL_MAX_PLAIN  (GDFU_MAX_PAYLOAD - GDFU_SEAL_TAG_LEN)

/* START flag: activate a bootloader without the required markers. The target
 * refuses every other bit. */
#define GDFU_SEAL_FLAG_FORCE 0x01u

/* One session's keys, good for one START. Wipe them when the try ends. */
struct gdfu_seal_keys {
	uint8_t enc[GDFU_SEAL_KEY_LEN];
	uint8_t mac[GDFU_SEAL_KEY_LEN];
};

/* `start` is what gdfu_start_payload() wrote, with the sizes of the *plain*
 * image. `nonce` must be the one the keys were derived with. Returns
 * GDFU_SEAL_START_LEN, or -1 for a flag the protocol does not define. */
int gdfu_seal_start(const struct gdfu_seal_keys *k,
		    const uint8_t start[GDFU_START_PAYLOAD_LEN], uint8_t flags,
		    const uint8_t nonce[GDFU_SEAL_NONCE_LEN],
		    uint8_t out[GDFU_SEAL_START_LEN]);

/* Seal `len` bytes (1..GDFU_SEAL_MAX_PLAIN) for a DATA frame whose header
 * will carry `offset`. **Offsets count sealed bytes, tags included**: the next
 * frame's offset is this one plus the return value. Never seal different
 * bytes for the same offset with the same keys, that reveals both; a resend
 * must repeat the same payload. `out` may be `plain` itself, but must not
 * overlap it in any other way. Returns len + GDFU_SEAL_TAG_LEN, or -1 if
 * `len` is out of range or `cap` is too small; `out` is then untouched. */
int gdfu_seal_data(const struct gdfu_seal_keys *k, uint32_t offset,
		   const uint8_t *plain, size_t len, uint8_t *out, size_t cap);

/* The ABORT payload that ends this session at once. */
void gdfu_seal_abort(const struct gdfu_seal_keys *k,
		     uint8_t out[GDFU_SEAL_TAG_LEN]);

/* Overwrite the keys with zeros in a way the compiler may not drop. */
void gdfu_seal_wipe(struct gdfu_seal_keys *k);

#ifdef __cplusplus
}
#endif
