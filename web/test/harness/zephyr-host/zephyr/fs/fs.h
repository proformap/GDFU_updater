#pragma once
/* Files of the host, read only, for the tests that open real packages. */
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <errno.h>
#include <sys/types.h>

struct fs_file_t { FILE *f; };
struct fs_dirent { size_t size; };

#define FS_O_READ   1
#define FS_SEEK_SET 0

static inline void fs_file_t_init(struct fs_file_t *f) { f->f = NULL; }
static inline int fs_open(struct fs_file_t *f, const char *path, int flags)
{
	(void)flags;
	f->f = fopen(path, "rb");
	return f->f ? 0 : -ENOENT;
}
static inline int fs_seek(struct fs_file_t *f, off_t off, int whence)
{
	/* LittleFS takes a 32-bit offset and refuses a negative one. */
	(void)whence;
	return (int32_t)off < 0 ? -EINVAL : fseeko(f->f, off, SEEK_SET);
}
static inline ssize_t fs_read(struct fs_file_t *f, void *buf, size_t n)
{
	return (ssize_t)fread(buf, 1, n, f->f);
}
static inline int fs_close(struct fs_file_t *f) { return fclose(f->f); }
static inline int fs_stat(const char *path, struct fs_dirent *d)
{
	FILE *f = fopen(path, "rb");

	if (!f) return -ENOENT;
	fseek(f, 0, SEEK_END);
	d->size = (size_t)ftell(f);
	return fclose(f);
}
