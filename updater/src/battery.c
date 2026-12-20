/*
 * Battery monitoring. See battery.h for the devicetree contract and for why
 * the percentage is approximate on every board here.
 */

#include "battery.h"

#include <zephyr/kernel.h>
#include <zephyr/devicetree.h>
#include <zephyr/logging/log.h>

#include <errno.h>
#include <string.h>

LOG_MODULE_REGISTER(battery, LOG_LEVEL_INF);

/* ------------------------------------------------------------------ *
 * Which shape of hardware this board declared
 * ------------------------------------------------------------------ */

#define BATT_DIVIDER_NODE DT_ALIAS(battery_voltage)

#if DT_HAS_COMPAT_STATUS_OKAY(nordic_npm1300_charger)
#define HAVE_PMIC 1
#elif DT_NODE_EXISTS(BATT_DIVIDER_NODE)
#define HAVE_DIVIDER 1
#endif

#if defined(HAVE_PMIC) || defined(HAVE_DIVIDER)
#define HAVE_BATTERY 1
#include <zephyr/drivers/sensor.h>
#endif

#ifdef HAVE_PMIC
#include <zephyr/drivers/sensor/npm13xx_charger.h>
static const struct device *const s_batt = DEVICE_DT_GET_ONE(nordic_npm1300_charger);
#endif

#ifdef HAVE_DIVIDER
static const struct device *const s_batt = DEVICE_DT_GET(BATT_DIVIDER_NODE);
#endif

/* Optional charge-status input, for a board whose charger IC exposes one but
 * which reads its voltage through a plain divider. */
#define BATT_USER_NODE DT_PATH(zephyr_user)
#if defined(HAVE_BATTERY) && DT_NODE_HAS_PROP(BATT_USER_NODE, charging_gpios)
#define HAVE_CHARGING_GPIO 1
#include <zephyr/drivers/gpio.h>
/* Asserted (logical 1) means charging — the board's phandle flags say which
 * physical level that is. On the XIAO nRF52840 the BQ25100's ~CHG pin pulls
 * low while charging, so that board declares GPIO_ACTIVE_LOW and nothing here
 * has to know it. */
static const struct gpio_dt_spec s_charging =
	GPIO_DT_SPEC_GET(BATT_USER_NODE, charging_gpios);
#endif

/*
 * Optional divider gate driven from here instead of by the voltage-divider
 * driver, for a board whose gate polarity is not a fixed fact of the board.
 *
 * The driver's own `power-gpios` is the right tool when the polarity is
 * known, and stays the way every other board does it. But the driver reads
 * the level from devicetree, and without CONFIG_PM_DEVICE it asserts the gate
 * once at init and never lets go — so a board that shipped in two revisions
 * with the gate *inverted* between them (the Heltec WiFi LoRa 32 V3: active
 * low on early boards, active high on later ones, V3.2 on by MeshCore's
 * account) can only be right on one of them
 * that way. On the other, "asserted" switches the divider off for good and
 * the pin reads the ~0 mV of a divider with nothing above it: a connected,
 * charged LiPo reported as 0 %, with no error anywhere.
 *
 * So such a board leaves `power-gpios` out of the divider node and declares
 * the gate here instead:
 *
 *     / { zephyr,user {
 *             battery-gate-gpios = <&gpio1 5 GPIO_ACTIVE_LOW>;
 *             battery-gate-auto-polarity;
 *     }; };
 *
 * The phandle flag is the polarity to use when nothing better is known. With
 * `battery-gate-auto-polarity` the polarity is found on the board itself,
 * in two steps, both on the first reading:
 *
 *  1. **The idle level**, as MeshCore does it (variants/heltec_v3,
 *     HeltecV3Board.h: "Auto-detect correct ADC_CTRL pin polarity (different
 *     for boards >3.2)"). The pin is read as an input with no pull of our
 *     own, so the level is the one the board's own resistor holds it at —
 *     and that resistor holds the switch *off*, on either revision, because a
 *     divider that drained the cell while the ESP32 was in reset would be a
 *     design fault. "On" is therefore the opposite of what the pin idles at.
 *
 *  2. **One sample at each level**, kept only if it disagrees clearly. Step 1
 *     rests on a resistor nobody here has seen on every revision, and if it
 *     is wrong the result is exactly the silent 0 % above. Driving the gate
 *     the wrong way cannot hurt — it only leaves the divider switched off —
 *     so trying both and keeping the one that sees a cell costs one extra
 *     ADC conversion at boot and removes the guess. With no cell attached
 *     both read ~0 and step 1's answer stands, which is all anyone could say.
 *
 * Between readings the gate is driven to its off level, so the divider draws
 * nothing from the cell between samples (MeshCore does the same).
 */
