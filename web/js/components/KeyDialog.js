import { ref, watch, nextTick } from "../vue.js";
import { keyPrompt, submitNodeKey, closeKeyPrompt } from "../store.js";
import { nodeIdOf } from "../lib/node-key.js";
import { onEscape } from "../lib/dialog.js";

/*
 * Asks for the key of one node, as a login form.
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
 */
export default {
  name: "KeyDialog",
  setup() {
    const keyField = ref(null);
    const idField = ref(null);
    const error = ref("");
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
      if (!p) return;
      await nextTick();
      keyField.value?.focus();
    }, { flush: "post" });

    async function submit() {
      if (busy.value) return;
      const typed = keyField.value.value;
      /* Read now: the redraw below puts this node's ID back into the field. */
      const name = idField.value.value.trim();
      keyField.value.value = "";
      error.value = "";
      busy.value = true;
      try {
        await submitNodeKey(typed);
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

    return { keyPrompt, nodeIdOf, keyField, idField, error, busy, copied, close, submit, copyId, copyKey };
  },
  template: /* html */ `
    <div id="key-overlay" v-if="keyPrompt" @click.self="close">
      <div class="cfg-modal key-modal" role="dialog" aria-modal="true" aria-label="Node key">
        <div class="cfg-head">
          <span class="title">NODE KEY</span>
          <span class="path">{{ keyPrompt.label }}</span>
          <span class="grow"></span>
          <button type="button" title="Close" :disabled="busy" @click="close">✕</button>
        </div>

        <form class="key-form" method="post" action="#" @submit.prevent="submit">
          <div class="cfg-body">
            <p class="cfg-lede" v-if="keyPrompt.resume">
              The update is waiting for this node's key. Until it is finished,
              the node may have no firmware.
            </p>
            <p class="cfg-lede" v-else>
              This node only accepts an update from someone who has its key.
              <b>{{ keyPrompt.name }}</b> is sent to exactly this node once the
              key is right.
            </p>

            <div class="key-field">
              <label for="node-key-id">Node ID</label>
              <span class="key-line">
                <input id="node-key-id" ref="idField" type="text" name="username" autocomplete="username"
                       autocapitalize="off" autocorrect="off" spellcheck="false"
                       :value="nodeIdOf(keyPrompt.addr)">
                <button type="button" @click="copyId">{{ copied === "id" ? "Copied" : "Copy ID" }}</button>
              </span>
            </div>

            <div class="key-field">
              <label for="node-key-secret">Key</label>
              <span class="key-line">
                <input id="node-key-secret" ref="keyField" type="password" name="password"
                       autocomplete="current-password" required
                       autocapitalize="off" autocorrect="off" spellcheck="false">
                <button type="button" @click="copyKey">{{ copied === "key" ? "Copied" : "Copy key" }}</button>
              </span>
            </div>

            <p class="cfg-lede">
              Key fingerprint this node announces: <code>{{ keyPrompt.fingerprint }}</code>
            </p>
            <div class="cfg-banner warn" v-if="copied === 'key'">
              The key is on the clipboard, where other apps can read it. Copy
              something else once you have saved it.
            </div>
            <div class="cfg-banner err" role="alert" v-if="error">{{ error }}</div>
            <p class="cfg-lede">
              Keep this page open and connected until the update ends: every new
              try needs the key again. This page forgets it afterwards and never
              stores it.
            </p>
          </div>

          <div class="cfg-foot">
            <span class="grow"></span>
            <button type="button" :disabled="busy" @click="close">Cancel</button>
            <button type="submit" class="primary" :disabled="busy">
              {{ busy ? "Checking…" : keyPrompt.resume ? "Continue update" : "Start update" }}
            </button>
          </div>
        </form>
      </div>
    </div>
  `,
};
