import { ref, computed, watch } from "../vue.js";
import Icon from "./Icon.js";
import { SerialLink } from "../lib/serial.js";
import { EspRomLoader, enterDownloadMode, USB_JTAG_SERIAL, chipForBoard } from "../lib/esptool.js";
import { NordicSerialDfu, touchReset, waitForNewPort, bootloaderFor, DFU_BAUD }
  from "../lib/nordic-dfu-serial.js";
import { parseIntelHex, flatten, lowAddress, highAddress } from "../lib/intel-hex.js";
import { fmtSize } from "../lib/format.js";
import { assetUrl } from "../lib/firmware-manifest.js";
import { flasherFor } from "../lib/usb-flashers.js";
import { useFlashRun, fetchChecked, consoleTracer } from "../flash-run.js";

/*
 * The two Web Serial flashers: `nordic-serial-dfu` (the nRF52840 boards, Nordic
 * Legacy DFU through the Adafruit/OTAFIX bootloader) and `esptool` (the two
 * ESP32-S3 boards, through the chip's ROM loader). One component for both
 * because the shape is identical and only the protocol differs.
 *
 * The user picks a port and one button does fetch, check, write, restart.
 * On the nRF52840 boards that port may be the running application's: the
 * flasher probes for the bootloader and, when nothing answers, sends the
 * 1200-baud touch and carries on with the bootloader's port. The first time,
 * the browser has no permission for that new device, so the button turns
 * into "Pick bootloader port" for one more click.
 *
 * The board is chosen, not detected: the browser tells us nothing about a
 * device until permission is granted for it. The image is then checked
 * against the address that board's bootloader will write it to
 * (BOOTLOADERS in nordic-dfu-serial.js), which cannot be wrong quietly.
 *
 * "Nothing answers" almost always means the board is not in its bootloader,
 * so the error repeats how to get there rather than leaving it to the
 * instructions above, which have already been read and dismissed.
 */
