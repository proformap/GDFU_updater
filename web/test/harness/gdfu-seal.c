/*
 * Host harness for updater/src/gdfu_seal.c, driven by gdfu-seal.test.mjs.
 *
 * One command per stdin line, one answer per stdout line; "-" is an empty
 * string of bytes.
 *
 *   aes <key> <block>                          -> encrypted block
 *   cmac <key> <msg|->                         -> 16 bytes
 *   start <enc> <mac> <start16> <flags> <nonce> -> payload or ERR
 *   data <enc> <mac> <offset> <plain|-> <cap>  -> payload or ERR
 *   inplace <enc> <mac> <offset> <plain>       -> the same with out == plain
 *   abort <enc> <mac>                          -> 8 bytes
 *   wipe <enc> <mac>                           -> the key struct afterwards
 *   const                                      -> NAME=value ... on one line
 *
 * The .c file is included, not linked, to reach its static AES and CMAC. They
 * stay static on purpose: the firmware has no use for a CMAC with a key of the
 * caller's choice, and the test needs one to derive the session keys.
 */
#include "gdfu_seal.c"

#include <stdio.h>
#include <stdlib.h>

/* A refusal must leave the output alone, so it is filled with this first. */
#define CANARY 0x5A

static int arg(uint8_t *out, size_t cap)
{
	const char *s = strtok(NULL, " ");

	if (!s) exit(2);
	if (!strcmp(s, "-")) return 0;
	size_t n = strlen(s) / 2;
	if (strlen(s) % 2 || n > cap) exit(2);
	for (size_t i = 0; i < n; i++) {
		unsigned v;
		if (sscanf(s + 2 * i, "%2x", &v) != 1) exit(2);
		out[i] = (uint8_t)v;
	}
	return (int)n;
}

static unsigned long num(void)
{
	const char *s = strtok(NULL, " ");

	if (!s) exit(2);
	return strtoul(s, NULL, 0);
}

static void puthex(const uint8_t *b, size_t n)
{
	for (size_t i = 0; i < n; i++) printf("%02X", b[i]);
	printf("\n");
}

static void result(int rc, const uint8_t *out, size_t cap)
{
	size_t used = rc < 0 ? 0 : (size_t)rc;

	for (size_t i = used; i < cap; i++) {
		if (out[i] != CANARY) {
			printf("OVERRUN at %zu\n", i);
			return;
		}
	}
	if (rc < 0) printf("ERR\n");
	else puthex(out, used);
}

int main(void)
{
	static char line[4096];

	while (fgets(line, sizeof(line), stdin)) {
		uint8_t a[512], out[512];
		struct gdfu_seal_keys k;

		line[strcspn(line, "\r\n")] = 0;
		char *cmd = strtok(line, " ");
		if (!cmd) continue;
		memset(out, CANARY, sizeof(out));

		if (!strcmp(cmd, "aes")) {
			uint8_t rk[AES_RK_LEN];
			arg(a, 16);
			aes_expand(rk, a);
			arg(a, 16);
			aes_block(rk, a);
			puthex(a, 16);
			continue;
		}
		if (!strcmp(cmd, "cmac")) {
			uint8_t key[16];
			arg(key, 16);
			int n = arg(a, sizeof(a));
			cmac(key, a, (size_t)n, out);
			puthex(out, 16);
			continue;
		}
		if (!strcmp(cmd, "const")) {
			printf("GDFU_SEAL_MAX_PLAIN=%u GDFU_SEAL_START_LEN=%u "
			       "GDFU_SEAL_TAG_LEN=%u\n", GDFU_SEAL_MAX_PLAIN,
			       GDFU_SEAL_START_LEN, GDFU_SEAL_TAG_LEN);
			continue;
		}

		arg(k.enc, 16);
		arg(k.mac, 16);
		if (!strcmp(cmd, "start")) {
			uint8_t nonce[GDFU_SEAL_NONCE_LEN];
			arg(a, GDFU_START_PAYLOAD_LEN);
			uint8_t flags = (uint8_t)num();
			arg(nonce, sizeof(nonce));
			result(gdfu_seal_start(&k, a, flags, nonce, out), out, sizeof(out));
		} else if (!strcmp(cmd, "data")) {
			uint32_t off = (uint32_t)num();
			int n = arg(a, sizeof(a));
			size_t cap = num();
			result(gdfu_seal_data(&k, off, a, (size_t)n, out, cap), out, sizeof(out));
		} else if (!strcmp(cmd, "inplace")) {
			uint32_t off = (uint32_t)num();
			int n = arg(out, sizeof(out));
			result(gdfu_seal_data(&k, off, out, (size_t)n, out, sizeof(out)),
			       out, sizeof(out));
		} else if (!strcmp(cmd, "abort")) {
			gdfu_seal_abort(&k, out);
			result(GDFU_SEAL_TAG_LEN, out, sizeof(out));
		} else if (!strcmp(cmd, "wipe")) {
			gdfu_seal_wipe(&k);
			puthex((const uint8_t *)&k, sizeof(k));
		} else {
			printf("?\n");
		}
	}
	return 0;
}
