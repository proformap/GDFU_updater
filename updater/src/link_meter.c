#include "link_meter.h"

#include <stdio.h>
#include <string.h>

void link_meter_init(struct link_meter *m, uint8_t rate)
{
	memset(m, 0, sizeof(*m));
	m->rate = rate > LINK_RATE_MAX ? LINK_RATE_MAX : rate;
}

static void open_window(struct link_meter *m, uint32_t window)
{
	m->open = true;
	m->window = window;
	m->sum = m->noise_sum = 0;
	m->answers = m->noises = m->resends = 0;
	m->min = m->max = m->noise_max = 0;
}

/* To the nearest whole dBm. Every level is negative. */
static int8_t mean(int32_t sum, uint16_t n)
{
	return n ? (int8_t)((sum - n / 2) / n) : 0;
}

static uint8_t cap(uint16_t n)
{
	return n > UINT8_MAX ? UINT8_MAX : (uint8_t)n;
}

static void close_window(struct link_meter *m, struct link_sample *out)
{
	out->at        = (uint16_t)m->window;
	out->min       = m->min;
	out->avg       = mean(m->sum, m->answers);
	out->max       = m->max;
	out->noise     = mean(m->noise_sum, m->noises);
	out->noise_max = m->noise_max;
	out->answers   = cap(m->answers);
	out->resends   = cap(m->resends);
	out->flags     = m->start ? LINK_F_START : 0u;
	m->open = false;
}

bool link_meter_tick(struct link_meter *m, uint32_t elapsed_ms, struct link_sample *out)
{
	if (m->rate == 0) {
		return false;
	}
	uint32_t window = (uint32_t)((uint64_t)elapsed_ms * m->rate / 1000u);

	if (m->open && window == m->window) {
		return false;
	}
	bool ended = m->open;

	if (ended) {
		close_window(m, out);
	}
	open_window(m, window);
	return ended;
}

bool link_meter_flush(struct link_meter *m, struct link_sample *out)
{
	bool saw = m->open && (m->answers || m->noises || m->resends);

	if (saw) {
		close_window(m, out);
	}
	m->open = false;
	return saw;
}

void link_meter_sent(struct link_meter *m, bool start, bool resend)
{
	m->start = start;
	if (resend && m->resends < UINT16_MAX) {
		m->resends++;
	}
}

void link_meter_answer(struct link_meter *m, int8_t dbm)
{
	if (dbm >= 0 || m->answers == UINT16_MAX) {
		return;
	}
	if (m->answers == 0 || dbm < m->min) {
		m->min = dbm;
	}
	if (m->answers == 0 || dbm > m->max) {
		m->max = dbm;
	}
	m->sum += dbm;
	m->answers++;
}

void link_meter_noise(struct link_meter *m, int8_t dbm)
{
	if (dbm >= 0 || m->noises == UINT16_MAX) {
		return;
	}
	if (m->noises == 0 || dbm > m->noise_max) {
		m->noise_max = dbm;
	}
	m->noise_sum += dbm;
	m->noises++;
}

void link_sum_answer(struct link_sum *s, int8_t dbm)
{
	if (dbm >= 0) {
		return;
	}
	if (s->answers == 0 || dbm < s->min) {
		s->min = dbm;
	}
	if (s->answers == 0 || dbm > s->max) {
		s->max = dbm;
	}
	s->sum += dbm;
	s->answers++;
}

void link_sum_noise(struct link_sum *s, int8_t dbm)
{
	if (dbm < 0) {
		s->noise_sum += dbm;
		s->noises++;
	}
}

static int rounded(int32_t sum, uint32_t n)
{
	return (int)((sum - (int32_t)(n / 2u)) / (int32_t)n);
}

int link_sum_text(const struct link_sum *s, char *buf, size_t len)
{
	char noise[16] = "";

	if (s->noises) {
		snprintf(noise, sizeof(noise), ", noise %d", rounded(s->noise_sum, s->noises));
	}
	if (s->answers == 0) {
		return snprintf(buf, len, "no answer%s", noise);
	}
	return snprintf(buf, len, "%d/%d/%d dBm%s", s->min,
			rounded(s->sum, s->answers), s->max, noise);
}
