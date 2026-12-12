/*
 * The USB flasher's UI, with WebUSB and Web Serial present and a manifest to
 * read.
 *
 *   node web/tools/build-single.mjs
 *   node web/test/flash-dialog.test.mjs web/dist/updater.html
 *
 * Split from render.test.mjs because it needs *stubbed* browser APIs. jsdom
 * has neither `navigator.usb` nor `navigator.serial`, so render.test.mjs only
 * ever exercises the "this browser cannot flash" branch — the entire flashing
 * UI, which is what actually ships to Chrome users, went unrendered by any
 * test.
 *
 * It also serves a manifest. Without one the dialog quite correctly says there
 * is nothing to flash and renders none of the rest, so a harness with no
 * manifest tests the empty case three times over and the real one never.
 *
 * The class of bug this exists to catch: a control that sets a ref nothing is
 * listening to. That produces no console error and no visible effect, so only
 * an assertion that the *next thing appears* catches it — which is why the
 * board chooser is driven by clicking it rather than by reading the source.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve, join } from "node:path";

let JSDOM;
try {
  ({ JSDOM } = await import("jsdom"));
} catch {
  console.log("  skip  jsdom not installed (npm install --no-save jsdom)");
  process.exit(0);
}

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const file = process.argv[2] ?? join(WEB, "dist", "updater.html");
const errors = [];

/* One entry per board, shaped like what stage-firmware.mjs writes. */
const MANIFEST = {
  format: 2,
  published: "2026-08-01T00:00:00Z",
  boards: [
    {
      board: "rak4631/nrf52840", usb: "nordic-serial-dfu",
      dir: "rak4631_nrf52840", tag: "v1.0.0",
      published: "2026-08-01T00:00:00Z",
      file: "merged.hex", bytes: 908344, sha256: "a".repeat(64), version: "1.0.0",
      dfu: "dfu_application.zip", dfuVersion: "1.0.0", uf2: "merged.uf2",
    },
    {
      board: "xiao_ble/nrf52840/wio", usb: "nordic-serial-dfu",
      dir: "xiao_ble_nrf52840_wio", tag: "v1.0.0",
      published: "2026-08-01T00:00:00Z",
      file: "merged.hex", bytes: 912414, sha256: "b".repeat(64), version: "1.0.0",
      uf2: "merged.uf2",
    },
    {
      board: "wio_tracker_l1/nrf52840", usb: "nordic-serial-dfu",
      dir: "wio_tracker_l1_nrf52840", tag: "v1.0.0",
      published: "2026-08-01T00:00:00Z",
      file: "merged.hex", bytes: 922414, sha256: "c".repeat(64), version: "1.0.0",
      uf2: "merged.uf2",
    },
    /* No MCUboot: merged.hex is the application alone, no version header to
     * read, and no OTA image (`dfu` absent). Still flashed over USB. */
    {
      board: "heltec_t096/nrf52840", usb: "nordic-serial-dfu",
      dir: "heltec_t096_nrf52840", tag: "v1.0.0",
      published: "2026-08-01T00:00:00Z",
      file: "merged.hex", bytes: 727000, sha256: "d".repeat(64),
      uf2: "merged.uf2",
    },
    /* MCUboot at 0x26000 (Elecrow's S140 6.1.1 bootloader). */
    {
      board: "thinknode_m1/nrf52840", usb: "nordic-serial-dfu",
      dir: "thinknode_m1_nrf52840", tag: "v1.0.0",
      published: "2026-08-01T00:00:00Z",
      file: "merged.hex", bytes: 918000, sha256: "9".repeat(64), version: "1.0.0",
      dfu: "dfu_application.zip", dfuVersion: "1.0.0", uf2: "merged.uf2",
    },
    /* The ESP32-S3 boards: no merged hex, two images at two offsets. */
    {
      board: "xiao_esp32s3/esp32s3/procpu", usb: "esptool",
      dir: "xiao_esp32s3_esp32s3_procpu", tag: "v1.0.0",
      published: "2026-08-01T00:00:00Z",
      dfu: "dfu_application.zip", dfuVersion: "1.0.0",
      parts: [
        { file: "mcuboot.bin", offset: 0, bytes: 55408, sha256: "d".repeat(64) },
        { file: "app.signed.bin", offset: 0x20000, bytes: 437960, sha256: "e".repeat(64) },
      ],
    },
    {
      board: "heltec_wireless_stick_lite_v3/esp32s3/procpu", usb: "esptool",
      dir: "heltec_wireless_stick_lite_v3_esp32s3_procpu", tag: "v1.0.0",
      published: "2026-08-01T00:00:00Z",
      dfu: "dfu_application.zip", dfuVersion: "1.0.0",
      parts: [
        { file: "mcuboot.bin", offset: 0, bytes: 55760, sha256: "f".repeat(64) },
        { file: "app.signed.bin", offset: 0x20000, bytes: 441228, sha256: "1".repeat(64) },
      ],
    },
    {
      board: "heltec_wifi_lora32_v4_r8/esp32s3/procpu", usb: "esptool",
      dir: "heltec_wifi_lora32_v4_r8_esp32s3_procpu", tag: "v1.0.0",
      published: "2026-08-01T00:00:00Z",
      dfu: "dfu_application.zip", dfuVersion: "1.0.0",
      parts: [
        { file: "mcuboot.bin", offset: 0, bytes: 55584, sha256: "2".repeat(64) },
        { file: "app.signed.bin", offset: 0x20000, bytes: 445080, sha256: "3".repeat(64) },
      ],
    },
    {
      board: "heltec_wifi_lora32_v4/esp32s3/procpu", usb: "esptool",
      dir: "heltec_wifi_lora32_v4_esp32s3_procpu", tag: "v1.0.0",
      published: "2026-08-01T00:00:00Z",
      dfu: "dfu_application.zip", dfuVersion: "1.0.0",
      parts: [
        { file: "mcuboot.bin", offset: 0, bytes: 55584, sha256: "4".repeat(64) },
        { file: "app.signed.bin", offset: 0x20000, bytes: 445080, sha256: "5".repeat(64) },
      ],
    },
    {
      board: "station_g2/esp32s3/procpu", usb: "esptool",
      dir: "station_g2_esp32s3_procpu", tag: "v1.0.0",
      published: "2026-08-01T00:00:00Z",
      dfu: "dfu_application.zip", dfuVersion: "1.0.0",
      parts: [
        { file: "mcuboot.bin", offset: 0, bytes: 55584, sha256: "8".repeat(64) },
        { file: "app.signed.bin", offset: 0x20000, bytes: 440000, sha256: "9".repeat(64) },
      ],
    },
    {
      board: "thinknode_m5/esp32s3/procpu", usb: "esptool",
      dir: "thinknode_m5_esp32s3_procpu", tag: "v1.0.0",
      published: "2026-08-01T00:00:00Z",
      dfu: "dfu_application.zip", dfuVersion: "1.0.0",
      parts: [
        { file: "mcuboot.bin", offset: 0, bytes: 55584, sha256: "a".repeat(64) },
        { file: "app.signed.bin", offset: 0x20000, bytes: 446000, sha256: "b".repeat(64) },
      ],
    },
    {
      board: "heltec_wifi_lora32_v3/esp32s3/procpu", usb: "esptool",
      dir: "heltec_wifi_lora32_v3_esp32s3_procpu", tag: "v1.0.0",
      published: "2026-08-01T00:00:00Z",
      dfu: "dfu_application.zip", dfuVersion: "1.0.0",
      parts: [
        { file: "mcuboot.bin", offset: 0, bytes: 55760, sha256: "6".repeat(64) },
        { file: "app.signed.bin", offset: 0x20000, bytes: 445000, sha256: "7".repeat(64) },
      ],
    },
  ],
};

