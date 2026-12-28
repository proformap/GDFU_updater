/*
 * The updater's own image over Bluetooth (SmpClient.imgUpload), against a
 * stand-in for the firmware's side: writes are joined by the length in the SMP
 * header, as smp_reassembly.c does, and answered with the next offset.
 *
 *   node web/test/image-upload.test.mjs
 *
 * On an iPhone, Bluefy got no answer to the first piece, which was split over
 * four writes. So there every message has to fit in one write.
 */
import { SmpClient, isIos } from "../js/lib/smp-client.js";
import { encode, decode } from "../js/lib/cbor.js";

let bad = 0;
const t = (name, ok, extra = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${extra ? `  [${extra}]` : ""}`);
  if (!ok) bad++;
};

const IMAGE = Uint8Array.from({ length: 70001 }, (_, i) => (i * 7 + (i >> 8)) & 0xff);

/* `browser` turns what the page passes into the bytes that reach the board. */
function board(smp, browser = (v) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice()) {
  const b = { image: [], writes: 0, largest: 0, messages: 0, first: null };
  let buf = [];
  smp.char = {
    async writeValueWithoutResponse(v) {
      const bytes = browser(v);
      b.writes++;
      b.largest = Math.max(b.largest, bytes.length);
      buf.push(...bytes);
      const need = 8 + ((buf[2] << 8) | buf[3]);
      if (buf.length < need) return;
      const msg = Uint8Array.from(buf.slice(0, need));
      buf = [];
      b.messages++;
      const req = decode(msg.slice(8));
      b.first ??= req;
      if (req.off === b.image.length) b.image.push(...req.data);
      const body = encode({ off: b.image.length });
      const rsp = new Uint8Array(8 + body.length);
      rsp.set([msg[0] | 1, 0, body.length >> 8, body.length & 0xff, msg[4], msg[5], msg[6], msg[7]]);
      rsp.set(body, 8);
      queueMicrotask(() => smp._onNotify(new DataView(rsp.buffer)));
    },
  };
  return b;
}
const same = (b) => b.image.length === IMAGE.length && b.image.every((x, i) => x === IMAGE[i]);

{
  const smp = new SmpClient();
  smp.oneWrite = true;
  const b = board(smp);
  let last = 0;
  await smp.imgUpload(IMAGE, (f) => { last = f; });
  t("iPhone: the image arrives whole", same(b) && last === 1, `${b.messages} messages`);
  t("iPhone: every message is one write", b.writes === b.messages, `${b.writes} writes`);
  t("iPhone: no write is over 240 bytes", b.largest <= 240, `${b.largest}`);
  t("the first message has length and hash",
    b.first.len === IMAGE.length && b.first.sha.length === 32 && b.first.data.length >= 32);
}
{
  const smp = new SmpClient();
  smp.oneWrite = false;
  const b = board(smp);
  await smp.imgUpload(IMAGE);
  t("elsewhere: the image arrives whole, in larger pieces", same(b) && b.messages < 100,
    `${b.messages} messages, ${b.writes} writes`);
}
{
  /* A browser that sends from the start of the buffer, whatever the view says. */
  const smp = new SmpClient();
  smp.oneWrite = false;
  const b = board(smp, (v) => new Uint8Array(v.buffer).slice(0, v.byteLength));
  await smp.imgUpload(IMAGE);
  t("no write depends on the offset of a view", same(b));
}

{
  /* The clock is the test's own, so nothing here really waits. */
  const real = { now: Date.now, set: globalThis.setTimeout };
  let now = 1_000_000;
  const waits = [];
  Date.now = () => now;
  globalThis.setTimeout = (fn, ms, ...a) => {
    if (ms > 1 && ms < 15000) { waits.push(ms); now += ms; ms = 0; }
    return real.set(fn, ms, ...a);
  };
  const run = async (age) => {
    const smp = new SmpClient();
    smp.oneWrite = false;
    smp.linkedAt = now - age;
    const b = board(smp);
    waits.length = 0;
    await smp.imgUpload(IMAGE.subarray(0, 2000));
    return { waits: [...waits], whole: b.image.length === 2000 };
  };
  const early = await run(3000), late = await run(20000);
  Date.now = real.now; globalThis.setTimeout = real.set;
  t("3 s after connecting it waits for a steady link", early.whole && early.waits.join() === "5000", early.waits.join());
  t("...past the 5 s after which the updater asks for one", 3000 + (early.waits[0] ?? 0) > 5000);
  t("20 s after connecting it starts at once", late.whole && !late.waits.length, late.waits.join());
}

const ua = (userAgent, maxTouchPoints = 0) => isIos({ userAgent, maxTouchPoints });
t("an iPhone is recognised", ua("Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) Bluefy/3.9", 5));
t("an iPad that calls itself a Mac too", ua("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 5));
t("a Mac is not one", !ua("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/143", 0));
t("Android is not one", !ua("Mozilla/5.0 (Linux; Android 16) Chrome/143 Mobile", 5));

console.log(bad ? `\n${bad} FAILED` : "\nall passed");
process.exit(bad ? 1 : 0);
