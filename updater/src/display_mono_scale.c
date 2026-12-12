/*
 * A larger monochrome panel shown as a smaller 1-bit display, scaled up
 * (devicetree "gdfu,mono-scale"; the binding says why).
 *
 * SPDX-License-Identifier: Apache-2.0
 *
 * Written for the ThinkNode M1's 200x200 SSD1681 e-paper under ui.c's
 * 128x64 layout: 128 -> 200 is 1.5625, so the grid fills the panel's width
 * and 100 of its 200 rows, centred. Nearest neighbour, so a 1-pixel stroke
 * comes out 1 or 2 pixels wide; MeshCore's e-paper UI does the same.
 *
 * One write here is one write to the panel, of the panel's whole frame:
 * the SSD16xx refreshes on every write, so a frame drawn in pieces would be
 * a refresh per piece. ui.c only ever writes whole frames (CFB's finalize).
 */

#define DT_DRV_COMPAT gdfu_mono_scale

#include <zephyr/device.h>
#include <zephyr/drivers/display.h>
#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <string.h>

LOG_MODULE_REGISTER(display_mono_scale, CONFIG_DISPLAY_LOG_LEVEL);

/* One instance: the board's one display. */
#define PANEL_NODE DT_INST_PHANDLE(0, panel)
#define PANEL_W    DT_PROP(PANEL_NODE, width)
#define PANEL_H    (DT_PROP(PANEL_NODE, height) / 8 * 8)
#define VIRT_W     DT_INST_PROP(0, width)
#define VIRT_H     DT_INST_PROP(0, height)

BUILD_ASSERT(PANEL_W % 8 == 0, "the panel's rows must be whole bytes");
BUILD_ASSERT(VIRT_W % 8 == 0, "the presented rows must be whole bytes");
BUILD_ASSERT(VIRT_W <= PANEL_W && VIRT_H <= PANEL_H,
	     "gdfu,mono-scale scales up, never down");

/* The largest factor that fits both axes, kept as the scaled size. */
#define FIT_BY_W   ((PANEL_W * VIRT_H) <= (PANEL_H * VIRT_W))
#define SCALED_W   (FIT_BY_W ? PANEL_W : VIRT_W * PANEL_H / VIRT_H)
#define SCALED_H   (FIT_BY_W ? VIRT_H * PANEL_W / VIRT_W : PANEL_H)
#define OFF_X      ((PANEL_W - SCALED_W) / 2)
#define OFF_Y      ((PANEL_H - SCALED_H) / 2)

struct mono_scale_config {
	const struct device *panel;
};

struct mono_scale_data {
	/* This display's frame (MONO01, row-major, LSB first, 1 = black),
	 * kept so a partial write still renders a whole panel frame. */
	uint8_t virt[VIRT_W * VIRT_H / 8];
	/* The panel's frame, in the panel's own format. 5000 bytes on the
	 * M1; static, not on the UI thread's stack. */
	uint8_t frame[PANEL_W * PANEL_H / 8];
	/* Source column for each panel column inside the scaled area. */
	uint16_t col[SCALED_W];
	bool panel_msb_first;
	bool panel_one_is_white;   /* MONO10 */
	uint32_t panel_epd;        /* SCREEN_INFO_EPD, or 0 */
};

static int mono_scale_blanking_on(const struct device *dev)
{
	const struct mono_scale_config *cfg = dev->config;

	return display_blanking_on(cfg->panel);
}

static int mono_scale_blanking_off(const struct device *dev)
{
	const struct mono_scale_config *cfg = dev->config;

	return display_blanking_off(cfg->panel);
}

static inline bool virt_px(const struct mono_scale_data *d, uint16_t x, uint16_t y)
{
	size_t i = (size_t)y * VIRT_W + x;

	return (d->virt[i / 8U] >> (i % 8U)) & 1U;
}

static void render(struct mono_scale_data *d)
{
	const uint8_t white = d->panel_one_is_white ? 0xFF : 0x00;

	memset(d->frame, white, sizeof(d->frame));
	for (uint16_t y = 0; y < SCALED_H; y++) {
		const uint16_t sy = (uint16_t)((uint32_t)y * VIRT_H / SCALED_H);
		uint8_t *row = &d->frame[(size_t)(OFF_Y + y) * (PANEL_W / 8)];

		for (uint16_t x = 0; x < SCALED_W; x++) {
			if (!virt_px(d, d->col[x], sy)) {
				continue;   /* white: already there */
			}
			const uint16_t px = OFF_X + x;
			const uint8_t bit = d->panel_msb_first ? BIT(7 - (px % 8U))
							       : BIT(px % 8U);

			if (d->panel_one_is_white) {
				row[px / 8U] &= (uint8_t)~bit;
			} else {
				row[px / 8U] |= bit;
			}
		}
	}
}

