'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const app = fs.readFileSync(path.join(__dirname, '../src/ui/desktop/app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '../src/ui/desktop/index.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '../src/ui/desktop/app.css'), 'utf8');
const restartRecovery = fs.readFileSync(path.join(__dirname, '../src/ui/desktop/restartRecovery.js'), 'utf8');

test('Only Chat Desktop UI markup and styles support Goal Mode (Pursuing Goal)', () => {
  assert.match(html, /id="goalModeBanner"/, 'index.html must provide a visible Goal Mode active banner');
  assert.match(html, /id="goalModeText"/, 'index.html must provide text indicating pursuing goal status');
  assert.match(html, /id="btnGoalToggle"/, 'index.html must provide a Goal Mode toggle button');
  assert.match(html, /id="btnCancelGoal"/, 'index.html must provide a goal cancel button');
  assert.match(html, /id="btnResumeSavedGoal"/, 'restart recovery must expose an explicit saved Goal resume action');
  assert.match(html, /id="restartRecoveryStatus"[^>]*role="status"/, 'the UI must show local autosave status');

  assert.match(css, /\.goal-pill/, 'app.css must style the Goal Mode pill');
  assert.match(css, /\.goal-mode-banner/, 'app.css must style the active goal banner');
  assert.match(css, /\.goal-mode-banner\[hidden\]\s*\{[^}]*display\s*:\s*none\s*!important\s*;/, 'a hidden Goal Mode banner must use display:none even though the banner uses display:flex');
  assert.match(css, /goalPulse/, 'app.css must include an active pulse animation for pursuing goal');
});

test('parseClientGoalDuration correctly parses duration formats', () => {
  const start = app.indexOf('function parseClientGoalDuration(val) {');
  const end = app.indexOf('\nfunction cancelActiveGoal(', start);
  assert.ok(start >= 0 && end > start, 'parseClientGoalDuration must be extractable');

  const context = {};
  vm.runInNewContext(`${app.slice(start, end)}\nglobalThis.parse = parseClientGoalDuration;`, context);

  assert.equal(context.parse('10m'), 10 * 60_000);
  assert.equal(context.parse('30m'), 30 * 60_000);
  assert.equal(context.parse('1h'), 60 * 60_000);
  assert.equal(context.parse('2h'), 120 * 60_000);
  assert.equal(context.parse('3h'), 180 * 60_000);
  assert.equal(context.parse('8h'), 480 * 60_000, 'the UI supports an overnight Goal duration');
  assert.equal(context.parse(''), 30 * 60_000, 'defaults to 30 minutes when omitted');
  assert.equal(context.parse('unknown'), 30 * 60_000, 'defaults to 30 minutes on invalid format');
});

test('restart recovery preserves a full overnight Goal instead of truncating it', () => {
  assert.match(restartRecovery, /Math\.min\(goal\.durationMs, 480 \* 60_000\)/);
});

test('Goal circuit breaker fingerprints roots, retries once, resets only on progress, and expires at 60 minutes', () => {
  const start = app.indexOf('const GOAL_STALL_LIMIT_MS =');
  const end = app.indexOf('\nfunction parseClientGoalDuration', start);
  assert.ok(start >= 0 && end > start, 'Goal circuit breaker helpers must be extractable');
  const context = {};
  vm.runInNewContext(`${app.slice(start, end)}\nglobalThis.goalCircuit = { goalBlockerFingerprint, recordGoalBlocker, recordGoalProgress, goalStallExpired, goalStallCheckpoint };`, context);
  const circuit = context.goalCircuit;
  const goal = { blockerProgress: Object.create(null), substantiveProgress: 0, stalledSince: null, blockerFingerprint: '' };

  const first = circuit.recordGoalBlocker(goal, 'Google Drive eviction failed for /Users/test/File 12.4 GiB', 10_000);
  assert.equal(first.repeated, false);
  assert.equal(goal.stalledSince, 10_000);
  const sameCause = circuit.recordGoalBlocker(goal, 'Google Drive eviction failed for /Users/other/File 9.7 GiB', 20_000);
  assert.equal(sameCause.repeated, true, 'dynamic paths and sizes do not disguise the same root cause');
  assert.equal(circuit.goalStallExpired(goal, 10_000 + 60 * 60_000 - 1), false);
  assert.equal(circuit.goalStallExpired(goal, 10_000 + 60 * 60_000), true);

  circuit.recordGoalProgress(goal, 30_000);
  assert.equal(goal.stalledSince, null);
  assert.equal(circuit.recordGoalBlocker(goal, 'Google Drive eviction failed for /Users/other/File 9.7 GiB', 40_000).repeated, false,
    'a verified source/state change permits a fresh one-time retry');
  const checkpoint = circuit.goalStallCheckpoint(goal, 'Use another evidence-backed route.');
  assert.equal(checkpoint.blockerFirstSeenAt, new Date(40_000).toISOString());
  assert.equal(checkpoint.lastSubstantiveProgressAt, new Date(40_000).toISOString(), 'a new blocker diagnosis is new evidence');
  assert.match(checkpoint.nextAction, /evidence-backed/);
});

