#pragma once

/*
 * Where a sealed GDFU update gets its session keys: one request, one slot.
 *
 * The node key stays in the web client. For every try the transport asks for
 * session keys here, naming the target's current challenge; the client derives
 * them and hands them back; the transport takes them once. A broken session
 * voids its challenge, so **every new try needs new keys** and asks again.
 *
 * RAM only, never logged, wiped when taken and when the request ends.
 */

#include <stdbool.h>
#include <stdint.h>

#include "gdfu_frame.h"
#include "gdfu_seal.h"

/* All of it is public: it was in the target's beacon. */
struct gdfu_key_request {
	uint32_t target_id;
	uint8_t  challenge[GDFU_CHALLENGE_LEN];
	uint8_t  fingerprint[GDFU_FINGERPRINT_LEN];
};

struct gdfu_session_keys {
	uint32_t target_id;
	uint8_t  challenge[GDFU_CHALLENGE_LEN];   /* the one they were derived from */
	uint8_t  nonce[GDFU_SEAL_NONCE_LEN];      /* random, new for every offer */
	struct gdfu_seal_keys seal;
};

/* ---- The transport's half --------------------------------------------- */

/* Ask for keys. Called again with the target's next challenge while waiting:
 * the target accepts only the current one, so keys for an older one are
 * dropped, or refused if they come later. */
void gdfu_keys_ask(const struct gdfu_key_request *r);
/* True if keys were offered: moves them to `out` and ends the request. The
 * caller wipes `out` when the try is over. */
bool gdfu_keys_take(struct gdfu_session_keys *out);
/* End the request and wipe whatever was offered. */
void gdfu_keys_close(void);

/* ---- The client's half (any thread) ----------------------------------- */

/* Is a run waiting for keys, and for which challenge? */
bool gdfu_keys_wanted(struct gdfu_key_request *out);
/* 0, -EAGAIN if no run is waiting, -ESTALE if they are for another target or
 * for a challenge that has passed: read gdfu_keys_wanted() and derive again. */
int gdfu_keys_offer(const struct gdfu_session_keys *k);
