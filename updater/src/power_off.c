/*
 * Power-off — see power_off.h for what "off" is on each SoC.
 *
 * **The order is the point of this file.** Each step undoes one thing that
 * would otherwise keep drawing current, or wake the board straight back up:
 *
 *   1. wait POWER_OFF_DELAY_MS, so the SMP response (or the display's last
 *      frame) gets out first;
 *   2. wait for the wake key to be released. Both wake mechanisms are
 *      *level*-triggered (nRF52 SENSE, ESP32 ext0), and the menu entry is
 *      chosen with a long press: armed while the key is still down, the
 *      board would wake the instant it went off;
 *   3. drop the Bluetooth link with "remote device powered off", so the
 *      browser sees a disconnect at once instead of a 4 s supervision
 *      timeout, and stop advertising;
 *   4. the SX1262 into cold sleep (~160 nA instead of ~0.6 mA in standby),
 *      and the radio lock kept, so nothing re-initialises it;
 *   5. the LEDs off, the blink thread suspended first;
 *   6. the display: blanked, or on e-paper a final "off" page, which stays;
 *   7. the switchable rails off (Vext on the Heltec V3), and the battery
 *      divider's gate;
 *   8. the wake key armed, the pins that matter held (ESP32 only), and
 *      sys_poweroff().
 *
 * It runs on its own thread, not on the caller's: the SMP handler must
 * return to send its response, and the UI thread is itself step 6.
 *
 * **ESP32-S3 pad holds, and why they are released at boot.** In deep sleep
 * the digital GPIO matrix is unpowered and a pad otherwise floats. Floating
 * is wrong for three of them on the Heltec V3: the SX1262's NSS (a falling
 * edge wakes the radio out of sleep), Vext's switch (low turns the OLED rail
 * back on), and the LED. gpio_hold_en() latches each at its current level;
 * gpio_deep_sleep_hold_en() keeps the digital ones latched through sleep.
 * But an RTC pad's hold (GPIO0..21, which includes NSS and RESET on the V3)
 * **survives the wake**, and a held NSS would make the radio probe at boot
 * fail and switch GDFU off for that boot without a word. So the same list is
 * released in a PRE_KERNEL hook, before any driver touches those pins.
 * Nothing similar is needed on the nRF52840: System OFF keeps output levels
 * by itself, and a wake is a reset that reconfigures every pin.
 */

#include "power_off.h"
#include "battery.h"

#include <zephyr/kernel.h>
#include <zephyr/device.h>
#include <zephyr/devicetree.h>
#include <zephyr/init.h>
#include <zephyr/drivers/gpio.h>
#include <zephyr/drivers/spi.h>
#include <zephyr/bluetooth/bluetooth.h>
#include <zephyr/bluetooth/conn.h>
#include <zephyr/bluetooth/hci_types.h>
#include <zephyr/logging/log.h>
#include <zephyr/sys/poweroff.h>
#include <errno.h>

#include "app.h"
#include "dfu_runner.h"
#include "gdfu.h"

#if defined(CONFIG_SOC_FAMILY_ESPRESSIF_ESP32)
#include <driver/gpio.h>
#include <driver/rtc_io.h>
#include <esp_sleep.h>
#endif

LOG_MODULE_REGISTER(power_off, LOG_LEVEL_INF);

/* How long the wake key may stay down before the board goes off anyway,
 * with only RESET to wake it: a key that never comes up (stuck, or a
 * hand that forgot it) must not keep the board on. */
#define RELEASE_WAIT_MS 10000

/* Stack: this thread logs, and a LOG_* on this firmware can end up in
 * LittleFS through the file backend; sized as gdfu.c's listener is. */
#define POWER_OFF_STACK_SIZE 3072

/* ---- Devicetree -------------------------------------------------------- */

#define WAKE_NODE DT_ALIAS(sw0)
#define HAS_WAKE  DT_NODE_EXISTS(WAKE_NODE)

#if HAS_WAKE
static const struct gpio_dt_spec s_wake = GPIO_DT_SPEC_GET(WAKE_NODE, gpios);
#endif

