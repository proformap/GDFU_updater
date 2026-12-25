import { ref, computed } from "../vue.js";
import {
  scannerOpen, scanEntries, scanning, scanError, closeScanner,
  scanKinds, scanAuto, setScanAuto, refreshScan, scanRefreshing,
  entries, path, fileInfo, inspectFile, flashToTarget, dfuActive,
  deviceTransports, openKeyPrompt, keyBlocked,
} from "../store.js";
import { rssiBand, RSSI_BANDS, SURVEY_KIND, SURVEY_FLAG, targetAuth } from "../lib/smp-client.js";
import { transportForName, transportsFromMask, TRANSPORT } from "../lib/firmware-image.js";
import { fmtSize, joinPath } from "../lib/format.js";
import { onEscape } from "../lib/dialog.js";
import Icon from "./Icon.js";
import IconCycle from "./IconCycle.js";

/*
 * What the GDFU radio can hear, and how well.
 *
 * ---- Why this screen exists ------------------------------------------
 *
 * When a run fails at range, "no target found" is the same message whether
 * the target is switched off, out of range, on another gdfu_profile, or
 * perfectly audible to a radio whose antenna is not connected. The survey
 * filters nothing (see updater/src/survey.h), so this list answers which.
 *
 * Every row is a GDFU bootloader beacon (jbrazio/gdfu) heard on the
 * updater's SX1262 at the frequency gdfu_profile selects. The row's id is
 * `gdfu:<target id>`, which trigger_dfu takes as a pin.
 *
 * ---- Manual mode -----------------------------------------------------
 *
 * The same list is the way to flash one specific target. Flashing from here
 * bypasses `ble_firmware_mapping` and `min_rssi` on the device: the
 * operator has overruled selection by choosing.
 *
 * ---- Why the bands are what they are ---------------------------------
 *
 * The thresholds live in smp-client.js so this file cannot drift from what
 * the tests assert. GDFU acknowledges every frame and resends on loss, so a
 * weak link here is slower rather than fatal; the bands are kept from the
 * parent project as a guide. Each band gets a distinct glyph as well as a
 * colour, so colour alone never carries the judgement.
 */
