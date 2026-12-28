#include "gdfu_keys.h"

#include <zephyr/kernel.h>
#include <errno.h>
#include <string.h>

static K_MUTEX_DEFINE(s_lock);
static struct gdfu_key_request  s_req;
static struct gdfu_session_keys s_keys;
static bool s_asking, s_offered;

static void close_locked(void)
{
	gdfu_seal_wipe(&s_keys.seal);
	s_asking = s_offered = false;
}

void gdfu_keys_ask(const struct gdfu_key_request *r)
{
	k_mutex_lock(&s_lock, K_FOREVER);
	if (s_asking && (s_req.target_id != r->target_id ||
			 memcmp(s_req.challenge, r->challenge,
				sizeof(s_req.challenge)) != 0)) {
		close_locked();   /* keys offered for the old one are void */
	}
	s_req = *r;
	s_asking = true;
	k_mutex_unlock(&s_lock);
}

bool gdfu_keys_take(struct gdfu_session_keys *out)
{
	k_mutex_lock(&s_lock, K_FOREVER);
	bool got = s_asking && s_offered;

	if (got) {
		*out = s_keys;
		close_locked();
	}
	k_mutex_unlock(&s_lock);
	return got;
}

void gdfu_keys_close(void)
{
	k_mutex_lock(&s_lock, K_FOREVER);
	close_locked();
	k_mutex_unlock(&s_lock);
}

bool gdfu_keys_wanted(struct gdfu_key_request *out)
{
	k_mutex_lock(&s_lock, K_FOREVER);
	bool wanted = s_asking && !s_offered;

	if (wanted) {
		*out = s_req;
	}
	k_mutex_unlock(&s_lock);
	return wanted;
}

int gdfu_keys_offer(const struct gdfu_session_keys *k)
{
	int rc = 0;

	k_mutex_lock(&s_lock, K_FOREVER);
	if (!s_asking) {
		rc = -EAGAIN;
	} else if (k->target_id != s_req.target_id ||
		   memcmp(k->challenge, s_req.challenge, sizeof(s_req.challenge)) != 0) {
		rc = -ESTALE;
	} else {
		s_keys = *k;
		s_offered = true;
	}
	k_mutex_unlock(&s_lock);
	return rc;
}