test('Goal tool-call fingerprints are stable, private, and stop repeats after a blocked step', () => {
  const start = app.indexOf('function stableGoalToolCallValue');
  const end = app.indexOf('\nfunction goalBlockerFingerprint(', start + 1);
  assert.ok(start >= 0 && end > start, 'Goal tool-call fingerprint helpers must be extractable');
  const context = {};
  vm.runInNewContext(`${app.slice(start, end)}\nglobalThis.goalToolCalls = { stableGoalToolCallValue, goalToolCallFingerprint, recordGoalToolCallFingerprints };`, context);
  const helpers = context.goalToolCalls;
  const first = helpers.goalToolCallFingerprint('exec_command', { path: '/Users/alice/private.txt', mode: 'read' });
  const reordered = helpers.goalToolCallFingerprint('exec_command', { mode: 'read', path: '/Users/alice/private.txt' });
  const changed = helpers.goalToolCallFingerprint('exec_command', { path: '/Users/alice/private.txt', mode: 'write' });
  assert.equal(first, reordered, 'object key order does not affect the fingerprint');
  assert.notEqual(first, changed, 'changed arguments produce a different fingerprint');
  assert.doesNotMatch(first, /\/Users\/alice\/private\.txt/, 'fingerprint does not reveal a raw file path');

  const seen = new Set();
  assert.equal(helpers.recordGoalToolCallFingerprints(seen, first).repeated, false);
  assert.equal(helpers.recordGoalToolCallFingerprints(seen, first).repeated, true, 'the second identical fingerprint is repeated');
  assert.equal(helpers.recordGoalToolCallFingerprints(seen, changed).repeated, false, 'a changed fingerprint is not repeated');

  const executeStart = app.indexOf('async function executeTurnCore(');
  const executeEnd = app.indexOf('\nfunction clearCurrentAbortControllerIfSame', executeStart);
  assert.ok(executeStart >= 0 && executeEnd > executeStart, 'executeTurnCore source range must be extractable');
  const executeSource = app.slice(executeStart, executeEnd);
  assert.match(executeSource, /event\.type\s*===\s*['"]tool_start['"][\s\S]*?goalToolCallFingerprint\(event\.call\.name,/,
    'executeTurnCore tool_start branch fingerprints the called tool');
  assert.match(executeSource, /return\s*\{[\s\S]*?execution[\s\S]*?toolCallFingerprints/,
    'executeTurnCore returns execution with tool-call fingerprints');

  const goalIterationStart = app.indexOf('async function runGoalIterationTurn(');
  const goalIterationEnd = app.indexOf('\nasync function executeTurnCore(', goalIterationStart);
  assert.ok(goalIterationStart >= 0 && goalIterationEnd > goalIterationStart, 'runGoalIterationTurn source range must be extractable');
  const goalIterationSource = app.slice(goalIterationStart, goalIterationEnd);
  assert.match(goalIterationSource, /recordGoalToolCallFingerprints/,
    'runGoalIterationTurn records tool-call fingerprints');
  assert.match(goalIterationSource, /repeatedToolCall[\s\S]*?activeGoal\.blockedSteps\.length\s*>\s*0[\s\S]*?reportIncompleteActiveGoal/,
    'a repeated tool call with blocked steps reports the Goal incomplete');

  assert.match(app, /toolCallFingerprints:\s*Array\.isArray\(goal\.toolCallFingerprints\)\s*\?\s*goal\.toolCallFingerprints/, 'serializeGoalForRestart persists only the fingerprint array');
  assert.match(app, /goal\.toolCallFingerprints\s*=\s*\[\]/, 'recordGoalProgress clears fingerprint history');
  assert.match(app, /return\s+\{[^}]*toolCallFingerprints/s, 'executeTurnCore returns the fingerprint array');
});

test('app.js integrates /goal slash command and Goal Mode execution loop', () => {
  assert.match(app, /const goalMatch = prompt\.trim\(\)\.match/, 'app.js must parse /goal command');
  assert.match(app, /cancelActiveGoal/, 'app.js must support goal cancellation');
  assert.match(app, /finishActiveGoal/, 'app.js must support goal completion');
  assert.match(app, /startGoalMode/, 'app.js must support starting goal mode');
  assert.match(app, /runGoalIterationTurn/, 'app.js must execute autonomous goal loop iterations');
  assert.match(app, /Pursuing Goal · 목표 추구 중/, 'app.js must display pursuing goal state');
  assert.match(app, /GOAL_STEP_BLOCKED/, 'app Goal Mode must route blocked substeps through its circuit breaker');
  assert.match(app, /Goal 미완료/, 'deadline and circuit-breaker stops must be visibly incomplete');
});

test('CLI only-chat goal works with active desktop server and streams turns', async () => {
  const { runOnlyChatGoal } = require('../bin/codex.js');
  let now = 1_000;
  const turns = [];
  const goal = await runOnlyChatGoal({
    baseUrl: 'http://127.0.0.1:8899',
    prompt: '테스트 목표',
    durationMs: 2_000,
    now: () => now,
    write: () => {},
    fetchImpl: async (url, options) => {
      turns.push(options.body);
      now += 1_500;
      return {
        ok: true,
        body: {
          getReader() {
            let done = false;
            return {
              async read() {
                if (done) return { done: true };
                done = true;
                const chunk = turns.length === 1
                  ? 'data: {"type":"message_delta","delta":"1단계 작업 완료"}\n\ndata: {"type":"turn_complete"}\n\n'
                  : 'data: {"type":"message_delta","delta":"GOAL_COMPLETE"}\n\ndata: {"type":"turn_complete"}\n\n';
                return { done: false, value: Buffer.from(chunk) };
              },
              releaseLock() {}
            };
          }
        }
      };
    }
  });

  assert.equal(goal.ok, true);
  assert.equal(goal.iteration, 2, 'Goal autonomously pursues sequential turns until completion');
  assert.equal(turns.length, 2);
  assert.match(turns[0], /테스트 목표/);
  assert.match(turns[1], /계속 같은 Goal을 진행하세요/);
});

test('normal Goal fixedRules directs step blocking while safe work remains', () => {
  const start = app.indexOf('const fixedRules = fixedDuration');
  const end = app.indexOf('\n\n  const firstTurnPrompt', start);
  assert.ok(start >= 0, 'fixedRules assignment start must be found');
  assert.ok(end > start, 'fixedRules assignment end must be found');
  const context = { fixedDuration: false };
  vm.runInNewContext(`${app.slice(start, end)}\nglobalThis.rules = fixedRules;`, context);

  assert.match(context.rules, /GOAL_STEP_BLOCKED[\s\S]*?다른 안전한 하위 작업을 계속 진행/,
    'one blocked subtask must be marked while other safe work continues');
  assert.match(context.rules, /모든 남은 안전한 작업이 막혔거나 더 이상 진행 가능한 안전한 작업이 없을 때만 GOAL_BLOCKED/,
    'GOAL_BLOCKED is reserved for when no remaining safe task can proceed');
});

test('fixed-duration CLI Goal records a tool error and continues with changed-input context', async () => {
  const { runOnlyChatGoal } = require('../bin/codex.js');
  let now = 1_000;
  const requests = [];
  const goal = await runOnlyChatGoal({
    baseUrl: 'http://127.0.0.1:8899',
    prompt: '3F TODO 진행',
    durationMs: 2_500,
    fixedDuration: true,
    now: () => now,
    write: () => {},
    fetchImpl: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      now += 2_000;
      const events = requests.length === 1
        ? [
          { type: 'tool_start', call: { id: 'bad-command', name: 'exec_command', args: { command: 'agent-coord integration-backlog list' } } },
          { type: 'tool_end', result: { call: { id: 'bad-command', name: 'exec_command' }, result: { exitCode: 2, stdout: '', stderr: 'invalid choice: integration-backlog' } } },
          { type: 'error', category: 'tool_execution_failed' }
        ]
        : [
          { type: 'message_delta', delta: '오류를 피하는 다른 읽기 경로를 진행합니다.' },
          { type: 'turn_complete' }
        ];
      const stream = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n';
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
  });

  assert.equal(goal.iteration, 2, 'one failed tool call must not end the fixed-duration Goal');
  assert.equal(requests.length, 2);
  assert.match(requests[1].prompt, /이전 회차 도구 실패/);
  assert.match(requests[1].prompt, /invalid choice: integration-backlog/);
  assert.match(requests[1].prompt, /동일 호출 반복 금지/);
  assert.equal(goal.ok, false, 'the bounded test duration ends incomplete rather than claiming Goal completion');
  assert.equal(goal.category, 'goal_time_limit');

  let retryNow = 1_000;
  let repeatedCalls = 0;
  const repeatedRoot = await runOnlyChatGoal({
    baseUrl: 'http://127.0.0.1:8899', prompt: '도구 실패 회복', durationMs: 10_000,
    fixedDuration: true, now: () => retryNow, write: () => {},
    fetchImpl: async () => {
      repeatedCalls++;
      retryNow += 1_000;
      return new Response([
        `data: ${JSON.stringify({ type: 'tool_start', call: { id: `bad-${repeatedCalls}`, name: 'exec_command' } })}\n\n`,
        `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: `bad-${repeatedCalls}`, name: 'exec_command' }, result: { exitCode: 2, stdout: '', stderr: 'invalid choice: integration-backlog' } } })}\n\n`,
        `data: ${JSON.stringify({ type: 'error', category: 'tool_execution_failed' })}\n\n`,
        'data: [DONE]\n\n'
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
  });
  assert.equal(repeatedRoot.category, 'goal_no_progress', 'the same root failure stops after one changed-input retry');
  assert.equal(repeatedCalls, 2);
});

test('Goal loop safely aborts on consecutive errors and cleans up timers', () => {
  assert.match(app, /event\.type === 'turn_error'/, 'executeTurnCore must recognize SSE turn_error event');
  assert.match(app, /activeGoal\.consecutiveErrors\s*>=\s*2/, 'runGoalIterationTurn must stop after one changed-input retry fails');
  assert.match(app, /같은 명령이나 경로를 그대로 반복하지 말고/, 'the retry changes its diagnostic/action instruction');
  assert.match(app, /reportIncompleteActiveGoal\(/, 'automatic stop must be labeled incomplete, not successful');
  assert.match(app, /const goalObj = activeGoal;\s*activeGoal = null;/, 'cancelActiveGoal and finishActiveGoal must null activeGoal immediately');
  assert.match(app, /window\.addEventListener\('beforeunload',\s*\(\)\s*=>\s*\{\s*persistRestartRecovery\(\);\s*\}\);/, 'beforeunload must save recovery without canceling the active Goal');
  assert.doesNotMatch(app, /window\.addEventListener\('beforeunload',[\s\S]{0,180}cancelActiveGoal\(/, 'app restart must not silently mark the saved Goal canceled');
  assert.match(app, /resumePrompt = wasInFlight[\s\S]*?같은 작업을 그대로 다시 실행하지 마세요/, 'recovery must inspect possible partial effects instead of blindly replaying an in-flight Goal turn');
});
