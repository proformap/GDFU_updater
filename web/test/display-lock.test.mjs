/*
 * The display lock (js/lib/display-lock.js), against a stand-in browser.
 *
 *   node web/test/display-lock.test.mjs
 */
import { DisplayLock } from "../js/lib/display-lock.js";

let bad = 0;
const t = (name, ok, extra = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${extra ? `  [${extra}]` : ""}`);
  if (!ok) bad++;
};
const settle = () => new Promise((r) => setTimeout(r, 0));

function browser({ refuse = false, known = true } = {}) {
  const b = { held: 0, asked: 0, locks: [], state: "", refuse };
  b.doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  b.nav = known ? { wakeLock: { async request() {
    b.asked++;
    if (b.refuse) throw new Error("NotAllowedError");
    const lock = Object.assign(new EventTarget(), { async release() {
      if (lock.done) return;
      lock.done = true; b.held--; lock.dispatchEvent(new Event("release"));
    } });
    b.held++; b.locks.push(lock);
    return lock;
  } } } : {};
  b.lock = new DisplayLock((s) => { b.state = s; }, b);
  b.show = async (visible) => {
    b.doc.visibilityState = visible ? "visible" : "hidden";
    if (!visible) await b.locks.at(-1)?.release();
    b.doc.dispatchEvent(new Event("visibilitychange"));
    await settle();
  };
  return b;
}

{
  const b = browser();
  await b.lock.want(true);
  t("held while an update needs the page", b.held === 1 && b.state === "held");
  await b.lock.want(true);
  t("asked for once", b.asked === 1);
  await b.show(false);
  t("nothing is asked for while the page is hidden", b.held === 0 && b.asked === 1);
  await b.show(true);
  t("taken again when the page is back", b.held === 1 && b.state === "held");
  await b.lock.want(false);
  t("given back at the end", b.held === 0 && b.state === "off");
  await b.show(true);
  t("...and not taken again", b.held === 0 && b.asked === 2);
}
{
  const b = browser();
  const p = b.lock.want(true);
  await b.lock.want(false);
  await p;
  t("an update that ends before the answer leaves no lock behind", b.held === 0 && b.state === "off", b.state);
}
for (const [name, o] of [["refused", { refuse: true }], ["unknown to the browser", { known: false }]]) {
  const b = browser(o);
  await b.lock.want(true);
  t(`${name}: the page can say so`, b.state === "refused");
  await b.lock.want(false);
  t(`${name}: and stops saying it afterwards`, b.state === "off");
}
{
  const b = browser();
  await b.lock.want(true);
  await b.locks[0].release();
  t("a lock the phone takes back is reported", b.state === "refused");
}

console.log(bad ? `\n${bad} FAILED` : "\nall passed");
process.exit(bad ? 1 : 0);
