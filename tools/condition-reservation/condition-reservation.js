'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCANNER = path.join(__dirname, 'known-wifi-scan.swift');
const DEFAULT_STATE_DIR = path.join(os.homedir(), 'Library/Application Support/Only Chat/condition-reservation');
const STATE_DIR = path.resolve(process.env.ONLYCHAT_CONDITION_RESERVATION_DIR || DEFAULT_STATE_DIR);
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const EVIDENCE_FILE = path.join(STATE_DIR, 'last-condition.json');
const WIFI_DECISIONS_FILE = process.env.ONLYCHAT_AUTOWIFI_DECISIONS || path.join(os.homedir(), 'Library/Application Support/auto-wifi/decisions.jsonl');
const API_ORIGIN = process.env.ONLYCHAT_CONDITION_RESERVATION_API || 'http://127.0.0.1:8899';
const CLOSE_R_CLI = process.env.ONLYCHAT_35CLOSER_CLI || path.join(os.homedir(), 'appDev/devtool/35Closer_App/scripts/35closerctl');
const MAX_35CLOSER_AGE_SECONDS = 120;
const STABLE_SAMPLES_REQUIRED = 3;
const EXECUTION_DELAY_MS = 90_000;
const WIFI_DECISION_KINDS = new Set(['stay', 'stayCurrentGoodEnough', 'rejectedSwitch', 'rejectedSwitchCooldown', 'switchTo', 'noCurrentConnection']);

function secureDirectory() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(STATE_DIR);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('condition reservation directory is unsafe');
  fs.chmodSync(STATE_DIR, 0o700);
}

function readJson(file, fallback = null) {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('condition reservation file is unsafe');
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

function atomicJson(file, value) {
  secureDirectory();
  const temp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(temp, file);
  fs.chmodSync(file, 0o600);
}

function runJson(executable, args, timeout = 12_000) {
  const result = spawnSync(executable, args, { encoding: 'utf8', timeout, maxBuffer: 256 * 1024, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: os.homedir() } });
  if (result.error || result.status !== 0) return null;
  try { return JSON.parse(result.stdout); } catch (_) { return null; }
}

function summarizeAutoWifiDecisions(file = WIFI_DECISIONS_FILE) {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) return { available: false, recentDecisionCount: 0, decisionCounts: {}, connectionChangeObserved: false, latestDecisionAt: null };
    const fd = fs.openSync(file, 'r');
    let text = '';
    try {
      const length = Math.min(stat.size, 128 * 1024);
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, Math.max(0, stat.size - length));
      text = buffer.toString('utf8');
    } finally { fs.closeSync(fd); }
    const lines = text.split(/\r?\n/);
    if (stat.size > 128 * 1024) lines.shift();
    const rows = lines.slice(-250).flatMap(line => {
      try {
        const row = JSON.parse(line);
        if (!row || !WIFI_DECISION_KINDS.has(row.kind) || typeof row.timestamp !== 'string') return [];
        return [{ kind: row.kind, timestamp: row.timestamp, ssid: typeof row.currentSSID === 'string' ? row.currentSSID : null, bssid: typeof row.currentBSSID === 'string' ? row.currentBSSID : null }];
      } catch (_) { return []; }
    });
    const decisionCounts = {};
    for (const row of rows) decisionCounts[row.kind] = (decisionCounts[row.kind] || 0) + 1;
    const connectionChangeObserved = rows.some((row, index) => index > 0 && (row.ssid !== rows[index - 1].ssid || row.bssid !== rows[index - 1].bssid));
    return { available: true, recentDecisionCount: rows.length, decisionCounts, connectionChangeObserved, latestDecisionAt: rows.at(-1)?.timestamp || null };
  } catch (_) {
    return { available: false, recentDecisionCount: 0, decisionCounts: {}, connectionChangeObserved: false, latestDecisionAt: null };
  }
}

