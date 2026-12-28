#pragma once

/*
 * How well this radio hears the target during a transfer.
 *
 * The scanner sees one beacon every 5 s, and a run used to look at the signal
 * once, before START. After that a link that faded and one that was blocked
 * looked the same: frames went unanswered. Every answer has a signal level
 * though, about 17 a second on a good link, and while nothing answers the
 * radio can still say how loud the channel is.
 *
 * This turns those readings into `rate` values a second. A value sums up its
 * whole window, so a low rate loses detail in time but not the weak moments.
 *
 * It says nothing about the other direction: what the target hears, only the
 * target knows.
 *
 * No Zephyr headers: web/test/link-meter.test.mjs compiles this file.
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define LINK_RATE_MAX 5u

/* The window saw only START, which a target answers after its erase: up to
 * several seconds without an answer are normal there. */
#define LINK_F_START 0x01u

struct link_sample {
	uint16_t at;         /* window number since the run began, wraps */
	int8_t   min;        /* dBm over the window's answers; */
	int8_t   avg;        /* all three 0 when there was none */
	int8_t   max;
	int8_t   noise;      /* average dBm on the channel with no answer */
	int8_t   noise_max;  /* and its peak; both 0 when not measured */
	uint8_t  answers;    /* stops at 255, as does the next one */
	uint8_t  resends;
	uint8_t  flags;      /* LINK_F_* */
};

struct link_meter {
	uint8_t  rate;       /* values a second, 0 = off */
	bool     open;
	bool     start;      /* the last frame sent was START */
	uint32_t window;
	int32_t  sum, noise_sum;
	uint16_t answers, noises, resends;
	int8_t   min, max, noise_max;
};

/* `rate` above LINK_RATE_MAX counts as LINK_RATE_MAX. */
void link_meter_init(struct link_meter *m, uint8_t rate);

/* Call often. True when a window has ended: `*out` is its value, and the next
 * window is open. `elapsed_ms` counts from the start of the run. */
bool link_meter_tick(struct link_meter *m, uint32_t elapsed_ms, struct link_sample *out);

/* End the open window early. False when it saw nothing. */
bool link_meter_flush(struct link_meter *m, struct link_sample *out);

void link_meter_sent(struct link_meter *m, bool start, bool resend);
/* A level of 0 is a failed reading and is dropped, in both. */
void link_meter_answer(struct link_meter *m, int8_t dbm);
void link_meter_noise(struct link_meter *m, int8_t dbm);

/* The same readings over a longer time, for the log: ten seconds, or a whole
 * try. Kept apart from the values above, which go to the web client. */
struct link_sum {
	uint32_t answers, noises, resends;
	int32_t  sum, noise_sum;
	int8_t   min, max;
};

void link_sum_answer(struct link_sum *s, int8_t dbm);
void link_sum_noise(struct link_sum *s, int8_t dbm);
/* "-98/-93/-87 dBm, noise -110": weakest/average/strongest answer, and the
 * average noise. Returns what snprintf() returns. */
int link_sum_text(const struct link_sum *s, char *buf, size_t len);
