'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const root = path.join(__dirname, '../src/ui/desktop');
const recoverySource = fs.readFileSync(path.join(root, 'restartRecovery.js'), 'utf8');
const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');

function makeRecoveryStore() {
  const values = new Map();
  const localStorage = {
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); }
  };
  const window = { localStorage };
  vm.runInNewContext(recoverySource, vm.createContext({ window }));
  return { store: window.OnlyChatRestartRecovery, values, localStorage };
}

test('restart autosave round-trips the current session, composer draft, and complete Goal checkpoint', () => {
  const { store, values } = makeRecoveryStore();
  const goal = {
    goalPrompt: 'Finish the 3F Browser TODO', durationMs: 1_800_000, deadline: Date.now() + 1_000_000,
    fixedDuration: false, iteration: 4, sessionId: 'ses_aaaaaaaaaaaaaaaa', substantiveProgress: 2,
    blockedSteps: ['verify stale build'], nextTurnPrompt: 'Inspect the current artifact first.', inFlight: true,
    currentTurnPrompt: 'Check whether the previous tool completed.'
  };

  assert.equal(store.saveRecovery({ sessionId: 'ses_aaaaaaaaaaaaaaaa', sessionSource: 'internal', title: '3F work', composerDraft: 'unsent notes', pendingTurn: true, goal }), true);
  const restored = store.loadRecovery();
  assert.equal(restored.sessionId, 'ses_aaaaaaaaaaaaaaaa');
  assert.equal(restored.sessionSource, 'internal');
  assert.equal(restored.title, '3F work');
  assert.equal(restored.composerDraft, 'unsent notes');
  assert.equal(restored.pendingTurn, true);
  assert.equal(restored.goal.iteration, 4);
  assert.equal(restored.goal.inFlight, true);
  assert.match(restored.goal.currentTurnPrompt, /previous tool/);
  assert.ok(values.has('onlyChat.restartRecovery.v1'));
});

test('corrupt or unsupported autosave records are ignored and removable', () => {
  const { store, values, localStorage } = makeRecoveryStore();
  values.set('onlyChat.restartRecovery.v1', '{broken json');
  assert.equal(store.loadRecovery(), null);
  localStorage.setItem('onlyChat.restartRecovery.v1', JSON.stringify({ version: 99 }));
  assert.equal(store.loadRecovery(), null);
  assert.equal(store.clearRecovery(), true);
  assert.equal(store.loadRecovery(), null);
});

test('Only Chat saves on edits, periodic checkpoints, and exit; restart offers explicit Goal recovery', () => {
  assert.match(html, /<script src="restartRecovery\.js"><\/script>\s*<script src="notion-oauth\.js"><\/script>\s*<script src="app\.js"><\/script>/);
  assert.match(server, /pathname === '\/restartRecovery\.js'[\s\S]{0,180}path\.join\(this\.staticDir, 'restartRecovery\.js'\)/);
  assert.match(app, /composerInput\.addEventListener\('input',[\s\S]{0,260}persistRestartRecovery\(\)/);
  assert.match(app, /window\.setInterval\(persistRestartRecovery, RESTART_RECOVERY_SAVE_INTERVAL_MS\)/);
  assert.match(app, /window\.addEventListener\('pagehide', persistRestartRecovery\)/);
  assert.match(app, /window\.addEventListener\('beforeunload',\s*\(\)\s*=>\s*\{\s*persistRestartRecovery\(\);\s*\}\);/);
  assert.match(app, /if \(!await restoreRestartRecovery\(sessionsLoad\)\) startNewSession\(\)/);
  assert.match(app, /btnResumeSavedGoal[\s\S]{0,160}resumeSavedGoalFromRecovery/);
  assert.match(app, /저장된 대화와 초안을 복원했습니다/);
});