function collectConditions({ now = Date.now(), scan = () => runJson('/usr/bin/swift', [SCANNER]), closer = () => runJson(CLOSE_R_CLI, ['agent', '--client', 'oasis', 'status']), autoWifi = () => summarizeAutoWifiDecisions() } = {}) {
  const wifi = scan();
  const status = closer();
  const autoWifiDecisions = autoWifi();
  const closerResult = status?.result;
  const age = Number(closerResult?.ageSeconds);
  const work = closerResult?.workProtection;
  const workFresh = status?.schema === '35closer.agent.v1' && closerResult?.available === true && closerResult?.fresh === true
    && Number.isFinite(age) && age >= 0 && age <= MAX_35CLOSER_AGE_SECONDS
    && typeof work?.observedActiveJob === 'boolean';
  const wifiFresh = wifi?.available === true && Number.isInteger(wifi.alternateSavedNetworkCount) && wifi.alternateSavedNetworkCount >= 0;
  const noActiveWork = workFresh && work.observedActiveJob === false && work.agentDisplayProtectionActive === false;
  const alternateAvailable = wifiFresh && wifi.alternateSavedNetworkCount > 0;
  return {
    observedAt: new Date(now).toISOString(),
    eligible: workFresh && wifiFresh && noActiveWork && alternateAvailable,
    conditions: {
      workStatusFresh: workFresh,
      noActiveAgentWork: noActiveWork,
      alternateSavedWifiInRange: alternateAvailable
    },
    autoWifiDecisions,
    diagnostics: {
      workStatusAgeSeconds: workFresh ? age : null,
      alternateSavedNetworkCount: wifiFresh ? wifi.alternateSavedNetworkCount : null,
      wifiScanAvailable: wifiFresh,
      workStatusAvailable: workFresh,
      error: !wifiFresh ? (wifi?.error || 'wifi_scan_unavailable') : !workFresh ? '35closer_work_status_unavailable_or_stale' : null
    }
  };
}

async function api(pathname, options = {}) {
  const response = await fetch(new URL(pathname, API_ORIGIN), {
    ...options,
    headers: { 'content-type': 'application/json', origin: API_ORIGIN, ...(options.headers || {}) },
    signal: AbortSignal.timeout(5000)
  });
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch (_) { throw new Error(`Only Chat returned invalid JSON (${response.status})`); }
  if (!response.ok) throw new Error(`Only Chat API returned HTTP ${response.status}: ${body.error || 'request_failed'}`);
  return body;
}

function scheduledTaskInput(state, runAt) {
  return {
    title: state.title,
    prompt: `Read the sanitized condition snapshot at ${EVIDENCE_FILE}. Continue only if eligible is true and observedAt is no older than 90 seconds; otherwise stop immediately without other tools. Summarize the observed conditions and the AutoWiFi decision counts/connection-change flag. These summaries do not by themselves prove an automatic Wi-Fi switch or macOS sleep. Do not change Wi-Fi or power settings, force a network switch, request sleep, or expose network names or credentials. State that actual sleep evidence must be read after the computer wakes.`,
    allowedTools: ['read_file'],
    frequency: 'once',
    runAt: new Date(runAt).toISOString(),
    enabled: true
  };
}

