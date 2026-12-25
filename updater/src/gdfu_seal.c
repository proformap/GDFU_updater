/*
 * Sealed GDFU payloads: see gdfu_seal.h. No Zephyr headers: the host test
 * compiles this file as it is.
 *
 * AES-128 is written out here because the boards share no crypto library: the
 * ESP32-S3 builds carry PSA with CMAC, the nRF52840 ones do not. Encryption
 * only, which is all CTR and CMAC need. The S-box is a plain table, so timing
 * may depend on the data; the keys last for one session, and whoever could
 * measure it is already next to the board.
 */

#include "gdfu_seal.h"

#include <string.h>

#define AES_BLOCK  16u
#define AES_ROUNDS 10u
#define AES_RK_LEN (AES_BLOCK * (AES_ROUNDS + 1u))

/* What a tag covers before the body: type[1] || offset[4]. */
#define TAG_HEAD   5u

static const uint8_t s_sbox[256] = {
	0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b,
	0xfe, 0xd7, 0xab, 0x76, 0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0,
	0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0, 0xb7, 0xfd, 0x93, 0x26,
	0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
	0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2,
	0xeb, 0x27, 0xb2, 0x75, 0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0,
	0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84, 0x53, 0xd1, 0x00, 0xed,
	0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
	0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f,
	0x50, 0x3c, 0x9f, 0xa8, 0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5,
	0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2, 0xcd, 0x0c, 0x13, 0xec,
	0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
	0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14,
	0xde, 0x5e, 0x0b, 0xdb, 0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c,
	0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79, 0xe7, 0xc8, 0x37, 0x6d,
	0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
	0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f,
	0x4b, 0xbd, 0x8b, 0x8a, 0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e,
	0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e, 0xe1, 0xf8, 0x98, 0x11,
	0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
	0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f,
	0xb0, 0x54, 0xbb, 0x16,
};

static void wipe(void *p, size_t n)
{
	volatile uint8_t *v = p;

	while (n--) {
		*v++ = 0;
	}
}

static uint8_t xtime(uint8_t x)
{
	return (uint8_t)((x << 1) ^ ((x >> 7) * 0x1bu));
}

static void aes_expand(uint8_t rk[AES_RK_LEN], const uint8_t key[AES_BLOCK])
{
	uint8_t rcon = 1;

	memcpy(rk, key, AES_BLOCK);
	for (size_t i = AES_BLOCK; i < AES_RK_LEN; i += 4) {
		uint8_t t[4];

		memcpy(t, &rk[i - 4], 4);
		if (i % AES_BLOCK == 0) {
			uint8_t first = t[0];

			t[0] = s_sbox[t[1]] ^ rcon;
			t[1] = s_sbox[t[2]];
			t[2] = s_sbox[t[3]];
			t[3] = s_sbox[first];
			rcon = xtime(rcon);
		}
		for (size_t j = 0; j < 4; j++) {
			rk[i + j] = rk[i + j - AES_BLOCK] ^ t[j];
		}
	}
}

/* Encrypt one block in place. */
static void aes_block(const uint8_t rk[AES_RK_LEN], uint8_t s[AES_BLOCK])
{
	uint8_t t[AES_BLOCK];

	for (size_t i = 0; i < AES_BLOCK; i++) {
		s[i] ^= rk[i];
	}
	for (size_t r = 1; r <= AES_ROUNDS; r++) {
		/* SubBytes and ShiftRows: row n moves left by n columns. */
		for (size_t i = 0; i < AES_BLOCK; i++) {
			t[i] = s_sbox[s[(i + 4u * (i % 4u)) % AES_BLOCK]];
		}
		for (size_t c = 0; c < AES_BLOCK; c += 4) {
			const uint8_t *a = &t[c];
			uint8_t all = a[0] ^ a[1] ^ a[2] ^ a[3];

			for (size_t i = 0; i < 4; i++) {
				/* The last round has no MixColumns. */
				uint8_t mix = r == AES_ROUNDS ? 0 :
					all ^ xtime(a[i] ^ a[(i + 1u) % 4u]);

				s[c + i] = a[i] ^ mix ^ rk[r * AES_BLOCK + c + i];
			}
		}
	}
	wipe(t, sizeof(t));
}

/* Double in GF(2^128), RFC 4493's subkey step. */
static void cmac_double(uint8_t b[AES_BLOCK])
{
	uint8_t carry = b[0] >> 7;

	for (size_t i = 0; i < AES_BLOCK - 1u; i++) {
		b[i] = (uint8_t)((b[i] << 1) | (b[i + 1] >> 7));
	}
	b[AES_BLOCK - 1u] = (uint8_t)((b[AES_BLOCK - 1u] << 1) ^ (carry * 0x87u));
}

