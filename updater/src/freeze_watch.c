/*
 * See freeze_watch.h. Two watchers, because there are two ways to hang:
 *
 *  - A thread that never waits. The lowest-priority thread then never runs
 *    again. A timer interrupt sees that, notes what it interrupted, and
 *    restarts.
 *  - Interrupts locked, or stuck in one. The timer interrupt does not run
 *    either, so nothing feeds the hardware watchdog, and that restarts the
 *    chip. No record then, but main.c logs WATCHDOG as the reset cause.
 */
#include "freeze_watch.h"
#include "kept_ram.h"

#include <zephyr/kernel.h>
#include <zephyr/device.h>
#include <zephyr/drivers/watchdog.h>
#include <zephyr/logging/log.h>
#include <zephyr/sys/reboot.h>
#include <kernel_internal.h>
#include <xtensa_asm2_context.h>
#include <string.h>

LOG_MODULE_REGISTER(freeze, LOG_LEVEL_INF);

#define LOOK_EVERY_MS   500
/* Erasing a whole image slot keeps the low priorities waiting for a while.
 * This has to be longer than anything like that. */
#define FROZEN_AFTER_MS 30000
#define HW_TIMEOUT_MS   5000

#define FREEZE_MAGIC 0x465A5231u   /* "FZR1" */
#define DEPTH 12

static KEPT_RAM struct {
	uint32_t magic;
	uint32_t uptime_ms;
	uint32_t n;
	uint32_t pc[DEPTH];   /* the interrupted code, then its callers */
	char     thread[24];
} s_rec;

static const struct device *const s_wdt = DEVICE_DT_GET(DT_ALIAS(watchdog0));
static int s_wdt_channel = -1;
static volatile uint32_t s_alive;

static bool on_isr_stack(uintptr_t sp)
{
	uintptr_t lo = (uintptr_t)K_KERNEL_STACK_BUFFER(z_interrupt_stacks[0]);

	return sp >= lo && sp <= lo + K_KERNEL_STACK_SIZEOF(z_interrupt_stacks[0]);
}

static bool in_ram(uintptr_t sp)
{
	return sp >= 0x3FC88000u && sp < 0x3FD00000u && (sp & 15u) == 0;
}

/* Enough nested calls to push every older register window out to its stack.
 * The CPU has room for eight of these. */
static __noinline int spill(volatile int depth)
{
	return depth > 0 ? spill(depth - 1) + depth : 0;
}

/* Follow the register windows from this interrupt back into the thread it
 * interrupted. Below the interrupted stack pointer lies what the interrupt
 * entry saved, the program counter among it. */
static void walk(void)
{
	uintptr_t sp;
	bool isr = true;

	(void)spill(10);
	__asm__ volatile("mov %0, a1" : "=r"(sp));

	for (int i = 0; i < 40 && s_rec.n < DEPTH && in_ram(sp); i++) {
		const uint32_t *save = (const uint32_t *)(sp - 16);
		uint32_t ret = save[0];
		uintptr_t up = save[1];

		if (isr && !on_isr_stack(up)) {
			if (!in_ram(up)) {
				return;
			}
			isr = false;
			s_rec.pc[s_rec.n++] =
				((const _xtensa_irq_bsa_t *)
				 (up - sizeof(_xtensa_irq_bsa_t)))->pc;
		}
		if (!isr) {
			if (ret == 0) {
				return;
			}
			/* The top two bits hold the window size, not the address. */
			s_rec.pc[s_rec.n++] = (ret & 0x3FFFFFFFu) | 0x40000000u;
		}
		if (up <= sp && !isr && !on_isr_stack(sp)) {
			return;
		}
		sp = up;
	}
}