async function monitorOnce({ now = Date.now(), scan, closer, autoWifi } = {}) {
  secureDirectory();
  const state = readJson(STATE_FILE);
  if (!state || !['armed', 'scheduled'].includes(state.state)) return { state: state?.state || 'not_armed' };
  const snapshot = collectConditions({ now, ...(scan ? { scan } : {}), ...(closer ? { closer } : {}), ...(autoWifi ? { autoWifi } : {}) });
  state.lastObservation = snapshot;
  const previousSampleAt = Date.parse(state.lastSampleAt || '');
  const sampleIsSpaced = !Number.isFinite(previousSampleAt) || now - previousSampleAt >= 25_000;
  if (!snapshot.eligible) {
    state.stableSamples = 0;
    state.lastSampleAt = new Date(now).toISOString();
  } else if (sampleIsSpaced) {
    state.stableSamples = (state.stableSamples || 0) + 1;
    state.lastSampleAt = new Date(now).toISOString();
  }
  if (state.scheduleId) {
    try {
      const result = await api(`/api/schedules/${encodeURIComponent(state.scheduleId)}`);
      const remoteStatus = result.schedule?.status;
      if (!result.schedule) {
        state.state = 'finished';
        state.lastEvent = 'scheduled_task_missing';
      } else if (['completed', 'blocked', 'failed', 'interrupted'].includes(remoteStatus)) {
        state.state = 'finished';
        state.lastEvent = `scheduled_task_${remoteStatus}`;
      } else if (!snapshot.eligible && remoteStatus === 'scheduled') {
        await api(`/api/schedules/${encodeURIComponent(state.scheduleId)}`, { method: 'DELETE' });
        state.scheduleId = null;
        state.scheduledRunAt = null;
        state.state = 'armed';
        state.stableSamples = 0;
        state.lastEvent = 'pending_schedule_cancelled_conditions_changed';
      }
      delete state.lastError;
    } catch (error) {
      if (/HTTP 404/.test(error.message)) {
        state.state = 'finished';
        state.lastEvent = 'scheduled_task_missing';
      } else {
        state.lastEvent = 'scheduled_task_status_unavailable';
        state.lastError = error.message;
      }
    }
  } else if (!snapshot.eligible) {
    state.stableSamples = 0;
    delete state.lastError;
  } else if (state.stableSamples >= STABLE_SAMPLES_REQUIRED) {
    try {
      const runAt = now + EXECUTION_DELAY_MS;
      const created = await api('/api/schedules', { method: 'POST', body: JSON.stringify(scheduledTaskInput(state, runAt)) });
      if (!created.schedule?.id) throw new Error('Only Chat did not return the created schedule id');
      state.scheduleId = created.schedule.id;
      state.scheduledRunAt = created.schedule.nextRunAt || new Date(runAt).toISOString();
      state.state = 'scheduled';
      state.triggeredAt = new Date(now).toISOString();
      state.lastEvent = 'condition_true_one_shot_task_scheduled';
      delete state.lastError;
    } catch (error) {
      state.stableSamples = 0;
      state.lastEvent = 'schedule_create_failed_retry_after_stable_rescan';
      state.lastError = error.message;
    }
  }
  atomicJson(EVIDENCE_FILE, snapshot);
  atomicJson(STATE_FILE, state);
  return { state: state.state, stableSamples: state.stableSamples, scheduledRunAt: state.scheduledRunAt || null, eligible: snapshot.eligible, conditions: snapshot.conditions };
}

function arm({ title = 'AutoWiFi safe-window validation' } = {}) {
  secureDirectory();
  const state = {
    schemaVersion: 1,
    state: 'armed',
    title: String(title).trim().slice(0, 120) || 'AutoWiFi safe-window validation',
    stableSamples: 0,
    scheduleId: null,
    scheduledRunAt: null,
    armedAt: new Date().toISOString(),
    lastObservation: null,
    lastEvent: 'armed'
  };
  atomicJson(STATE_FILE, state);
  return state;
}

function status() {
  return { reservation: readJson(STATE_FILE), lastCondition: readJson(EVIDENCE_FILE) };
}

async function cancel() {
  secureDirectory();
  const state = readJson(STATE_FILE);
  if (!state) return { state: 'not_armed' };
  if (state.scheduleId) {
    try { await api(`/api/schedules/${encodeURIComponent(state.scheduleId)}`, { method: 'DELETE' }); }
    catch (error) { if (!/HTTP 404/.test(error.message)) throw error; }
  }
  state.state = 'cancelled';
  state.lastEvent = 'cancelled_by_user';
  atomicJson(STATE_FILE, state);
  return { state: state.state };
}

async function main() {
  const command = process.argv[2];
  if (command === 'arm') console.log(JSON.stringify(arm(), null, 2));
  else if (command === 'status') console.log(JSON.stringify(status(), null, 2));
  else if (command === 'monitor') console.log(JSON.stringify(await monitorOnce(), null, 2));
  else if (command === 'cancel') console.log(JSON.stringify(await cancel(), null, 2));
  else { console.error('usage: condition-reservation.js arm|status|monitor|cancel'); process.exitCode = 2; }
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });

module.exports = { collectConditions, summarizeAutoWifiDecisions, monitorOnce, scheduledTaskInput, arm, status, cancel, STABLE_SAMPLES_REQUIRED };
