/*
 * Test harness: the toolbar and the file list, with a connection made up.
 * Bundled by web/test/node-lock.test.mjs, never shipped.
 */
import { createApp, h } from "../../js/vue.js";
import FileToolbar from "../../js/components/FileToolbar.js";
import FileListing from "../../js/components/FileListing.js";
import { smp, connected, entries, reboot, rename, remove, uploadFiles } from "../../js/store.js";

const sent = [];
smp.osReset = async () => { sent.push("reset"); };
smp.fsxMove = async () => { sent.push("rename"); };
smp.fsxRmdir = async () => { sent.push("delete"); };
smp.writeFile = async () => { sent.push("upload"); };
smp.fsxList = async () => ({ entries: [] });

createApp({ render: () => [h(FileToolbar), h(FileListing)] }).mount("#app");
connected.value = true;
entries.value = [{ name: "node.zip", size: 1000, type: "f" }];

window.__lockTest = {
  feed(bytes) { smp._emitDfuStatus(new DataView(new Uint8Array(bytes).buffer)); },
  /* Past the buttons: what a click just before the run began would do. */
  async callAll() {
    sent.length = 0;
    await reboot();
    await rename("/lfs1/node.zip");
    await remove("/lfs1/node.zip", false);
    await uploadFiles([new File(["x"], "a.txt")]);
    return sent.join();
  },
};
