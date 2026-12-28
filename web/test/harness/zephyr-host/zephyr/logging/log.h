#pragma once
#include <stdio.h>
#define LOG_MODULE_REGISTER(...) struct log_module_unused
#define LOG_ERR(f, ...) fprintf(stderr, "E " f "\n", ##__VA_ARGS__)
#define LOG_WRN(f, ...) fprintf(stderr, "W " f "\n", ##__VA_ARGS__)
#define LOG_INF(f, ...) fprintf(stderr, "I " f "\n", ##__VA_ARGS__)
