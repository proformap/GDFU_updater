#pragma once

/*
 * Runs a DFU on its own thread. fsx_mgmt's TRIGGER_DFU handler runs on
 * mcumgr's workqueue and must not block, so the sequence is spawned here.
 * One run at a time.
 */

#include <stddef.h>
#include <stdbool.h>

/* Start a run on `zip_path`. Returns 0 once the job is started (async),
 * -EBUSY if a run is already active.
 *
 * `zip_path` NULL or "" selects **auto-flash**: find a target, then pick the
 * package by matching the target's name against `ble_firmware_mapping`
 * (firmware_map.h). It is resolved once and reused for every retry.
 *
 * `pin` NULL or "" selects the usual search. Otherwise it names one target
 * the operator picked from a survey (a GDFU target ID, 8 hex digits), and
 * the run reaches that target or fails, without applying `min_rssi`. The
 * string is opaque here and parsed by the transport (dfu_transport.h).
 *
 * `with_key`: the client holds the target's key and will answer every request
 * for session keys (gdfu_keys.h). The run then sends nothing unsealed. Needs a
 * `pin`, because a key belongs to one target; -EINVAL without one.
 *
 * `detailed`: a detailed log, for this run with all its tries only.
 */
int dfu_runner_start(const char *zip_path, const char *pin, bool with_key,
		     bool detailed);

/* True if a DFU sequence is currently active. */
bool dfu_runner_busy(void);

/* Stop whatever is running and clear the status back to IDLE.
 *
 * Ends a K_FOREVER scan, aborts a transfer in progress, and cuts short a
 * retry/wedge cooldown.
 *
 * Returns 0 if a run was stopped, -EALREADY if nothing was running. Both are
 * successful outcomes and leave the same state behind; -EALREADY is reported
 * only so a caller can tell the two apart. In particular calling it while idle
 * is useful: it clears the sticky DONE/FAILED from the previous run.
 *
 * Returns as soon as the stop has been *requested*. The run thread unwinds on
 * its own — it may still be closing a session for a moment — so
 * dfu_runner_busy() can briefly stay true. dfu_runner_start() will return
 * -EBUSY during that window; retry.
 */
int dfu_runner_stop(void);
