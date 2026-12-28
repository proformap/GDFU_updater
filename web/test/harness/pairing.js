/*
 * Test harness: the whole app and the real SmpClient.connect(), with a scripted
 * browser Bluetooth and USB port behind it.
 *
 * Bundled by web/test/pairing.test.mjs, never shipped.
 */
import { createApp } from "../../js/vue.js";
import App from "../../js/App.js";
import { SMP_SERVICE, APP_ID } from "../../js/lib/smp-client.js";
import { smp, logLines, dfuStatus } from "../../js/store.js";

const T = window.__pairTest = {
  /* What the scripted updater does next. */
  caps: { app: APP_ID, transports: 16 }, choose: null, link: null, pair: null,
  forgets: 0, closed: 0, searches: 0, drops: 0,
  lines: () => logLines.map((l) => l.msg),
  busy: (active) => { dfuStatus.value = { ...dfuStatus.value, active }; },
  drop: () => { T.drops++; gatt.connected = false; device.dispatchEvent(new Event("gattserverdisconnected")); },
};

const smpChar = Object.assign(new EventTarget(), {
  startNotifications: async () => { await T.pair?.(); },
});
const gatt = {
  connected: false,
  async connect() { await T.link?.(); gatt.connected = true; return gatt; },
  disconnect() { T.closed++; T.drop(); },
  async getPrimaryService(id) {
    if (id !== SMP_SERVICE) throw new Error("no such service");
    return { getCharacteristic: async () => smpChar };
  },
};
const device = Object.assign(new EventTarget(), { name: "Heltec V3 Updater", gatt });
navigator.bluetooth.requestDevice = async () => { T.searches++; await T.choose?.(); return device; };

smp.fsxCaps = async () => { T.onCaps?.(); if (!T.caps) throw new Error("no answer"); return T.caps; };
smp.osBoard = async () => "heltec_v3";
smp.fsxBattery = async () => ({ src: 0 });
smp.fsxList = async () => ({ entries: [] });
smp.fsxStatvfs = async () => ({ total: 100, free: 50 });
smp.fsxForget = async () => { T.forgets++; if (T.forgetError) throw new Error(T.forgetError); };

createApp(App).mount("#app");
