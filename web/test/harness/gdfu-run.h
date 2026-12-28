/* Between gdfu-run.c (updater, air, clock) and gdfu-run-node.c (the target). */
#pragma once
#include <stddef.h>
#include <stdint.h>

int64_t sim_uptime(void);

/* The node */
void node_begin(void);
uint32_t node_id(void);
int node_erases(void);
int node_activated(void);
const uint8_t *node_image(uint32_t *len);
int64_t node_next(void);                        /* when node_tick() is due */
void node_tick(void);
void node_rx(const uint8_t *raw, size_t len);

/* The air */
void node_tx(const uint8_t *raw, size_t len);