#if defined(HAVE_DIVIDER) && DT_NODE_HAS_PROP(BATT_USER_NODE, battery_gate_gpios)
#define HAVE_GATE 1
#include <zephyr/drivers/gpio.h>
BUILD_ASSERT(!DT_NODE_HAS_PROP(BATT_DIVIDER_NODE, power_gpios),
	     "battery-gate-gpios replaces the divider's power-gpios; declare one, "
	     "not both, or two owners fight over the pin");
static const struct gpio_dt_spec s_gate =
	GPIO_DT_SPEC_GET(BATT_USER_NODE, battery_gate_gpios);
#define GATE_AUTO DT_PROP(BATT_USER_NODE, battery_gate_auto_polarity)
/* The driver's power-on-sample-delay-us does not apply once the gate is not
 * its own, so the same settling time is taken from the divider node. */
#define GATE_SETTLE_US DT_PROP_OR(BATT_DIVIDER_NODE, power_on_sample_delay_us, 1000)
/* How much higher the other level has to read before step 2 overrides step
 * 1. Far above ADC noise, far below any cell: 0.5 V is a margin neither a
 * settled reading nor the radio keying up comes near. */
#define GATE_OVERRIDE_MV 500

/* The *physical* level that switches the divider on; -1 until resolved.
 * Raw levels throughout, because the point is to override the flag. */
static int s_gate_on = -1;
/* battery_read() runs on the system workqueue (the monitor) and on the
 * mcumgr thread (BATTERY); a gate switched off by one in the middle of the
 * other's sample would read as an empty cell. */
static K_MUTEX_DEFINE(s_gate_lock);
#endif

/* Optional two-state charge-current control. Independent of whether the board
 * can *measure* a battery: the RAK4631 charges on its base board and reads a
 * divider, and a board could perfectly well offer the pin and no divider. */
#if DT_NODE_HAS_PROP(BATT_USER_NODE, charge_high_gpios)
#define HAVE_CHARGE_SELECT 1
#include <zephyr/drivers/gpio.h>
/* Asserted (logical 1) selects the *higher* current — the board's phandle
 * flags say which physical level that is. */
static const struct gpio_dt_spec s_charge_high =
	GPIO_DT_SPEC_GET(BATT_USER_NODE, charge_high_gpios);
#endif

bool battery_charge_current_selectable(void)
{
#ifdef HAVE_CHARGE_SELECT
	return true;
#else
	return false;
#endif
}

int battery_charge_current_apply(bool high)
{
#ifdef HAVE_CHARGE_SELECT
	if (!gpio_is_ready_dt(&s_charge_high)) {
		LOG_ERR("charge-current GPIO not ready — leaving the charger at "
			"its default");
		return -ENODEV;
	}
	/*
	 * The low setting is *not* the inactive output level, it is the pin
	 * left alone. On the BQ25100 the current-select input is sampled
	 * against a resistor and driving it inactive is not the same as
	 * releasing it, so the two states are "output asserted" and
	 * "disconnected" rather than a simple high/low pair.
	 */
	int rc = high ? gpio_pin_configure_dt(&s_charge_high, GPIO_OUTPUT_ACTIVE)
		      : gpio_pin_configure_dt(&s_charge_high, GPIO_DISCONNECTED);

	if (rc != 0) {
		LOG_ERR("could not set the charge current (%d)", rc);
		return rc;
	}
	LOG_INF("charge current: %s", high ? "high" : "board default");
	return 0;
#else
	ARG_UNUSED(high);
	return -ENOTSUP;
#endif
}

/* ------------------------------------------------------------------ *
 * Voltage -> percentage
 * ------------------------------------------------------------------ */

/* The voltage -> percentage curve lives in battery_curve.c, which includes
 * no Zephyr headers so that battery.test.mjs can compile it on the host and
 * exercise the interpolation directly. */

/* ------------------------------------------------------------------ *
 * Reading
 * ------------------------------------------------------------------ */

bool battery_present(void)
{
#ifdef HAVE_BATTERY
	return true;
#else
	return false;
#endif
}

#ifdef HAVE_PMIC
/*
 * nPM1300 BCHGCHARGESTATUS, from the product specification. Bit 0 says a
 * battery was detected at all and bit 1 that charging *finished*; the four in
 * between are the states in which current is actually flowing.
 *
 * "Completed" is deliberately not counted as charging. It is the state a full
 * cell sits in for as long as USB stays attached, and reporting that as
 * "charging" would mean the indicator never settles — which is precisely the
 * question someone glances at it to answer.
 */
