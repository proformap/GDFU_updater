/*
 * Dedicated worker for the DFU sequence.
 *
 * Runs on a private thread, not the system workqueue: a full GDFU transfer
 * takes minutes, and mcumgr and the filesystem log backend need the
 * workqueue meanwhile.
 */

#include "dfu_runner.h"

#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <string.h>
#include <strings.h>   /* strcasecmp */
#include <stdio.h>

#include "config.h"
#include "dfu_transport.h"
#include "firmware_inspect.h"
#include "firmware_zip.h"
#include "firmware_map.h"
#include "dfu_status.h"
#include "survey.h"
#include "battery.h"
#include "app.h"
#include "power_off.h"

LOG_MODULE_REGISTER(dfu_runner, LOG_LEVEL_INF);

/*
 * 10240. 4096 was measured overflowing: app_config_load() and firmware_zip
 * reads go through littlefs, which is deep, and a littlefs commit can itself
 * emit a log line. A call graph gives ~5000 B on ARM before the indirect
 * edges it cannot follow. The package check in open_payload() puts its own
 * ~1700 B on top of that, hence 2048 more than the 8192 that ran before it.
 */
#define DFU_STACK_SIZE 10240
#define DFU_PATH_MAX   128

/* Directory auto-flash searches for packages. Same mount the config lives on. */
#define DFU_BUNDLE_DIR "/lfs1"

/* How long one transport looks per turn when more than one is built in, and
 * the shorter turn for one that listens in the background (see `arm`). */
#define SCAN_SLICE_MS    10000
#define SCAN_SLICE_BG_MS 500

/*
 * Open a package. Only `.zip` (a legacy nrfutil package) is accepted, and
 * only once the whole file has been checked: a target erases its application
 * at START, so a damaged package has to be refused before that. Checked here
 * because every run comes through here; the web client's own check covers
 * neither auto_flash nor a run started on the display.
 *
 * `path_out` is a copy the caller owns, because `payload.path` outlives the
 * caller's buffer in the auto-flash case.
 */
static int open_payload(const char *path, struct dfu_payload *out,
			char *path_out, size_t path_out_sz,
			char *err, size_t err_sz)
{
	strncpy(path_out, path, path_out_sz - 1);
	path_out[path_out_sz - 1] = '\0';
	out->path = path_out;

	size_t n = strlen(path);
	if (n < 4 || strcasecmp(path + n - 4, ".zip") != 0) {
		snprintf(err, err_sz, "%s is not a .zip package", path);
		return -EINVAL;
	}

	struct fw_inspect check;
	int rc = firmware_inspect_for_run(path, &check);

	if (rc < 0 || !check.ok) {
		snprintf(err, err_sz, "%s", check.reason);
		return rc < 0 ? rc : -EBADMSG;
	}
	return firmware_zip_open(path, &out->zip, err, err_sz);
}

K_THREAD_STACK_DEFINE(s_stack, DFU_STACK_SIZE);
static struct k_thread s_thread;
static k_tid_t         s_tid;

static struct k_mutex   s_lock;
static bool             s_busy;

/*
 * Stop support. s_cancel is the authority: a transport's abort() is
 * best-effort, so the runner re-checks this flag before every long wait.
 * s_wake lets a stop end a cooldown at once instead of sleeping it out.
 */
static atomic_t         s_cancel = ATOMIC_INIT(0);
static K_SEM_DEFINE(s_wake, 0, 1);

static bool cancelled(void)
{
	return atomic_get(&s_cancel) != 0;
}

/* Sleep unless a stop arrives first. True if cut short ("leave now"). */
static bool runner_sleep(k_timeout_t d)
{
	if (cancelled()) {
		return true;
	}
	return k_sem_take(&s_wake, d) == 0;
}

static char             s_path[DFU_PATH_MAX + 1];
/* The target the operator picked, opaque to this file (see dfu_transport.h).
 * Empty means the usual search. */
#define DFU_PIN_MAX 40
static char             s_pin[DFU_PIN_MAX + 1];
static bool             s_with_key;
static bool             s_detailed;

static int find_loop(struct dfu_target *out, const struct app_config *cfg,
		     const struct dfu_transport *const *usable, size_t n,
		     uint32_t configured, bool forever);

