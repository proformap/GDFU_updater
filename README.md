# GDFU Updater

Updates the firmware of a MeshCore device you cannot easily reach, such as a
repeater on a roof, a mast or a hilltop, over sub-GHz radio.

<p align="center">
  <img src="img/tracker_l1_updating.jpeg" alt="Wio Tracker L1 updating a target" width="480">
</p>

The updater is a small LoRa board that stores firmware packages. Carry it
into radio range of the target, by drone or on foot, and it flashes the
target over **GDFU**: Nordic Legacy DFU carried on GFSK by the updater's
SX1262. You do not need a laptop in the field: manage it from a phone over
Bluetooth, or set it to flash on its own when it powers up.

This is a fork of [Drone MeshCore Updater](https://github.com/recrof/drone_meshcore_updater)
that keeps only the GDFU path, so that it can be brought up on more radio
boards. The parent also flashes over Bluetooth and WiFi. Neither project is
an official MeshCore one.

This repository is in turn a fork of
[recrof/GDFU_updater](https://github.com/recrof/GDFU_updater), adding
power-off, a battery reading that works on later Heltec V3 boards, updates
for [nodes with a key](#nodes-with-a-key), and more patience with a weak
signal. Its web client and releases are published from here.

## What it can update

nRF52 MeshCore nodes running the [GDFU bootloader](https://github.com/jbrazio/gdfu),
with a Nordic legacy DFU `.zip` package. The target's bootloader must be
built for the same frequency profile as the updater's `gdfu_profile`.

## Updater boards

| board | storage for packages | status |
|---|---|---|
| Seeed Wio Tracker L1 / L1 Pro | 2 MB | GDFU proven to a RAK3401; on-device screen and joystick UI |
| RAK4631 (optional RAK15001 flash module) | 2 MB (external) or 544 KB (internal fallback) | verified on hardware (with and without RAK15001); updated over USB only |
| Seeed XIAO nRF52840 + Wio-SX1262 | 2 MB | verified on hardware |
| Seeed XIAO ESP32S3 + Wio-SX1262 | 4.3 MB (internal flash) | verified on hardware (GDFU works) |
| Heltec Wireless Stick Lite V3 (WSL3) | 4.3 MB (internal flash) | verified on hardware (GDFU works) |
| Heltec WiFi LoRa 32 V4 (R8 variant) | 12.3 MB (internal flash) | verified on hardware (GDFU works); on-device screen and one-button UI |
| Heltec WiFi LoRa 32 V4 (V4.2 and V4.3) | 12.3 MB (internal flash) | builds; **not tested on hardware** |
| Heltec Mesh Node T096 | 528 KB (internal flash): one package at a time | boots on hardware (radio, BLE, filesystem, battery); screen, button and GDFU not yet tried. Updated over USB only |
| Elecrow ThinkNode M1 | 2 MB | verified on hardware (GDFU works); e-paper screen and two-button UI |
| Heltec WiFi LoRa 32 V3 | 4.3 MB (internal flash) | verified on hardware (GDFU works); screen and one-button UI only tried on a WSL3 with an SSD1306 module wired in |
| B&Q Consulting Station G2 | 12.3 MB (internal flash) | boots on hardware (radio, BLE, filesystem, screen driver); screen content, button and GDFU not yet tried. **About 1 W at the antenna at the lowest setting** (see below); no battery gauge, no status LED |
| Elecrow ThinkNode M5 | 2.3 MB (internal flash) | verified on hardware (GDFU works); e-paper screen and two-button UI, as the ThinkNode M1 |

- **Bluetooth is for management only:** uploading packages, editing config,
  reading logs and starting runs from the web client.
- **The Wio Tracker L1 works without a phone:**
  1. Pick a target with the joystick.
  2. Pick a file.
  3. Confirm, and watch the progress on the screen.
- **So do the Heltec V4, V3, T096 and Station G2 boards, with their one button:** a short press moves to
  the next line, a press held for 0.6 s selects it. Lists end in a
  "< Back" line; a running flash stops with two holds. The target list
  ends in "Power off" (see [Power off](#power-off)).
- **The ThinkNode M1 and M5 work the same way on their e-paper screens:**
  the page key (M5: Next Page) taps and holds as above, and the other key
  (M1: function, M5: Previous Page) selects in one press.
  The screen refreshes at most every 2 s on its own (at once after a key),
  flashes clean every 30 updates and when a run ends, and keeps the result
  on screen with the power off.
- **The Station G2 has a 35 dBm amplifier.** At `gdfu_tx_power=10`, the
  lowest the protocol allows, it puts about 30-31 dBm (1 W) into the antenna
  when powered from 15 V USB-PD or a 9-19 V supply. Check that this is lawful
  in your band before using it. The updater never drives the amplifier past
  its 19 dBm input limit. On a plain 5 V USB port the amplifier is unpowered
  (only the red LED is lit).

## Quick start

Everything happens in **[the web client](https://proformap.github.io/GDFU_updater/)**:

- **Browser:** Chrome or Edge on desktop or Android. Firefox and Safari have
  no Web Bluetooth. On an iPhone, use the Bluefy browser: updating a
  node with a key and updating the updater itself were tried there. Keep the
  display on while something is sent; a sleeping phone pauses it.
- **Install:** none needed. It is a PWA: install it from the browser and it
  works offline.
- **Flashing the updater itself** (step 1) uses Web Serial, so it works only
  in **desktop** Chrome or Edge.

### 1. Put the updater firmware on the board

1. Plug the board into USB.
2. Either:
   - open the web client, press **Flash updater**, pick your board and the
     serial port, and press **Flash newest**. This downloads the release,
     checks its digest, writes it and restarts the board. If the board is
     running firmware (this updater or MeshCore), it is restarted into its
     bootloader first. The first time, the browser then asks you to pick the
     bootloader's port once more; it remembers it after that. Or:
   - double-tap **RESET** (the LED pulses and a USB drive appears) and drop
     `merged.uf2` from the [latest release](https://github.com/proformap/GDFU_updater/releases)
     onto that drive.

A failed write cannot brick the board: the UF2 bootloader is never
overwritten and always accepts a `.uf2`. Repeat the same steps.

**The ESP32-S3 boards (XIAO ESP32S3, Heltec WSL3, Heltec V3, Heltec V4, Heltec V4 R8, Station G2, ThinkNode M5) have no UF2 drive.**
Use the web client's **Flash updater**: it resets the board into the chip's
ROM loader itself, writes the bootloader and application at their offsets,
checks each with an MD5 read-back, and restarts the board. Nothing to press.
If the reset does not reach the chip, hold BOOT (Heltec: PRG; Station G2:
Firmware Download), tap RESET (Station G2: Restart), release BOOT, and try
again. A Station G2 still running MeshCore always needs this the first time:
MeshCore's USB stack on that board ignores the reset. The ThinkNode M5 has
no BOOT key on its case (Elecrow's manual lists none), so the reset through
its USB bridge is the only way in from outside (it worked on the unit here). Or, from a build tree, `./build.sh s3wio flash`,
`./build.sh wsl3 flash`, `./build.sh v4r8 flash`, `./build.sh v4 flash`, `./build.sh v3 flash`, `./build.sh station_g2 flash` or `./build.sh thinknode_m5 flash` (needs esptool 5.0.2 or newer). The ROM loader is
in silicon, so a bad write is recoverable the same way. This route has not
been exercised on hardware.

### 2. Load packages onto it

1. Press **Connect** and pick the updater. It advertises as, for example,
   `Wio Tracker L1 Updater`. If it asks for a code, see
   [Bluetooth pairing](#bluetooth-pairing).
2. **Upload** the `.zip` packages you will flash to targets. The client
   refuses:
   - a compressed or corrupt ZIP;
   - a `.dat`/`.bin` pair from different builds;
   - a bare `.bin`, `.hex` or `.uf2`;
   - this project's own `dfu_application.zip`.

### 3. Flash a target

- **Scan** lists every GDFU target the updater can hear, with its ID and
  signal strength. Press **Flash…** next to a target, choose the file, check
  both once more and press **Start update**.
- **Flash** next to a file opens the same list with the file already chosen,
  so only the target is left to pick. A target that is not in update mode yet
  appears in the list as soon as the updater hears it.
- You choose the target yourself in both cases, so `min_rssi` and
  `ble_firmware_mapping` do not apply. The last step warns about a weak signal.
- **Auto flash** chooses the file by the target's name (`GDFU <board> <id>`),
  using the rules in `ble_firmware_mapping` (under **Config**). Use it when
  one updater carries firmware for several kinds of device.
- **Unattended:** set `auto_flash=1` in Config, and the updater starts
  listening as soon as it has power, with no phone in range. This is the
  setting for a drone flight. It needs `ble_firmware_mapping`.

During a run, a banner shows the step, the target, progress and speed, and
the attempt number, whether or not the browser started the run. While a node is
being updated, the page locks what could break it off, such as **Reboot**,
**Update updater**, **Upload** and deleting files. The LED
blinks during a run, is solid when it has finished, and has its own pattern
for a failure.

**Bootloader packages** (SoftDevice + bootloader) erase the target's
application, and a GDFU target has the same name afterwards, so auto-flash
cannot pick a different file for the second step. Flash a bootloader package
by hand from the file list, then the application.

### Nodes with a key

A node can have a key. It then takes firmware by radio only from someone who
has this key. **This needs a bootloader with support for node keys, which is
not released yet.** Nodes without a key are updated as before.

The scanner marks nodes with a key as **KEY**.

1. Choose the node and the file, as above.
2. Enter the key in the last step. The form works with password managers: user name = node ID,
   password = key.
3. Keep the page open and connected until the update ends. Each new attempt
   needs the key again, and the page supplies it.

The key stays in the browser. It is not stored and not sent to the updater,
which only gets keys for one attempt.

**Auto flash** cannot update such a node. If the updater picks one, the node
refuses, nothing is erased, and the run ends.

What the key does not do:

- It does not protect against someone who has the node in hand. Firmware over
  USB does not ask for the key.
- Jamming can still interrupt an update. The node may then have no
  application until a later update succeeds.
- Without [Bluetooth pairing](#bluetooth-pairing), the link to the updater is
  not encrypted. Someone nearby who records it during an update can disturb or
  replace that one update. They do not learn the node's key.

### Bluetooth pairing

**On for every board.** The ESP32-S3 boards have it since v1.5, the nRF52840
boards (RAK4631, Heltec T096, Wio Tracker L1, XIAO nRF52840, ThinkNode M1) since
the version after v1.6.

Updaters with older firmware connect without pairing. Anyone nearby can then
connect to them or listen in, and the web client marks them **Not protected**.

With pairing, only paired phones and computers can use the updater, and the
link is encrypted. Each one is paired once:

1. Press **Connect** and pick the updater.
2. The updater and your phone or computer show the same six digits. Confirm in
   the window that opens, and hold the updater's button (tap it for no). On the
   Wio Tracker L1, press the joystick (left for no). If the window asks for the
   digits instead, type them in.
3. The code is good for one try and about 30 seconds.

**Boards without a display** (XIAO ESP32S3, Wireless Stick Lite V3, RAK4631,
XIAO nRF52840) show the code over USB, and you type it in: connect the updater
to the computer, open **Where do I find it?** on the page and press **Show the code from USB**, then press
**Connect**. A serial monitor at 115200 baud works too.

| Problem | What to do |
|---|---|
| Wrong code, or the window was cancelled | Press **Connect** again. There is a new code. |
| Refused without a window | The updater no longer knows this device. Forget the updater in the Bluetooth settings of your phone or computer, then connect again. |
| The updater is not in the list, though it is on | It may still be connected to another device, or to this computer after it was asleep. Press **Connect again** if the page offers it. Otherwise quit the browser completely, not only the tab. |
| A phone or computer should lose access | **Forget devices** on the page, or **Paired devices** on the updater's display. This forgets all of them. |

The updater remembers up to four devices; a fifth replaces the oldest.

**Updating from firmware without pairing over Bluetooth:** pair right after the
update. The new firmware is kept only once a paired device has connected; until
then the next restart brings the old one back. Have a USB cable ready for a board
without a display.

What pairing does not do: someone who has the updater in hand and a USB cable
can read the stored Bluetooth keys, or install other firmware.

Tried with a Heltec V3 only, in Brave on a Mac and in Bluefy on an iPhone. **Not
yet tried on any nRF52840 board.** The settings are in `updater/prj.conf`.

**Heltec T096:** the first update to firmware with pairing erases the stored
package, the logs and `config.txt`. Pairing needs some of their space. Save
`config.txt` first.

### 4. When something goes wrong

- **Log** reads the updater's log files (`/lfs1/LOG.0000`–`LOG.0002`).
  **Watch log** on the banner streams it live. If the updater crashed, the
  next boot's log names the thread and the address. After every try of an
  update, lines starting with `summary:` give its result in numbers. For every
  single loss and signal value, tick **Detailed log for this update** when you
  start it.
- **Scan** tells "out of range" from "wrong frequency" from "no rule for
  this name": all three report "no target found".
- **Config** edits `/lfs1/config.txt`. Each key is explained behind its (i);
  invalid values are blocked. The file is re-read before every attempt.
- **Update over Bluetooth** updates the updater itself. It refuses an image
  built for a different board, and if the new image cannot bring Bluetooth
  up, the previous one comes back at the next reset. Not on the RAK4631 or
  Heltec T096: internal flash is reserved for LittleFS instead of a second
  slot, so they are updated over USB, which keeps their packages.

The updater speaks standard SMP, so Nordic's
[nRF Connect Device Manager](https://play.google.com/store/apps/details?id=no.nordicsemi.android.mcumgr)
can transfer files too.

### Power

Away from a computer the board needs 5 V on USB-C or a LiPo cell.

- **USB power bank:** pick one with a low-current mode. Most switch off
  below a minimum load after 10–30 s, and the updater draws only a few
  milliamps between transfers.
- **LiPo cell:** check the polarity; the pads have no reverse protection.
  `fast_charge=1` raises the XIAO nRF52840's charge current from 50 to
  100 mA.
- **Heltec WiFi LoRa 32 V3 battery reading:** the switch in front of its
  battery divider (GPIO37) is driven the opposite way on later revisions
  (V3.2 on). The updater works out which way on the first reading and logs
  it at boot (`battery: divider gate on = high ...`). A reading near 0 mV
  with a cell plugged in means that detection failed; please report the
  boot log and the revision printed on the board.

#### Power off

A board on a LiPo with no power switch keeps draining it while it waits.
**Power off** puts it into the lowest-power state its chip has until you
wake it:

- **From the web client:** the **Power off** button, next to Reboot. It asks
  first, closes the scanner if it is open, and is disabled while a DFU or a
  transfer (upload, download, config save) runs.
  The Bluetooth link drops about 0.75 s later; that is the expected result.
- **From the screen:** the last line of the target list is **Power off**.
  Select it, then confirm (one-button boards: tap to *Power off*, hold;
  joystick: press). Let go of the button when the screen says so: a key
  still held down would wake the board straight away. After 10 s it goes
  off anyway, and then only RESET wakes it.
- **Refused while busy:** during a DFU; while the web client's scanner is
  running (stop it and try again); and while a file or an updater image is
  being uploaded, over any route (the web client, or SMP from nRF Connect
  Device Manager), until 5 s after the last chunk. Once a power-off is
  under way, new uploads are refused instead. The screen's own background
  listening for targets does not count; power-off stops it. There is no
  automatic power-off: the board goes off only when asked.

Before going off it drops the Bluetooth link, puts the SX1262 to sleep,
switches off the LEDs and the display, and switches off the rails a GPIO
controls (Vext on the Heltec V3, the battery-divider gate).

| board | chip state | wake with |
|---|---|---|
| Heltec WiFi LoRa 32 V3 | ESP32-S3 deep sleep | **PRG** or **RST** |
| Heltec WiFi LoRa 32 V4, V4 R8, Wireless Stick Lite V3 | ESP32-S3 deep sleep | PRG or RST |
| Elecrow ThinkNode M5 | ESP32-S3 deep sleep | Next Page or RESET |
| B&Q Station G2 | ESP32-S3 deep sleep | RESET only (its key is on GPIO38, not an RTC pad) |
| Seeed XIAO ESP32S3 + Wio-SX1262 | ESP32-S3 deep sleep | RESET only (no user key in its devicetree) |
| Seeed Wio Tracker L1, Heltec T096 | nRF52840 System OFF | the user button or RESET |
| Elecrow ThinkNode M1 | nRF52840 System OFF | the page button or RESET |
| RAK4631, XIAO nRF52840 + Wio-SX1262 | nRF52840 System OFF | RESET only (no user key) |

The wake key is whatever the board's devicetree calls `sw0`.

A wake is a full restart, as after RESET. The web client's log and the
screen name the wake key the firmware found. **Tried on hardware on the
Heltec V3 only** (power off from the web client and from the menu, wake with
PRG and with RST); the other rows follow from each board's devicetree.

Things to know:

- **ESP32-S3:** the wake key must sit on an RTC pad (GPIO0–21); the
  firmware checks, and says "RESET only" when it does not. Opening a serial
  monitor on a board whose USB-serial chip drives EN (the V3's CP2102) also
  resets it, and that wakes it too.
- **ThinkNode M1:** its peripheral rail is marked always-on and is left on,
  so the flash, radio and e-paper stay powered (the radio asleep). The
  e-paper shows "Powered off" and how to wake the board.
- **A blank screen is not "off".** The display blanks after 120 s without
  a key press (`CONFIG_APP_UI_BLANK_S`) while the board keeps running; any
  key brings it back. After a power-off the LED stops blinking too.
- **Old firmware** answers the web client's Power off with "not supported";
  update the updater first.

## Configuration

`/lfs1/config.txt` is created with defaults on first boot. The name is
lowercase; the filesystem is case-sensitive. A `config.txt` from the parent
project works here: keys this build does not know are kept and ignored.

| key | default | what it does |
|---|---|---|
| `gdfu_profile` | 2 | Frequency: 1 = 433.175 MHz, 2 = 864.100 MHz, 3 = 915.000 MHz. Must match the target's bootloader; a mismatch looks exactly like "no target found". |
| `gdfu_tx_power` | 10 dBm | SX1262 output, 10–22 dBm, before any external amplifier. The target is told to use the same power. Going above 10 is a regulatory decision for your band. |
| `link_rate` | 1 | Values per second for the signal of the link during an update, 0–5, shown in the web client. The log gets one line every 10 s. 0 turns both off. |
| `auto_flash` | 0 | Start a run on power-up, with no client. Needs `ble_firmware_mapping`. |
| `ble_firmware_mapping` | empty | Rules from target name to file, e.g. `rak4631:rak4631*.zip \| xiao:xiao_*.zip`. The first rule whose name part occurs in `GDFU <board> <id>` wins; `*` and `?` work in the file part, and if several files match, the last in alphabetical order wins. The name is the parent project's. |
| `min_rssi` | −75 dBm | Ignore weaker beacons. Does not apply to a target picked in the scanner. |
| `retries`, `scan_timeout` | 5, 0 | Attempts per run, and seconds to listen (0 listens until stopped). |
| `retry_cooldown`, `wedge_cooldown` | 5, 10 s | Pauses between attempts. |
| `ble_tx_power` | 8 dBm | Bluetooth power for the management link only. |
| `fast_charge` | 0 | Higher charge current where the board offers one. |

## Development

### Setup

This repository is also the west workspace root. The application and
`west.yml` are in `updater/`; `west update` puts Zephyr, NCS, MCUboot and the
modules beside it, all gitignored. It needs **nRF Connect SDK v3.4.0** and
the Zephyr SDK.

```bash
git clone https://github.com/proformap/GDFU_updater.git
cd GDFU_updater
west init -l updater
west update --narrow -o=--depth=1
```

The ESP32-S3 boards also need Espressif's HAL and its radio blobs, which NCS
leaves out of its manifest; `updater/west.yml` adds the HAL, and the blobs
come with `west blobs fetch hal_espressif`. Their toolchain is in the Zephyr
SDK (`xtensa-espressif_esp32s3_zephyr-elf`).

Install the toolchain with Nordic's
[installation guide](https://docs.nordicsemi.com/bundle/ncs-latest/page/nrf/installation/install_ncs.html)
or the nRF Connect for VS Code extension.

### Build and flash

```bash
./build.sh boards            # list board short names
./build.sh                   # default board: Wio Tracker L1 (wiol1)
./build.sh rak4631           # one board: wiol1 rak4631 nrf52wio t096 thinknode_m1 s3wio wsl3 v4r8 v4 v3 station_g2 thinknode_m5
./build.sh all               # every board, continuing past failures
./build.sh rak4631 -p        # pristine build
./build.sh bump              # raise the version, to test an OTA update
./build.sh menuconfig
```

Each board builds in `updater/build_<target>/`; the default board in
`updater/build/`. To flash, double-tap RESET and copy `merged.uf2` to the
drive (`./build.sh flash` prints the path).

**Every build also restages `web/firmware/`.** Serve `web/` locally and
**Flash newest** writes your build, not the release.

| output | use |
|---|---|
| `merged.hex` | Bootloader + application. |
| `merged.uf2` | The same as UF2, for the board's USB drive. |
| `mcuboot/zephyr/zephyr.bin`, `updater/zephyr/zephyr.signed.bin` | ESP32-S3 boards only, in place of `merged.hex`: the bootloader and the application, written at the offsets in `updater/esp32s3_partitions.dtsi`. |
| `dfu_application.zip` | Updates the updater over Bluetooth. **Not** a package for targets. |

### Adding a radio board

A board needs, at minimum:

- an enabled `semtech,sx1262` node (with `CONFIG_APP_GDFU` depending on it,
  GDFU is silently absent without one);
- `updater/boards/<target>.conf` and `.overlay` (exact qualified target, no
  inheritance), with its own `CONFIG_BT_DEVICE_NAME`;
- `updater/sysbuild/mcuboot_<board>.overlay` with the MCUboot partition
  geometry (the build stops without it);
- rows in `build.sh`'s `BOARDS`, `build.yml`'s matrix, and `USB_METHODS` /
  `BOARD_LABELS` in the web client.

`web/test/stage-firmware.test.mjs` fails until those tables agree.

### Web client

`web/` is a Vue 3 app with no build step: plain ES modules and a vendored
Vue. Serve the folder over HTTPS or from `localhost`; Web Bluetooth does not
work from `file://`. `node web/tools/build-single.mjs` writes a one-file
`web/dist/updater.html`.

```bash
for f in web/test/*.test.mjs; do node "$f"; done
```

Many tests check that firmware and client agree: command IDs, enums, config
ranges and partition offsets. Some compile firmware sources on the host.

### Releases

```bash
gh release create v1.0 --target main --title "v1.0" --notes-file notes.txt
```

GitHub Actions builds every board, attaches the artifacts to the release,
and publishes the web client with that release's firmware. The version comes
from the tag: `v1.0` ships `1.0.0`.

### Repository layout

```
updater/                  Zephyr application (west manifest in west.yml)
  src/                    firmware sources
  boards/                 per-board overlays and .conf; custom board definitions
  sysbuild/               MCUboot configuration per board
  tools/                  merge_hex.py, version stamping
web/                      web client (Vue 3, no build step, PWA)
  js/lib/                 protocols: SMP, serial DFU, config schema, firmware inspection
  js/components/          UI
  test/                   node tests
  tools/                  firmware staging, single-file build
.github/workflows/        build.yml (firmware, releases), web.yml (tests, Pages)
build.sh                  build wrapper
```

## Known limitations

- **Signing key:** images are signed with MCUboot's public development key,
  so anyone can sign an update these updaters will accept. Replace it before
  giving devices to people who did not build them.
- **GDFU** has not yet been tried at 433 or 915 MHz, or with bootloader
  packages. At 864.1 MHz, updates arrived while the scanner showed the target
  at -74 to -93 dBm. The limit of the range is not known.
- **The GDFU bootloader's image calibration** looks wrong for 433 and
  868 MHz (to be reported upstream).

## References

- [GDFU](https://github.com/jbrazio/gdfu): Nordic DFU over sub-GHz GFSK
- [Drone MeshCore Updater](https://github.com/recrof/drone_meshcore_updater), the parent project
- [Zephyr mcumgr / SMP](https://docs.zephyrproject.org/latest/services/device_mgmt/mcumgr.html)
- [MCUboot](https://docs.mcuboot.com/)
- [MeshCore](https://github.com/meshcore-dev/MeshCore)

## Credits

- [recrof](https://github.com/recrof): the original GDFU Updater
- [proformap](https://github.com/proformap): this fork, and the tests on hardware
- [Claude](https://claude.com/claude-code), Anthropic's AI model: wrote much of
  the code in this fork, together with proformap
