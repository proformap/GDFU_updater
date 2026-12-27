import { ref, computed } from "../vue.js";
import {
  connected, refresh, uploadFiles, openConfig, autoFlash, reboot, powerOff,
  openFlash, openLogView, dfuActive, openScanner, busy, uploading,
  pairedDevices, forgetDevices, nodeBusy, NODE_BUSY,
} from "../store.js";
import Icon from "./Icon.js";

/*
 * Folder controls (up, path entry, Go, New folder) were removed: every file
 * this device cares about lives directly in /lfs1, so the navigation was
 * clutter that could only ever take you somewhere with nothing in it.
 *
 * Every action carries an icon *and* a label. Icon-only was compact and
 * unreadable: five unlabelled glyphs is a memory test, and on a phone they
 * were also too small to hit reliably.
 *
 * "Update updater" comes first on purpose, and is disabled only while a node
 * is being updated: it ends in a restart. On a cold
 * open — no device paired, everything else greyed out — it is the one enabled
 * control and the obvious place to start; and once connected it is the only
 * route to the Bluetooth update, which needs that connection.
 */
export default {
  name: "FileToolbar",
  components: { Icon },
  setup() {
    const picker = ref(null);

    const onPick = async (e) => {
      await uploadFiles([...e.target.files]);
      e.target.value = "";
    };

    /* Built here rather than inline in the template: the disconnected text
     * contains an apostrophe, and an escaped quote inside a Vue expression
     * attribute does not survive HTML attribute parsing — it compiles to
     * "Unexpected identifier 's'" and takes the whole toolbar down with it. */
    const flashTitle = computed(() => nodeBusy.value ? NODE_BUSY : connected.value
      ? "Update this updater's own firmware over Bluetooth"
      : "Update this updater's own firmware over USB, or connect for Bluetooth");

    /* While a DFU is running the log is where the detail is, so the button
     * says so and is marked. The banner above it carries the same affordance;
     * this one is for after the banner has been dismissed. */
    const logTitle = computed(() => dfuActive.value
      ? "A DFU is running — open the device log to watch it"
      : "View the device log");

    /* Disabled during a run, and the tooltip has to say why: the scanner and
     * the transfer want the same SX1262. An unexplained grey button is
     * indistinguishable from a broken one. */
    const scanTitle = computed(() => dfuActive.value
      ? "Not while an update is running — the scan needs the same radio"
      : "See which GDFU targets this updater can hear, and how strongly");

    /* Disabled during a run, like Scan, and during any transfer (an upload
     * batch, a download, a config save), and the tooltip says why. The
     * firmware refuses in both cases too; this spares the round trip. */
    const transferring = computed(() => busy.value || uploading.value);
    const powerTitle = computed(() => dfuActive.value
      ? "Not while an update is running — it would leave the target part-flashed"
      : transferring.value
        ? "Not while a transfer is running — it would be cut short"
        : "Switch the updater off until its wake button or RESET");

    return {
      connected, refresh, picker, onPick, openConfig, autoFlash, reboot,
      powerOff, openFlash, openLogView, flashTitle, dfuActive, logTitle,
      openScanner, scanTitle, powerTitle, transferring, nodeBusy, NODE_BUSY,
      pairedDevices, forgetDevices,
    };
  },
  template: /* html */ `
    <div class="toolbar">
      <!-- First, and disabled only while a node is being updated. It is the only enabled control on a cold
           open, which is where a new user starts; and it is the only way to
           reach the Bluetooth update route, which requires a connection. It
           was briefly disabled while connected — from when the dialog was USB
           only — which made OTA unreachable. The dialog decides which of its
           two routes is usable, not this button. -->
      <button class="icon-btn" :disabled="nodeBusy" @click="openFlash"
              :title="flashTitle" aria-label="Update updater">
        <Icon name="memory"/><span class="label">Update updater</span>
      </button>

      <span class="tb-sep" aria-hidden="true"></span>

      <button class="icon-btn" :disabled="!connected" @click="refresh"
              title="Refresh the file list" aria-label="Refresh">
        <Icon name="refresh"/><span class="label">Refresh</span>
      </button>
      <button class="icon-btn" :disabled="!connected || nodeBusy" @click="picker.click()"
              :title="nodeBusy ? NODE_BUSY : 'Upload files to the device'" aria-label="Upload">
        <Icon name="upload"/><span class="label">Upload</span>
      </button>
      <button class="icon-btn" :disabled="!connected" @click="openConfig"
              title="Edit config.txt" aria-label="Config">
        <Icon name="settings"/><span class="label">Config</span>
      </button>
      <button class="icon-btn" :class="{ attention: dfuActive }"
              :disabled="!connected" @click="openLogView('', dfuActive)"
              :title="logTitle" aria-label="Device log">
        <Icon name="description"/><span class="label">Log</span>
      </button>
      <!-- Next to Log because it answers the same kind of question — why did
           that not work — and before Reboot, which is the thing you reach for
           after diagnosing rather than instead of it. -->
      <button class="icon-btn" :disabled="!connected || dfuActive"
              @click="openScanner()" :title="scanTitle" aria-label="Scan">
        <Icon name="radar"/><span class="label">Scan</span>
      </button>
      <button class="icon-btn" :disabled="!connected || nodeBusy" @click="reboot"
              :title="nodeBusy ? NODE_BUSY : 'Reboot the updater'" aria-label="Reboot">
        <Icon name="restart_alt"/><span class="label">Reboot</span>
      </button>
      <!-- Next to Reboot: the other way to end a session with the device.
           For a board on a battery with no switch. -->
      <button class="icon-btn" :disabled="!connected || dfuActive || transferring"
              @click="powerOff" :title="powerTitle" aria-label="Power off">
        <Icon name="power_settings_new"/><span class="label">Power off</span>
      </button>
      <!-- Only with pairing. The same as "Paired devices" on the display, for
           boards that have none. -->
      <button v-if="connected && pairedDevices !== null" class="icon-btn"
              :disabled="dfuActive || transferring" @click="forgetDevices"
              :title="'Forget all paired phones and computers (' + pairedDevices + ')'"
              aria-label="Forget devices">
        <Icon name="trash"/><span class="label">Forget devices</span>
      </button>

      <span class="grow"></span>

      <button class="icon-btn primary" :disabled="!connected || dfuActive" @click="autoFlash"
              :title="dfuActive ? 'An update is already running' : 'Scan for a target and flash the bundle ble_firmware_mapping selects'"
              aria-label="Auto flash">
        <Icon name="bolt"/><span class="label">Auto flash</span>
      </button>
      <input type="file" ref="picker" multiple @change="onPick">
    </div>
  `,
};
