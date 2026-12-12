/*
 * What each board needs, physically and in the browser, to be flashed by USB.
 *
 * `manifest.json` gives every board a `usb` method string, written by
 * web/tools/stage-firmware.mjs. This is the client's half of that agreement:
 * which browser API the method needs, what the user does to the hardware
 * first, and which artifact it writes. stage-firmware.test.mjs holds this
 * table and `USB_METHODS` in the stager to the same set of names.
 *
 * Two methods, for two kinds of board:
 *
 *  - **nRF52840 (`nordic-serial-dfu`)**: an Adafruit/OTAFIX bootloader. The
 *    application and the bootloader are different USB devices, so the port
 *    does not survive the 1200-baud reset into the bootloader; the flasher
 *    takes the new one if the browser already has permission for it, and
 *    asks the user to pick it once if not.
 *  - **ESP32-S3 (`esptool`)**: the ROM loader burned into the chip. The XIAO
 *    ESP32S3's USB is the USB-Serial-JTAG peripheral, which stays enumerated
 *    across a CPU reset, so flashing resets the board itself and the user
 *    presses nothing. The Heltec Wireless Stick Lite V3 reaches the chip
 *    through a CP2102 UART bridge, which also survives (the bridge is not
 *    the chip) and is reset through DTR/RTS the classic way; if the board
 *    has no working auto-reset, PRG + RST by hand is the fallback. The
 *    ThinkNode M5 is wired the same way through a CH340, and has no BOOT key
 *    on its case to fall back on.
 */

/** Artifact kinds an entry can offer. `parts` is a list of image+offset
 *  pairs, which is what a board with no single-file image needs. */
export const ARTIFACT = { HEX: "file", PARTS: "parts" };

export const FLASHERS = {
  "nordic-serial-dfu": {
    label: "Nordic serial DFU",
    api: "webserial",
    artifact: ARTIFACT.HEX,
    /* "a USB drive", not its name: the drive name and LED colour differ
     * per board, and the board's name is already on screen. */
    prepare: [
      "Plug the board in and pick its serial port when the browser asks. If " +
      "it is running firmware (this updater or MeshCore), flashing restarts " +
      "it into its bootloader by itself.",
      "The first time, the browser then asks once more: pick the bootloader's " +
      "port, which is a new USB device. It is remembered after that.",
      "Double-tap the RESET button if nothing answers: the bootloader's LED " +
      "pulses slowly and a USB drive appears, and you pick that port.",
    ],
    summary: "Writes through the Adafruit bootloader the board ships with. " +
             "Same bootloader as the drag-and-drop UF2 route, without the drag.",
    recovery: "If anything goes wrong the bootloader is untouched: double-tap " +
              "RESET again and either retry, or drop the .uf2 onto the drive.",
  },

  esptool: {
    label: "ESP32 ROM loader",
    api: "webserial",
    artifact: ARTIFACT.PARTS,
    prepare: [
      "Pick the board's serial port when the browser asks. That is the whole " +
      "of it: the board is put into download mode over the same port.",
    ],
    summary: "Talks to the ROM loader burned into the chip, which is the same " +
             "thing esptool.py talks to. It is the only way in on these boards.",
    recovery: "The ROM loader is in silicon and cannot be erased, so it is always " +
              "there. If the reset does not reach it, put the board in download " +
              "mode by hand and try again: hold BOOT (Heltec: PRG; Station G2: " +
              "Firmware Download), tap RESET (Station G2: Restart), release " +
              "BOOT. A board still running MeshCore's TinyUSB build (the Station " +
              "G2's) ignores the reset lines, so its first flash needs this. " +
              "The ThinkNode M5 has no BOOT key on its case (its side keys are " +
              "not GPIO0): its USB bridge's reset lines are the way in, so if they do " +
              "not reach it, try again with the device switched on and nothing " +
              "else holding the port open.",
  },
};

/** Every method string this client can actually speak. */
export const SUPPORTED_METHODS = Object.keys(FLASHERS);

export const flasherFor = (method) => FLASHERS[method] ?? null;

/**
 * Can this browser drive the given method at all?
 *
 * Chrome and Edge on desktop, in practice.
 */
export function apiAvailable(api) {
  if (typeof navigator === "undefined") return false;
  if (api === "webusb") return !!navigator.usb;
  if (api === "webserial") return !!navigator.serial;
  return false;
}

/** True when an entry names an artifact its method knows how to write. */
export function entryIsFlashable(entry) {
  const f = flasherFor(entry?.usb);
  if (!f) return false;
  return f.artifact === ARTIFACT.PARTS ? !!entry.parts?.length : !!entry.file;
}
