/*
 * The signal values of a transfer, on the device side: updater/src/link_meter.c
 * compiled here and fed readings, then the places that use it.
 *
 *   node web/test/link-meter.test.mjs
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, resolve, join } from "node:path";
import { LINK_VALUE_LEN, HEADER_LEN } from "../js/lib/dfu-status.js";
import { FIELDS } from "../js/lib/config-file.js";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "updater", "src");
const read = (f) => readFileSync(join(SRC, f), "utf8");

let bad = 0;
const t = (name, ok, extra = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && extra ? `  [${extra}]` : ""}`);
  if (!ok) bad++;
};

/* --- what the page and the firmware have to agree on ---------------------- */
const hdr = read("link_meter.h"), status = read("dfu_status.h"), c = read("dfu_status.c");
const max = Number(/LINK_RATE_MAX (\d+)u/.exec(hdr)[1]);
t("link_rate: config.c, the meter and the page have the same limit",
  new RegExp(`n >= 0 && n <= ${max}\\) c->link_rate`).test(read("config.c")) &&
  FIELDS.link_rate.min === 0 && FIELDS.link_rate.max === max);
t("a value on the wire has the length the page reads",
  Number(/DFU_STATUS_LINK_VALUE_LEN\s+(\d+)/.exec(status)[1]) === LINK_VALUE_LEN);
{
  const n = (d) => Number(new RegExp(`#define ${d}\\s+(\\d+)`).exec(status)[1]);
  const longest = HEADER_LEN + n("DFU_STATUS_NAME_MAX") + n("DFU_STATUS_FILE_MAX") +
    2 + n("DFU_STATUS_LINK_VALUES") * LINK_VALUE_LEN;
  t("the longest record fits one notification on iOS (182 B)", longest <= 182, String(longest));
}
{
  /* The fields in the struct's order, as dfu_status.h promises. */
  const body = /struct link_sample \{([\s\S]*?)\n\};/.exec(hdr)[1];
  const fields = [...body.matchAll(/^\s*u?int\d+_t\s+(\w+);/gm)].map((m) => m[1]);
  const block = /const struct link_sample \*v = &snap\.link\[i\];([\s\S]*?)\n\t\t\}/.exec(c)[1];
  const sent = [...block.matchAll(/v->(\w+)/g)].map((m) => m[1]).filter((f, i, a) => f !== a[i - 1]);
  t("encode() sends the fields in the struct's order",
    JSON.stringify(sent) === JSON.stringify(fields), `${sent} / ${fields}`);
}

