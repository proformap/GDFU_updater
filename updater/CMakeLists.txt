cmake_minimum_required(VERSION 3.20.0)

# Custom board definitions (Wio Tracker L1, the XIAO + Wio variant) live under
# boards/ in this directory.
list(APPEND BOARD_ROOT ${CMAKE_CURRENT_SOURCE_DIR})

find_package(Zephyr REQUIRED HINTS $ENV{ZEPHYR_BASE})

project(gdfu_updater LANGUAGES C VERSION 0.1.0)

target_sources(app PRIVATE
  src/main.c
  src/crash_record.c
  src/led.c
  src/storage.c
  src/upload_hook.c
  src/fsx_mgmt.c
  src/fsx_stream.c
  src/log_stream.c
  src/selfconfirm.c
  src/config.c
  src/battery.c
  src/battery_curve.c
  src/battery_status.c
  src/survey.c
  src/firmware_zip.c
  src/firmware_inspect.c
  src/firmware_map.c
  src/dfu_runner.c
  src/dfu_status.c
  src/dfu_transport.c
  src/ble_tx_power.c
  src/power_off.c
)

# The 1200-baud touch that reboots an nRF52840 into its UF2/serial-DFU
# bootloader. Needs the CDC ACM class.
if(CONFIG_SOC_NRF52840 AND CONFIG_USBD_CDC_ACM_CLASS)
  target_sources(app PRIVATE src/usb_dfu_touch.c)
endif()

target_include_directories(app PRIVATE src)

# Wio Tracker L1: display + joystick (see CONFIG_APP_UI in Kconfig).
if(CONFIG_APP_UI)
  target_sources(app PRIVATE
    src/ui.c
    src/ui_font.c
  )
endif()

target_sources_ifdef(CONFIG_APP_BT_PAIRING app PRIVATE src/pairing.c)
target_sources_ifdef(CONFIG_APP_SPLIT_FLASH app PRIVATE src/split_flash.c)
if(CONFIG_APP_FREEZE_WATCH)
  target_sources(app PRIVATE src/freeze_watch.c)
  # Kernel-private: the interrupt stack and what the interrupt entry saves.
  set_source_files_properties(src/freeze_watch.c PROPERTIES INCLUDE_DIRECTORIES
    "${ZEPHYR_BASE}/kernel/include;${ZEPHYR_BASE}/arch/xtensa/include")
endif()

# The ESP32-S3 Bluetooth driver (hal_espressif, esp32c3/bt.c) sets up the
# controller functions for encryption and others only if these names are
# defined. Zephyr has renamed them, so 4.4.0 to 4.4.2 skip that without a
# word, and bonded clients cannot reconnect (0x3d). Zephyr main has the new
# names since zephyrproject-rtos/zephyr#109304. Remove this with that update.
if(CONFIG_APP_BT_PAIRING AND CONFIG_SOC_SERIES_ESP32S3)
  zephyr_compile_definitions(
    CONFIG_BT_CTRL_BLE_ADV=1
    CONFIG_BT_CTRL_BLE_SCAN=1
    CONFIG_BT_CTRL_DTM_ENABLE=1
    CONFIG_BT_CTRL_BLE_MASTER=1
    CONFIG_BT_CTRL_BLE_SECURITY_ENABLE=1
  )
endif()

# Heltec T096: its ST7735 TFT, shown to ui.c as a 1-bit display.
target_sources_ifdef(CONFIG_APP_DISPLAY_MONO_TFT app PRIVATE src/display_mono_tft.c)
# ThinkNode M1: its 200x200 e-paper, shown to ui.c as a scaled 128x64.
target_sources_ifdef(CONFIG_APP_DISPLAY_MONO_SCALE app PRIVATE src/display_mono_scale.c)

# Boards with an enabled semtech,sx1262 node (CONFIG_APP_GDFU in Kconfig).
# gdfu_frame.c, gdfu_seal.c and link_meter.c carry no Zephyr headers so the host tests can
# compile them.
if(CONFIG_APP_GDFU)
  target_sources(app PRIVATE
    src/gdfu_frame.c
    src/gdfu_seal.c
    src/gdfu_keys.c
    src/sx1262_gfsk.c
    src/gdfu.c
    src/link_meter.c
    src/transport_gdfu.c
  )
endif()