/*
 * Rails a GPIO switches, turned off at step 7: every enabled
 * `power-domain-gpio` (the Heltec V3's Vext, which feeds the OLED), every
 * `regulator-fixed` with an enable pin (the T096's Vext), and the battery
 * divider's gate where the board has one.
 *
 * Except a regulator marked `regulator-always-on`. That marking says the
 * board does not run without it — the ThinkNode M1's periph-power feeds the
 * QSPI flash and the radio as well as the e-paper — and cutting it while
 * the radio's NSS stays driven high (an nRF52840 output keeps its level in
 * System OFF) would feed the dead rail through the radio's input clamp.
 *
 * The trailing { 0 } keeps the array non-empty on a board with none, and is
 * skipped like any entry without a port.
 */
#define RAIL_PD(node)  GPIO_DT_SPEC_GET(node, enable_gpios),
#define RAIL_REG(node)                                                      \
	COND_CODE_1(DT_NODE_HAS_PROP(node, enable_gpios),                   \
		    (COND_CODE_1(DT_PROP_OR(node, regulator_always_on, 0),  \
				 (), (GPIO_DT_SPEC_GET(node, enable_gpios),))), \
		    ())

#define BATT_NODE DT_ALIAS(battery_voltage)

static const struct gpio_dt_spec s_rails[] = {
	DT_FOREACH_STATUS_OKAY(power_domain_gpio, RAIL_PD)
	DT_FOREACH_STATUS_OKAY(regulator_fixed, RAIL_REG)
#if DT_NODE_HAS_PROP(BATT_NODE, power_gpios)
	GPIO_DT_SPEC_GET(BATT_NODE, power_gpios),
#endif
	{ 0 },
};

#if defined(CONFIG_SOC_FAMILY_ESPRESSIF_ESP32)
/*
 * Pads held through deep sleep, and released at the next boot: the rails
 * above, the radio's NSS and RESET, and the LEDs. Each is held at whatever
 * level the steps before left it — rails off, NSS high (the SPI driver
 * leaves CS inactive), RESET released, LEDs off.
 */
#define RADIO_NODE DT_COMPAT_GET_ANY_STATUS_OKAY(semtech_sx1262)
#define LED_SPEC(alias)                                                     \
	COND_CODE_1(DT_NODE_EXISTS(DT_ALIAS(alias)),                        \
		    (GPIO_DT_SPEC_GET(DT_ALIAS(alias), gpios),), ())

static const struct gpio_dt_spec s_held[] = {
	DT_FOREACH_STATUS_OKAY(power_domain_gpio, RAIL_PD)
	DT_FOREACH_STATUS_OKAY(regulator_fixed, RAIL_REG)
#if DT_NODE_HAS_PROP(BATT_NODE, power_gpios)
	GPIO_DT_SPEC_GET(BATT_NODE, power_gpios),
#endif
	/* A gate battery.c owns instead of the divider driver (the Heltec V3,
	 * whose polarity depends on the revision). Not in s_rails: its "off"
	 * level is only known at run time, so battery_gate_off() sets it and
	 * this only holds whatever that left. */
#if DT_NODE_HAS_PROP(DT_PATH(zephyr_user), battery_gate_gpios)
	GPIO_DT_SPEC_GET(DT_PATH(zephyr_user), battery_gate_gpios),
#endif
#if DT_NODE_EXISTS(RADIO_NODE)
	SPI_CS_GPIOS_DT_SPEC_GET(RADIO_NODE),
	GPIO_DT_SPEC_GET(RADIO_NODE, reset_gpios),
#endif
	LED_SPEC(status_led)
	LED_SPEC(red_led)
	LED_SPEC(green_led)
	LED_SPEC(blue_led)
	{ 0 },
};

/* A pin as the ESP-IDF HAL numbers it. gpio_esp32.c's own arithmetic: the
 * `gpio1` port starts at GPIO32. */
static gpio_num_t esp_io(const struct gpio_dt_spec *g)
{
	const struct device *gpio1 = DEVICE_DT_GET_OR_NULL(DT_NODELABEL(gpio1));

	return (gpio_num_t)(g->pin + (gpio1 != NULL && g->port == gpio1 ? 32 : 0));
}

