import { ref, computed, watch, nextTick, onMounted, onUnmounted } from "../vue.js";
import { keyPrompt, submitNodeKey, startWithoutKey, closeKeyPrompt, backToNodes } from "../store.js";
import { nodeIdOf } from "../lib/node-key.js";
import { rssiBand, RSSI_BANDS } from "../lib/smp-client.js";
import { onEscape } from "../lib/dialog.js";

/*
 * The last step of an update: file and node once more, the key if the node
 * needs one, and the start. For a node with a key it is a login form.
 *
 * A login form because that is what a password manager fills in: user name =
 * node ID, password = node key, one entry per node. The two `autocomplete`
 * values and the real <form> with a submit button are what it recognises, so
 * they are not decoration.
 *
 * The key stays out of Vue. The field is read once, when the form is sent, and
 * emptied straight away; a v-model would keep a copy in reactive state on
 * every keystroke. What happens to the key after that is KeySession's job.
 *
 * Nothing is sent, and nothing on the node is erased, until the key's
 * fingerprint matches the one the node announces.
 *
 * Small on purpose. In Bluefy on an iPhone, with the keyboard open, about
 * 330 px are left, and both fields and the button have to fit in there.
 * Whatever is not needed to fill in the form belongs under "More".
 */
export default {
  name: "KeyDialog",
  setup() {
    const keyField = ref(null);
    const idField = ref(null);
    const error = ref("");
    const errorBox = ref(null);
    const sendButton = ref(null);
    /* Read when the form is sent. It is drawn anew, and so unticked, every
     * time the form opens. */
    const detailBox = ref(null);
    const busy = ref(false);
    const copied = ref("");

    function close() {
      if (busy.value) return;
      if (keyField.value) keyField.value.value = "";
      closeKeyPrompt();
    }
    onEscape(() => !!keyPrompt.value, close);

    watch(keyPrompt, async (p) => {
      error.value = "";
      copied.value = "";
      keyLength = 0;
      if (!p) return;
      await nextTick();
      (keyField.value ?? sendButton.value)?.focus();
    }, { flush: "post" });

    /* The keyboard takes its space only after the field has the focus. */
    const keepInView = () => {
      if (keyPrompt.value && document.activeElement === keyField.value) {
        keyField.value.scrollIntoView?.({ block: "nearest" });
      }
    };
    watch(error, () => errorBox.value?.scrollIntoView?.({ block: "nearest" }), { flush: "post" });
    onMounted(() => window.addEventListener("resize", keepInView));
    onUnmounted(() => window.removeEventListener("resize", keepInView));

    /* Filled in by a password manager or pasted: nothing is left to type, but
     * the field keeps the focus and a phone its keyboard. The button gets the
     * focus instead, so Enter still sends the form. Not while typing by hand,
     * and a moment later, because a manager may fill the user name last. */
    let keyLength = 0;
    function onKeyInput() {
      const { value } = keyField.value;
      const atOnce = value.length - keyLength > 1;
      keyLength = value.length;
      if (!atOnce || !/^[0-9a-f]{32}$/i.test(value.replace(/\s/g, ""))) return;
      setTimeout(() => {
        const at = document.activeElement;
        if (!keyField.value?.value || busy.value) return;
        if (at !== keyField.value && at !== idField.value) return;
        at.blur();
        sendButton.value?.focus({ preventScroll: true });
      }, 100);
    }

    /* Choosing a node overrules min_rssi, so the last step says when it is weak. */
    const weak = computed(() => {
      const dbm = keyPrompt.value?.rssi;
      return typeof dbm === "number" && rssiBand(dbm) === RSSI_BANDS[RSSI_BANDS.length - 1];
    });

    function back() {
      if (busy.value) return;
      if (keyField.value) keyField.value.value = "";
      backToNodes();
    }

    async function submit() {
      if (busy.value) return;
      if (!keyPrompt.value.fingerprint) {
        error.value = "";
        busy.value = true;
        try { await startWithoutKey(detailBox.value.checked); }
        catch (e) { error.value = e.message; }
        finally { busy.value = false; }
        return;
      }
      const typed = keyField.value.value;
      /* Read now: the redraw below puts this node's ID back into the field. */
      const name = idField.value.value.trim();
      const detailed = !!detailBox.value?.checked;
      keyField.value.value = "";
      keyLength = 0;
      error.value = "";
      busy.value = true;
      try {
        await submitNodeKey(typed, detailed);
      } catch (e) {
        error.value = e.message;
        /* A manager with several nodes fills in the entry that was picked. */
        const node = keyPrompt.value ? nodeIdOf(keyPrompt.value.addr) : "";
        if (node && name && name.toUpperCase() !== node) {
          error.value += ` The user name says ${name}, this node is ${node}.`;
        }
      } finally {
        busy.value = false;
      }
    }

    /* For saving by hand: a page cannot open a password manager, and saving
     * is not always offered. */
    async function copy(what, text) {
      error.value = "";
      copied.value = "";
      if (!text) { error.value = "There is no key in the field to copy."; return; }
      try {
        await navigator.clipboard.writeText(text);
        copied.value = what;
      } catch {
        error.value = "This browser did not allow copying.";
      }
    }
    const copyId = () => copy("id", nodeIdOf(keyPrompt.value.addr));
    const copyKey = () => copy("key", keyField.value.value.trim());

    return {
      keyPrompt, nodeIdOf, keyField, idField, error, errorBox, sendButton, detailBox, busy, copied,
      close, back, weak, submit, onKeyInput, copyId, copyKey,
    };
  },
  template: /* html */ `
    <div id="key-overlay" v-if="keyPrompt" @click.self="close">
      <div class="cfg-modal key-modal" role="dialog" aria-modal="true" aria-label="Start update">
        <div class="cfg-head">
          <span class="title">{{ keyPrompt.resume ? "NODE KEY" : "START UPDATE" }}</span>
          <span class="grow"></span>
          <button v-if="!keyPrompt.resume" type="button" title="Choose another node"
                  :disabled="busy" @click="back">Back</button>
          <button type="button" title="Close" :disabled="busy" @click="close">✕</button>
        </div>

        <form class="key-form" method="post" action="#" @submit.prevent="submit">
          <div class="cfg-body">
            <p class="key-what" v-if="keyPrompt.resume">
              The update of <b>{{ keyPrompt.label }}</b> is waiting for the key.
            </p>
            <p class="key-what" v-else>
              <b>{{ keyPrompt.name }}</b> to <b>{{ keyPrompt.label }}</b>
              <template v-if="!keyPrompt.fingerprint">, ID <b>{{ nodeIdOf(keyPrompt.addr) }}</b></template>
            </p>
            <p class="key-weak" v-if="weak">
              Weak signal, {{ keyPrompt.rssi }} dBm: may be slow or break off.
            </p>

            <template v-if="keyPrompt.fingerprint">
            <div class="key-line">
              <label for="node-key-id">Node ID</label>
              <input id="node-key-id" ref="idField" type="text" name="username" autocomplete="username"
                     autocapitalize="off" autocorrect="off" spellcheck="false"
                     :value="nodeIdOf(keyPrompt.addr)">
            </div>
            <div class="key-line">
              <label for="node-key-secret">Key</label>
              <input id="node-key-secret" ref="keyField" type="password" name="password"
                     autocomplete="current-password" required @input="onKeyInput"
                     autocapitalize="off" autocorrect="off" spellcheck="false">
            </div>
            </template>
            <label class="key-detail" v-if="!keyPrompt.resume"
                   title="Logs every loss and every signal value, for all tries of this update">
              <input type="checkbox" ref="detailBox">
              Detailed log for this update
            </label>

            <div class="cfg-banner err" role="alert" ref="errorBox" v-if="error">{{ error }}</div>

            <details class="key-more" v-if="keyPrompt.fingerprint">
              <summary>More</summary>
              <p v-if="keyPrompt.resume">
                Until the update is finished, the node may have no firmware.
              </p>
              <p v-else>
                This node only accepts an update from someone who has its key.
                Nothing is sent before the key is right.
              </p>
              <p>
                Every new try needs the key again. This page forgets it when
                the update ends and never stores it.
              </p>
              <p>Fingerprint of the node's key: <code>{{ keyPrompt.fingerprint }}</code></p>
              <p class="key-copy">
                To save by hand:
                <button type="button" @click="copyId">{{ copied === "id" ? "Copied" : "Copy ID" }}</button>
                <button type="button" @click="copyKey">{{ copied === "key" ? "Copied" : "Copy key" }}</button>
              </p>
              <div class="cfg-banner warn" v-if="copied === 'key'">
                The key is on the clipboard, where other apps can read it. Copy
                something else once you have saved it.
              </div>
            </details>
          </div>

          <div class="cfg-foot">
            <span class="key-stay">{{ keyPrompt.fingerprint
              ? "Keep this page open until the update ends."
              : "The updater does the rest by itself." }}</span>
            <button type="submit" ref="sendButton" class="primary" :disabled="busy">
              {{ busy ? (keyPrompt.fingerprint ? "Checking…" : "Starting…") : keyPrompt.resume ? "Continue update" : "Start update" }}
            </button>
          </div>
        </form>
      </div>
    </div>
  `,
};
