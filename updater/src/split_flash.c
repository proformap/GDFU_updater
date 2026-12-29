/*
 * Single flash pages from different places, shown as one flash device
 * (dts/bindings/flash/gdfu,split-flash.yaml).
 *
 * The XIAO nRF52840 and the Wio Tracker L1 have two free pages, but not next to
 * each other, and NVS needs two in a row for the pairings. The slots cannot
 * move to make room: nrf52840_partitions.dtsi.
 *
 * Everything goes to the real flash driver, which keeps flash work and
 * Bluetooth out of each other's way.
 */

#define DT_DRV_COMPAT gdfu_split_flash

#include <errno.h>
#include <zephyr/device.h>
#include <zephyr/drivers/flash.h>
#include <zephyr/storage/flash_map.h>
#include <zephyr/sys/util.h>

BUILD_ASSERT(DT_NUM_INST_STATUS_OKAY(DT_DRV_COMPAT) == 1, "one split flash per board");

#define PAGE_NODE(i)  DT_INST_PHANDLE_BY_IDX(0, pages, i)
#define PAGE_COUNT    DT_INST_PROP_LEN(0, pages)
#define PAGE_SIZE     DT_REG_SIZE(PAGE_NODE(0))
#define SPLIT_SIZE    (PAGE_COUNT * PAGE_SIZE)

#define PAGE_OFFSET(node, prop, i) DT_REG_ADDR(DT_PHANDLE_BY_IDX(node, prop, i)),
#define PAGE_CHECK(node, prop, i)                                                      \
	BUILD_ASSERT(DT_REG_SIZE(DT_PHANDLE_BY_IDX(node, prop, i)) == PAGE_SIZE &&     \
		     DT_SAME_NODE(DT_MTD_FROM_FIXED_PARTITION(                         \
					  DT_PHANDLE_BY_IDX(node, prop, i)),           \
				  DT_MTD_FROM_FIXED_PARTITION(PAGE_NODE(0))),          \
		     "split flash: pages differ in size or are on different flash");

DT_INST_FOREACH_PROP_ELEM(0, pages, PAGE_CHECK)

static const struct device *const s_flash =
	DEVICE_DT_GET(DT_MTD_FROM_FIXED_PARTITION(PAGE_NODE(0)));
static const off_t s_pages[] = { DT_INST_FOREACH_PROP_ELEM(0, pages, PAGE_OFFSET) };

static bool in_range(off_t offset, size_t len)
{
	return offset >= 0 && offset <= SPLIT_SIZE && len <= SPLIT_SIZE - (size_t)offset;
}

static off_t real_offset(off_t offset)
{
	return s_pages[offset / PAGE_SIZE] + offset % PAGE_SIZE;
}

static int split_read(const struct device *dev, off_t offset, void *data, size_t len)
{
	uint8_t *to = data;

	ARG_UNUSED(dev);
	if (!in_range(offset, len)) {
		return -EINVAL;
	}
	while (len > 0) {
		size_t n = MIN(len, PAGE_SIZE - offset % PAGE_SIZE);
		int rc = flash_read(s_flash, real_offset(offset), to, n);

		if (rc) {
			return rc;
		}
		offset += n;
		to += n;
		len -= n;
	}
	return 0;
}

static int split_write(const struct device *dev, off_t offset, const void *data, size_t len)
{
	const uint8_t *from = data;

	ARG_UNUSED(dev);
	if (!in_range(offset, len)) {
		return -EINVAL;
	}
	while (len > 0) {
		size_t n = MIN(len, PAGE_SIZE - offset % PAGE_SIZE);
		int rc = flash_write(s_flash, real_offset(offset), from, n);

		if (rc) {
			return rc;
		}
		offset += n;
		from += n;
		len -= n;
	}
	return 0;
}

static int split_erase(const struct device *dev, off_t offset, size_t size)
{
	ARG_UNUSED(dev);
	if (!in_range(offset, size) || offset % PAGE_SIZE || size % PAGE_SIZE) {
		return -EINVAL;
	}
	for (; size > 0; offset += PAGE_SIZE, size -= PAGE_SIZE) {
		int rc = flash_erase(s_flash, real_offset(offset), PAGE_SIZE);

		if (rc) {
			return rc;
		}
	}
	return 0;
}

static const struct flash_parameters *split_parameters(const struct device *dev)
{
	ARG_UNUSED(dev);
	return flash_get_parameters(s_flash);
}

static int split_size(const struct device *dev, uint64_t *size)
{
	ARG_UNUSED(dev);
	*size = SPLIT_SIZE;
	return 0;
}

static void split_layout(const struct device *dev, const struct flash_pages_layout **layout,
			 size_t *count)
{
	static const struct flash_pages_layout pages = {
		.pages_count = PAGE_COUNT,
		.pages_size = PAGE_SIZE,
	};

	ARG_UNUSED(dev);
	*layout = &pages;
	*count = 1;
}

static DEVICE_API(flash, split_api) = {
	.read = split_read,
	.write = split_write,
	.erase = split_erase,
	.get_parameters = split_parameters,
	.get_size = split_size,
	.page_layout = split_layout,
};

static int split_init(const struct device *dev)
{
	ARG_UNUSED(dev);
	return device_is_ready(s_flash) ? 0 : -ENODEV;
}

/* After the flash driver (FLASH_INIT_PRIORITY). */
DEVICE_DT_INST_DEFINE(0, split_init, NULL, NULL, NULL, POST_KERNEL,
		      CONFIG_APP_SPLIT_FLASH_INIT_PRIORITY, &split_api);