/*
 * Ask the transports for a target.
 *
 * One transport gets the configured window verbatim (scan_timeout=0 is
 * forever). With more than one, each gets a slice in turn, so "forever"
 * becomes "keep alternating".
 *
 * Returns 0 with `out` filled, -ETIMEDOUT if nothing was found, -ECANCELED
 * on stop, or the last real error.
 */
static int find_target(struct dfu_target *out, const struct app_config *cfg,
		       const char *pin)
{
	size_t count;
	const struct dfu_transport *const *all = dfu_transport_list(&count);
	const bool pinned = (pin != NULL && pin[0] != '\0');

	const struct dfu_transport *usable[4];
	size_t n = 0;
	for (size_t i = 0; i < count && n < ARRAY_SIZE(usable); i++) {
		/* A pinned target skips available(): the operator has already
		 * chosen, and a transport that cannot work says so in find(). */
		if (pinned || all[i]->available == NULL || all[i]->available(cfg)) {
			usable[n++] = all[i];
		}
	}
	if (n == 0) {
		LOG_ERR("no usable transport (is the radio present?)");
		return -ENOTSUP;
	}

	const uint32_t configured = (uint32_t)cfg->scan_timeout * 1000u;
	const bool forever = (cfg->scan_timeout == 0);

	/* A pin belongs to one transport. Each is asked in turn, and -EINVAL
	 * ("not my format") passes it on. The one that claims it gets the
	 * whole window. */
	if (pinned) {
		int rc = -EINVAL;

		for (size_t i = 0; i < n; i++) {
			memset(out, 0, sizeof(*out));
			out->tp = usable[i];
			rc = usable[i]->find(out, cfg, configured, pin);
			if (rc != -EINVAL) {
				if (rc == 0) {
					LOG_INF("found '%s' via %s", out->name,
						usable[i]->name);
				}
				break;
			}
		}
		return rc;
	}

	for (size_t i = 0; i < n; i++) {
		if (usable[i]->arm != NULL && usable[i]->arm(cfg) < 0) {
			LOG_WRN("%s could not start listening", usable[i]->name);
		}
	}
	int rc = find_loop(out, cfg, usable, n, configured, forever);

	for (size_t i = 0; i < n; i++) {
		if (usable[i]->disarm != NULL) {
			usable[i]->disarm();
		}
	}
	return rc;
}

static int find_loop(struct dfu_target *out, const struct app_config *cfg,
		     const struct dfu_transport *const *usable, size_t n,
		     uint32_t configured, bool forever)
{
	int last_err = -ETIMEDOUT;
	uint32_t spent = 0;

	for (;;) {
		for (size_t i = 0; i < n; i++) {
			uint32_t slice;
			const uint32_t full = (usable[i]->arm != NULL && n > 1)
					      ? SCAN_SLICE_BG_MS : SCAN_SLICE_MS;
			if (n == 1) {
				slice = configured;      /* 0 stays 0: forever */
			} else if (forever) {
				slice = full;
			} else {
				uint32_t left = (spent < configured) ? configured - spent : 0;
				slice = MIN(left, full);
				if (slice == 0) {
					return last_err;
				}
			}

			memset(out, 0, sizeof(*out));
			out->tp = usable[i];

			int rc = usable[i]->find(out, cfg, slice, NULL);
			if (rc == -ECANCELED) {
				return rc;
			}
			if (rc == 0) {
				LOG_INF("found '%s' via %s", out->name, usable[i]->name);
				return 0;
			}
			if (rc != -ETIMEDOUT) {
				/* Keep looking with the others; report it at the end. */
				LOG_WRN("%s find rc=%d", usable[i]->name, rc);
				last_err = rc;
			}
			spent += slice;
		}
		if (n == 1) {
			return last_err;
		}
	}
}

static bool is_bootloader_package(const struct dfu_payload *p)
{
	return (p->zip.type & (FW_TYPE_SOFTDEVICE | FW_TYPE_BOOTLOADER)) != 0;
}