export default {
  name: "SerialFlash",
  components: { Icon },
  props: {
    entry: { type: Object, required: true },
    blocked: { type: String, default: "" },
  },
  /* The dialog refuses to close while a write is running — see FlashDialog. */
  emits: ["busy"],
  setup(props, { emit }) {
    const { busy, error, lines, progress, log, guard, track } = useFlashRun();
    /* Empty until a run finishes; the sentence to show when one has. */
    const outcome = ref("");
    /* Set when a touch restarted the board into a bootloader the browser may
     * not hand over yet; the next click picks that port, and touches nothing. */
    const pickBootloader = ref(false);

    const hex4 = (n) => "0x" + (n >>> 0).toString(16).padStart(4, "0");

    /* Wrapped because the single-file build also runs from file://, where a
     * malformed location should disable tracing rather than break flashing. */
    const traceRequested = () => {
      try { return new URL(location.href).searchParams.has("trace"); }
      catch { return false; }
    };

    watch(busy, (v) => emit("busy", v));

    const flasher = computed(() => flasherFor(props.entry.usb));
    const ready = computed(() => !busy.value && !props.blocked);

    /*
     * The drag-and-drop route, for a board whose bootloader also exposes a
     * mass-storage drive. Offered alongside rather than instead: it needs a
     * file manager and a second window, so it is the worse default — but it
     * goes through the bootloader's own UF2 writer rather than the serial DFU
     * path, and it has none of that path's size limits or timing hazards.
     * When serial DFU refuses an image, this is what it refers the user to.
     */
    const uf2Url = computed(() => (props.entry.uf2 ? assetUrl(props.entry, props.entry.uf2) : ""));

    /** Total bytes across every image this board needs written. */
    const payloadBytes = computed(() => props.entry.parts
      ? props.entry.parts.reduce((n, p) => n + (p.bytes ?? 0), 0)
      : props.entry.bytes ?? 0);

    function traced(link) {
      /*
       * Off by default; `?trace` in the URL turns it on.
       *
       * Kept rather than deleted because it is what actually found the
       * nRF52840 bug: three rounds of reading the bootloader's source
       * narrowed it to the wrong cause twice, and one run with the frames
       * visible settled it — the board acknowledged the init packet, which
       * ruled out everything that happens before it. The bootloader is opaque
       * when it fails, so the exchange is the only evidence there is.
       */
      if (traceRequested()) link.trace = consoleTracer(props.entry.usb);
      return link;
    }

    async function openPort() {
      const link = await SerialLink.request();
      /* A user who picked the wrong port gets a name for what they picked
       * instead of a silent timeout. */
      const info = link.getInfo();
      if (info.usbVendorId != null) {
        log(`port ${hex4(info.usbVendorId)}:${hex4(info.usbProductId ?? 0)}`);
        /* Reported, not enforced: the Heltec's CP2102 is a different vendor
         * from the XIAO's USB-Serial-JTAG, and both are right. */
        if (props.entry.usb === "esptool" && info.usbVendorId !== USB_JTAG_SERIAL.vendorId) {
          log("a USB-to-UART bridge — resetting the chip through DTR/RTS the classic way");
        }
      }
      traced(link);
      await link.open({ baudRate: DFU_BAUD });
      return link;
    }

    /* --- nRF52840: Nordic Legacy DFU through the Adafruit bootloader ---- */

    async function flashNordic(held, retry) {
      const url = assetUrl(props.entry, props.entry.file);
      log(`fetching ${props.entry.tag ?? "newest"} (${props.entry.file})…`);
      const buf = await fetchChecked(url, props.entry.sha256, log);
      const chunks = parseIntelHex(new TextDecoder().decode(buf));

      /*
       * The bootloader writes wherever *it* decides — the protocol carries no
       * addresses at all — so the only defence against a mismatch is to check
       * that the image begins where the bootloader is going to put it. An
       * image starting anywhere else would be written shifted, flash cleanly,
       * and boot nothing.
       */
      /*
       * Which board, and therefore which offset. Two boards speak this
       * protocol and they do not share an application start — see
       * BOOTLOADERS. Refused rather than defaulted: a board this client has
       * never heard of is exactly the case where guessing writes the image a
       * flash page out of place, cleanly.
       */
      const profile = bootloaderFor(props.entry.board);
      if (!profile) {
        throw new Error(
          `this client does not know where the bootloader on ` +
          `'${props.entry.board}' starts the application, so it will not ` +
          `write to it. Use the .uf2 instead — the drag-and-drop path needs ` +
          `no such table.`);
      }

      const lo = lowAddress(chunks);
      if (lo !== profile.appStart) {
        throw new Error(
          `the staged image starts at 0x${lo.toString(16)}, but this bootloader writes ` +
          `the application at 0x${profile.appStart.toString(16)} (SoftDevice ` +
          `${profile.softDevice}). Flashing it would put every byte at the wrong ` +
          `address. This is a build or staging fault, not something to retry.`);
      }
      const image = flatten(chunks, profile.appStart);
      log(`${fmtSize(image.length)} spanning 0x${lo.toString(16)}..` +
          `0x${highAddress(chunks).toString(16)}`);

      const dfu = await reachBootloader(held, profile, retry);
      if (!dfu) {
        pickBootloader.value = true;
        log("the board is in its bootloader now, but the browser has not been " +
            "allowed to use that port yet. Press “Pick bootloader port” " +
            "and choose it; after this once it is remembered.", "warn");
        return "The board restarted into its bootloader, which is a new USB " +
               "device this browser has not been allowed to use yet. Press " +
               "\u201cPick bootloader port\u201d and choose it; the browser " +
               "remembers it after this once.";
      }
      const onProgress = track("Writing");
      await dfu.flash(image, onProgress);
      log("bootloader accepted the image and is validating it", "ok");
      return "The board is restarting into the new firmware.";
    }

    /* --- getting into the bootloader ----------------------------------- */

    /*
     * Probe the port; if no bootloader answers, the board is running its
     * application, so touch it and take the bootloader's port. Returns the
     * DFU session to flash with, or null when the browser will not hand the
     * new port over and the user has to pick it. `held.link` is swapped for
     * the new link so the caller's finally closes the right one.
     */
    async function reachBootloader(held, profile, retry) {
      let dfu = new NordicSerialDfu(held.link, log, profile);
      if (await dfu.probe()) {
        log("bootloader answered", "ok");
        return dfu;
      }
      if (retry) {
        throw new Error(
          "no bootloader answered on this port either. Double-tap RESET (the " +
          "LED pulses slowly and a USB drive appears), then Flash newest and " +
          "pick that port.");
      }
      log("no bootloader on this port — the board is running its firmware. " +
          "Restarting it into the bootloader (1200-baud touch)…");
      const old = held.link.port;
      await held.link.close();
      held.link = null;
      const before = await navigator.serial.getPorts();
      await touchReset(old);
      const port = await waitForNewPort(before);
      if (!port) return null;

      const link = traced(new SerialLink(port));
      await link.open({ baudRate: DFU_BAUD });
      held.link = link;
      const info = link.getInfo();
      if (info.usbVendorId != null) {
        log(`bootloader port ${hex4(info.usbVendorId)}:${hex4(info.usbProductId ?? 0)}`);
      }
      dfu = new NordicSerialDfu(link, log, profile);
      if (!(await dfu.probe())) {
        throw new Error(
          "the board restarted, but nothing on its new port answers as a " +
          "bootloader. Double-tap RESET, then Flash newest and pick that port.");
      }
      log("bootloader answered", "ok");
      return dfu;
    }

    /* --- ESP32-S3: the ROM loader --------------------------------------- */

    async function flashEsp(link) {
      const loader = new EspRomLoader(link, log);
      log("resetting into download mode…");
      /* The board target says which chip this must turn out to be; the loader
       * refuses a mismatch before anything is written. */
      const chip = await loader.connect({ expect: chipForBoard(props.entry.board) });
      log(`${chip} in download mode`, "ok");
      await loader.spiAttach();

      /* Offsets ascending, so the log reads like a memory map and an overlap
       * is visible in it rather than only in the check below. */
      const parts = [...props.entry.parts].sort((a, b) => a.offset - b.offset);
      for (let i = 1; i < parts.length; i++) {
        const prev = parts[i - 1];
        if (prev.offset + (prev.bytes ?? 0) > parts[i].offset) {
          throw new Error(
            `staged images overlap: ${prev.file} runs past 0x${parts[i].offset.toString(16)} ` +
            `where ${parts[i].file} starts. This is a staging fault.`);
        }
      }

      let written = 0;
      const total = payloadBytes.value || 1;
      const onProgress = track("Writing");
      for (const part of parts) {
        const buf = await fetchChecked(assetUrl(props.entry, part.file), part.sha256, log);
        const bytes = new Uint8Array(buf);
        const base = written;
        await loader.writeImage(part.offset, bytes,
                                (dn) => onProgress(base + dn, total));
        written += bytes.length;
      }

      log("leaving the loader…");
      await loader.runUserCode();
      return "The board is restarting into the new firmware. If it does not come " +
             "back, tap RESET.";
    }

    /* --- the button ----------------------------------------------------- */

    async function flash() {
      outcome.value = "";
      const retry = pickBootloader.value;
      pickBootloader.value = false;
      const held = { link: null };
      try {
        await guard("flashing", async () => {
          held.link = await openPort();
          outcome.value = props.entry.usb === "esptool"
            ? await flashEsp(held.link)
            : await flashNordic(held, retry);
        });
      } catch { /* reported */ } finally {
        /* Always let the port go. The device is about to re-enumerate anyway,
         * and a port this tab still holds is one the next attempt cannot open
         * — which presents as "the board disappeared". */
        if (held.link) { try { await held.link.close(); } catch { /* already gone */ } }
      }
    }

    return {
      busy, error, lines, progress, outcome, flasher, ready, uf2Url,
      fmtSize, payloadBytes, flash, pickBootloader,
    };
  },
  template: /* html */ `
    <p class="cfg-lede">{{ flasher.summary }}</p>

    <ol class="flash-steps">
      <li v-for="(step, i) in flasher.prepare" :key="i">{{ step }}</li>
    </ol>

    <div class="flash-step">
      <button class="primary" :disabled="!ready" @click="flash">
        <Icon name="bolt_boost" :size="18"/>{{ busy === "flashing" ? "Flashing…" : pickBootloader ? "Pick bootloader port" : "Flash newest" }}
      </button>
      <span class="flash-note">
        <strong v-if="entry.version || entry.dfuVersion">v{{ entry.version || entry.dfuVersion }}</strong><template
          v-if="payloadBytes"> · {{ fmtSize(payloadBytes) }}</template><template
          v-if="entry.published"> · {{ entry.published.slice(0, 10) }}</template>
      </span>
    </div>

    <div class="flash-step" v-if="blocked">
      <span class="flash-note err">{{ blocked }}</span>
    </div>

    <div class="flash-step" v-if="uf2Url">
      <a class="flash-note" :href="uf2Url" :download="entry.uf2">
        or download {{ entry.uf2 }}
      </a>
      <span class="flash-note">and drop it on the drive the bootloader shows —
        slower to do, but it has none of the size limits serial DFU has.</span>
    </div>

    <div class="flash-progress" v-if="progress.shown">
      <div class="bar"><div class="fill" :style="{ width: progress.pct + '%' }"></div></div>
      <span class="mono">{{ progress.label }} {{ progress.pct }}%</span>
    </div>

    <div class="cfg-banner ok" v-if="outcome">{{ outcome }}</div>

    <!-- Said after a failure, not only before the attempt: by the time it has
         failed, the instructions above have been read once and dismissed. -->
    <div class="cfg-banner err" v-if="error">
      {{ error }}
      <template v-if="flasher.recovery"><br>{{ flasher.recovery }}</template>
    </div>

    <pre class="flash-log" v-if="lines.length"><span v-for="l in lines" :key="l.id"
      :class="l.cls">{{ l.msg }}\n</span></pre>
  `,
};