const dom = new JSDOM(readFileSync(file, "utf8"), {
  runScripts: "dangerously",
  pretendToBeVisual: true,
  url: "https://example.org/",
  beforeParse(win) {
    /* Both choosers reject the way a real one does when the user dismisses
     * the prompt, so the failure path renders too. */
    Object.defineProperty(win.navigator, "usb", {
      configurable: true,
      value: {
        requestDevice: async () => { throw new Error("No device selected."); },
        getDevices: async () => [],
      },
    });
    Object.defineProperty(win.navigator, "serial", {
      configurable: true,
      value: {
        requestPort: async () => { throw new Error("No port selected."); },
        getPorts: async () => [],
      },
    });
    win.fetch = async (url) => {
      if (String(url).endsWith("firmware/manifest.json")) {
        return { ok: true, status: 200, json: async () => MANIFEST };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    win.addEventListener("error", (e) =>
      errors.push("window.error: " + (e.error?.stack || e.message)));
    win.console.error = (...a) => errors.push("console.error: " + a.join(" "));
    win.console.warn  = (...a) => errors.push("console.warn: "  + a.join(" "));
  },
});

const w = dom.window, d = w.document;
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const click = (el) => el.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));

await wait(1500);

let bad = 0;
const t = (name, ok, extra = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${extra ? `  [${extra}]` : ""}`);
  if (!ok) bad++;
};

const app = d.getElementById("app");
const btn = app.querySelector('button[aria-label="Update updater"]');
t("WebUSB is stubbed", !!w.navigator.usb);
t("Web Serial is stubbed", !!w.navigator.serial);
t("toolbar has the Update-updater button", !!btn);

click(btn);
await wait(400);

const dlg = () => app.querySelector("#flash-overlay");
t("clicking opens the dialog", !!dlg());

const text = () => (dlg()?.textContent || "").replace(/\s+/g, " ");
const buttons = () => [...dlg().querySelectorAll("button")];
const findButton = (re) => buttons().find(b => re.test(b.textContent));

/* Two routes, and exactly one is usable at a time: Bluetooth needs a
   connection, USB needs there not to be one. */
{
  const sections = [...dlg().querySelectorAll(".cfg-section")].map(s => s.textContent.trim());
  t("offers both update routes",
    sections.includes("Over Bluetooth") && sections.includes("Over USB"), sections.join(" | "));
  t("Bluetooth route renders", !!dlg().querySelector(".upd"));
  /* Nothing is connected in the harness, so it must say so rather than
     offering a button that cannot work. */
  t("Bluetooth route explains it needs a connection", /Not connected/.test(text()));
  t("USB route is presented as the fallback when Bluetooth is not an option",
    /unable to advertise/.test(text()));
}
t("no 'cannot flash' notice with the APIs present", !/has no WebUSB/.test(text()));

/* --- the board chooser -------------------------------------------------- */

const boardButtons = () => [...dlg().querySelectorAll(".flash-board")];

t("every published board is offered", boardButtons().length === 12,
  boardButtons().map(b => b.textContent.trim()).join(" | "));
t("boards are named for humans, not as Zephyr targets",
  boardButtons().map(b => b.textContent.trim()).join("|") ===
  "B&Q Station G2|Elecrow ThinkNode M1|Elecrow ThinkNode M5|Heltec T096|Heltec WiFi LoRa 32 V3|Heltec WiFi LoRa 32 V4|Heltec WiFi LoRa 32 V4 (R8)|Heltec Wireless Stick Lite V3|RAK4631|Wio Tracker L1|XIAO ESP32S3 + Wio-SX1262|XIAO nRF52840 + Wio-SX1262",
  boardButtons().map(b => b.textContent.trim()).join("|"));
t("no board is pre-selected",
  boardButtons().every(b => b.getAttribute("aria-checked") === "false"));
/* A pre-selected board sits next to a button that writes to hardware; the
 * user must have made the choice, not inherited it from a sort order. */
t("nothing is flashable until a board is chosen", !findButton(/Flash newest/));
t("and it says why", /Pick the board you are flashing/.test(text()));

/* --- the nRF52840 ------------------------------------------------------- */

click(boardButtons().find(b => /XIAO nRF52840/.test(b.textContent)));
await wait(300);
{
  t("choosing the nRF52840 shows the serial-DFU panel", /Nordic serial DFU|Adafruit/.test(text()));
  t("it says how to reach the bootloader", /Double-tap the RESET button/.test(text()));
  t("it offers one flash button", !!findButton(/Flash newest/));
  /* No separate reboot button: Flash newest probes the port and sends the
   * 1200-baud touch itself when the board is running its application. */
  t("no separate reboot button; flashing does the touch",
    !findButton(/Reboot into bootloader/));
  t("it says flashing restarts a running board into its bootloader",
    /restarts it into its bootloader by itself/.test(text()));
}

/* The T096: the same bootloader family, so the same panel, with no MCUboot
 * and no version in its merged.hex. */
click(boardButtons().find(b => /Heltec T096/.test(b.textContent)));
await wait(300);
t("Heltec T096: the serial-DFU panel is shown", /Nordic serial DFU|Adafruit/.test(text()));
t("Heltec T096: it offers one flash button", !!findButton(/Flash newest/));

/* The ThinkNode M1: the same bootloader family again, with MCUboot. */
click(boardButtons().find(b => /Elecrow ThinkNode M1/.test(b.textContent)));
await wait(300);
t("ThinkNode M1: the serial-DFU panel is shown", /Nordic serial DFU|Adafruit/.test(text()));
t("ThinkNode M1: it offers one flash button", !!findButton(/Flash newest/));

/* --- the ESP32-S3 boards ------------------------------------------------ */

for (const [name, re] of [["XIAO ESP32S3", /XIAO ESP32S3/], ["Heltec WSL3", /Heltec Wireless/],
                          ["Heltec V4 R8", /Heltec WiFi LoRa 32 V4 \(R8\)/],
                          ["Heltec V4", /^Heltec WiFi LoRa 32 V4$/],
                          ["B&Q Station G2", /B&Q Station G2/],
                          ["ThinkNode M5", /Elecrow ThinkNode M5/]]) {
  click(boardButtons().find(b => re.test(b.textContent)));
  await wait(300);
  t(`${name}: the ROM-loader panel is shown`, /ROM loader/.test(text()));
  t(`${name}: it can flash from parts alone (no merged hex)`, !!findButton(/Flash newest/));
  /* The port survives the reset on both wirings, so there is no button to
   * enter the loader and no instruction to double-tap anything. */
  t(`${name}: no reboot-into-bootloader button`, !findButton(/Reboot into bootloader/));
  t(`${name}: no double-tap instruction`, !/Double-tap the RESET/.test(text()));
}
click(boardButtons().find(b => /XIAO nRF52840/.test(b.textContent)));
await wait(300);

/* A dismissed port chooser must surface, not vanish. */
click(findButton(/Flash newest/));
await wait(400);
t("a refused port chooser is reported", /No port selected/.test(text()), text().slice(-160));
t("and the recovery advice comes with it",
  /double-tap RESET again|drop the \.uf2/i.test(text()));

/* --- what is deliberately absent ---------------------------------------- */

/* Asserted absent, not merely unmentioned — this is the kind of affordance
 * that gets added back as a convenience. */
t("offers no file chooser at all", !dlg().querySelector("input[type=file]"));
t("does not invite the user to pick a file",
  !/custom|choose a file|pick a file/i.test(text()));
/* The line this whole change removed: two boards published, listed, and then
 * disowned by the UI that listed them. */
t("no board is published and then disowned",
  !/that board's own bootloader/i.test(text()));

{
  const src = (f) => readFileSync(join(WEB, "js/components", f), "utf8");
  for (const f of ["FlashDialog.js", "SerialFlash.js", "BleUpdate.js"]) {
    t(`${f} declares no file input`, !/type="file"/.test(src(f)));
    t(`${f} has no custom-image handler`, !/(flash|update)Custom/.test(src(f)));
  }

  /* The update screen reports an outcome, not MCUboot's bookkeeping. A table
   * of slot / pending / confirmed is an accurate picture of the bootloader
   * and answers a question almost nobody has; slot state is still read, it is
   * just not the interface. */
  const ble = src("BleUpdate.js");
  t("BleUpdate renders no slot table", !/upd-slots|v-for="s in slots"/.test(ble));
  t("BleUpdate states where the device stands in one line", /statusLine/.test(ble));
  t("BleUpdate says whether the update landed", /outcome/.test(ble));
  /* Still read internally — it is what the trial-state banner and the
   * identical-image check are computed from. */
  t("BleUpdate still reads image state", /imgState\(\)/.test(ble));
}

/* --- the two ways out ---------------------------------------------------
 *
 * Both are exercised against the real component, because the guard that makes
 * them safe lives in its close() and a test that stubbed it would be checking
 * nothing. The header ✕ and the footer Close are the same action; Escape is
 * the third, and it went missing on every dialog here until a fifth one
 * arrived without it and made the omission visible.
 */
t("the header carries a ✕ as well as a footer Close",
  [...dlg().querySelectorAll(".cfg-head button")].some(b => b.textContent.includes("✕")));

d.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
await wait(300);
t("Escape closes the dialog", !app.querySelector("#flash-overlay"));

/* Reopened, so the footer button is checked too rather than assumed
 * equivalent. */
click(btn);
await wait(300);
t("it reopens after Escape", !!dlg());

const close = [...dlg().querySelectorAll(".cfg-foot button")].find(b => /Close/.test(b.textContent));
click(close);
await wait(300);
t("dialog closes", !app.querySelector("#flash-overlay"));

/* Escape with nothing open must not throw — the listener is on `document`
 * for the component's whole life, not just while the dialog is up. */
d.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
await wait(120);
t("Escape with no dialog open is harmless", !app.querySelector("#flash-overlay"));

/* --- a board that cannot update over Bluetooth --------------------------
 *
 * The Heltec T096 has no MCUboot (no external flash, so no room for a second
 * slot beside the packages), so its firmware has no img_mgmt and answers the
 * image group with rc 8, "not supported". Its manifest entry has no OTA image.
 * Before this was handled the panel said "nothing published for
 * heltec_t096/nrf52840" beside an error line: true-sounding and wrong. The
 * button must be disabled *with the reason* (notes/web-client.md, UI rules).
 *
 * The real component, its real setup(), the real store; only the SMP call and
 * fetch are stubbed. Mounted outside the page above, as scanner.test.mjs
 * mounts its components, because the page has no connected device.
 */
{
  const bdom = new JSDOM("<!doctype html><div id=app></div>", { pretendToBeVisual: true });
  for (const k of ["window", "document", "navigator", "HTMLElement", "SVGElement",
                   "Node", "Element", "MouseEvent", "requestAnimationFrame"]) {
    Object.defineProperty(globalThis, k, {
      configurable: true, writable: true, value: bdom.window[k],
    });
  }
  globalThis.fetch = async (url) => String(url).endsWith("manifest.json")
    ? { ok: true, status: 200, json: async () => ({
        ...MANIFEST,
        boards: [...MANIFEST.boards, {
          board: "heltec_t096/nrf52840", usb: "nordic-serial-dfu",
          dir: "heltec_t096_nrf52840", tag: "v1.0.0", published: "2026-08-01T00:00:00Z",
          file: "merged.hex", bytes: 727000, sha256: "d".repeat(64), uf2: "merged.uf2",
        }],
      }) }
    : { ok: false, status: 404, json: async () => ({}) };

  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...a) => warnings.push(a.join(" "));
  const Vue = await import("../js/vue.js");
  const store = await import("../js/store.js");
  const BleUpdate = (await import("../js/components/BleUpdate.js")).default;

  const mountWith = async (rc) => {
    store.smp.imgState = async () => {
      const e = new Error(rc === 8 ? "not supported [group 1, cmd 0]" : "unknown error");
      e.rc = rc;
      throw e;
    };
    store.connected.value = true;
    store.deviceBoard.value = "heltec_t096/nrf52840";
    const root = bdom.window.document.createElement("div");
    bdom.window.document.body.appendChild(root);
    const vapp = Vue.createApp(BleUpdate);
    vapp.mount(root);
    await wait(300);
    const update = [...root.querySelectorAll("button")]
      .find(b => /Update over Bluetooth/.test(b.textContent));
    const out = { text: root.textContent.replace(/\s+/g, " "), update };
    vapp.unmount();
    return out;
  };

  const none = await mountWith(8);
  t("no img_mgmt: the Bluetooth button is still shown", !!none.update);
  t("...disabled", !!none.update?.disabled);
  t("...with the reason in its tooltip",
    /cannot update over Bluetooth/.test(none.update?.getAttribute("title") ?? ""),
    none.update?.getAttribute("title") ?? "no title");
  t("...and on the screen, pointing at USB",
    /cannot update over Bluetooth.*Update it over USB/.test(none.text), none.text.slice(0, 200));
  t("...not as 'nothing published for this board'", !/nothing published for/.test(none.text));
  t("...nor as an error", !/image state unavailable/.test(none.text));

  /* Any other failure is still an error, not this board's sentence. */
  const other = await mountWith(1);
  t("another img_mgmt failure is reported as an error", /image state unavailable/.test(other.text));
  t("...and does not claim the board lacks Bluetooth update",
    !/cannot update over Bluetooth/.test(other.text));

  console.warn = realWarn;
  t("no Vue warnings while rendering BleUpdate", warnings.length === 0, warnings[0] ?? "");
  store.connected.value = false;
}

if (errors.length) {
  console.log("\n--- console/window errors ---");
  for (const e of [...new Set(errors)]) console.log("  " + e.slice(0, 400));
}
console.log(bad || errors.length ? "\nFAILED" : "\nall flash-dialog tests passed");
process.exit(bad || errors.length ? 1 : 0);
