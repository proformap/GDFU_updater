#!/usr/bin/env bash
# Build wrapper for the GDFU updater.
#
# Assumes the west workspace is initialized (see README §Development).
# Repo root == west workspace root; the app lives in ./updater/.
#
#   ./build.sh [<board>] [<command>] [west args...]
#
#   ./build.sh                 build the default board (wiol1)
#   ./build.sh rak4631         build one board
#   ./build.sh all             every board, continuing past failures
#   ./build.sh boards          list board names
#   ./build.sh rak4631 -p      pristine rebuild
#   ./build.sh wiol1 flash     how to flash it (UF2)
#   ./build.sh s3wio flash     west flash over esptool (ESP32-S3 boards)
#   ./build.sh merge           rebuild merged.hex/.uf2 (+ restage web/firmware/)
#   ./build.sh bump            bump VERSION_TWEAK + rebuild (for OTA testing)
#   ./build.sh menuconfig
#   ./build.sh rak4631 clean
#
# A fully-qualified target works too (`./build.sh rak4631/nrf52840`).

set -euo pipefail

BOARD_ENV="${BOARD:-}"
APP="updater"

# Short name -> Zephyr target. stage-firmware.test.mjs holds this table
# against build.yml's matrix: a board you can build here and that no release
# contains is the drift that matters. The first is the default and is built
# first by `all`.
BOARDS="
wiol1:wio_tracker_l1/nrf52840
rak4631:rak4631/nrf52840
nrf52wio:xiao_ble/nrf52840/wio
t096:heltec_t096/nrf52840
thinknode_m1:thinknode_m1/nrf52840
s3wio:xiao_esp32s3/esp32s3/procpu
wsl3:heltec_wireless_stick_lite_v3/esp32s3/procpu
v4r8:heltec_wifi_lora32_v4_r8/esp32s3/procpu
v4:heltec_wifi_lora32_v4/esp32s3/procpu
v3:heltec_wifi_lora32_v3/esp32s3/procpu
station_g2:station_g2/esp32s3/procpu
thinknode_m5:thinknode_m5/esp32s3/procpu
"

DEFAULT_BOARD="wio_tracker_l1/nrf52840"

board_slugs() { printf '%s\n' "${BOARDS}" | sed -n 's/^\([a-z0-9_]*\):.*/\1/p'; }
board_target() { printf '%s\n' "${BOARDS}" | sed -n "s/^$1://p"; }

is_board_token() {
  case "$1" in
    all) return 0 ;;
    */*) return 0 ;;
  esac
  [ -n "$(board_target "$1")" ]
}

resolve_board() {
  case "$1" in
    */*) printf '%s' "$1" ;;
    *)   local t; t="$(board_target "$1")"
         if [ -z "${t}" ]; then
           echo "error: unknown board '$1'" >&2
           echo "known: $(board_slugs | tr '\n' ' ')all" >&2
           exit 1
         fi
         printf '%s' "${t}" ;;
  esac
}

# One build directory per board: west will not reconfigure a directory for a
# different board. Underscores, because .gitignore carries `build_*/`.
set_build_dir() {
  if [ "${BOARD}" = "${DEFAULT_BOARD}" ]; then
    BUILD_DIR="${APP}/build"
  else
    BUILD_DIR="${APP}/build_$(printf '%s' "${BOARD}" | tr '/' '_')"
  fi
  BUILD_DIR="${BUILD_DIR_OVERRIDE:-${BUILD_DIR}}"
}

if [ ! -d ".west" ]; then
  echo "error: no .west/ at repo root — this workspace hasn't been initialized." >&2
  echo "run:   west init -l ${APP} && west update" >&2
  exit 1
fi

# Espressif boards need esptool >= 5.0.2 on PATH, and will not say so clearly.
#
# zephyr/soc/espressif/common/CMakeLists.txt invokes the bare name `esptool`
# in the post-build step, so a wrong version passes the configure check and
# fails after both images have linked ("unrecognized arguments:
# --flash-mode ..." is esptool 4.x handed 5.x's options; PlatformIO's pinned
# 4.x is the usual cause). An esptool already on PATH that is new enough is
# used as it is; otherwise one is installed into a venv at the repo root and
# put first, never into whatever Python happens to be active.
ESPTOOL_VENV=".venv-esptool"

is_espressif() {
  case "${BOARD}" in *esp32*|heltec_wireless_stick_lite_v3/*) return 0 ;; *) return 1 ;; esac
}

esptool_ok() {
  local v
  v=$("$1" version 2>/dev/null | sed -n 's/^esptool v\([0-9]*\)\.\([0-9]*\)\.\([0-9]*\).*/\1 \2 \3/p' | head -1)
  [ -n "${v}" ] || return 1
  set -- ${v}
  [ "$1" -gt 5 ] || { [ "$1" -eq 5 ] && { [ "$2" -gt 0 ] || [ "$3" -ge 2 ]; }; }
}

