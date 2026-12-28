import { computed } from "../vue.js";
import {
  connected, connecting, bluetoothAvailable, askingForCode, connectNotice,
  usbPin, openPinPort, closePinPort, pinPortAvailable, connect,
} from "../store.js";

/*
 * What to expect from pairing, before and while it happens.
 *
 * One panel in one place: a short hint before connecting, what to do while the
 * code is asked for, why it did not work, and the way back after a lost link. The browser's own window with
 * the code covers part of the page and cannot be changed, so the text here
 * says where the code is. That is the thing people are missing.
 */
export default {
  name: "PairingPanel",
  setup() {
    /* An updater without pairing asks for nothing, and a paired device is let in without
     * a code. Neither ever sees `askingForCode`. */
    const mode = computed(() => {
      if (connected.value || !bluetoothAvailable.value) return "";
      if (askingForCode.value) return "code";
      if (connecting.value) return "";
      return connectNotice.value ? "notice" : "hint";
    });
    return {
      mode, connectNotice, usbPin, openPinPort, closePinPort, pinPortAvailable,
      dismiss: () => { connectNotice.value = null; },
      connectAgain: () => connect({ again: true }),
    };
  },
  template: /* html */ `
    <div v-if="mode" class="pair-panel" :class="mode === 'notice' ? connectNotice.tone : ''"
         role="status" aria-live="polite">
      <div v-if="mode === 'notice'">
        <div class="pair-head">
          <b>{{ connectNotice.title }}</b>
          <span class="grow"></span>
          <button class="dfu-dismiss" title="Dismiss" aria-label="Dismiss" @click="dismiss">&times;</button>
        </div>
        <p v-for="line in connectNotice.lines" :key="line">{{ line }}</p>
        <p v-if="connectNotice.again"><button class="primary" @click="connectAgain">Connect again</button></p>
      </div>

      <div v-else-if="mode === 'code'">
        <b>The updater wants to pair. Look at its display.</b>
        <p>It shows six digits. Type them into the window that your phone or
           computer opens. If that window already shows the same digits, confirm
           them there and on the updater. You have about 30 seconds.</p>
      </div>

      <!-- After a lost link nobody is looking for a code. -->
      <details v-if="mode !== 'notice' || !connectNotice.again" :open="mode === 'code' || usbPin.state !== 'off'">
        <summary>{{ mode === "hint" ? "Some updaters ask for a six-digit code. Where do I find it?" : "Where is the code?" }}</summary>
        <p v-if="mode === 'hint'">
          Updaters with pairing ask once per phone or computer. The others
          connect without a code.
        </p>
        <p><b>With a display:</b> the updater shows the code there.</p>
        <p><b>Without a display:</b> connect the updater to this computer with a
           USB cable. Start here, <b>then</b> press Connect, because some boards
           restart when the USB port opens.</p>
        <p v-if="!pinPortAvailable">
          This browser cannot read USB. Use Chrome or Edge on a computer, or a
          serial monitor at 115200 baud.
        </p>
        <p v-else class="pair-usb">
          <button v-if="usbPin.state === 'off'" @click="openPinPort">Show the code from USB</button>
          <template v-else>
            <span v-if="usbPin.pin">Code: <b class="pair-pin">{{ usbPin.pin }}</b></span>
            <span v-else>USB is open. Now press Connect, the code appears here.</span>
            <button @click="closePinPort">Close USB</button>
          </template>
          <span v-if="usbPin.error" class="pair-error" role="alert">{{ usbPin.error }}</span>
        </p>
      </details>
    </div>
  `,
};