static void run_thread(void *a, void *b, void *c)
{
	ARG_UNUSED(a); ARG_UNUSED(b); ARG_UNUSED(c);

	if (s_pin[0]) {
		LOG_INF("DFU runner: begin path=%s pinned=%s", s_path, s_pin);
	} else {
		LOG_INF("DFU runner: begin path=%s", s_path);
	}
	led_set_state(LED_STATE_DFU_RUNNING);

	/* Logged, never gated on: a transfer that dies of a flat cell can leave
	 * the target with no application, and the log is the only record of
	 * why. Whether to fly is the operator's call. */
	battery_log_state("dfu");

	/* config.txt is re-read so an edit applies without a reboot. */
	app_config_load();
	const struct app_config *cfg = app_config_current();
	LOG_INF("DFU runner: cfg min_rssi=%d retries=%u gdfu_profile=%u",
		cfg->min_rssi, cfg->retries, cfg->gdfu_profile);

	dfu_status_begin(cfg->retries);
	dfu_status_bundle(s_path);

	/* Overwritten by each attempt, so an exhausted retry budget reports why
	 * the last attempt failed. */
	enum dfu_status_result status_result = DFU_STATUS_RESULT_RETRIES_EXHAUSTED;

	struct dfu_payload payload = { .with_key = s_with_key, .detailed = s_detailed };
	char path_held[DFU_PATH_MAX + 1];
	char err[96];
	int  rc;

	/* Empty path = auto-flash: find a target, then let
	 * ble_firmware_mapping pick the package from its name. */
	const bool auto_mode  = (s_path[0] == '\0');
	bool       bundle_open = false;

	/*
	 * A bootloader package is half an update. The target's single-bank
	 * bootloader receives every image into the application region, so a
	 * SoftDevice/bootloader package erases the application. In auto mode
	 * the run therefore continues: the new bootloader comes back under the
	 * same target ID with no application, and the next pass pins it and
	 * sends the application the mapping names. A second bootloader package
	 * is refused (NO_APP_RULE) rather than looping.
	 */
	bool chained_from_bl = false;
	char chain_pin[DFU_PIN_MAX + 1] = "";
	char chain_bl[DFU_PATH_MAX + 1] = "";

	if (auto_mode) {
		if (!cfg->ble_firmware_mapping[0]) {
			LOG_ERR("auto-flash requested but ble_firmware_mapping "
				"is empty — nothing to choose from");
			status_result = DFU_STATUS_RESULT_BAD_BUNDLE;
			goto fail;
		}
		LOG_INF("DFU runner: auto-flash, mapping='%s'",
			cfg->ble_firmware_mapping);
	} else {
		rc = open_payload(s_path, &payload, path_held, sizeof(path_held),
				  err, sizeof(err));
		if (rc < 0) {
			LOG_ERR("bundle: %s (rc=%d)", err, rc);
			status_result = DFU_STATUS_RESULT_BAD_BUNDLE;
			goto fail;
		}
		bundle_open = true;
	}

	uint8_t attempt = 0;
	bool key_refused = false;   /* by the attempt before this one */
	while (attempt < cfg->retries) {
		/* Re-read on every attempt so a config uploaded mid-run (or a
		 * lowered `retries`) takes effect. cfg stays valid: it points at
		 * the module's static struct. */
		if (attempt > 0) {
			app_config_load();
			LOG_INF("DFU runner: attempt %u", attempt + 1);
		}

		if (cancelled()) {
			goto stopped;
		}

		dfu_status_attempt(attempt + 1);
		dfu_status_set_state(DFU_STATUS_SCANNING);

		struct dfu_target target;
		rc = find_target(&target, cfg, chained_from_bl ? chain_pin : s_pin);
		if (rc == -ECANCELED || cancelled()) {
			goto stopped;
		}
		if (rc == -ETIMEDOUT) {
			LOG_ERR("scan timed out (no target)");
			status_result = DFU_STATUS_RESULT_NO_TARGET;
			goto fail;
		}
		/* An unparseable pin is the operator's input, not a radio fault,
		 * and retrying would ask the same question. */
		if (rc == -EINVAL || rc == -EPERM) {
			LOG_ERR("cannot reach that target (rc=%d)", rc);
			status_result = DFU_STATUS_RESULT_UNREACHABLE_TARGET;
			goto fail;
		}
		if (rc < 0) {
			LOG_ERR("scan rc=%d", rc);
			status_result = DFU_STATUS_RESULT_SCAN_ERROR;
			goto fail;
		}
		dfu_status_target(target.name);

		/* Resolve the package once, from the first target found, and keep
		 * it for the rest of the run. */
		if (auto_mode && !bundle_open) {
			char picked[DFU_PATH_MAX + 1];
			rc = firmware_map_resolve(target.name,
						  cfg->ble_firmware_mapping,
						  DFU_BUNDLE_DIR,
						  picked, sizeof(picked),
						  err, sizeof(err));
			if (rc < 0 && chained_from_bl) {
				LOG_ERR("auto-flash: %s was delivered and '%s' "
					"has no application now, but the mapping "
					"names nothing for it (%s). Add a rule "
					"mapping '%s' to an application package.",
					chain_bl, target.name, err, target.name);
				status_result = DFU_STATUS_RESULT_NO_APP_RULE;
				goto fail;
			}
			if (rc < 0) {
				LOG_ERR("auto-flash: %s (rc=%d)", err, rc);
				status_result = DFU_STATUS_RESULT_BAD_BUNDLE;
				goto fail;
			}
			rc = open_payload(picked, &payload, path_held,
					  sizeof(path_held), err, sizeof(err));
			if (rc < 0) {
				LOG_ERR("bundle: %s (rc=%d)", err, rc);
				status_result = DFU_STATUS_RESULT_BAD_BUNDLE;
				goto fail;
			}
			dfu_status_bundle(picked);
			bundle_open = true;

			if (chained_from_bl && is_bootloader_package(&payload)) {
				LOG_ERR("auto-flash: %s was delivered and '%s' "
					"has no application now, but the mapping's "
					"rule for it is %s, another bootloader "
					"package. Add a rule mapping '%s' to an "
					"application package.",
					chain_bl, target.name, picked, target.name);
				status_result = DFU_STATUS_RESULT_NO_APP_RULE;
				goto fail;
			}
		}

		enum dfu_result r = target.tp->run(&target, &payload, cfg);
		target.tp->release(&target);
		/* Checked first: an aborted transfer reports whatever error its
		 * own path produced, which is not a real failure. */
		if (cancelled()) {
			goto stopped;
		}

		if (r == DFU_OK && target.tp->verify != NULL) {
			dfu_status_set_state(DFU_STATUS_VERIFYING);
			r = target.tp->verify(&target, &payload, cfg);
			if (cancelled()) {
				goto stopped;
			}
		}

		/* One refusal can mean that the challenge ran out on the way, so
		 * new keys get a second chance. Two in a row is the wrong key. */
		const bool refused_again = (r == DFU_KEY_REFUSED && key_refused);

		key_refused = (r == DFU_KEY_REFUSED);

		switch (r) {
		case DFU_OK:
			if (auto_mode && !chained_from_bl &&
			    is_bootloader_package(&payload)) {
				snprintf(chain_pin, sizeof(chain_pin), "%s", target.pin);
				snprintf(chain_bl, sizeof(chain_bl), "%s", path_held);
				firmware_zip_close();
				bundle_open = false;
				chained_from_bl = true;

				LOG_INF("DFU runner: %s delivered; the target's "
					"application went with it. Waiting for "
					"the new bootloader at %s to send the "
					"application the mapping names for it",
					chain_bl, chain_pin);
				dfu_status_set_state(DFU_STATUS_SCANNING);
				continue;    /* doesn't consume a retry */
			}
			LOG_INF("DFU runner: SUCCESS");
			led_set_state(LED_STATE_DONE_OK);
			dfu_status_finish(DFU_STATUS_RESULT_OK);
			goto done;
		case DFU_KEY_REFUSED:
			if (!refused_again) {
				goto retry_soon;
			}
			__fallthrough;
		case DFU_KEY_REQUIRED:
		case DFU_KEY_TIMEOUT:
		case DFU_KEY_NOT_SET:
			/* Another try would end the same way. The transport has
			 * logged which of them it is. */
			LOG_ERR("DFU runner: '%s': key problem %d — not trying "
				"again", target.name, (int)r);
			if (chained_from_bl) {
				LOG_ERR("%s was delivered before, so it has no "
					"application now", chain_bl);
			}
			status_result = dfu_status_from_dfu_result((int)r);
			goto fail;
		case DFU_CONNECT_FAILED:
		case DFU_TARGET_REJECTED:
		retry_soon:
			/* The target is awake and in its bootloader; send again
			 * after the short cooldown. */
			LOG_WRN("DFU runner: attempt %u/%u result=%d — retrying",
				attempt + 1, cfg->retries, (int)r);
			status_result = dfu_status_from_dfu_result((int)r);
			attempt++;
			if (attempt < cfg->retries && cfg->retry_cooldown) {
				dfu_status_set_state(DFU_STATUS_COOLDOWN);
				if (runner_sleep(K_SECONDS(cfg->retry_cooldown))) {
					goto stopped;
				}
			}
			break;
		default:
			LOG_WRN("DFU runner: attempt %u/%u result=%d — wedge cooldown",
				attempt + 1, cfg->retries, (int)r);
			status_result = dfu_status_from_dfu_result((int)r);
			attempt++;
			if (attempt < cfg->retries && cfg->wedge_cooldown) {
				dfu_status_set_state(DFU_STATUS_COOLDOWN);
				if (runner_sleep(K_SECONDS(cfg->wedge_cooldown))) {
					goto stopped;
				}
			}
			break;
		}
	}
	LOG_ERR("DFU runner: FAILED after %u attempts", cfg->retries);

	goto fail;

stopped:
	/* Not a failure: no red LED and no sticky result, so the operator
	 * starts again from a clean slate. */
	LOG_WRN("DFU runner: stopped by request after %u attempt(s)", attempt + 1);
	led_set_state(LED_STATE_IDLE);
	dfu_status_reset();
	goto done;

fail:
	led_set_state(LED_STATE_DONE_FAIL);
	dfu_status_finish(status_result);
done:
	if (bundle_open) firmware_zip_close();
	k_mutex_lock(&s_lock, K_FOREVER);
	s_busy = false;
	k_mutex_unlock(&s_lock);
}

