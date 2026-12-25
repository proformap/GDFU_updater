/* Between the simulated updater (gdfu-run.c) and a node. Raw frames only, so
 * the node behind it can be any implementation. */
#pragma once
#include <stddef.h>
#include <stdint.h>

/* ---- the node provides ---- */
void node_begin(int has_key);
void node_rx(const uint8_t *raw, size_t len);   /* a frame arrives */
int64_t node_next(void);                        /* when it wants node_tick() */
void node_tick(void);
/* The client's half: session keys from the key both sides share. */
void node_derive(const uint8_t challenge[16], const uint8_t nonce[8],
		 uint32_t id, uint8_t enc[16], uint8_t mac[16]);
uint32_t node_id(void);
int node_erases(void);
/* Plain bytes flashed since the last erase, and whether it activated them. */
const uint8_t *node_image(uint32_t *len);
int node_activated(void);

/* ---- the harness provides ---- */
int64_t sim_uptime(void);
void node_tx(const uint8_t *raw, size_t len);
int node_flash_fails(void);                     /* asked once per image write */