ensure_esptool() {
  is_espressif || return 0
  if command -v esptool >/dev/null 2>&1 && esptool_ok "$(command -v esptool)"; then
    return 0
  fi
  if [ ! -x "${ESPTOOL_VENV}/bin/esptool" ]; then
    echo "note: creating ${ESPTOOL_VENV} (esptool >= 5.0.2, required by the Espressif build)"
    python3 -m venv "${ESPTOOL_VENV}" \
      && "${ESPTOOL_VENV}/bin/pip" install --quiet --upgrade "esptool>=5.0.2" || {
      echo "error: could not install esptool>=5.0.2 into ${ESPTOOL_VENV}; install it yourself" >&2
      exit 1
    }
  fi
  PATH="$(cd "${ESPTOOL_VENV}/bin" && pwd):${PATH}"
  export PATH
}

# MCUboot + the signed application in one file, with overlap detection, then
# the same as UF2 for the board's bootloader, then restage web/firmware/.
merge_hex() {
  # Not on Espressif. An ESP32 ELF carries *virtual* addresses (IRAM/DRAM at
  # 0x3fcb..., 0x403d...), so merging the two hex files gives a "merged.hex"
  # spanning a gigabyte that no tool would ever load. The flashable artifacts
  # are the two .bin files esptool's elf2image builds, written at the offsets
  # the partition table gives (web/tools/stage-firmware.mjs PART_LAYOUT).
  if is_espressif; then
    esp_offset() {
      local cfg="${BUILD_DIR}/$1/zephyr/.config"
      [ -f "${cfg}" ] && sed -n 's/^CONFIG_FLASH_LOAD_OFFSET=\(.*\)/\1/p' "${cfg}"
    }
    echo "  ${BUILD_DIR}/mcuboot/zephyr/zephyr.bin        -> flash at $(esp_offset mcuboot)"
    echo "  ${BUILD_DIR}/updater/zephyr/zephyr.signed.bin -> flash at $(esp_offset updater) (slot0)"
    echo "  (no merged.hex on Espressif)"
    restage
    return 0
  fi
  # A board whose sysbuild turns MCUboot off (the Heltec T096: no room for a
  # second slot) has one image, unsigned, linked where the UF2 bootloader
  # starts it. merged.hex is then that image, so the UF2, the serial-DFU
  # flasher and the stager see the same file name on every nRF52840 board.
  # Asked of the build's own sysbuild .config, so a stale mcuboot/ directory
  # from an earlier configuration cannot be merged in.
  if ! grep -q '^SB_CONFIG_BOOTLOADER_MCUBOOT=y' "${BUILD_DIR}/zephyr/.config" 2>/dev/null; then
    local only="${BUILD_DIR}/updater/zephyr/zephyr.hex"
    [ -f "${only}" ] || return 0
    rm -f "${BUILD_DIR}/dfu_application.zip"   # none from this build; never stage an old one
    cp "${only}" "${BUILD_DIR}/merged.hex"
    echo "  ${BUILD_DIR}/merged.hex: the application alone (no MCUboot on this board)"
    merge_uf2
    restage
    return 0
  fi
  local mcuboot="${BUILD_DIR}/mcuboot/zephyr/zephyr.hex"
  local app="${BUILD_DIR}/updater/zephyr/zephyr.signed.hex"
  [ -f "${mcuboot}" ] && [ -f "${app}" ] || return 0
  python3 "${APP}/tools/merge_hex.py" "${BUILD_DIR}/merged.hex" "${mcuboot}" "${app}"
  merge_uf2
  restage
}

# The family ID is read from the build's .config, never written here.
merge_uf2() {
  local cfg="${BUILD_DIR}/updater/zephyr/.config"
  [ -f "${cfg}" ] && [ -f "${BUILD_DIR}/merged.hex" ] || return 0
  grep -q '^CONFIG_BUILD_OUTPUT_UF2=y' "${cfg}" || return 0

  local family
  family=$(sed -n 's/^CONFIG_BUILD_OUTPUT_UF2_FAMILY_ID="\(.*\)"/\1/p' "${cfg}")
  if [ -z "${family}" ]; then
    echo "warning: board wants UF2 but declares no family ID — skipping merged.uf2" >&2
    return 0
  fi
  python3 zephyr/scripts/build/uf2conv.py "${BUILD_DIR}/merged.hex" \
    -f "${family}" -c -o "${BUILD_DIR}/merged.uf2" >/dev/null
  echo "  ${BUILD_DIR}/merged.uf2: $(wc -c < "${BUILD_DIR}/merged.uf2" | tr -d ' ') bytes, family ${family}"
}