export default {
  name: "ScannerDialog",
  components: { Icon, IconCycle },
  setup() {
    onEscape(() => scannerOpen.value, closeScanner);

    /* Which target's file picker is open, by id. One at a time: two open
     * pickers side by side invite flashing the wrong row. */
    const picking = ref("");

    /* null until the device answers; assume the radio is there until then. */
    const hasGdfu = computed(() =>
      scanKinds.value === null || (scanKinds.value & (1 << SURVEY_KIND.GDFU)) !== 0);

    /* Sorted here rather than on the device. The firmware returns insertion
     * order on purpose — signal moves between polls, and a list that reordered
     * itself server-side would make `off` pagination skip and repeat rows. */
    const rows = computed(() =>
      scanEntries.value.map((e) => {
        const band = rssiBand(e.rssi);
        return {
          ...e,
          band: band.id,
          bandLabel: band.label,
          bandIcon: band.icon,
          label: e.name || "(unnamed)",
          /* Computed on the device against ble_firmware_mapping: would
           * auto-flash take this target? The grammar lives there only. */
          match: (e.fl & SURVEY_FLAG.MATCH) !== 0,
          /* Null for a node without a key, and also for every node when the
           * updater's firmware is too old to say. A node that does have
           * one then refuses the plain update, before erasing anything. */
          auth: targetAuth(e),
        };
      }).sort((a, b) => (b.match - a.match) || (b.rssi - a.rssi)));

    /* Whether the device can drive GDFU at all, asked at connect (fsxCaps). */
    const supported = computed(() =>
      (deviceTransports.value ?? transportsFromMask(null)).includes(TRANSPORT.GDFU));

    const candidates = computed(() =>
      entries.value
        .filter((e) => e.type !== 1 && transportForName(e.name) === TRANSPORT.GDFU)
        .map((e) => {
          const full = joinPath(path.value, e.name);
          return { name: e.name, full, size: e.size, info: fileInfo[full] ?? null };
        }));

    /* Why a row's Flash button is greyed out, for its tooltip — empty when
     * it is not. A disabled control with a reason, never an absent one. */
    const flashBlocked = (row) => {
      if (dfuActive.value) return "A firmware update is already running.";
      if (!supported.value) return "This updater reports no SX1262 radio.";
      if (row.auth) return keyBlocked(row.auth);
      return "";
    };

    function togglePick(id) {
      picking.value = picking.value === id ? "" : id;
      /* Ask about each candidate as the picker opens, not on every refresh:
       * the device reads the whole file to checksum it. Cached by
       * inspectFile() until the size changes. */
      if (picking.value) {
        for (const c of candidates.value) inspectFile(c.full, c.size);
      }
    }

    async function pick(row, cand) {
      if (row.auth) {
        picking.value = "";
        openKeyPrompt(cand.full, row.id, row.label, row.auth);
        return;
      }
      const ok = await flashToTarget(cand.full, row.id, row.label);
      if (ok) picking.value = "";
    }

    return {
      scannerOpen, scanning, scanError, closeScanner, rows, hasGdfu,
      picking, togglePick, candidates, pick, fmtSize,
      RSSI_BANDS, dfuActive, scanAuto, setScanAuto, refreshScan, scanRefreshing,
      flashBlocked, supported,
    };
  },
  template: /* html */ `
    <div id="scanner-overlay" v-if="scannerOpen" @click.self="closeScanner">
      <div class="cfg-modal" role="dialog" aria-modal="true" aria-label="Nearby GDFU targets">

        <div class="cfg-head">
          <span class="title">NEARBY GDFU TARGETS</span>
          <span class="scan-state" :class="{ live: scanning }">
            {{ scanning ? "scanning…" : "idle" }}
          </span>
          <span class="grow"></span>
          <!-- Same place and same glyph as every other dialog here. The Close
               in the footer stays: it is the one a pointer reaches for, and
               the ✕ is the one an eye looks for. -->
          <button title="Close" @click="closeScanner">✕</button>
        </div>

        <div class="cfg-body">
          <div class="cfg-banner warn" v-if="!hasGdfu">
            This updater reports no SX1262 radio, so it cannot hear GDFU
            targets. Check the radio module and the boot log.
          </div>

          <p class="scan-legend">
            <IconCycle :names="['radar']" :size="18" :playing="scanning"/>
            GDFU bootloaders heard on this updater's LoRa radio, at the
            frequency <code>gdfu_profile</code> selects. Every packet is
            acknowledged and resent on loss, so a weak link is slower rather
            than fatal.
            <span class="band excellent">Excellent</span> is −70 dBm or better,
            <span class="band good">Good</span> down to −75,
            <span class="band poor">Poor</span> below that.
          </p>

          <div class="cfg-banner warn" v-if="scanError">{{ scanError }}</div>

          <table class="scan-table">
            <thead>
              <!-- Name first, signal second. The name is what the operator
                   is looking *for* — they came here with a device in mind and
                   scan down the list matching a word. The signal is what they
                   check once they have found the row, so it reads better as
                   the answer to the name than as the thing standing in front
                   of it. It also puts the two variable-width columns at the
                   ends rather than sandwiching the name. -->
              <tr>
                <th>Board</th>
                <th>Signal</th>
                <th>Target ID</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!rows.length">
                <!-- An empty table during a refresh must say it is working.
                     Silence here reads as "nothing is out there", which is a
                     factual claim we have not yet earned. -->
                <td colspan="4" class="empty">
                  {{ scanError ? "—"
                     : scanRefreshing ? "Scanning…"
                     : scanning ? "Listening… nothing heard yet."
                     : "Not scanning." }}
                </td>
              </tr>
              <template v-else v-for="r in rows" :key="r.id">
                <tr class="scan-row" :class="[r.band, { hit: r.match }]">
                  <td class="scan-name">
                    {{ r.label }}
                    <span class="scan-badge" v-if="r.auth"
                          title="Only accepts an update from someone who has its key">KEY</span>
                  </td>
                  <td class="scan-sig-cell" :title="r.bandLabel + ' — best ' + r.best + ' dBm over ' + r.n + ' sightings'">
                    <!-- The flex box is this span and not the <td>. A cell
                         given display:flex stops being a table-cell, so it
                         no longer stretches to the row's height or shares the
                         column's width — which showed up as this column's
                         bottom border sitting higher than the rest of the
                         row's and stopping short of the next column. -->
                    <span class="scan-sig">
                      <Icon :name="r.bandIcon" :size="18"/>
                      <span class="scan-dbm">{{ r.rssi }}</span>
                    </span>
                  </td>
                  <td class="scan-id">
                    <code>{{ r.id }}</code>
                  </td>
                  <td class="actions">
                    <!-- The glyph belongs to the Flash state only. Carrying
                         it into Cancel would label the way out with the icon
                         for the thing being backed out of. -->
                    <button class="small"
                            :disabled="!!flashBlocked(r)"
                            :title="flashBlocked(r)"
                            @click="togglePick(r.id)">
                      <Icon v-if="picking !== r.id" name="bolt_boost" :size="16"/>
                      {{ picking === r.id ? "Cancel" : "Flash…" }}
                    </button>
                  </td>
                </tr>
                <tr v-if="picking === r.id" class="scan-pick-row">
                  <td colspan="4">
                    <p class="muted" v-if="!candidates.length">
                      No .zip firmware packages on the device. Upload one first.
                    </p>
                    <button v-for="c in candidates" :key="c.full"
                            class="scan-file" @click="pick(r, c)"
                            :disabled="c.info && c.info.flashable === false">
                      <span class="scan-file-name">{{ c.name }}</span>
                      <span class="muted">
                        {{ fmtSize(c.size) }}<template v-if="c.info && c.info.pending"> · checking…</template>
                        <template v-else-if="c.info && c.info.flashable === false"> · {{ c.info.reason || "cannot be flashed" }}</template>
                        <template v-else-if="c.info && c.info.version"> · {{ c.info.version }}</template>
                      </span>
                    </button>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>

        <div class="cfg-foot">
          <!-- Live updates are what the screen is for, but they are also what
               makes it hard to click: rows re-sort under the pointer. Turning
               them off freezes the list; Refresh then takes one sweep on
               demand. -->
          <label class="scan-auto">
            <input type="checkbox" :checked="scanAuto"
                   @change="setScanAuto($event.target.checked)">
            Auto-refresh
          </label>
          <!-- Disabled while a sweep is in progress. Pressing again mid-sweep
               only restarts it, which looks like the button doing nothing. -->
          <button class="small" :disabled="dfuActive || scanRefreshing"
                  @click="refreshScan">
            <Icon name="refresh" :size="16"/>
            {{ scanRefreshing ? "Scanning…" : "Refresh" }}
          </button>
          <span class="grow"></span>
          <button @click="closeScanner">Close</button>
        </div>
      </div>
    </div>
  `,
};