int dfu_runner_start(const char *zip_path, const char *pin, bool with_key,
		     bool detailed)
{
	if (with_key && (pin == NULL || pin[0] == '\0')) {
		return -EINVAL;
	}

	static bool inited;
	if (!inited) {
		k_mutex_init(&s_lock);
		inited = true;
	}

	k_mutex_lock(&s_lock, K_FOREVER);
	/* A power-off already scheduled wins over a run asked for after it:
	 * the radio is about to be put to sleep under the run, and a target
	 * left in its bootloader half-written is the one outcome a power-off
	 * exists to avoid. power_off.c checks the other direction. */
	if (s_busy || power_off_pending()) {
		k_mutex_unlock(&s_lock);
		return -EBUSY;
	}
	snprintf(s_path, sizeof(s_path), "%s", zip_path ? zip_path : "");
	snprintf(s_pin,  sizeof(s_pin),  "%s", pin ? pin : "");
	s_with_key = with_key;
	s_detailed = detailed;
	s_busy = true;

	/* The radio is the run's from here. survey_start() refuses while busy;
	 * this stops a survey that began just before. */
	survey_stop();
	/* Cleared here, where the next run is committed to, so a stop that
	 * lands while the previous thread unwinds does not leak into it. */
	atomic_clear(&s_cancel);
	k_sem_reset(&s_wake);
	k_mutex_unlock(&s_lock);

	s_tid = k_thread_create(&s_thread, s_stack, DFU_STACK_SIZE,
				run_thread, NULL, NULL, NULL,
				K_PRIO_PREEMPT(7), 0, K_NO_WAIT);
	k_thread_name_set(s_tid, "dfu_runner");
	return 0;
}

int dfu_runner_stop(void)
{
	k_mutex_lock(&s_lock, K_FOREVER);
	bool busy = s_busy;
	k_mutex_unlock(&s_lock);

	if (!busy) {
		/* DONE/FAILED are sticky; Stop while idle clears them. */
		dfu_status_reset();
		LOG_INF("DFU runner: stop requested while idle — status cleared");
		return -EALREADY;
	}

	atomic_set(&s_cancel, 1);
	LOG_WRN("DFU runner: stop requested");

	k_sem_give(&s_wake);

	size_t n = 0;
	const struct dfu_transport *const *tps = dfu_transport_list(&n);
	for (size_t i = 0; i < n; i++) {
		if (tps[i]->abort != NULL) {
			tps[i]->abort();
		}
	}
	return 0;
}

bool dfu_runner_busy(void)
{
	k_mutex_lock(&s_lock, K_FOREVER);
	bool b = s_busy;
	k_mutex_unlock(&s_lock);
	return b;
}
