/*
 * RAM that still holds its contents after a software or watchdog reset.
 *
 * `__noinit` alone is not enough on the ESP32-S3. The application does not
 * clear it, but MCUboot runs in between and uses the same addresses for its
 * own data. Seen on a Heltec V3: records at 0x3fcba8f4, MCUboot's data from
 * 0x3fcb7300 to 0x3fcbeb78. The RTC slow memory is used by neither.
 */
#ifndef KEPT_RAM_H_
#define KEPT_RAM_H_

#include <zephyr/kernel.h>

#ifdef CONFIG_SOC_SERIES_ESP32S3
#define KEPT_RAM __attribute__((section(".rtc_noinit")))
#else
#define KEPT_RAM __noinit
#endif

#endif /* KEPT_RAM_H_ */