static void look(struct k_timer *t)
{
	ARG_UNUSED(t);

	if (k_uptime_get_32() - s_alive < FROZEN_AFTER_MS) {
		if (s_wdt_channel >= 0) {
			(void)wdt_feed(s_wdt, s_wdt_channel);
		}
		return;
	}
	const char *name = k_thread_name_get(k_current_get());

	memset(&s_rec, 0, sizeof(s_rec));
	s_rec.uptime_ms = k_uptime_get_32();
	if (name) {
		strncpy(s_rec.thread, name, sizeof(s_rec.thread) - 1);
	}
	walk();
	s_rec.magic = FREEZE_MAGIC;
	sys_reboot(SYS_REBOOT_COLD);
}

static K_TIMER_DEFINE(s_look, look, NULL);

static void alive_thread(void *a, void *b, void *c)
{
	ARG_UNUSED(a); ARG_UNUSED(b); ARG_UNUSED(c);
	for (;;) {
		s_alive = k_uptime_get_32();
		k_msleep(LOOK_EVERY_MS);
	}
}

K_THREAD_DEFINE(s_alive_tid, 768, alive_thread, NULL, NULL, NULL,
		K_LOWEST_APPLICATION_THREAD_PRIO, 0, 0);

#ifdef CONFIG_APP_FREEZE_TEST
/* Hang on purpose, twice: first in a loop, and in the run after that with
 * interrupts locked. The run after those two is a normal one. */
#define TEST_LOCKED 0x54535431u
#define TEST_DONE   0x54535432u
static KEPT_RAM uint32_t s_test;

static void hang_thread(void *a, void *b, void *c)
{
	const bool locked = s_test == TEST_LOCKED;

	ARG_UNUSED(a); ARG_UNUSED(b); ARG_UNUSED(c);
	k_msleep(10000);
	LOG_WRN("test build: hanging on purpose now, %s",
		locked ? "interrupts locked" : "in a loop");
	k_msleep(1000);
	if (locked) {
		s_test = TEST_DONE;
		(void)irq_lock();
	}
	for (;;) {
		k_busy_wait(50);
	}
}
K_THREAD_DEFINE(s_hang_tid, 2048, hang_thread, NULL, NULL, NULL,
		K_PRIO_PREEMPT(7), 0, SYS_FOREVER_MS);

static void test_start(bool froze)
{
	if (froze) {
		s_test = TEST_LOCKED;
	} else if (s_test == TEST_DONE) {
		s_test = 0;
		LOG_WRN("test build: both hangs done");
		return;
	} else {
		s_test = 0;
	}
	k_thread_name_set(s_hang_tid, "hang_test");
	k_thread_start(s_hang_tid);
}
#endif

void freeze_watch_start(void)
{
	const bool froze = s_rec.magic == FREEZE_MAGIC;

	s_rec.magic = 0;
	if (froze) {
		LOG_ERR("PREVIOUS RUN HUNG in thread %s, noticed after %u.%03u s",
			s_rec.thread[0] ? s_rec.thread : "?",
			s_rec.uptime_ms / 1000u, s_rec.uptime_ms % 1000u);
		/* addr2line these against the zephyr.elf that was running. */
		for (uint32_t i = 0; i < MIN(s_rec.n, DEPTH); i++) {
			LOG_ERR("  %s0x%08x", i ? "called from " : "at ", s_rec.pc[i]);
		}
	}

	s_alive = k_uptime_get_32();
	const struct wdt_timeout_cfg cfg = {
		.window.max = HW_TIMEOUT_MS,
		.flags = WDT_FLAG_RESET_SOC,
	};

	if (device_is_ready(s_wdt)) {
		int ch = wdt_install_timeout(s_wdt, &cfg);

		if (ch >= 0 && wdt_setup(s_wdt, 0) == 0) {
			s_wdt_channel = ch;
		}
	}
	k_timer_start(&s_look, K_MSEC(LOOK_EVERY_MS), K_MSEC(LOOK_EVERY_MS));
	LOG_INF("watching for hangs: %u s, hardware watchdog %s",
		FROZEN_AFTER_MS / 1000, s_wdt_channel >= 0 ? "on" : "NOT on");

#ifdef CONFIG_APP_FREEZE_TEST
	test_start(froze);
#endif
}