/* --- the meter itself ------------------------------------------------------ */
try {
  execFileSync("cc", ["--version"], { stdio: "ignore" });
} catch {
  console.log("  skip  no C compiler; link_meter.c was not run");
  process.exit(bad ? 1 : 0);
}
const dir = mkdtempSync(join(tmpdir(), "link-meter-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

/* One command per line in, one value per line out. */
writeFileSync(join(dir, "main.c"), `
#include <stdio.h>
#include "link_meter.h"
static void show(const struct link_sample *v)
{
	printf("%u %d %d %d %d %d %u %u %u\\n", v->at, v->min, v->avg, v->max, v->noise,
	       v->noise_max, v->answers, v->resends, v->flags);
}
int main(void)
{
	struct link_meter m;
	struct link_sample v;
	char c;
	long n;
	while (scanf(" %c %ld", &c, &n) == 2) {
		if (c == 'i') link_meter_init(&m, (uint8_t)n);
		if (c == 't' && link_meter_tick(&m, (uint32_t)n, &v)) show(&v);
		if (c == 'f' && link_meter_flush(&m, &v)) show(&v);
		if (c == 'a') link_meter_answer(&m, (int8_t)n);
		if (c == 'n') link_meter_noise(&m, (int8_t)n);
		if (c == 's') link_meter_sent(&m, n & 1, n & 2);
	}
	return 0;
}
`);
execFileSync("cc", ["-std=gnu11", "-Wall", "-Wextra", "-Werror", "-fsanitize=undefined",
  "-fno-sanitize-recover", "-I", SRC, join(dir, "main.c"), join(SRC, "link_meter.c"),
  "-o", join(dir, "meter")], { stdio: "inherit" });
const run = (...cmds) => execFileSync(join(dir, "meter"), { input: cmds.join("\n"), encoding: "utf8" })
  .trim().split("\n").filter(Boolean);
const eq = (name, got, want) => t(name, JSON.stringify(got) === JSON.stringify(want), JSON.stringify(got));

/* at min avg max noise peak answers resends flags */
eq("one window: weakest, average, strongest and the count",
  run("i 1", "t 7000", "s 0", "a -90", "a -93", "a -88", "t 7999", "t 8000"),
  ["7 -93 -90 -88 0 0 3 0 0"]);
eq("the average is rounded to the nearest dBm",
  run("i 1", "t 0", "a -90", "a -91", "a -91", "t 1000"), ["0 -91 -91 -90 0 0 3 0 0"]);
eq("a window without an answer has the noise and its peak",
  run("i 1", "t 0", "s 0", "s 2", "s 2", "n -110", "n -104", "t 1000"),
  ["0 0 0 0 -107 -104 0 2 0"]);
eq("five a second gives five windows",
  run("i 5", "t 0", "a -80", "t 200", "a -81", "t 400", "a -82", "t 600", "a -83", "t 800",
    "a -84", "t 1000").map((l) => l.split(" ").slice(0, 3).join(" ")),
  ["0 -80 -80", "1 -81 -81", "2 -82 -82", "3 -83 -83", "4 -84 -84"]);
eq("a window that ends late is one value, not several",
  run("i 5", "t 0", "a -80", "t 700", "a -81", "t 800").map((l) => l.split(" ")[0]), ["0", "3"]);
eq("nothing carries over into the next window",
  run("i 1", "t 0", "s 2", "a -70", "n -100", "t 1000", "t 2000"),
  ["0 -70 -70 -70 -100 -100 1 1 0", "1 0 0 0 0 0 0 0 0"]);
eq("START is marked, and the mark ends with the next frame",
  run("i 1", "t 0", "s 1", "n -105", "t 1000", "s 0", "a -90", "t 2000").map((l) => l.split(" ")[8]),
  ["1", "0"]);
eq("a failed reading (0) is dropped",
  run("i 1", "t 0", "a 0", "n 0", "a -90", "t 1000"), ["0 -90 -90 -90 0 0 1 0 0"]);
eq("0 is off", run("i 0", "t 0", "a -90", "t 1000", "f 0"), []);
eq("a rate above the limit is the limit",
  run("i 9", "t 0", "a -90", "t 199", "t 200").length, 1);
eq("the end of a session keeps what the open window saw",
  run("i 1", "t 3000", "a -90", "f 0", "f 0"), ["3 -90 -90 -90 0 0 1 0 0"]);
eq("...and says nothing about one that saw nothing", run("i 1", "t 3000", "f 0"), []);
eq("counts stop at 255",
  run("i 1", "t 0", ...Array(300).fill("a -127"), ...Array(300).fill("s 2"), "t 1000"),
  ["0 -127 -127 -127 0 0 255 255 0"]);
eq("the window number wraps with the 16 bits it has",
  run("i 5", "t 13107200", "a -90", "t 13107400").map((l) => l.split(" ")[0]), ["0"]);

/* --- what of it goes into the log ------------------------------------------- */
{
  /* That part of gdfu.c as it is, with a clock and a log of its own. */
  const g = read("gdfu.c");
  const part = g.slice(g.indexOf("/* ---- Signal during a session"), g.indexOf("/* ---- Sessions ---"));
  writeFileSync(join(dir, "log.c"), `
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "link_meter.h"
#define LOG_INF(f, ...) printf(f "\\n", ##__VA_ARGS__)
static uint32_t now, values;
static uint32_t dfu_status_elapsed_ms(void) { return now; }
static void dfu_status_link(const struct link_sample *v, uint8_t rate) { (void)v; (void)rate; values++; }
${part}
/* seconds, rate, detailed: an answer every 100 ms, -90 or -80, noise -110 */
int main(int argc, char **argv)
{
	char all[48];
	(void)argc;
	link_begin((uint8_t)atoi(argv[2]), atoi(argv[3]));
	for (int i = 0; i < atoi(argv[1]) * 10; i++, now += 100) {
		link_tick();
		link_meter_answer(&s_meter, i % 2 ? -80 : -90);
		link_sum_answer(&s_line, i % 2 ? -80 : -90);
		link_sum_answer(&s_whole, i % 2 ? -80 : -90);
		link_noise(-110);
		s_line.resends += i % 10 == 0;
	}
	link_end();
	link_sum_text(&s_whole, all, sizeof(all));
	printf("%s; %u values\\n", all, values);
	return 0;
}`);
  execFileSync("cc", ["-std=gnu11", "-Wall", "-Wno-unused-variable", "-I", SRC, join(dir, "log.c"), join(SRC, "link_meter.c"),
    "-o", join(dir, "log")], { stdio: "inherit" });
  const log = (...a) => execFileSync(join(dir, "log"), a.map(String), { encoding: "utf8" }).trim().split("\n");
  eq("one line every ten seconds, while the page gets every value", log(25, 1, 0), [
    "link: every 10 s, weakest/average/strongest answer",
    "link 0 s: -90/-85/-80 dBm, noise -110, 10 resends",
    "link 10 s: -90/-85/-80 dBm, noise -110, 10 resends",
    "link 20 s: -90/-85/-80 dBm, noise -110, 5 resends",
    "-90/-85/-80 dBm, noise -110; 25 values"]);
  t("...also with five values a second", log(60, 5, 0).filter((l) => /^link \d/.test(l)).length === 6);
  t("a detailed log has every value", log(20, 5, 1).join().match(/-90\/-85\/-80|-90\/-8\d\/-80/g).length >= 100);
  eq("nothing is logged with link_rate 0", log(20, 0, 0).length, 1);
}

/* --- where it is fed -------------------------------------------------------- */
{
  const g = read("gdfu.c");
  const ex = g.slice(g.indexOf("int gdfu_exchange("), g.indexOf("void gdfu_cancel(void)"));
  t("only the target's own answer is measured, not what else is on the air",
    /reply->sequence == f->sequence\) \{\s*link_meter_answer\(&s_meter, dbm\);[\s\S]{0,400}?return 0;/.test(ex) &&
    ex.match(/link_meter_answer/g).length === 1);
  t("with link_rate 0 the radio is asked for nothing extra",
    /measure \? &dbm : NULL,\s*measure \? link_noise : NULL/.test(ex));
  const end = g.slice(g.indexOf("void gdfu_session_end(void)"));
  t("the last values go out before the session ends", /^void gdfu_session_end\(void\)\n\{\n\tlink_end\(\);/.test(end));
}

console.log(bad === 0 ? "\nall link-meter tests passed" : `\n${bad} FAILED`);
process.exit(bad === 0 ? 0 : 1);
