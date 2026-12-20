#pragma once

/*
 * Power-off: the lowest-power state this SoC has, left only by a key or RESET.
 *
 * For a board on a LiPo with no power switch (a Heltec WiFi LoRa 32 V3 with a
 * cell on its JST is the case that asked for this), "off" was otherwise
 * "unplug the battery". An updater that sits in a drawer between uses would
 * run its cell flat in a day or two advertising to nobody.
 *
 * What "off" is, per SoC (both select HAS_POWEROFF in NCS v3.4.0, and the
 * application calls sys_poweroff()):
 *
 *   nRF52840   System OFF. RAM is lost; the next start is a reset. Woken by
 *              a pin's DETECT (the wake key, armed as a level interrupt,
 *              which gpio_nrfx turns into SENSE) or by the RESET pin.
 *              GPIO outputs keep their level through System OFF, which is
 *              why the LEDs and rails are driven off first and stay off.
 *
 *   ESP32-S3   Deep sleep. soc/espressif/common/poweroff.c keeps the RTC
 *              peripheral domain powered and calls esp_deep_sleep_start(),
 *              but arms no wake source: this file arms ext0 on the wake key,
 *              which needs that RTC domain and an RTC-capable pad (GPIO0..21
 *              on the S3). The board's RST (CHIP_PU) always works. Digital
 *              pads do not keep their level in deep sleep on their own, so
 *              the ones that matter are held (see power_off.c).
 *
 * The wake key is the board's `sw0` alias. A board without one (RAK4631,
 * XIAO nRF52840) is woken by RESET only, and says so.
 */

#include <stdbool.h>

/* Ask for power-off. Returns 0 once it is scheduled: it happens
 * POWER_OFF_DELAY_MS later on its own thread, so an SMP response or a "bye"
 * frame on the display gets out first. -EBUSY while a DFU runs (a target
 * half-flashed is the one thing a power-off must never cause) or while a
 * transfer from a client is moving (power_off_transfer_busy()), -ENOTSUP on
 * a build without CONFIG_POWEROFF. Asking again while one is pending is 0. */
int power_off_request(void);

/*
 * Transfers a power-off must not cut: a file upload (SMP fs_mgmt, or the fast
 * fsx_stream service the web client uses) and an image upload updating the
 * updater itself (SMP img_mgmt). Each path calls power_off_note_transfer()
 * for every chunk it accepts, and a power-off is refused until none has been
 * accepted for POWER_OFF_TRANSFER_QUIET_MS.
 *
 * A window rather than a start/finish flag, because none of the three ends
 * reliably: an SMP upload has no "start" and a client that gives up mid-file
 * sends no "finish", so a flag could be left set by a closed browser tab and
 * refuse every power-off until a reboot. A transfer that has sent nothing for
 * the whole window is not moving; cutting it then is the same as the link
 * dropping, which every one of these paths already survives (fsx_stream
 * deletes the partial file, img_mgmt keeps the running image).
 *
 * Long enough to cover the gaps a live transfer has — an ACK round trip, a
 * LittleFS block erase, the client opening the next file of a batch — and
 * short enough that power-off works a few seconds after an upload ends.
 */
#define POWER_OFF_TRANSFER_QUIET_MS 5000

/* A transfer chunk was accepted. Cheap: an atomic store. Any thread. */
void power_off_note_transfer(void);

/* True if a chunk was accepted within POWER_OFF_TRANSFER_QUIET_MS. */
bool power_off_transfer_busy(void);

/* True once a power-off has been scheduled. */
bool power_off_pending(void);

/* The wake key's name for a person ("PRG"), from the `label` of the node
 * behind `sw0`; NULL on a board with no wake key, which only RESET wakes. */
const char *power_off_wake_label(void);

/* Provided by ui.c on a board with a display: show the final frame (blank,
 * or an e-paper "off" page) and let go of the panel for good. Returns once
 * the display is done with, or after a bound if the UI thread is stuck. */
void ui_power_off(void);

/* How long after power_off_request() the board goes off. Long enough for the
 * SMP response to cross a 15-30 ms connection interval several times over,
 * short enough that nobody presses the button again wondering. */
#define POWER_OFF_DELAY_MS 750