#define CHG_STAT_BATTERY_DETECTED BIT(0)
#define CHG_STAT_COMPLETED        BIT(1)
#define CHG_STAT_TRICKLE          BIT(2)
#define CHG_STAT_CONST_CURRENT    BIT(3)
#define CHG_STAT_CONST_VOLTAGE    BIT(4)
#define CHG_STAT_RECHARGE         BIT(5)

#define CHG_STAT_ACTIVE (CHG_STAT_TRICKLE | CHG_STAT_CONST_CURRENT | \
			 CHG_STAT_CONST_VOLTAGE | CHG_STAT_RECHARGE)

/* VBUSINSTATUS bit 0 — the driver's own STATUS_PRESENT_MASK. */
#define VBUS_STAT_PRESENT BIT(0)
#endif

#ifdef HAVE_GATE
static int gate_drive(int level)
{
	return gpio_pin_configure(s_gate.port, s_gate.pin,
				  level ? GPIO_OUTPUT_HIGH : GPIO_OUTPUT_LOW);
}

/* One sample with the gate at `level`, and the gate off again afterwards
 * whatever happened. Returns the terminal voltage in mV, or a negative
 * errno. */
static int gate_sample_mv(int level, int64_t *mv)
{
	int rc = gate_drive(level);

	if (rc == 0) {
		k_usleep(GATE_SETTLE_US);
		rc = sensor_sample_fetch(s_batt);
	}
	(void)gate_drive(!level);
	if (rc != 0) {
		return rc;
	}

	struct sensor_value val;

	rc = sensor_channel_get(s_batt, SENSOR_CHAN_VOLTAGE, &val);
	if (rc == 0) {
		*mv = sensor_value_to_milli(&val);
	}
	return rc;
}

/* Decide s_gate_on, once. See the comment at HAVE_GATE for the two steps. */
static void gate_resolve(void)
{
	if (s_gate_on >= 0) {
		return;
	}
	if (!gpio_is_ready_dt(&s_gate)) {
		LOG_ERR("battery: gate GPIO not ready");
		return;
	}

	/* What the flag says, the fallback for everything below. */
	int on = (s_gate.dt_flags & GPIO_ACTIVE_LOW) ? 0 : 1;

	if (!GATE_AUTO) {
		s_gate_on = on;
		(void)gate_drive(!on);
		return;
	}

	/* Step 1: the level the board's own resistor holds the pin at is
	 * "off". Read before this file has ever driven it — nothing else may
	 * (the BUILD_ASSERT above, and the board's overlay disables anything
	 * upstream hung on the same pin). */
	if (gpio_pin_configure(s_gate.port, s_gate.pin, GPIO_INPUT) == 0) {
		k_busy_wait(100);
		int idle = gpio_pin_get_raw(s_gate.port, s_gate.pin);

		if (idle >= 0) {
			on = !idle;
		}
	}

	/* Step 2: try both, keep step 1 unless the other clearly sees more. */
	int64_t mv_on = 0, mv_other = 0;
	int rc_on = gate_sample_mv(on, &mv_on);
	int rc_other = gate_sample_mv(!on, &mv_other);

	if (rc_on == 0 && rc_other == 0 && mv_other > mv_on + GATE_OVERRIDE_MV) {
		LOG_WRN("battery: gate idles %s but reads the cell only when "
			"driven %s (%d mV vs %d mV) — using %s",
			on ? "low" : "high", on ? "low" : "high",
			(int)mv_other, (int)mv_on, on ? "low" : "high");
		on = !on;
	} else {
		LOG_INF("battery: divider gate on = %s (%d mV on, %d mV off)",
			on ? "high" : "low", (int)mv_on, (int)mv_other);
	}
	s_gate_on = on;
}
#endif /* HAVE_GATE */

void battery_gate_off(void)
{
#ifdef HAVE_GATE
	k_mutex_lock(&s_gate_lock, K_FOREVER);
	if (s_gate_on >= 0) {
		(void)gate_drive(!s_gate_on);
	}
	k_mutex_unlock(&s_gate_lock);
#endif
}