# Every build restages web/firmware/ (once it exists), so the web client's
# "Flash newest" serves what was last built, never a stale artifact.
restage() {
  local dir="web/firmware"
  [ -d "${dir}" ] || return 0
  command -v node >/dev/null 2>&1 || {
    echo "warning: ${dir} exists but node is missing — it is now STALE" >&2
    return 0
  }
  node web/tools/stage-firmware.mjs \
    --board "${BOARD}" --build-dir "${BUILD_DIR}" --out "${dir}"
}

run_one() {
  case "${1:-build}" in
    build)
      shift || true
      ensure_esptool
      # `|| return 1`: under `if ! run_one`, set -e is suspended, and a failed
      # build that reached merge_hex would restage the previous artifacts.
      west build -b "${BOARD}" "${APP}" --build-dir "${BUILD_DIR}" "$@" || return 1
      merge_hex
      ;;
    merge)
      merge_hex
      ;;
    bump)
      V="${APP}/VERSION"
      old=$(sed -n 's/^VERSION_TWEAK = \([0-9]*\).*/\1/p' "${V}")
      new=$(( old + 1 ))
      sed -i.bak "s/^VERSION_TWEAK = ${old}/VERSION_TWEAK = ${new}/" "${V}" && rm -f "${V}.bak"
      echo "VERSION_TWEAK ${old} -> ${new}"
      ensure_esptool
      west build -b "${BOARD}" "${APP}" --build-dir "${BUILD_DIR}" || return 1
      merge_hex
      ;;
    flash)
      if is_espressif; then
        ensure_esptool
        echo "Put the board in download mode if it does not respond:"
        echo "  XIAO ESP32S3: hold BOOT, tap RESET, release BOOT"
        echo "  Heltec WSL3:  hold PRG, tap RST, release PRG"
        echo "  Heltec V4:    hold PRG (BOOT), tap RST, release PRG"
        echo "  ThinkNode M5: no BOOT key on the case; the CH340's DTR/RTS reach the ROM"
        shift || true
        west flash --build-dir "${BUILD_DIR}" "$@"
        exit 0
      fi
      if [ ! -f "${BUILD_DIR}/merged.uf2" ]; then
        echo "error: ${BUILD_DIR}/merged.uf2 not found — build first" >&2
        exit 1
      fi
      echo "These boards flash by UF2:"
      echo "  1. double-tap RESET — a USB drive appears"
      echo "  2. cp ${BUILD_DIR}/merged.uf2 /Volumes/<that drive>/"
      echo "The board reboots into the new firmware on its own."
      echo "Or use the web client's Flash updater (serial DFU)."
      ;;
    menuconfig|guiconfig)
      west build -t "$1" --build-dir "${BUILD_DIR}"
      ;;
    clean)
      rm -rf "${BUILD_DIR}"
      ;;
    *)
      west build -b "${BOARD}" "${APP}" --build-dir "${BUILD_DIR}" "$@" || return 1
      merge_hex
      ;;
  esac
}

if [ "${1:-}" = "boards" ]; then
  printf 'known boards (first is the default):\n\n'
  board_slugs | while read -r slug; do
    [ -z "${slug}" ] && continue
    printf '  %-9s %s\n' "${slug}" "$(board_target "${slug}")"
  done
  printf '\n  all       every board above, in that order\n'
  exit 0
fi

is_command() {
  case "$1" in
    build|merge|bump|flash|menuconfig|guiconfig|clean|boards) return 0 ;;
    -*) return 0 ;;   # west passthrough: -p, -t <target>, ...
  esac
  return 1
}

SELECTED=""
if [ $# -gt 0 ]; then
  if is_board_token "$1"; then
    SELECTED="$1"
    shift
  elif ! is_command "$1"; then
    echo "error: '$1' is neither a board nor a command." >&2
    echo "       boards:   $(board_slugs | tr '\n' ' ')all" >&2
    echo "       commands: build merge bump flash menuconfig clean boards" >&2
    exit 1
  fi
fi

if [ "${SELECTED}" = "all" ]; then
  case "${1:-build}" in
    flash|menuconfig|guiconfig)
      echo "error: '$1' needs one board, not 'all'." >&2
      exit 1
      ;;
  esac

  failed=""
  for slug in $(board_slugs); do
    BOARD="$(resolve_board "${slug}")"
    set_build_dir
    printf '\n=== %s (%s) ===\n' "${slug}" "${BOARD}"
    if ! run_one "$@"; then
      failed="${failed} ${slug}"
    fi
  done
  if [ -n "${failed}" ]; then
    printf '\nFAILED:%s\n' "${failed}" >&2
    exit 1
  fi
  printf '\nall boards ok\n'
  exit 0
fi

BOARD="${SELECTED:+$(resolve_board "${SELECTED}")}"
BOARD="${BOARD:-${BOARD_ENV:-${DEFAULT_BOARD}}}"
set_build_dir
run_one "$@"