static int mono_scale_write(const struct device *dev, const uint16_t x,
			    const uint16_t y,
			    const struct display_buffer_descriptor *desc,
			    const void *buf)
{
	const struct mono_scale_config *cfg = dev->config;
	struct mono_scale_data *d = dev->data;
	const uint8_t *src = buf;
	const size_t pitch_bytes = (desc->pitch + 7U) / 8U;

	if (x + desc->width > VIRT_W || y + desc->height > VIRT_H) {
		return -EINVAL;
	}
	for (uint16_t r = 0; r < desc->height; r++) {
		const uint8_t *bits = src + (size_t)r * pitch_bytes;

		for (uint16_t c = 0; c < desc->width; c++) {
			size_t i = (size_t)(y + r) * VIRT_W + (x + c);
			bool on = (bits[c / 8U] >> (c & 7U)) & 1U;

			if (on) {
				d->virt[i / 8U] |= (uint8_t)BIT(i % 8U);
			} else {
				d->virt[i / 8U] &= (uint8_t)~BIT(i % 8U);
			}
		}
	}
	render(d);

	const struct display_buffer_descriptor out = {
		.buf_size = sizeof(d->frame),
		.width = PANEL_W,
		.height = PANEL_H,
		.pitch = PANEL_W,
	};

	return display_write(cfg->panel, 0, 0, &out, d->frame);
}

static void mono_scale_get_capabilities(const struct device *dev,
					struct display_capabilities *caps)
{
	const struct mono_scale_data *d = dev->data;

	memset(caps, 0, sizeof(*caps));
	caps->x_resolution = VIRT_W;
	caps->y_resolution = VIRT_H;
	caps->supported_pixel_formats = PIXEL_FORMAT_MONO01;
	caps->current_pixel_format = PIXEL_FORMAT_MONO01;
	/* Row-major, LSB first (no tiling bits); EPD passed through. */
	caps->screen_info = d->panel_epd;
}

static int mono_scale_set_pixel_format(const struct device *dev,
				       const enum display_pixel_format pf)
{
	ARG_UNUSED(dev);
	return pf == PIXEL_FORMAT_MONO01 ? 0 : -ENOTSUP;
}

static int mono_scale_init(const struct device *dev)
{
	const struct mono_scale_config *cfg = dev->config;
	struct mono_scale_data *d = dev->data;
	struct display_capabilities pc;

	if (!device_is_ready(cfg->panel)) {
		/* A panel marked zephyr,deferred-init (the M1's) is brought up
		 * here, by whoever brings this wrapper up (ui.c's thread). */
		int rc = device_init(cfg->panel);

		if ((rc != 0 && rc != -EALREADY) || !device_is_ready(cfg->panel)) {
			LOG_ERR("panel %s not ready (%d)", cfg->panel->name, rc);
			return -ENODEV;
		}
	}
	display_get_capabilities(cfg->panel, &pc);
	if (pc.screen_info & SCREEN_INFO_MONO_VTILED) {
		LOG_ERR("panel %s is vertically tiled; use a rotation of 90 or 270",
			cfg->panel->name);
		return -ENOTSUP;
	}
	if (pc.current_pixel_format != PIXEL_FORMAT_MONO10 &&
	    pc.current_pixel_format != PIXEL_FORMAT_MONO01) {
		LOG_ERR("panel %s is not monochrome", cfg->panel->name);
		return -ENOTSUP;
	}
	if (pc.x_resolution != PANEL_W || pc.y_resolution != PANEL_H) {
		LOG_ERR("panel %s reports %ux%u, devicetree says %ux%u", cfg->panel->name,
			pc.x_resolution, pc.y_resolution, PANEL_W, PANEL_H);
		return -EINVAL;
	}
	d->panel_msb_first = (pc.screen_info & SCREEN_INFO_MONO_MSB_FIRST) != 0;
	d->panel_one_is_white = pc.current_pixel_format == PIXEL_FORMAT_MONO10;
	d->panel_epd = pc.screen_info & SCREEN_INFO_EPD;
	for (uint16_t x = 0; x < SCALED_W; x++) {
		d->col[x] = (uint16_t)((uint32_t)x * VIRT_W / SCALED_W);
	}
	LOG_DBG("%ux%u shown as %ux%u at %u,%u", VIRT_W, VIRT_H, SCALED_W, SCALED_H,
		OFF_X, OFF_Y);
	return 0;
}

static DEVICE_API(display, mono_scale_api) = {
	.blanking_on = mono_scale_blanking_on,
	.blanking_off = mono_scale_blanking_off,
	.write = mono_scale_write,
	.get_capabilities = mono_scale_get_capabilities,
	.set_pixel_format = mono_scale_set_pixel_format,
};

static struct mono_scale_data mono_scale_data;
static const struct mono_scale_config mono_scale_config = {
	.panel = DEVICE_DT_GET(PANEL_NODE),
};

DEVICE_DT_INST_DEFINE(0, mono_scale_init, NULL, &mono_scale_data, &mono_scale_config,
		      POST_KERNEL, CONFIG_APP_DISPLAY_MONO_SCALE_INIT_PRIORITY,
		      &mono_scale_api);
