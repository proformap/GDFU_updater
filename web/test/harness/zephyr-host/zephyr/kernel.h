/* Just enough Zephyr to run the DFU runner and the GDFU transport on the host,
 * on one thread and a simulated clock (gdfu-run.c). */
#pragma once
#include <errno.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#define BUILD_ASSERT(...) _Static_assert(__VA_ARGS__, "")
#define ARRAY_SIZE(a) (sizeof(a) / sizeof((a)[0]))
#define ARG_UNUSED(x) (void)(x)
#define MIN(a, b) ((a) < (b) ? (a) : (b))
#define MAX(a, b) ((a) > (b) ? (a) : (b))
#define __fallthrough __attribute__((fallthrough))

typedef long atomic_t;
#define ATOMIC_INIT(x) (x)
#define atomic_get(p) (*(p))
#define atomic_set(p, v) (*(p) = (v))
#define atomic_clear(p) (*(p) = 0)

typedef int64_t k_timeout_t;
struct k_mutex { int unused; };
struct k_sem { int count; };
struct k_thread { int unused; };
typedef void *k_tid_t;
#define K_FOREVER (-1)
#define K_NO_WAIT 0
#define K_SECONDS(s) ((int64_t)(s) * 1000)
#define K_PRIO_PREEMPT(x) (x)
#define K_MUTEX_DEFINE(n) struct k_mutex n
#define K_SEM_DEFINE(n, a, b) struct k_sem n
#define K_THREAD_STACK_DEFINE(n, s) char n[1]

int64_t sim_uptime(void);
void sim_sleep(int64_t ms);
#define k_uptime_get() sim_uptime()
#define k_msleep(ms) sim_sleep(ms)
#define k_sleep(t) sim_sleep(t)
#define k_mutex_init(m) (void)(m)
#define k_mutex_lock(m, t) (void)(m)
#define k_mutex_unlock(m) (void)(m)
#define k_sem_reset(s) ((s)->count = 0)
#define k_sem_give(s) ((s)->count = 1)
static inline int k_sem_take(struct k_sem *s, int64_t ms)
{
	for (; !s->count && ms > 0; ms -= 100) sim_sleep(100);
	if (!s->count) return -EAGAIN;
	s->count = 0;
	return 0;
}
/* The thread runs to its end inside the call. */
#define k_thread_create(t, s, z, fn, ...) ((fn)(NULL, NULL, NULL), (void *)(t))
#define k_thread_name_set(t, n) (void)(t)
