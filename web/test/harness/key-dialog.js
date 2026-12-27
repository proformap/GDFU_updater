/*
 * Test harness: the whole app with a connected, scripted updater behind it.
 *
 * Bundled by web/test/key-dialog.test.mjs, never shipped. Only the SMP calls
 * are replaced; the scanner, the form, the store and the key session are the
 * real ones, and status records arrive as bytes, as in dfu-banner.js.
 */
import { createApp } from "../../js/vue.js";
import App from "../../js/App.js";
import { SURVEY_KIND } from "../../js/lib/smp-client.js";
import {
  smp, connected, entries, keyHeld, logLines, openScanner, closeScanner, deviceTransports,
  flashFile, openLogView, logViewOpen,
} from "../../js/store.js";

const calls = { trigger: [], offers: [], stops: 0, scans: 0, scanStops: 0 };
const T = window.__keyTest = {
  calls, rows: [], wanted: null, take: true, triggerError: "", scanError: "",
  feed: (bytes) => smp._emitDfuStatus(new DataView(new Uint8Array(bytes).buffer)),
  held: () => keyHeld.value,
  lines: () => logLines.map((l) => l.msg),
  scan: () => openScanner(),
  unscan: () => closeScanner(),
  flash: (path) => flashFile(path),
  logView: (open) => { if (open) openLogView("", true); else logViewOpen.value = false; },
  drop: () => smp.dispatchEvent(new CustomEvent("disconnected")),
  connect() {
    connected.value = true;
    deviceTransports.value = ["gdfu"];
    entries.value = [{ name: "repeater_gdfu.zip", size: 200000, type: 0 }];
  },
};

smp.fsxScanAll = async () => {
  calls.scans++;
  if (T.scanError) throw new Error(T.scanError);
  return { scanning: true, kinds: 1 << SURVEY_KIND.GDFU, entries: T.rows };
};
smp.fsxScan = async (on) => { if (!on) calls.scanStops++; return {}; };
smp.fsxInspect = async () => ({ flashable: true });
smp.fsxStopDfu = async () => { calls.stops++; return { stopped: true }; };
smp.fsxTriggerDfu = async (...a) => {
  calls.trigger.push(a);
  if (T.triggerError) throw new Error(T.triggerError);
};
smp.fsxKeyWanted = async () => T.wanted && {
  id: T.wanted.id, fingerprint: T.wanted.fingerprint, challenge: Uint8Array.from(T.wanted.challenge),
};
smp.fsxOfferKeys = async (o) => {
  calls.offers.push({ id: o.id, challenge: [...o.challenge], nonce: [...o.nonce], enc: [...o.enc], mac: [...o.mac] });
  return T.take;
};

createApp(App).mount("#app");
