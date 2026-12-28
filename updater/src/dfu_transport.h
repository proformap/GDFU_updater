/*
 * The seam between the DFU runner and a radio that can deliver firmware.
 *
 * This updater has one transport, GDFU (Nordic Legacy DFU over sub-GHz
 * GFSK). The seam is kept because it is the place a second radio driver or
 * protocol plugs in: the runner knows nothing about frames, pins or radios.
 */
#pragma once

#include <stddef.h>
#include <stdint.h>
#include <stdbool.h>

#include "firmware_zip.h"
#include "config.h"

#ifdef __cplusplus
extern "C" {
#endif

/* The outcome of one transport run(). The runner maps each onto a
 * dfu_status result (dfu_status_from_dfu_result()). Numbering is internal. */
enum dfu_result {
	DFU_OK,                    /* the target validated and activated the image */
	DFU_BUTTONLESS_TRIGGERED,  /* unused by GDFU; kept so numbering matches the parent project */
	DFU_CONNECT_FAILED,        /* no session could be opened */
	DFU_SERVICE_MISSING,       /* unused by GDFU */
	DFU_CHAR_MISSING,          /* unused by GDFU */
	DFU_DISCONNECTED_EARLY,    /* the target stopped answering mid-transfer */
	DFU_TIMEOUT,               /* waited too long for a response */
	DFU_REMOTE_ERROR,          /* the target refused a request */
	DFU_FS_ERROR,              /* could not read the local package */
	DFU_TARGET_REJECTED,       /* the target refused the image itself (CRC) */
	DFU_KEY_REQUIRED,          /* the target only takes updates sealed with its key */
	DFU_KEY_REFUSED,           /* it refused an update that was sealed */
	DFU_KEY_TIMEOUT,           /* nobody supplied keys for this try */
	DFU_KEY_NOT_SET,           /* a key was to be used, but the target asks for none */
};

#define DFU_TARGET_NAME_MAX 64
#define DFU_TARGET_PIN_MAX  40

struct dfu_transport;

struct dfu_target {
	const struct dfu_transport *tp;
	/* What firmware_map matches on: "GDFU <board> <TARGETID>". */
	char name[DFU_TARGET_NAME_MAX];
	/* How to ask for this exact target again, in the transport's own pin
	 * format. The runner uses it to come back to a target it has just left
	 * in DFU mode (a bootloader package) without knowing what a pin is. */
	char pin[DFU_TARGET_PIN_MAX];
	struct {
		uint32_t target_id;
		uint8_t  board_id;
		int8_t   rssi;
		bool     needs_key;
	} gdfu;
};

/* A legacy nrfutil package (.zip), open and streamable. */
struct dfu_payload {
	/* Absolute path on the filesystem, for logging. */
	const char *path;
	/* The client holds this target's key and supplies session keys for
	 * every try. The payload must then never go out unsealed. */
	bool with_key;
	/* Log every loss and every signal value of this run. Otherwise only
	 * long silences, a line now and then, and a summary of every try. */
	bool detailed;
	struct firmware_bundle zip;
};

struct dfu_transport {
	const char *name;

	/* NULL means "always". Lets a transport bow out at runtime, e.g. a
	 * radio that did not answer at boot. */
	bool (*available)(const struct app_config *cfg);

	/* Look for a target. 0 on success, -ETIMEDOUT if the window expired
	 * with no match (0 ms = forever), -ECANCELED if abort() ended it,
	 * -EINVAL if `pin` is not in this transport's format, another negative
	 * errno if the radio failed.
	 *
	 * `pin` NULL or "" means the usual search, filtered by min_rssi and
	 * the mapping. Otherwise it names one target the operator picked, and
	 * the filters do not apply. The runner never parses it. */
	int (*find)(struct dfu_target *out, const struct app_config *cfg,
		    uint32_t timeout_ms, const char *pin);

	/* Flash `payload` into the target find() reported. Blocks for the
	 * whole transfer; the runner has its own thread for this. */
	enum dfu_result (*run)(const struct dfu_target *t,
			       const struct dfu_payload *payload,
			       const struct app_config *cfg);

	/* Optional. Make a blocked find() or run() give up soon. Called from
	 * another thread, possibly when nothing is running; must not block. */
	void (*abort)(void);

	/* Optional second opinion on a run() that returned DFU_OK, called after
	 * release(). NULL means run()'s answer stands. */
	enum dfu_result (*verify)(const struct dfu_target *t,
				  const struct dfu_payload *payload,
				  const struct app_config *cfg);

	/* Tear down whatever find() and run() left open. Always called. */
	void (*release)(struct dfu_target *t);

	/* Optional. Start/stop listening in the background for the whole of a
	 * search, so find() only reads what was already heard. */
	int  (*arm)(const struct app_config *cfg);
	void (*disarm)(void);
};

#ifdef CONFIG_APP_GDFU
extern const struct dfu_transport dfu_transport_gdfu;
#endif

const struct dfu_transport *const *dfu_transport_list(size_t *count);

#ifdef __cplusplus
}
#endif
