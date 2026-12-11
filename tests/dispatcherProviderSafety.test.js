'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { AgentEngine } = require('../src/core/AgentEngine.js');

function makeEngine(accounts) {
  const engine = Object.create(AgentEngine.prototype);
  engine.isolated = false;
  engine.priorityChain = {
    chain: { tiers: [{ id: 'antigravity-free', provider: 'antigravity-cli', enabled: true }, { id: 'account-router-local', provider: 'account-router', enabled: true }] },
    isTierReady: () => true
  };
  engine.tools = {};
  engine._getVerifiedLocalOllamaProviderIds = async () => [];
  engine._getAccountRouterAdapter = async () => ({ getChain: async () => ({ enabled: true, providerState: 'verified', accounts }) });
  return engine;
}

test('dispatcher accepts verified Router models regardless of free or paid model pricing', async () => {
  const free = makeEngine([{ id: 'free', provider: 'openai-compatible', model: 'google/gemma-4-31b:free', availability: 'available', enabled: true }]);
  assert.deepEqual(await free._getDispatcherAllowedProviderIds(), ['antigravity-free', 'account-router-local']);

  const paid = makeEngine([{ id: 'paid', provider: 'chatgpt-plan', model: 'gpt-6-luna', availability: 'available', enabled: true }]);
  assert.deepEqual(await paid._getDispatcherAllowedProviderIds(), ['antigravity-free', 'account-router-local']);

  const mixed = makeEngine([
    { id: 'free', provider: 'openai-compatible', model: 'google/gemma-4-31b:free', availability: 'available', enabled: true },
    { id: 'paid', provider: 'chatgpt-plan', model: 'gpt-6-luna', availability: 'available', enabled: true }
  ]);
  assert.deepEqual(await mixed._getDispatcherAllowedProviderIds(), ['antigravity-free', 'account-router-local'], 'a paid route remains eligible alongside free accounts');

  const unverified = makeEngine([{ id: 'pending', provider: 'chatgpt-plan', model: 'gpt-6-luna', availability: 'unverified', enabled: true }]);
  assert.deepEqual(await unverified._getDispatcherAllowedProviderIds(), ['antigravity-free'], 'unverified Router accounts remain blocked while a ready manager-planning tier is advertised');
});

test('dispatcher admits only configured Ollama tiers whose exact model is installed locally', async () => {
  const engine = makeEngine([{ id: 'paid', provider: 'openai-compatible', model: 'google/gemini-2.5-flash', enabled: true }]);
  delete engine._getVerifiedLocalOllamaProviderIds;
  const ollama = { id: 'ollama-qwen', provider: 'ollama', model: 'qwen2.5:3b', enabled: true };
  engine.priorityChain.chain.tiers.push(ollama);
  const requests = [];
  const installed = await engine._getVerifiedLocalOllamaProviderIds([ollama], async (url, options) => {
    requests.push({ url, host: options.headers.Host });
    return new Response(JSON.stringify({ models: [{ name: 'qwen2.5:3b' }, { name: 'mistral:7b' }] }), { status: 200 });
  });
  assert.deepEqual(installed, ['ollama-qwen']);
  assert.deepEqual(requests, [{ url: 'http://127.0.0.1:11434/api/tags', host: '127.0.0.1:11434' }]);

  const unavailable = await engine._getVerifiedLocalOllamaProviderIds([ollama], async () =>
    new Response(JSON.stringify({ models: [{ name: 'mistral:7b' }] }), { status: 200 }));
  assert.deepEqual(unavailable, [], 'a different installed model must not validate the configured tier');

  engine._getVerifiedLocalOllamaProviderIds = async () => ['ollama-qwen'];
  assert.deepEqual(await engine._getDispatcherAllowedProviderIds(), ['antigravity-free', 'ollama-qwen'], 'a verified local model remains eligible alongside ready manager-planning tiers');
});

test('dispatcher allows light-only Ollama for For AI tasks with read-only tools, but not mutating tools', async () => {
  const engine = makeEngine([]);
  engine.priorityChain.chain.tiers = [{
    id: 'ollama-qwen', provider: 'ollama', model: 'qwen2.5:3b', enabled: true, taskScope: 'light_only'
  }];
  engine._getVerifiedLocalOllamaProviderIds = async tiers => tiers.map(tier => tier.id);
  const readOnlyTask = {
    forAiProject: 'for_ai', requireToolExecution: true,
    allowedTools: ['read_file', 'list_files', 'search_files'], prompt: 'Inspect the scoped source.'
  };

  assert.deepEqual(await engine._getDispatcherAllowedProviderIds(readOnlyTask), ['ollama-qwen']);
  assert.deepEqual(await engine._getDispatcherAllowedProviderIds({
    ...readOnlyTask, allowedTools: ['read_file', 'edit_file']
  }), [], 'mutation-capable tasks remain ineligible for a light-only model');
});

