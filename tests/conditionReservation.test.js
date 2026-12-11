'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-condition-reservation-'));
process.env.ONLYCHAT_CONDITION_RESERVATION_DIR = temp;
const reservation = require('../tools/condition-reservation/condition-reservation.js');

function inputs({ active = false, fresh = true, alternatives = 1, wifiAvailable = true } = {}) {
  return {
    scan: () => ({ available: wifiAvailable, alternateSavedNetworkCount: alternatives, currentSSID: 'must-not-escape' }),
    autoWifi: () => ({ available: true, recentDecisionCount: 1, decisionCounts: { stayCurrentGoodEnough: 1 }, connectionChangeObserved: false, latestDecisionAt: null }),
    closer: () => ({ schema: '35closer.agent.v1', result: {
      available: true, fresh, ageSeconds: 3,
      workProtection: { observedActiveJob: active, agentDisplayProtectionActive: active }
    } })
  };
}

async function main() {
  const eligible = reservation.collectConditions(inputs());
  assert.equal(eligible.eligible, true);
  assert.equal(JSON.stringify(eligible).includes('must-not-escape'), false, 'Wi-Fi identity is never serialized');
  assert.equal(reservation.collectConditions(inputs({ active: true })).eligible, false);
  assert.equal(reservation.collectConditions(inputs({ fresh: false })).eligible, false);
  assert.equal(reservation.collectConditions(inputs({ alternatives: 0 })).eligible, false);
  assert.equal(reservation.collectConditions(inputs({ wifiAvailable: false })).eligible, false);
  const decisionFile = path.join(temp, 'decisions.jsonl');
  fs.writeFileSync(decisionFile, `${JSON.stringify({ kind: 'switchTo', timestamp: '2026-11-13T21:00:00Z', currentSSID: 'must-not-escape', currentBSSID: 'aa:bb:cc:dd:ee:ff' })}\n`);
  const summary = reservation.summarizeAutoWifiDecisions(decisionFile);
  assert.equal(summary.decisionCounts.switchTo, 1);
  assert.equal(JSON.stringify(summary).includes('must-not-escape'), false, 'AutoWiFi decision summary excludes SSID values');
  assert.equal(JSON.stringify(summary).includes('aa:bb:cc:dd:ee:ff'), false, 'AutoWiFi decision summary excludes BSSID values');

  reservation.arm();
  const calls = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    const body = options.method === 'POST'
      ? { schedule: { id: 'sch_condition_test', status: 'scheduled', nextRunAt: '2026-11-13T21:05:00.000Z' } }
      : options.method === 'DELETE' ? { ok: true }
        : { schedule: { id: 'sch_condition_test', status: 'scheduled' } };
    return { ok: true, status: options.method === 'POST' ? 201 : 200, text: async () => JSON.stringify(body) };
  };
  try {
    const now = Date.parse('2026-11-13T21:00:00.000Z');
    await reservation.monitorOnce({ now, ...inputs() });
    await reservation.monitorOnce({ now: now + 30_000, ...inputs() });
    assert.equal(calls.length, 0, 'requires three stable observations');
    const triggered = await reservation.monitorOnce({ now: now + 60_000, ...inputs() });
    assert.equal(triggered.state, 'scheduled');
    assert.equal(calls.filter(call => call.options.method === 'POST').length, 1, 'creates one schedule after the stable condition');
    const payload = JSON.parse(calls.find(call => call.options.method === 'POST').options.body);
    assert.deepEqual(payload.allowedTools, ['read_file']);
    assert.equal(payload.frequency, 'once');
    assert.equal(payload.prompt.includes('Do not change Wi-Fi or power settings'), true);
    await reservation.monitorOnce({ now: now + 90_000, ...inputs() });
    assert.equal(calls.filter(call => call.options.method === 'POST').length, 1, 'a triggered reservation never duplicates its task');
    const cancelled = await reservation.monitorOnce({ now: now + 120_000, ...inputs({ active: true }) });
    assert.equal(cancelled.state, 'armed', 'pending one-shot is cancelled when the conditions stop holding');
    assert.equal(calls.filter(call => call.options.method === 'DELETE').length, 1);
  } finally {
    global.fetch = originalFetch;
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

main().then(() => console.log('conditionReservation.test.js: PASS')).catch(error => {
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch (_) {}
  console.error(error);
  process.exitCode = 1;
});
