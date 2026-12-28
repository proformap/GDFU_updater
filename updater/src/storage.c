/*
 * LittleFS bring-up on /lfs1. The `automount` property on the fstab node in
 * DTS does most of the work — Zephyr mounts /lfs1 at boot before main() runs.
 * On boards whose `lfs1` node points at an optional external flash while also
 * defining an internal `lfs_partition` (e.g. RAK4631 with optional RAK15001),
 * if the external automount failed we fall back to mounting `lfs_partition`
 * at the same /lfs1 mount point. This module then confirms the mount and
 * seeds a default /lfs1/config.txt on first boot so the SMP fs_mgmt browser
 * has something to show.
 */

#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/fs/fs.h>
#include <zephyr/fs/littlefs.h>
#include <zephyr/storage/flash_map.h>
#include <errno.h>
#include <string.h>
#include "app.h"

LOG_MODULE_REGISTER(storage, LOG_LEVEL_INF);

#define MOUNT_POINT "/lfs1"

#define LFS1_NODE DT_NODELABEL(lfs1)
#define HAS_INTERNAL_FALLBACK \
	(DT_NODE_EXISTS(DT_NODELABEL(lfs_partition)) && \
	 !DT_SAME_NODE(DT_PHANDLE(LFS1_NODE, partition), DT_NODELABEL(lfs_partition)))

#if HAS_INTERNAL_FALLBACK
FS_FSTAB_DECLARE_ENTRY(LFS1_NODE);
#endif

/* Keep in step with APP_CONFIG_PATH in config.h — this file creates it, that
 * one reads it. Lowercase everywhere: LittleFS is case-sensitive, so one
 * agreed spelling is what stops a config from being silently ignored.
 */
#define CONFIG_PATH MOUNT_POINT "/config.txt"

static const char kDefaultConfig[] =
	"# GDFU updater config.txt. Every key is explained in the web client's\n"
	"# Config dialog.\n"
	"\n"
	"# Which package goes to which target, e.g.\n"
	"#   ble_firmware_mapping=rak4631:rak4631*.zip | xiao_nrf52840:xiao*.zip\n"
	"ble_firmware_mapping=\n"
	"auto_flash=0\n"
	"gdfu_profile=2\n"
	"gdfu_tx_power=10\n"
	"link_rate=1\n"
	"retries=5\n"
	"min_rssi=-75\n"
	"retry_cooldown=5\n"
	"wedge_cooldown=10\n"
	"scan_timeout=0\n"
	"ble_tx_power=8\n";

static int seed_default_config(void)
{
	struct fs_dirent ent;
	int rc = fs_stat(CONFIG_PATH, &ent);
	if (rc == 0) return 0;  /* already present */
	if (rc != -ENOENT) {
		LOG_WRN("stat %s rc=%d", CONFIG_PATH, rc);
	}

	struct fs_file_t f;
	fs_file_t_init(&f);
	rc = fs_open(&f, CONFIG_PATH, FS_O_CREATE | FS_O_WRITE);
	if (rc) {
		LOG_ERR("open %s rc=%d", CONFIG_PATH, rc);
		return rc;
	}
	ssize_t w = fs_write(&f, kDefaultConfig, sizeof(kDefaultConfig) - 1);
	fs_close(&f);
	if (w != (ssize_t)(sizeof(kDefaultConfig) - 1)) {
		LOG_ERR("write %s short w=%d", CONFIG_PATH, (int)w);
		return -EIO;
	}
	LOG_INF("seeded default %s (%u B)", CONFIG_PATH,
		(unsigned)(sizeof(kDefaultConfig) - 1));
	return 0;
}

int storage_init(void)
{
	/* Confirm the automount worked — a `statvfs` on the mount point is
	 * the cheapest probe available.
	 */
	struct fs_statvfs st;
	const char *backing = "primary";
	int rc = fs_statvfs(MOUNT_POINT, &st);
#if HAS_INTERNAL_FALLBACK
	if (rc != 0) {
		LOG_WRN("external LittleFS mount unavailable (rc=%d) — "
			"falling back to internal flash", rc);
		struct fs_mount_t *mp = &FS_FSTAB_ENTRY(LFS1_NODE);
		struct fs_littlefs *lfs = mp->fs_data;

		/* Clear geometry that a failed primary attempt may have
		 * populated so littlefs_init_cfg() queries the internal
		 * flash's erase-block and partition size fresh. */
		lfs->cfg.block_size = 0;
		lfs->cfg.block_count = 0;
		mp->storage_dev = (void *)DT_PARTITION_ID(DT_NODELABEL(lfs_partition));

		rc = fs_mount(mp);
		if (rc == 0) {
			backing = "internal fallback";
			rc = fs_statvfs(MOUNT_POINT, &st);
		}
	} else {
		backing = "external";
	}
#endif
	if (rc) {
		LOG_ERR("statvfs %s rc=%d — LittleFS mount failed", MOUNT_POINT, rc);
		return rc;
	}
	LOG_INF("LittleFS mounted at %s (%s, blocks=%lu bfree=%lu bsize=%lu)",
		MOUNT_POINT, backing, (unsigned long)st.f_blocks,
		(unsigned long)st.f_bfree, (unsigned long)st.f_bsize);

	return seed_default_config();
}