test('dispatcher blocks before creating a worker when no verified scoped-tool provider is ready', async () => {
  const engine = makeEngine([{ id: 'pending', provider: 'chatgpt-plan', model: 'gpt-6-luna', availability: 'unverified', enabled: true }]);
  engine.isolated = false;
  engine.dataDir = '/tmp/onlychat-provider-safety-test';
  engine.workspaceDir = '/tmp/onlychat-provider-safety-test/workspace';
  const result = await engine._executeDispatchedTask({ id: 'must-stay-blocked', title: 'Read-only task', prompt: 'Do not run.', allowedTools: ['read_file'] });
  assert.equal(result.status, 'blocked');
  assert.match(result.reason, /작업 카드에 사용할 수 있는/);
  const fs = require('node:fs');
  const code = fs.readFileSync('src/core/AgentEngine.js', 'utf8');
  assert.ok(code.length > 0);
});

test('dispatcher admits Antigravity only for a currently owned, path-scoped BigBrother task', async () => {
  const engine = makeEngine([]);
  const taskKey = 'manager-scoped-task';
  const task = {
    id: `${taskKey}-1`, registryTaskKey: taskKey, managerOwnerChatId: 'manager-chat',
    repositoryPath: process.cwd(), targetFiles: ['src/core/AgentEngine.js'],
    allowedTools: ['read_file']
  };
  const record = {
    taskKey, ownerChatId: 'manager-chat', repositoryPath: process.cwd(), status: 'executing',
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(), leasePaths: ['src/core/AgentEngine.js'],
    paths: ['src/core/AgentEngine.js'],
    execution: { tasks: [{ files: task.targetFiles, allowedTools: task.allowedTools }] },
    executionProgress: [{ id: task.id, status: 'running' }]
  };
  engine.tools.taskRegistryStore = { getTask: () => record };

  assert.deepEqual(await engine._getDispatcherAllowedProviderIds(task), ['antigravity-free']);
  record.leasePaths = [];
  assert.deepEqual(await engine._getDispatcherAllowedProviderIds(task), ['antigravity-free'], 'read-only tasks use declared paths without a write lease');
  task.allowedTools = ['read_file', 'edit_file'];
  record.execution.tasks[0].allowedTools = task.allowedTools;
  assert.deepEqual(await engine._getDispatcherAllowedProviderIds(task), [], 'mutation-capable tasks still require a write lease');
  task.allowedTools = ['read_file'];
  record.execution.tasks[0].allowedTools = task.allowedTools;
  record.paths = ['another-file.js'];
  assert.deepEqual(await engine._getDispatcherAllowedProviderIds(task), [], 'read scope cannot escape declared paths');
  record.paths = ['src/core/AgentEngine.js'];
  assert.deepEqual(await engine._getDispatcherAllowedProviderIds(), ['antigravity-free'], 'readiness may advertise a provider for manager planning');
  assert.deepEqual(await engine._getDispatcherAllowedProviderIds({ ...task, managerOwnerChatId: 'other-chat' }), [], 'execution must reject a task card owned by another chat');
  record.leaseExpiresAt = new Date(Date.now() - 1).toISOString();
  assert.deepEqual(await engine._getDispatcherAllowedProviderIds(task), [], 'an expired task lease must exclude the CLI worker');
});

test('dispatcher auto-probes unthrottled provider-unavailable account-router even while Tier2 fallback is ready', async () => {
  const engine = makeEngine([{ id: 'antigravity-google', provider: 'antigravity-cli', model: 'gemini-4-hydrogen-medium', availability: 'available', enabled: true }]);
  engine.priorityChain.chain.tiers[1].health = { quotaState: 'provider-unavailable', isThrottled: false };
  engine.accountRouterReadiness = { available: true, connected: false, verified: false, state: 'provider_failure' };
  let probed = 0;
  engine._ensureAccountRouterTier = async () => true;
  engine.probeAccountRouter = async () => {
    probed += 1;
    engine.priorityChain.chain.tiers[1].health = { quotaState: 'unknown', isThrottled: false };
    return { ok: true };
  };
  await engine._executeDispatchedTask({ id: 'probe-recovery-task', title: 'Test', prompt: 'Inspect files', allowedTools: ['read_file'] })
    .catch(() => {});
  assert.equal(probed, 1);
});

test('AgentEngine For AI trusted instructions enforce end-to-end verification and session data protection', () => {
  const fs = require('node:fs');
  const source = fs.readFileSync('src/core/AgentEngine.js', 'utf8');
  assert.match(source, /빌드·설치\/적용·실행 확인까지 일괄 진행/);
  assert.match(source, /실제 앱 반영을 확인하기 전에는 완료로 보고하지 마세요/);
  assert.match(source, /사용자 세션 데이터 보호와 검증된 격리 실행 경로를 우선 적용/);
  assert.match(source, /구체적 차단 사유를 보고하세요/);
});