/* AES-CMAC, RFC 4493. */
static void cmac(const uint8_t key[AES_BLOCK], const uint8_t *msg, size_t len,
		 uint8_t mac[AES_BLOCK])
{
	uint8_t rk[AES_RK_LEN];
	uint8_t sub[AES_BLOCK] = {0};

	aes_expand(rk, key);
	aes_block(rk, sub);
	cmac_double(sub);

	memset(mac, 0, AES_BLOCK);
	while (len > AES_BLOCK) {
		for (size_t i = 0; i < AES_BLOCK; i++) {
			mac[i] ^= msg[i];
		}
		aes_block(rk, mac);
		msg += AES_BLOCK;
		len -= AES_BLOCK;
	}
	/* The last block, 0..16 bytes: a short one is padded with 0x80 and
	 * takes the second subkey. */
	for (size_t i = 0; i < len; i++) {
		mac[i] ^= msg[i];
	}
	if (len < AES_BLOCK) {
		mac[len] ^= 0x80;
		cmac_double(sub);
	}
	for (size_t i = 0; i < AES_BLOCK; i++) {
		mac[i] ^= sub[i];
	}
	aes_block(rk, mac);

	wipe(rk, sizeof(rk));
	wipe(sub, sizeof(sub));
}

static void put_be32(uint8_t *p, uint32_t v)
{
	p[0] = (uint8_t)(v >> 24);
	p[1] = (uint8_t)(v >> 16);
	p[2] = (uint8_t)(v >> 8);
	p[3] = (uint8_t)v;
}

/* `len` is at most GDFU_SEAL_MAX_PLAIN; every caller here has checked. */
static void seal_tag(const struct gdfu_seal_keys *k, uint8_t type, uint32_t offset,
		     const uint8_t *body, size_t len, uint8_t tag[GDFU_SEAL_TAG_LEN])
{
	uint8_t msg[TAG_HEAD + GDFU_SEAL_MAX_PLAIN];
	uint8_t mac[AES_BLOCK];

	msg[0] = type;
	put_be32(&msg[1], offset);
	if (len) {
		memcpy(&msg[TAG_HEAD], body, len);
	}
	cmac(k->mac, msg, TAG_HEAD + len, mac);
	memcpy(tag, mac, GDFU_SEAL_TAG_LEN);
	wipe(mac, sizeof(mac));   /* the half that is not sent */
}

int gdfu_seal_start(const struct gdfu_seal_keys *k,
		    const uint8_t start[GDFU_START_PAYLOAD_LEN], uint8_t flags,
		    const uint8_t nonce[GDFU_SEAL_NONCE_LEN],
		    uint8_t out[GDFU_SEAL_START_LEN])
{
	const size_t body = GDFU_SEAL_START_LEN - GDFU_SEAL_TAG_LEN;

	if (flags & (uint8_t)~GDFU_SEAL_FLAG_FORCE) {
		return -1;
	}
	memcpy(out, start, GDFU_START_PAYLOAD_LEN);
	out[16] = flags;
	out[17] = out[18] = out[19] = 0;
	memcpy(&out[20], nonce, GDFU_SEAL_NONCE_LEN);
	seal_tag(k, GDFU_PKT_START, 0, out, body, &out[body]);
	return (int)GDFU_SEAL_START_LEN;
}

int gdfu_seal_data(const struct gdfu_seal_keys *k, uint32_t offset,
		   const uint8_t *plain, size_t len, uint8_t *out, size_t cap)
{
	uint8_t rk[AES_RK_LEN];
	uint8_t ks[AES_BLOCK];

	if (len == 0 || len > GDFU_SEAL_MAX_PLAIN || cap < len + GDFU_SEAL_TAG_LEN) {
		return -1;
	}
	aes_expand(rk, k->enc);
	for (size_t i = 0; i < len; i++) {
		if (i % AES_BLOCK == 0) {
			/* Counter block: offset[4] || 00 x 11 || block[1]. */
			memset(ks, 0, sizeof(ks));
			put_be32(ks, offset);
			ks[AES_BLOCK - 1u] = (uint8_t)(i / AES_BLOCK);
			aes_block(rk, ks);
		}
		out[i] = plain[i] ^ ks[i % AES_BLOCK];
	}
	wipe(rk, sizeof(rk));
	wipe(ks, sizeof(ks));

	seal_tag(k, GDFU_PKT_DATA, offset, out, len, &out[len]);
	return (int)(len + GDFU_SEAL_TAG_LEN);
}

void gdfu_seal_abort(const struct gdfu_seal_keys *k, uint8_t out[GDFU_SEAL_TAG_LEN])
{
	seal_tag(k, GDFU_PKT_ABORT, 0, NULL, 0, out);
}

void gdfu_seal_wipe(struct gdfu_seal_keys *k)
{
	wipe(k, sizeof(*k));
}
