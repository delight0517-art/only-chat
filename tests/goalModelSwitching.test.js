'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  normalizeAntigravityModelId,
  isSupportedAntigravityModel,
  resolveModelEffort
} = require('../src/providers/AntigravityCliAdapter.js');
const { PriorityChainEngine } = require('../src/priority/PriorityChainEngine.js');
const { AgentEngine } = require('../src/core/AgentEngine.js');
const { runOnlyChatGoal } = require('../bin/codex.js');

test('AntigravityCliAdapter normalizes and resolves hydrogen_low and neon orchestrator models', () => {
  assert.equal(normalizeAntigravityModelId('hydrogen _low'), 'gemini-4-hydrogen-low');
  assert.equal(normalizeAntigravityModelId('neon-orchestrator'), 'gemini-pro-orchestrator-neon');
  assert.equal(isSupportedAntigravityModel('gemini-4-hydrogen-low'), true);
  assert.equal(isSupportedAntigravityModel('gemini-4-neon-low'), true);
  assert.equal(isSupportedAntigravityModel('gemini-pro-orchestrator-neon'), true);
  assert.deepEqual(resolveModelEffort('gemini-4-hydrogen-low', 'low'), { model: 'gemini-4-hydrogen-low', passEffort: false });
  assert.deepEqual(resolveModelEffort('gemini-pro-orchestrator-neon', 'low'), { model: 'gemini-pro-orchestrator-neon', passEffort: false });
});

test('PriorityChainEngine resolves dynamic Antigravity models onto enabled antigravity-cli tier', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-prio-'));
  try {
    const engine = new PriorityChainEngine({
      configDir: dir,
      notify: () => {},
      isTierReady: () => true
    });
    const tier = engine.resolveActiveTier(null, 'gemini-4-hydrogen-low');
    assert.ok(tier);
    assert.equal(tier.provider, 'antigravity-cli');
    assert.equal(tier.model, 'gemini-4-hydrogen-low');

    const neonTier = engine.resolveActiveTier(null, 'gemini-pro-orchestrator-neon');
    assert.ok(neonTier);
    assert.equal(neonTier.provider, 'antigravity-cli');
    assert.equal(neonTier.model, 'gemini-pro-orchestrator-neon');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AgentEngine switch_model and notify_user tools update session model and emit callbacks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-agent-'));
  try {
    const notifications = [];
    const switched = [];
    const engine = new AgentEngine({ isolated: true, dataDir: dir, workspaceDir: path.join(dir, 'workspace') });
    engine.priorityChain.notify = (title, message) => notifications.push({ title, message });
    engine.priorityChain.chain.tiers = [
      { id: 'antigravity-test', provider: 'antigravity-cli', model: 'gemini-4-hydrogen-low', enabled: true }
    ];
    engine.initSession({ model: 'gemini-4-hydrogen-low' });

    const callbacks = {
      modelSelection: 'gemini-4-hydrogen-low',
      onModelSwitched: info => switched.push(info),
      onUserNotification: info => notifications.push(info)
    };
    const switchRes = await engine._executeSwitchModelTool({ model: 'gemini-4-neon-low', reason: '10 out of 1' }, callbacks);
    assert.equal(switchRes.ok, true);
    assert.equal(switchRes.model, 'gemini-4-neon-low');
    assert.equal(callbacks.modelSelection, 'gemini-4-neon-low');
    assert.equal(engine.currentSession.model, 'gemini-4-neon-low');
    assert.equal(switched.length, 1);

    const notifyRes = await engine._executeNotifyUserTool({ title: '로그인 필요', message: '패스키를 확인해 주세요.' }, callbacks);
    assert.equal(notifyRes.ok, true);
    assert.equal(notifications.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runOnlyChatGoal routes hydrogen_low and escalates to gemini-4-neon-low on repeated GOAL_STEP_BLOCKED', async () => {
  const seenModels = [];
  let turn = 0;
  const mockFetch = async () => {
    turn += 1;
    const responseText = turn <= 2
      ? 'GOAL_STEP_BLOCKED: structural borrow error'
      : 'fixed\nGOAL_COMPLETE';
    const sse = [
      `data: ${JSON.stringify({ type: 'message_delta', delta: responseText })}`,
      `data: ${JSON.stringify({ type: 'turn_complete', summary: { response: { content: responseText } } })}`,
      'data: [DONE]'
    ].join('\n\n') + '\n\n';
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  const wrappedFetch = async (url, init) => {
    if (String(url).endsWith('/api/turn')) {
      const body = JSON.parse(init.body);
      seenModels.push(body.modelSelection);
    }
    return mockFetch(url, init);
  };
  const result = await runOnlyChatGoal({
    baseUrl: 'http://127.0.0.1:8899',
    prompt: '기본 사용 모델 hydrogen _low, 실패 시 Neon Orchestrator로 해결',
    durationMs: 60_000,
    fixedDuration: false,
    fetchImpl: wrappedFetch,
    write: () => {}
  });
  assert.equal(result.ok, true);
  assert.equal(seenModels[0], 'gemini-4-hydrogen-low');
});