int battery_read(struct battery_status *out)
{
	if (out == NULL) {
		return -EINVAL;
	}
	memset(out, 0, sizeof(*out));

#ifndef HAVE_BATTERY
	out->source = BATTERY_SOURCE_NONE;
	return -ENOTSUP;
#else
	if (!device_is_ready(s_batt)) {
		/*
		 * "Not ready" here means the driver's own init returned an
		 * error, and neither Zephyr's npm13xx charger nor its MFD
		 * parent logs a single line when that happens — mfd_npm13xx.c
		 * contains no LOG_* at all. So this message has to carry the
		 * diagnosis, because the next person will have exactly one
		 * line of evidence and a board they cannot reach.
		 *
		 * On the PMIC path the charger writes to the chip in its very
		 * first init step, so a failure means the part did not answer:
		 * either its rail is down (see `power_en` in this board's
		 * .conf — that was the cause the first time) or the bus
		 * itself is wrong.
		 */
#ifdef HAVE_PMIC
		LOG_ERR("battery: the PMIC (%s) did not answer during init — "
			"its rail or its I2C bus is wrong, not this code",
			s_batt->name);
		LOG_ERR("battery: check that power_en is asserted "
			"(CONFIG_REGULATOR + CONFIG_REGULATOR_FIXED) and that "
			"the pmic_i2c pins match the board");
#else
		LOG_ERR("battery: the ADC divider (%s) is not ready",
			s_batt->name);
#endif
		return -ENODEV;
	}

#ifdef HAVE_GATE
	/* The gate is held for the whole sample; see s_gate_lock. */
	int64_t gate_mv = 0;
	int rc = -ENODEV;

	k_mutex_lock(&s_gate_lock, K_FOREVER);
	gate_resolve();
	if (s_gate_on >= 0) {
		rc = gate_sample_mv(s_gate_on, &gate_mv);
	}
	k_mutex_unlock(&s_gate_lock);
	if (rc != 0) {
		LOG_ERR("battery sample failed (%d)", rc);
		return rc;
	}
	out->source = BATTERY_SOURCE_DIVIDER;
	int64_t mv = gate_mv;
#else
	int rc = sensor_sample_fetch(s_batt);
	if (rc != 0) {
		LOG_ERR("battery sample failed (%d)", rc);
		return rc;
	}

	struct sensor_value val;

#ifdef HAVE_PMIC
	out->source = BATTERY_SOURCE_PMIC;
	rc = sensor_channel_get(s_batt, SENSOR_CHAN_GAUGE_VOLTAGE, &val);
#else
	out->source = BATTERY_SOURCE_DIVIDER;
	/* The driver has already multiplied by full-ohms/output-ohms, so this
	 * is the battery terminal voltage and not the voltage at the pin. */
	rc = sensor_channel_get(s_batt, SENSOR_CHAN_VOLTAGE, &val);
#endif
	if (rc != 0) {
		LOG_ERR("battery voltage unreadable (%d)", rc);
		return rc;
	}

	int64_t mv = sensor_value_to_milli(&val);
#endif /* HAVE_GATE */
	if (mv < 0) {
		mv = 0;
	} else if (mv > UINT16_MAX) {
		mv = UINT16_MAX;
	}
	out->millivolts = (uint16_t)mv;
	out->percent = battery_percent_from_mv(out->millivolts);

#ifdef HAVE_PMIC
	struct sensor_value st;

	if (sensor_channel_get(s_batt, SENSOR_CHAN_NPM13XX_CHARGER_STATUS, &st) == 0) {
		out->charging = (st.val1 & CHG_STAT_ACTIVE) != 0;
		out->charging_known = true;
	}
	if (sensor_channel_get(s_batt, SENSOR_CHAN_NPM13XX_CHARGER_VBUS_STATUS, &st) == 0) {
		out->external_power = (st.val1 & VBUS_STAT_PRESENT) != 0;
		out->external_power_known = true;
	}
#endif

#ifdef HAVE_CHARGING_GPIO
	/* Configured on every read rather than once at init, and with no bias
	 * added here: the pin is an open-drain status output on a charger IC
	 * powered from the USB rail it reports on, so it floats when the board
	 * is running on the cell alone and *needs* a pull — but which one is a
	 * board fact, so it travels in the devicetree flags with the polarity
	 * rather than being assumed to be a pull-up here. */
	if (gpio_is_ready_dt(&s_charging) &&
	    gpio_pin_configure_dt(&s_charging, GPIO_INPUT) == 0) {
		int lvl = gpio_pin_get_dt(&s_charging);

		if (lvl >= 0) {
			out->charging = (lvl != 0);
			out->charging_known = true;
		}
	}
#endif

	return 0;
#endif /* HAVE_BATTERY */
}

