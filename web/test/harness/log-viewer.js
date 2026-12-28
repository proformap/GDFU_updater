/*
 * Test harness: mounts LogViewer.js on its own against a made-up device.
 * Bundled by web/test/log-viewer.test.mjs, never shipped.
 */
import { createApp, h } from "../../js/vue.js";
import LogViewer from "../../js/components/LogViewer.js";
import {
  smp, entries, connected, logViewOpen, logViewPath, openLogView,
} from "../../js/store.js";

/* name -> text. Reading anything else is refused as the device does it. */
const device = {};
smp.fsxList = async () => ({
  entries: Object.keys(device).map((name) => ({ name, size: device[name].length, type: "f" })),
});
smp.fsxStatvfs = async () => ({ bsize: 4096, frsize: 4096, blocks: 100, bfree: 50 });
smp.readFile = async (path) => {
  const text = device[path.split("/").pop()];
  if (text === undefined) {
    const e = new Error("no such file"); e.groupRc = 3; throw e;
  }
  return new TextEncoder().encode(text);
};

createApp({
  render: () => h(LogViewer, {
    open: logViewOpen.value, path: logViewPath.value, startLive: false,
    onClose: () => { logViewOpen.value = false; },
  }),
}).mount("#app");

window.__logTest = {
  device(files) {
    for (const k of Object.keys(device)) delete device[k];
    Object.assign(device, files);
  },
  /* What the page listed earlier, which can be out of date. */
  listed(names) { connected.value = true; entries.value = names.map((name) => ({ name, size: 1 })); },
  open: (path = "") => openLogView(path),
  close: () => { logViewOpen.value = false; },
};