/* Before any driver configures these pins. See the file comment. */
static int release_holds(void)
{
	for (size_t i = 0; i < ARRAY_SIZE(s_held); i++) {
		if (s_held[i].port != NULL) {
			(void)gpio_hold_dis(esp_io(&s_held[i]));
		}
	}
	gpio_deep_sleep_hold_dis();
	return 0;
}
SYS_INIT(release_holds, PRE_KERNEL_2, 0);
#endif /* CONFIG_SOC_FAMILY_ESPRESSIF_ESP32 */

/* ---- State ------------------------------------------------------------- */

static K_SEM_DEFINE(s_go, 0, 1);
static atomic_t s_pending;
/* k_uptime_get_32() of the last accepted chunk, with bit 0 forced set so
 * that 0 can mean "never". 32-bit wrap is ~49 days; the subtraction below is
 * modular, so only a transfer exactly 2^32 ms ago could be misread. */
static atomic_t s_transfer_at;

void power_off_note_transfer(void)
{
	atomic_set(&s_transfer_at, (atomic_val_t)(k_uptime_get_32() | 1u));
}

bool power_off_transfer_busy(void)
{
	uint32_t at = (uint32_t)atomic_get(&s_transfer_at);

	return at != 0 && (uint32_t)(k_uptime_get_32() - at) < POWER_OFF_TRANSFER_QUIET_MS;
}

bool power_off_pending(void)
{
	return atomic_get(&s_pending) != 0;
}

const char *power_off_wake_label(void)
{
#if HAS_WAKE
#if defined(CONFIG_SOC_FAMILY_ESPRESSIF_ESP32)
	/* ext0 works on RTC pads only. A board whose key is on a digital-only
	 * pad has no key wake, and saying it had one would strand the user. */
	if (!rtc_gpio_is_valid_gpio(esp_io(&s_wake))) {
		return NULL;
	}
#endif
	return DT_PROP_OR(WAKE_NODE, label, "the button");
#else
	return NULL;
#endif
}

int power_off_request(void)
{
	if (!IS_ENABLED(CONFIG_POWEROFF)) {
		return -ENOTSUP;
	}
	if (dfu_runner_busy() || power_off_transfer_busy()) {
		return -EBUSY;
	}
	if (atomic_set(&s_pending, 1) != 0) {
		return 0;   /* already on its way */
	}
	LOG_INF("power-off requested; going off in %d ms", POWER_OFF_DELAY_MS);
	k_sem_give(&s_go);
	return 0;
}

/* ---- Steps ------------------------------------------------------------- */

/* Step 2. True once the key is up (or there is none); false if it stayed
 * down past RELEASE_WAIT_MS, in which case it must not be armed. */
static bool wait_for_release(void)
{
#if HAS_WAKE
	if (!gpio_is_ready_dt(&s_wake)) {
		return false;
	}
	int64_t until = k_uptime_get() + RELEASE_WAIT_MS;
	bool said = false;

	while (gpio_pin_get_dt(&s_wake) > 0) {
		if (!said) {
			LOG_INF("waiting for the wake key to be released");
			said = true;
		}
		if (k_uptime_get() > until) {
			LOG_WRN("wake key still held after %d ms — powering off "
				"with RESET as the only wake", RELEASE_WAIT_MS);
			return false;
		}
		k_sleep(K_MSEC(20));
	}
	k_sleep(K_MSEC(50));   /* past the contact bounce */
	return true;
#else
	return false;
#endif
}

/* Step 3. */
static void drop_link(struct bt_conn *conn, void *user_data)
{
	ARG_UNUSED(user_data);
	(void)bt_conn_disconnect(conn, BT_HCI_ERR_REMOTE_POWER_OFF);
}

/* Step 7. Configured as an output, not merely set: a battery gate is only
 * an output while the divider driver is sampling on some boards. */
static void rails_off(void)
{
	for (size_t i = 0; i < ARRAY_SIZE(s_rails); i++) {
		if (s_rails[i].port != NULL && gpio_is_ready_dt(&s_rails[i])) {
			(void)gpio_pin_configure_dt(&s_rails[i], GPIO_OUTPUT_INACTIVE);
		}
	}
	battery_gate_off();
}