void battery_log_state(const char *when)
{
	struct battery_status st;
	int rc = battery_read(&st);

	if (rc == -ENOTSUP) {
		/* Only at boot. Repeating it per DFU would put a line about
		 * absent hardware into the middle of every transfer log. */
		if (when != NULL && strcmp(when, "boot") == 0) {
			LOG_INF("battery: no measuring hardware on this board");
		}
		return;
	}
	if (rc != 0) {
		LOG_WRN("battery [%s]: unreadable (%d)", when ? when : "?", rc);
		return;
	}

	/* The voltage first, because it is the measured one — see battery.h on
	 * why the percentage is the softer number of the two. */
	LOG_INF("battery [%s]: %u mV (~%u%%)%s%s", when ? when : "?",
		st.millivolts, st.percent,
		st.charging_known ? (st.charging ? ", charging" : ", not charging") : "",
		st.external_power_known ? (st.external_power ? ", on external power" : ", on battery")
					: "");
}

/* ------------------------------------------------------------------ *
 * Change monitor
 * ------------------------------------------------------------------ */

/*
 * How often the hardware is asked. A cell moves over tens of minutes, so this
 * is not about tracking the level — the client's own slow poll does that. It
 * is about noticing the two things that happen in an instant: a charger going
 * in, and a charger coming out.
 *
 * 10 s is the compromise. Faster buys nothing a human would notice on a
 * charger, and every sample on the PMIC boards is a bit-banged I2C
 * transaction that runs on the system workqueue.
 */
#define BATTERY_SAMPLE_MS 10000

/*
 * What counts as a real move rather than noise.
 *
 * This is the *only* signal on a board with no charge sensing, which is two
 * of the three, so it has to be chosen for that case rather than as an
 * afterthought. Attaching a charger to a single-cell LiPo lifts the terminal
 * voltage by well over a hundred millivolts as the charger drives it; the
 * sampling spread on a settled cell is a few millivolts on the PMIC and a bit
 * more across a megohm divider.
 *
 * 50 mV sits between those with room on both sides. Lower would report the
 * radio keying up as an event; much higher would miss a charger attached to
 * an already-full cell, where the step is smallest.
 *
 * Note this is compared against the value last *reported*, not the previous
 * sample. A slow drift that crosses the threshold one millivolt at a time
 * still gets reported exactly once, rather than never.
 */
#define BATTERY_STEP_MV 50

#ifdef HAVE_BATTERY
static battery_change_cb s_cb;
static struct battery_status s_last;      /* most recent sample */
static struct battery_status s_reported;  /* what the callback last saw */
static bool s_have_last;
static bool s_have_reported;

static void sample_fn(struct k_work *work);
static K_WORK_DELAYABLE_DEFINE(sample_work, sample_fn);

static bool worth_reporting(const struct battery_status *now)
{
	if (!s_have_reported) {
		return true;
	}
	/* A state change is the event; report it whatever the voltage did.
	 * `*_known` is compared too, so a board that gains or loses the
	 * ability to tell is itself a change worth passing on. */
	if (now->charging_known != s_reported.charging_known ||
	    now->charging != s_reported.charging ||
	    now->external_power_known != s_reported.external_power_known ||
	    now->external_power != s_reported.external_power) {
		return true;
	}
	int delta = (int)now->millivolts - (int)s_reported.millivolts;

	if (delta < 0) {
		delta = -delta;
	}
	return delta >= BATTERY_STEP_MV;
}

static void sample_fn(struct k_work *work)
{
	ARG_UNUSED(work);

	struct battery_status now;

	if (battery_read(&now) == 0) {
		s_last = now;
		s_have_last = true;

		if (worth_reporting(&now)) {
			s_reported = now;
			s_have_reported = true;
			/* Logged as well as pushed. The device's own log is the
			 * only account of an unattended run, and "the charger
			 * came out at 00:41:12" is exactly the line that
			 * explains a transfer that stopped. */
			LOG_INF("battery: %u mV (~%u%%)%s", now.millivolts, now.percent,
				now.charging_known
					? (now.charging ? " — charging" : " — not charging")
					: "");
			if (s_cb != NULL) {
				s_cb(&now);
			}
		}
	}

	k_work_reschedule(&sample_work, K_MSEC(BATTERY_SAMPLE_MS));
}
#endif /* HAVE_BATTERY */

void battery_monitor_start(battery_change_cb cb)
{
#ifdef HAVE_BATTERY
	s_cb = cb;
	/* First sample immediately, so a client connecting seconds after boot
	 * has something real to read rather than an empty record. */
	k_work_reschedule(&sample_work, K_NO_WAIT);
#else
	ARG_UNUSED(cb);
#endif
}

bool battery_last(struct battery_status *out)
{
#ifdef HAVE_BATTERY
	if (!s_have_last || out == NULL) {
		return false;
	}
	*out = s_last;
	return true;
#else
	ARG_UNUSED(out);
	return false;
#endif
}
