/*
 * What to tell someone whose updater asks for a Bluetooth pairing.
 *
 * Browsers say very little: a wrong PIN, a cancelled window and a pairing that
 * only one side still knows all arrive as some GATT error, with other words in
 * every browser. So the text goes by how far the connection got and how long
 * the last step took, not by the browser's message. That one stays in the log.
 *
 * No DOM and no Bluetooth in here, so web/test/pairing.test.mjs can check it.
 */

/** How far SmpClient.connect() got: its `phase`. */
export const PHASE = { CHOOSE: "choose", LINK: "link", PAIR: "pair", SETUP: "setup", READY: "ready" };

/* Nobody reads six digits and types them faster than this. A pairing that ends
 * sooner most likely never asked. */
const NO_WINDOW_MS = 3000;

const forget = (name) =>
  `Paired before? The updater may have forgotten this device. Open the Bluetooth ` +
  `settings of your phone or computer, forget "${name}", then connect again.`;

/**
 * Why connect() failed, as { title, lines }. Null when nothing went wrong: the
 * browser's list of devices was closed.
 */
export function connectProblem({ phase, ms = 0, name = "", error = null, again = false }) {
  const who = name || "the updater";
  if (again && phase === PHASE.LINK) {
    return { title: `Could not reach ${who}`, again: true,
             lines: ["It may be out of range, switched off, or connected to another device.",
                     "Or press Connect and pick it from the list."] };
  }
  if (phase === PHASE.CHOOSE) {
    if (["NotFoundError", "AbortError"].includes(error?.name) || /cancel/i.test(error?.message)) return null;
    return { title: "The browser could not search for updaters",
             lines: ["Check that Bluetooth is on and that the browser may use it."] };
  }
  if (phase === PHASE.PAIR && ms >= NO_WINDOW_MS) {
    return { title: `Pairing with ${who} did not finish`,
             lines: ["The code was wrong, one side said no, or it took longer than 30 seconds.",
                     "Press Connect to try again. The updater makes a new code each time.",
                     `If no window asked for a code: open the Bluetooth settings of your phone or ` +
                     `computer, forget "${who}", then connect again.`] };
  }
  if (phase === PHASE.PAIR) {
    return { title: `${who} did not accept this device`,
             lines: [forget(who), "Cancelled the window? Just press Connect again."] };
  }
  return { title: `Could not connect to ${who}`,
           lines: ["It may be out of range, switched off, or connected to another device.",
                   forget(who)] };
}

/** What to say when a connection ended that nobody ended here. */
export function lostNotice(name) {
  return { title: `Connection to ${name || "the updater"} lost`, again: true,
           lines: ["It may be out of range, switched off, or restarting.",
                   "Was this computer asleep? Then try Connect again first. A search may " +
                   "not find the updater."] };
}

/* pairing.c, usb_show(). */
const PIN_LINE = /\*\*\* Bluetooth pairing PIN: (\d{6}) \*\*\*/g;

/** The newest PIN in text from the updater's USB port, or "". */
export function pinFrom(text) {
  return [...text.matchAll(PIN_LINE)].at(-1)?.[1] ?? "";
}

/**
 * Reads the PIN of a board without a display from its USB port.
 *
 * `link` is an open SerialLink. `show` gets the PIN, and "" once the updater
 * stops repeating it. The PIN is good for one pairing and goes nowhere else:
 * not into the status log, not into any storage.
 */
export async function watchPin(link, show, now = Date.now) {
  /* The updater repeats it every 3 s. */
  const STALE_MS = 7000;
  let text = "", pin = "", seen = 0;
  while (!link.closed) {
    await link.drain(500);
    if (link.buf.length) {
      text += new TextDecoder("latin1").decode(link.buf);
      link.buf = new Uint8Array(0);
      const found = pinFrom(text);
      if (found) {
        seen = now();
        if (found !== pin) show(pin = found);
        text = text.slice(text.lastIndexOf("PIN:") + 16);
      }
      text = text.slice(-200);
    }
    if (pin && now() - seen > STALE_MS) show(pin = "");
  }
  if (pin) show("");
}