/* Step 8: arm the key. False if this board cannot be woken by one. */
static bool arm_wake_key(bool released)
{
#if HAS_WAKE
	if (!released) {
		return false;
	}
#if defined(CONFIG_SOC_FAMILY_ESPRESSIF_ESP32)
	gpio_num_t io = esp_io(&s_wake);

	if (!rtc_gpio_is_valid_gpio(io)) {
		LOG_WRN("wake key GPIO%d is not an RTC pad — RESET only", io);
		return false;
	}
	bool active_low = (s_wake.dt_flags & GPIO_ACTIVE_LOW) != 0;

	/* The RTC domain stays powered (z_sys_poweroff() sees to it), so its
	 * pull holds the idle level through sleep whether or not the board
	 * fits a resistor of its own. */
	if (active_low) {
		(void)rtc_gpio_pullup_en(io);
		(void)rtc_gpio_pulldown_dis(io);
	} else {
		(void)rtc_gpio_pulldown_en(io);
		(void)rtc_gpio_pullup_dis(io);
	}
	esp_err_t err = esp_sleep_enable_ext0_wakeup(io, active_low ? 0 : 1);

	if (err != ESP_OK) {
		LOG_WRN("ext0 wake on GPIO%d refused (%d) — RESET only", io, err);
		return false;
	}
	return true;
#else
	/* gpio_nrfx implements a level interrupt with the pin's SENSE field,
	 * which is what wakes System OFF (samples/boards/nordic/system_off). */
	if (gpio_pin_configure_dt(&s_wake, GPIO_INPUT) != 0 ||
	    gpio_pin_interrupt_configure_dt(&s_wake, GPIO_INT_LEVEL_ACTIVE) != 0) {
		LOG_WRN("could not arm the wake key — RESET only");
		return false;
	}
	return true;
#endif
#else
	ARG_UNUSED(released);
	return false;
#endif
}

/* Step 8: the holds, last, once every pin is at its final level. */
static void hold_pins(void)
{
#if defined(CONFIG_SOC_FAMILY_ESPRESSIF_ESP32)
	for (size_t i = 0; i < ARRAY_SIZE(s_held); i++) {
		if (s_held[i].port != NULL) {
			(void)gpio_hold_en(esp_io(&s_held[i]));
		}
	}
	gpio_deep_sleep_hold_en();
#endif
}

/* ---- The thread -------------------------------------------------------- */

static void power_off_thread(void *a, void *b, void *c)
{
	ARG_UNUSED(a);
	ARG_UNUSED(b);
	ARG_UNUSED(c);

	for (;;) {
		k_sem_take(&s_go, K_FOREVER);
		k_sleep(K_MSEC(POWER_OFF_DELAY_MS));

		/* power_off_request() refuses during a run or a transfer, and
		 * both refuse to start while a power-off is pending, but one
		 * committed in the instant between the two checks is still
		 * possible. It wins: cancelled here, before anything has been
		 * switched off. */
		if (dfu_runner_busy() || power_off_transfer_busy()) {
			LOG_WRN("a %s started as the power-off was requested — "
				"power-off cancelled",
				dfu_runner_busy() ? "DFU" : "transfer");
			atomic_clear(&s_pending);
			continue;
		}
		break;
	}

	bool released = wait_for_release();

	(void)bt_le_adv_stop();
	bt_conn_foreach(BT_CONN_TYPE_LE, drop_link, NULL);
	k_sleep(K_MSEC(200));   /* the LL_TERMINATE_IND goes out */

#if defined(CONFIG_APP_GDFU)
	gdfu_radio_off();
#endif
	led_off();
#if defined(CONFIG_APP_UI)
	ui_power_off();
#endif
	rails_off();

	bool key = arm_wake_key(released);
	const char *label = power_off_wake_label();

	if (key && label != NULL) {
		LOG_INF("powering off; wake with %s or RESET", label);
	} else {
		LOG_INF("powering off; wake with RESET");
	}
	/* The log thread drains every CONFIG_LOG_PROCESS_THREAD_SLEEP_MS
	 * (100 ms): give it a few rounds, so the line above reaches the UART
	 * and the log file. */
	k_sleep(K_MSEC(300));

	hold_pins();
#if defined(CONFIG_POWEROFF)
	sys_poweroff();
#endif
}

K_THREAD_DEFINE(power_off_tid, POWER_OFF_STACK_SIZE, power_off_thread,
		NULL, NULL, NULL, K_PRIO_PREEMPT(6), 0, 0);
