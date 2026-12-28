/*
 * Notice when the firmware hangs, keep where, and restart.
 *
 * crash_record.c covers faults: the kernel notices those itself. A loop that
 * never ends, or interrupts that stay locked, is no fault. Nothing is logged,
 * nothing restarts, and the board sits there until someone presses reset.
 */
#ifndef FREEZE_WATCH_H_
#define FREEZE_WATCH_H_

#ifdef CONFIG_APP_FREEZE_WATCH
/* Log where the previous run hung, if it did, then start watching this one. */
void freeze_watch_start(void);
#else
static inline void freeze_watch_start(void) {}
#endif

#endif /* FREEZE_WATCH_H_ */
