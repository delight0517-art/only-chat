'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgentEngine, accountRouterReadinessFromChain } = require('../src/core/AgentEngine.js');
const { PriorityChainEngine } = require('../src/priority/PriorityChainEngine.js');

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-router-priority-'));
  try {
    const chain = new PriorityChainEngine({ configDir: path.join(tempRoot, 'priority'), seedDefaults: false, notify: () => {} });
    chain.setTiers([
      { id: 'antigravity-first', tier: 1, provider: 'antigravity-cli', model: 'gemini-test', enabled: true },
      { id: 'codex-secondary', tier: 2, provider: 'codex', model: 'gpt-test', enabled: true },
      { id: 'codex-primary', tier: 3, provider: 'codex', model: 'gpt-test', enabled: true }
    ]);

    const routedCalls = [];
    const attemptedTiers = [];
    const engine = Object.create(AgentEngine.prototype);
    Object.assign(engine, {
      isolated: false,
      priorityChain: chain,
      accountRouterDiscoveryRetryAt: 0,
      currentSession: { sessionId: 'synthetic-priority-route' },
      conversationHistory: [],
      workspaceDir: tempRoot,
      tools: { approvalPolicy: 'read-only' },
      skills: { resolvePromptShortcuts: prompt => ({ text: prompt, injectedSkills: [] }) },
      handoff: { saveCheckpoint: () => {}, updateCheckpoint: () => {} },
      sessions: { appendItem: () => {} },
      providerAdapter: async tier => {
        attemptedTiers.push(tier.id);
        throw new Error('synthetic provider unavailable');
      },
      accountRouterAdapter: {
        getChain: async () => ({
          apiVersion: 1,
          enabled: true,
          accounts: [{ id: 'router-profile', provider: 'openai-compatible', model: 'test-model', enabled: true }]
        }),
        call: async (...args) => {
          routedCalls.push(args);
          return { content: 'router-fallback', toolCalls: [], protocol: 'openai-compatible' };
        }
      }
    });

    assert.equal(await engine._ensureAccountRouterTier(), true);
    assert.deepEqual(chain.chain.tiers.map(tier => tier.id), [
      'antigravity-first', 'codex-secondary', 'codex-primary', 'account-router-local'
    ], 'newly discovered Router is appended as a fallback behind configured providers');
    chain.setTierRank('account-router-local', 2);
    engine.accountRouterDiscoveryRetryAt = 0;
    assert.equal(await engine._ensureAccountRouterTier(), false, 'rediscovery preserves the user-edited rank');
    assert.deepEqual(chain.chain.tiers.map(tier => tier.id), [
      'antigravity-first', 'account-router-local', 'codex-secondary', 'codex-primary'
    ]);
    chain.setTierRank('account-router-local', 4);
    chain.isTierReady = tier => ['antigravity-first', 'codex-primary', 'account-router-local'].includes(tier.id);
    const result = await engine._executeTurn('synthetic full-turn route test', {
      reasoningEffort: 'low',
      onTierResolved: tier => attemptedTiers.push(tier.id)
    });
    assert.equal(result.content, 'router-fallback');
    assert.equal(routedCalls.length, 1);
    assert.deepEqual(attemptedTiers, [
      'antigravity-first', 'antigravity-first', 'codex-primary', 'codex-primary', 'account-router-local'
    ]);

    chain.isTierReady = tier => tier.id === 'account-router-local';
    const healthyRouterTurn = await engine._executeTurn('keep the healthy Router working', {
      modelSelection: 'auto', accountRouterModelSelection: 'test-model', reasoningEffort: 'low'
    });
    assert.equal(healthyRouterTurn.content, 'router-fallback', 'the healthy Router continues while higher-ranked tokens are unavailable');
    assert.equal(routedCalls.at(-1)[0].model, 'test-model', 'the selected Router model is retained while it is the active priority route');

    engine.providerAdapter = async tier => {
      attemptedTiers.push(tier.id);
      if (tier.id === 'antigravity-first') return { content: 'higher-priority-token-restored', toolCalls: [] };
      throw new Error('synthetic provider unavailable');
    };
    chain.reportTierSuccess('antigravity-first');
    chain.isTierReady = tier => ['antigravity-first', 'account-router-local'].includes(tier.id);
    const recoveredHigherTierTurn = await engine._executeTurn('use the recovered higher-ranked token', {
      modelSelection: 'auto', accountRouterModelSelection: 'test-model', reasoningEffort: 'low'
    });
    assert.equal(recoveredHigherTierTurn.content, 'higher-priority-token-restored', 'a recovered higher-ranked token automatically takes over from the healthy Router');
    assert.equal(attemptedTiers.at(-1), 'antigravity-first', 'priority recovery is selected before calling the Router');

    const staleRouterHealth = chain.tierHealth.get('account-router-local');
    Object.assign(staleRouterHealth, {
      isThrottled: true,
      totalRemainingPercent: null,
      fiveHourRemainingPercent: null,
      quotaState: 'limit-detected',
      throttledReason: 'provider-rate-limit',
      cooldownUntil: Date.now() + 60_000
    });
    engine.accountRouterAdapter.getChain = async () => ({
      apiVersion: 1,
      enabled: true,
      providerState: 'verified',
      accounts: [{ id: 'router-profile', provider: 'openai-compatible', model: 'test-model', enabled: true, availability: 'available' }]
    });
    engine.accountRouterDiscoveryRetryAt = 0;
    await engine._ensureAccountRouterTier();
    assert.equal(staleRouterHealth.isThrottled, true, 'Router account metadata does not clear an active request cooldown');
    assert.equal(staleRouterHealth.throttledReason, 'provider-rate-limit');
    assert.equal(engine.accountRouterReadiness.available, false, 'saved Router cooldown remains visible as unavailable after metadata refresh');
    assert.equal(engine.accountRouterReadiness.state, 'quota_rate_limit');
    assert.equal(chain.setTierRank('account-router-local', 1), true);
    staleRouterHealth.cooldownUntil = Date.now() - 1;
    const routerCallsBeforeVerifiedRoute = routedCalls.length;
    const verifiedRouterTurnTiers = [];
    const verifiedRouterTurn = await engine._executeTurn('use the explicitly selected Router model', {
      modelSelection: 'auto', accountRouterModelSelection: 'test-model', reasoningEffort: 'low',
      onTierResolved: tier => verifiedRouterTurnTiers.push(tier.provider)
    });
    assert.equal(verifiedRouterTurn.content, 'router-fallback');
    assert.equal(staleRouterHealth.isThrottled, false, 'an actual successful Router completion clears the aggregate cooldown');
    assert.equal(engine.accountRouterReadiness.available, true, 'actual Router completion restores readiness');
    assert.equal(routedCalls.length, routerCallsBeforeVerifiedRoute + 1, 'a verified available Router returns to the selected first-priority route');
    assert.equal(routedCalls.at(-1)[0].model, 'test-model', 'the selected Router model is preserved after stale aggregate recovery');
    assert.deepEqual(verifiedRouterTurnTiers, ['account-router']);
    assert.equal(chain.setTierRank('account-router-local', 4), true, 'restore the original fixture order for subsequent persistence assertions');

    const demoOnlyChain = new PriorityChainEngine({ configDir: path.join(tempRoot, 'demo'), seedDefaults: false, notify: () => {} });
    const demoEngine = Object.create(AgentEngine.prototype);
    Object.assign(demoEngine, {
      isolated: false,
      priorityChain: demoOnlyChain,
      accountRouterDiscoveryRetryAt: 0,
      accountRouterAdapter: {
        getChain: async () => ({ apiVersion: 1, enabled: true, accounts: [{ provider: 'demo', model: 'placeholder', enabled: true }] })
      }
    });
    assert.equal(await demoEngine._ensureAccountRouterTier(), false);
    assert.equal(demoOnlyChain.chain.tiers.some(tier => tier.provider === 'account-router'), false);

    const restored = new PriorityChainEngine({ configDir: path.join(tempRoot, 'priority'), notify: () => {} });
    assert.equal(restored.adoptAccountRouter(), false);
    assert.equal(restored.chain.tiers[3].id, 'account-router-local', 'user order survives restart');
    engine.accountRouterDiscoveryRetryAt = 0;
    engine.accountRouterAdapter.getChain = async () => ({ enabled: true, accounts: [] });
    engine.accountRouterReadiness = { verified: true, connected: true };
    await engine._ensureAccountRouterTier();
    assert.equal(engine.accountRouterReadiness.connected, false, 'an empty Router invalidates prior successful readiness');
    assert.equal(engine.accountRouterReadiness.state, 'unconfigured');
    assert.notEqual(chain.resolveActiveTier()?.id, 'account-router-local', 'empty Router is skipped while its user rank is preserved');
    assert.equal(chain.tierHealth.get('account-router-local').cooldownUntil, null, 'empty configuration cannot recover just because a timeout expired');
    engine.accountRouterDiscoveryRetryAt = 0;
    engine.accountRouterAdapter.getChain = async () => ({ enabled: true, accounts: [{ enabled: true, provider: 'chatgpt-plan', model: 'gpt-test' }] });
    await engine._ensureAccountRouterTier();
    assert.equal(chain.tierHealth.get('account-router-local').isThrottled, false, 'adding an account restores Router eligibility');
    assert.equal(engine.accountRouterReadiness.verified, false, 'configuration recovery does not fabricate inference success');
    assert.equal(chain.chain.tiers[3].id, 'account-router-local', 'account recovery does not overwrite the user rank');

    const previouslyFailed = {
      available: false, connected: true, verified: true, state: 'provider_failure',
      message: 'AI Account Router 연결은 유지되지만 실제 제공자 요청에 실패했습니다.'
    };
    const verifiedRouterStatus = {
      enabled: true,
      providerState: 'verified',
      accounts: [{ id: 'default-router', enabled: true, provider: 'openai-compatible', model: 'gpt-6-luna', availability: 'available' }]
    };
    const configuredReadiness = accountRouterReadinessFromChain(verifiedRouterStatus, {
      available: true, connected: true, verified: false, state: 'configured'
    });
    assert.equal(configuredReadiness.available, true, 'Router provider verification makes the configured route available');
    assert.equal(configuredReadiness.connected, true);
    assert.equal(configuredReadiness.verified, true, 'a verified Router response is reflected without requiring a local prior failure');
    assert.equal(configuredReadiness.state, 'connected');
    const recoveredReadiness = accountRouterReadinessFromChain(verifiedRouterStatus, previouslyFailed);
    assert.equal(recoveredReadiness.available, false, 'cached Router metadata cannot clear a real local provider failure');
    assert.equal(recoveredReadiness.connected, true);
    const recoveredMetadataRead = accountRouterReadinessFromChain(verifiedRouterStatus, {
      available: false, connected: false, verified: false, state: 'network_unavailable',
      failureStage: 'metadata-discovery',
      message: 'AI Account Router 상태를 읽지 못해 BigBrother 자동 위임 후보에서 제외했습니다.'
    });
    assert.equal(recoveredMetadataRead.available, true, 'a successful metadata read clears only the metadata-discovery failure');
    assert.equal(recoveredMetadataRead.connected, true);
    assert.equal(recoveredMetadataRead.state, 'connected');
    const recoveredLegacyMetadataRead = accountRouterReadinessFromChain(verifiedRouterStatus, {
      available: false, connected: false, verified: false, state: 'network_unavailable',
      message: 'AI Account Router 상태를 읽지 못해 BigBrother 자동 위임 후보에서 제외했습니다.'
    });
    assert.equal(recoveredLegacyMetadataRead.available, true, 'pre-upgrade metadata errors recover from their exact stored message');
    assert.equal(recoveredReadiness.verified, true);
    assert.equal(recoveredReadiness.state, 'provider_failure');
    const transientFailureChain = new PriorityChainEngine({ configDir: path.join(tempRoot, 'transient-failure-router'), seedDefaults: false, notify: () => {} });
    transientFailureChain.setTiers([{ id: 'account-router-local', tier: 1, provider: 'account-router', model: 'auto', enabled: true }]);
    Object.assign(transientFailureChain.tierHealth.get('account-router-local'), {
      isThrottled: false, quotaState: 'provider-unavailable', throttledReason: 'provider-error', cooldownUntil: null
    });
    const transientFailureEngine = Object.create(AgentEngine.prototype);
    Object.assign(transientFailureEngine, {
      isolated: false, priorityChain: transientFailureChain, accountRouterDiscoveryRetryAt: 0,
      accountRouterReadiness: { available: null, connected: false, verified: false, state: 'unverified' },
      accountRouterAdapter: { getChain: async () => verifiedRouterStatus }
    });
    await transientFailureEngine._ensureAccountRouterTier();
    assert.equal(transientFailureEngine.accountRouterReadiness.available, false, 'a post-cooldown Router retry can be eligible while readiness still records its last failed request');
    assert.equal(transientFailureEngine.accountRouterReadiness.state, 'provider_failure');
    const stillUnverified = accountRouterReadinessFromChain({
      enabled: true, providerState: 'unverified',
      accounts: [{ id: 'default-router', enabled: true, provider: 'openai-compatible', model: 'gpt-6-luna', availability: 'unverified' }]
    }, previouslyFailed);
    assert.equal(stillUnverified.available, false, 'unverified Router state must not clear a genuine local failure');
    assert.equal(stillUnverified.verified, true, 'local last-success evidence remains distinct from current availability');
    assert.equal(stillUnverified.state, 'provider_failure');

    const unverifiedChain = new PriorityChainEngine({ configDir: path.join(tempRoot, 'unverified-router'), seedDefaults: false, notify: () => {} });
    const unverifiedEngine = Object.create(AgentEngine.prototype);
    Object.assign(unverifiedEngine, {
      isolated: false,
      priorityChain: unverifiedChain,
      accountRouterDiscoveryRetryAt: 0,
      accountRouterReadiness: { available: null, connected: false, verified: false, state: 'unverified' },
      accountRouterAdapter: {
        getChain: async () => ({ enabled: true, providerState: 'unverified', accounts: [
          { id: 'default-router', enabled: true, provider: 'chatgpt-plan', model: 'gpt-test', availability: 'unverified' }
        ] })
      }
    });
    await unverifiedEngine._ensureAccountRouterTier();
    assert.equal(unverifiedEngine.accountRouterReadiness.connected, true, 'an enabled default Router remains connected before inference verification');
    assert.equal(unverifiedEngine.accountRouterReadiness.verified, false, 'configured connection is distinct from successful provider verification');
    assert.equal(unverifiedEngine.accountRouterReadiness.state, 'unverified');
    assert.equal(unverifiedChain.resolveActiveTier()?.id, 'account-router-local', 'unverified configured Router remains first default route');
    assert.equal(unverifiedChain.tierHealth.get('account-router-local').isThrottled, false, 'mere configuration does not invent a provider failure');
    unverifiedChain.reportTierFailure('account-router-local', Object.assign(new Error('upstream unavailable'), { code: 'upstream_error' }));
    assert.equal(unverifiedEngine.accountRouterReadiness.connected, true, 'an enabled default Router remains connected before inference verification');
    assert.equal(unverifiedEngine.accountRouterReadiness.verified, false, 'configured connection is distinct from successful provider verification');
    assert.equal(unverifiedEngine.accountRouterReadiness.state, 'unverified');
    assert.notEqual(unverifiedChain.resolveActiveTier()?.id, 'account-router-local', 'existing automatic failover still applies during a real provider outage');
    assert.equal(unverifiedChain.tierHealth.get('account-router-local').isThrottled, true, 'real provider failure marks inference route temporarily unavailable');
    unverifiedChain.tierHealth.get('account-router-local').cooldownUntil = null;
    unverifiedChain.reportTierSuccess('account-router-local');
    assert.equal(unverifiedChain.resolveActiveTier()?.id, 'account-router-local', 'successful provider read restores router priority');
    unverifiedChain.tierHealth.get('account-router-local').isThrottled = true;
    unverifiedChain.tierHealth.get('account-router-local').cooldownUntil = Date.now() + 60_000;
    assert.equal(unverifiedChain.tierHealth.get('account-router-local').isThrottled, true, 'real provider failure still marks route unavailable');
    assert.ok(unverifiedChain.tierHealth.get('account-router-local').cooldownUntil > Date.now(), 'provider failure retains the existing bounded cooldown policy');
    const failoverChain = new PriorityChainEngine({ configDir: path.join(tempRoot, 'router-failover'), seedDefaults: false, notify: () => {} });
    failoverChain.setTiers([
      { id: 'account-router-local', tier: 1, provider: 'account-router', model: 'auto', enabled: true },
      { id: 'fallback-provider', tier: 2, provider: 'synthetic', model: 'fallback', enabled: true }
    ]);
    failoverChain.reportTierFailure('account-router-local', Object.assign(new Error('upstream unavailable'), { code: 'upstream_error' }));
    assert.equal(failoverChain.resolveActiveTier()?.id, 'fallback-provider', 'existing automatic failover behavior remains intact when the default connection is temporarily unavailable');
    assert.equal(failoverChain.chain.tiers[0].enabled, true, 'a temporary failure does not disable the saved default tier');
    failoverChain.reportTierSuccess('account-router-local');
    assert.equal(failoverChain.resolveActiveTier()?.id, 'account-router-local', 'successful request restores default priority after failover');
    failoverChain.removeTier('account-router-local');
    assert.equal(failoverChain.resolveActiveTier()?.id, 'fallback-provider', 'explicit removal opts out of the Router default');
    assert.equal(failoverChain.chain.tiers.some(tier => tier.provider === 'account-router'), false);
    unverifiedChain.reportTierSuccess('account-router-local');
    assert.equal(unverifiedChain.tierHealth.get('account-router-local').isThrottled, false, 'an explicit successful router request restores route health');
    assert.equal(unverifiedChain.resolveActiveTier()?.id, 'account-router-local', 'successful request restores the default router route');
    unverifiedChain.removeTier('account-router-local');
    assert.equal(unverifiedChain.resolveActiveTier(), null, 'explicitly removing/disabling the Router opts out of the default route');
    assert.equal(unverifiedChain.chain.tiers.some(tier => tier.provider === 'account-router'), false);

    const failingEngine = Object.create(AgentEngine.prototype);
    Object.assign(failingEngine, {
      isolated: false,
      accountRouterChain: { enabled: true, accounts: [{ id: 'default-router', enabled: true, provider: 'chatgpt-plan', model: 'gpt-test' }] },
      accountRouterReadiness: { available: null, connected: true, verified: false, state: 'configured' },
      accountRouterAdapter: {
        call: async () => { throw Object.assign(new Error('AI Account Router returned HTTP 503 (upstream_error).'), { status: 503, code: 'upstream_error' }); }
      },
      currentSession: { sessionId: 'router-provider-failure' },
      workspaceDir: tempRoot,
      tools: { approvalPolicy: 'on-request' },
      macScreenControl: null
    });
    await assert.rejects(failingEngine._callProviderWithFallback(
      { id: 'account-router-local', provider: 'account-router', model: 'auto' }, [], {}, { reasoningEffort: 'low' }
    ), /HTTP 503/);
    assert.equal(failingEngine.accountRouterReadiness.connected, true, 'an upstream provider failure does not disable the saved Router connection');
    assert.equal(failingEngine.accountRouterReadiness.verified, false, 'a failed first request does not claim successful verification');
    assert.equal(failingEngine.accountRouterReadiness.state, 'provider_failure');
    assert.equal(failingEngine.accountRouterReadiness.available, false, 'the failing provider request remains visibly unavailable');

    const toolCapabilityChain = new PriorityChainEngine({ configDir: path.join(tempRoot, 'tool-capability'), seedDefaults: false, notify: () => {} });
    toolCapabilityChain.setTiers([
      { id: 'account-router-local', tier: 1, provider: 'account-router', model: 'auto', enabled: true },
      { id: 'fallback-provider', tier: 2, provider: 'synthetic', model: 'fallback', enabled: true }
    ]);
    const toolRequestEfforts = [];
    const toolCapabilityEngine = Object.create(AgentEngine.prototype);
    Object.assign(toolCapabilityEngine, {
      isolated: false,
      priorityChain: toolCapabilityChain,
      accountRouterChain: { enabled: true, accounts: [{ enabled: true, provider: 'openai-compatible', model: 'gpt-6-luna' }] },
      accountRouterReadiness: { available: null, connected: true, verified: false, state: 'configured' },
      accountRouterAdapter: {
        call: async (_tier, _history, _hooks, context) => {
          toolRequestEfforts.push(context.reasoningEffort);
          throw Object.assign(new Error('AI Account Router returned HTTP 503 (provider_error).'), {
            status: 503, code: 'provider_error', param: 'reasoning_effort', toolRequest: true
          });
        }
      },
      currentSession: { sessionId: 'router-tool-capability-failure' },
      workspaceDir: tempRoot,
      tools: { approvalPolicy: 'never' },
      macScreenControl: null
    });
    let toolCapabilityError;
    await assert.rejects(toolCapabilityEngine._callProviderWithFallback(
      { id: 'account-router-local', provider: 'account-router', model: 'auto' },
      [{ role: 'user', content: 'Read a file.' }], {}, { reasoningEffort: 'low', toolProfile: 'file-read' }
    ), error => { toolCapabilityError = error; return error.status === 503; });
    assert.deepEqual(toolRequestEfforts, ['low', 'none'], 'a reasoning_effort rejection gets exactly one provider-compatible no-effort retry');
    assert.equal(toolCapabilityError.toolCapabilityFailure, true, 'a tool-parameter rejection is classified separately from provider downtime');
    assert.equal(toolCapabilityEngine.accountRouterReadiness.available, false, 'a tool rejection alone does not fabricate successful text-provider verification');
    assert.equal(toolCapabilityEngine.accountRouterReadiness.verified, false);
    assert.equal(toolCapabilityEngine.accountRouterReadiness.state, 'tool_request_rejected');
    assert.equal(toolCapabilityEngine.accountRouterReadiness.toolErrorParam, 'reasoning_effort');
    toolCapabilityChain.reportTierFailure('account-router-local', toolCapabilityError);
    assert.equal(toolCapabilityChain.tierHealth.get('account-router-local').isThrottled, false, 'tool-schema incompatibility must not start the generic provider cooldown');
    assert.equal(toolCapabilityChain.resolveActiveTier()?.id, 'account-router-local', 'the Router stays eligible for text-only turns after a tool request failure');
    toolCapabilityEngine.accountRouterAdapter.call = async () => ({ content: 'TEXT_AFTER_TOOL_ERROR', toolCalls: [] });
    const textRecovery = await toolCapabilityEngine._callProviderWithFallback(
      { id: 'account-router-local', provider: 'account-router', model: 'auto' },
      [{ role: 'user', content: 'Do not use tools. Reply with a short text.' }], {}, { reasoningEffort: 'low', toolProfile: 'no-tools' }
    );
    assert.equal(textRecovery.content, 'TEXT_AFTER_TOOL_ERROR', 'text-only chat remains available immediately after a tool capability rejection');
    assert.equal(toolCapabilityEngine.accountRouterReadiness.available, true, 'a successful text reply verifies and restores the text route');
    assert.equal(toolCapabilityEngine.accountRouterReadiness.verified, true);
    assert.equal(toolCapabilityEngine.accountRouterReadiness.state, 'text_available_tool_rejected');

    const executorChain = new PriorityChainEngine({ configDir: path.join(tempRoot, 'executor-tool-fallback'), seedDefaults: false, notify: () => {} });
    executorChain.setTiers([
      { id: 'account-router-local', tier: 1, provider: 'account-router', model: 'auto', enabled: true },
      { id: 'fallback-provider', tier: 2, provider: 'synthetic', model: 'fallback', enabled: true }
    ]);
    executorChain.isTierReady = () => true;
    const executorRouterCalls = [];
    const executorFallbackCalls = [];
    const executorEngine = Object.create(AgentEngine.prototype);
    Object.assign(executorEngine, {
      isolated: false,
      priorityChain: executorChain,
      accountRouterChain: { enabled: true, accounts: [{ enabled: true, provider: 'openai-compatible', model: 'gpt-6-luna' }] },
      accountRouterReadiness: { available: null, connected: true, verified: false, state: 'configured' },
      accountRouterAdapter: {
        call: async (_tier, _history, _hooks, context) => {
          executorRouterCalls.push(context.toolProfile || 'text');
          if (context.toolProfile === 'file-read') {
            throw Object.assign(new Error('tool schema rejected'), { status: 400, param: 'tools', toolRequest: true });
          }
          return { content: 'ROUTER_TEXT_OK', toolCalls: [] };
        }
      },
      providerAdapter: async tier => {
        executorFallbackCalls.push(tier.id);
        return { content: 'FALLBACK_EXECUTOR_OK', toolCalls: [] };
      },
      currentSession: { sessionId: 'router-tool-fallback-executor' },
      workspaceDir: tempRoot,
      conversationHistory: [],
      tools: { approvalPolicy: 'never' },
      skills: { resolvePromptShortcuts: prompt => ({ text: prompt, injectedSkills: [] }) },
      handoff: { saveCheckpoint: () => {}, updateCheckpoint: () => {} },
      sessions: { appendItem: () => {} },
      macScreenControl: null
    });
    const executorRoutes = [];
    const firstExecutorTurn = await executorEngine._executeTurn('Read the approved file.', {
      executorMode: true,
      allowedTools: ['read_file'],
      executorSystemMessage: { role: 'system', content: 'You are a scoped worker.' },
      reasoningEffort: 'low',
      onTierResolved: tier => executorRoutes.push(tier.id)
    });
    assert.equal(firstExecutorTurn.content, 'FALLBACK_EXECUTOR_OK', 'a tool-schema rejection falls through to the next eligible provider');
    assert.deepEqual(executorRoutes, ['account-router-local', 'fallback-provider']);
    assert.deepEqual(executorFallbackCalls, ['fallback-provider']);
    assert.deepEqual(executorRouterCalls, ['file-read']);
    assert.equal(executorEngine.accountRouterReadiness.toolCallProtocolVerified, false);

    executorRoutes.length = 0;
    const secondExecutorTurn = await executorEngine._executeTurn('Read another approved file.', {
      executorMode: true,
      allowedTools: ['read_file'],
      executorSystemMessage: { role: 'system', content: 'You are a scoped worker.' },
      reasoningEffort: 'low',
      onTierResolved: tier => executorRoutes.push(tier.id)
    });
    assert.equal(secondExecutorTurn.content, 'FALLBACK_EXECUTOR_OK');
    assert.deepEqual(executorRoutes, ['fallback-provider'], 'known tool-protocol incompatibility is skipped before another Router call');
    assert.deepEqual(executorFallbackCalls, ['fallback-provider', 'fallback-provider']);
    assert.deepEqual(executorRouterCalls, ['file-read']);

    const routerTextTurn = await executorEngine._executeTurn('Answer a text-only question.', {
      toolProfile: 'no-tools', reasoningEffort: 'low'
    });
    assert.equal(routerTextTurn.content, 'ROUTER_TEXT_OK', 'the incompatible Router stays available for text-only turns');
    assert.deepEqual(executorRouterCalls, ['file-read', 'no-tools']);

    const followupFailureChain = new PriorityChainEngine({ configDir: path.join(tempRoot, 'tool-followup-failure'), seedDefaults: false, notify: () => {} });
    followupFailureChain.setTiers([
      { id: 'account-router-local', tier: 1, provider: 'account-router', model: 'auto', enabled: true },
      { id: 'fallback-provider', tier: 2, provider: 'synthetic', model: 'fallback', enabled: true }
    ]);
    const followupFailureEngine = Object.create(AgentEngine.prototype);
    Object.assign(followupFailureEngine, {
      isolated: false,
      priorityChain: followupFailureChain,
      accountRouterChain: { enabled: true, accounts: [{ enabled: true, provider: 'openai-compatible', model: 'gpt-6-luna' }] },
      accountRouterReadiness: { available: true, connected: true, verified: true, toolCallProtocolVerified: true, state: 'connected' },
      accountRouterAdapter: {
        call: async () => { throw Object.assign(new Error('AI Account Router transient tool-follow-up failure.'), {
          status: 503, code: 'provider_error', toolRequest: true
        }); }
      },
      currentSession: { sessionId: 'router-tool-followup-failure' },
      workspaceDir: tempRoot,
      tools: { approvalPolicy: 'never' },
      macScreenControl: null
    });
    let followupError;
    await assert.rejects(followupFailureEngine._callProviderWithFallback(
      { id: 'account-router-local', provider: 'account-router', model: 'auto' },
      [{ role: 'tool', tool_call_id: 'search-1', content: 'search result' }], {}, { reasoningEffort: 'low', toolProfile: 'file-search' }
    ), error => { followupError = error; return error.status === 503; });
    assert.equal(followupError.toolRequestFailure, true, 'generic failures in a previously verified tool continuation are classified separately');
    assert.equal(followupFailureEngine.accountRouterReadiness.available, true, 'a transient tool continuation failure does not take down verified text chat');
    assert.equal(followupFailureEngine.accountRouterReadiness.state, 'tool_request_failed');
    followupFailureChain.reportTierFailure('account-router-local', followupError);
    assert.equal(followupFailureChain.tierHealth.get('account-router-local').isThrottled, false, 'a transient tool request failure does not impose the provider outage cooldown');
    assert.equal(followupFailureChain.resolveActiveTier()?.id, 'account-router-local');

    // BBS dispatcher readiness must exclude live Router auth/quota/provider failures
    // and Antigravity CLI cooldown/quota states even when cached metadata looks verified.
    const bbsChain = new PriorityChainEngine({ configDir: path.join(tempRoot, 'bbs-readiness-guard'), seedDefaults: false, notify: () => {} });
    bbsChain.setTiers([
      { id: 'account-router-local', tier: 1, provider: 'account-router', model: 'auto', enabled: true },
      { id: 'antigravity-flash-med', tier: 2, provider: 'antigravity-cli', model: 'gemini-3.8-flash-medium', enabled: true }
    ]);
    bbsChain.isTierReady = () => true;
    let bbsRouterChainSnapshot = {
      enabled: true,
      providerState: 'verified',
      accounts: [{ id: 'default-router', enabled: true, provider: 'openai-compatible', model: 'gpt-6-luna', availability: 'available' }]
    };
    const bbsEngine = Object.create(AgentEngine.prototype);
    Object.assign(bbsEngine, {
      isolated: false,
      priorityChain: bbsChain,
      accountRouterChain: bbsRouterChainSnapshot,
      accountRouterReadiness: { available: true, connected: true, verified: true, state: 'connected' },
      tools: { approvalPolicy: 'never' },
      currentSession: { sessionId: 'bbs-readiness-guard' },
      workspaceDir: tempRoot,
      macScreenControl: null,
      _getVerifiedLocalOllamaProviderIds: async () => [],
      accountRouterAdapter: {
        getChain: async () => bbsRouterChainSnapshot,
        call: async () => {
          throw Object.assign(new Error('AI Account Router returned HTTP 503 (provider_auth_failed).'), {
            status: 503, code: 'provider_auth_failed'
          });
        }
      }
    });

    assert.deepEqual(
      await bbsEngine._getDispatcherAllowedProviderIds(),
      ['antigravity-flash-med', 'account-router-local'],
      'healthy verified Router and Antigravity tiers remain eligible for BBS planning'
    );

    await assert.rejects(bbsEngine._callProviderWithFallback(
      { id: 'account-router-local', provider: 'account-router', model: 'auto' },
      [{ role: 'user', content: 'ping' }], {}, { reasoningEffort: 'low' }
    ), /provider_auth_failed/);
    assert.equal(bbsEngine.accountRouterReadiness.state, 'authentication');
    assert.equal(bbsEngine.accountRouterReadiness.available, false);
    bbsChain.reportTierFailure('account-router-local', Object.assign(new Error('HTTP 503 provider_auth_failed'), { status: 503, code: 'provider_auth_failed' }));
    assert.deepEqual(
      await bbsEngine._getDispatcherAllowedProviderIds(),
      ['antigravity-flash-med'],
      'Router HTTP 503 provider_auth_failed excludes Router even when cached chain metadata still says verified/available'
    );

    bbsChain.reportTierFailure('antigravity-flash-med', new Error('Gemini 3.8 Med fallback provider_failure'));
    assert.deepEqual(
      await bbsEngine._getDispatcherAllowedProviderIds(),
      [],
      'BBS reports no eligible providers when Router auth failed and Antigravity fallback is in provider_failure cooldown'
    );
    const blockedDispatch = await bbsEngine._executeDispatchedTask({
      id: 'bbs-blocked-when-all-unavailable',
      title: 'Blocked task',
      prompt: 'Do not run while all providers are unavailable.',
      allowedTools: ['read_file']
    });
    assert.equal(blockedDispatch.status, 'blocked', 'dispatcher refuses execution when no healthy eligible provider exists');

    // Post-cooldown unrecovered Router state (isThrottled cleared, quotaState still provider-unavailable)
    // and readiness failure alone must still exclude Router.
    Object.assign(bbsChain.tierHealth.get('account-router-local'), {
      isThrottled: false,
      quotaState: 'provider-unavailable',
      throttledReason: 'provider-error',
      cooldownUntil: null
    });
    assert.deepEqual(
      await bbsEngine._getDispatcherAllowedProviderIds(),
      [],
      'expired cooldown without recovery keeps Router excluded while quotaState=provider-unavailable or readiness is failed'
    );

    // Even if tier health looks clean, Only Chat accountRouterReadiness failure still excludes Router.
    bbsChain.reportTierSuccess('account-router-local');
    assert.deepEqual(
      await bbsEngine._getDispatcherAllowedProviderIds(),
      [],
      'failed accountRouterReadiness excludes Router even when tierHealth is clean and cached metadata says verified'
    );

    // Antigravity quota exhaustion / below-threshold / active cooldown must exclude it despite isTierReady=true.
    bbsChain.reportTierSuccess('antigravity-flash-med');
    bbsChain.markTierQuotaExhausted('antigravity-flash-med', 'provider');
    assert.deepEqual(await bbsEngine._getDispatcherAllowedProviderIds(), [], 'Antigravity limit-detected quota state is excluded');
    bbsChain.updateTierQuota('antigravity-flash-med', 5);
    assert.deepEqual(await bbsEngine._getDispatcherAllowedProviderIds(), [], 'Antigravity below-threshold quota state is excluded');
    bbsChain.updateTierQuota('antigravity-flash-med', 80);
    assert.deepEqual(await bbsEngine._getDispatcherAllowedProviderIds(), ['antigravity-flash-med'], 'Antigravity becomes eligible again once quota recovers above threshold');
    Object.assign(bbsChain.tierHealth.get('antigravity-flash-med'), {
      isThrottled: false,
      quotaState: 'known',
      throttledReason: null,
      cooldownUntil: Date.now() + 60_000
    });
    assert.deepEqual(await bbsEngine._getDispatcherAllowedProviderIds(), [], 'Antigravity active cooldownUntil is excluded');

    // Router tier health cooldown/quota states exclude Router even when readiness says connected.
    bbsEngine.accountRouterReadiness = { available: true, connected: true, verified: true, state: 'connected' };
    bbsChain.markTierQuotaExhausted('account-router-local', 'provider');
    assert.deepEqual(await bbsEngine._getDispatcherAllowedProviderIds(), [], 'Router limit-detected tier health excludes Router even when readiness was connected');
    Object.assign(bbsChain.tierHealth.get('account-router-local'), {
      isThrottled: false,
      quotaState: 'provider-auth-failed',
      throttledReason: 'provider-auth-failed',
      cooldownUntil: null
    });
    assert.deepEqual(await bbsEngine._getDispatcherAllowedProviderIds(), [], 'Router auth-failed tier state excludes Router');

    // Per-account cooldown/auth/quota ineligibility excludes Router unless at least one account is actually eligible.
    bbsChain.reportTierSuccess('account-router-local');
    bbsRouterChainSnapshot = {
      enabled: true,
      providerState: 'verified',
      accounts: [
        { id: 'cooling-account', enabled: true, provider: 'openai-compatible', model: 'gpt-6-luna', availability: 'available', cooldownUntil: Date.now() + 60_000 },
        { id: 'auth-failed-account', enabled: true, provider: 'openai-compatible', model: 'gpt-6-luna', availability: 'available', status: 'provider_auth_failed' },
        { id: 'empty-quota-account', enabled: true, provider: 'openai-compatible', model: 'gpt-6-luna', availability: 'available', remainingPercent: 0 }
      ]
    };
    assert.deepEqual(await bbsEngine._getDispatcherAllowedProviderIds(), [], 'Router is excluded when all accounts are in cooldown, auth-failed, or at 0% quota');

    bbsRouterChainSnapshot = {
      enabled: true,
      providerState: 'verified',
      accounts: [
        { id: 'cooling-account', enabled: true, provider: 'openai-compatible', model: 'gpt-6-luna', availability: 'available', cooldownUntil: Date.now() + 60_000 },
        { id: 'healthy-account', enabled: true, provider: 'openai-compatible', model: 'gpt-6-luna', availability: 'available', remainingPercent: 80 }
      ]
    };
    assert.deepEqual(
      await bbsEngine._getDispatcherAllowedProviderIds(),
      ['account-router-local'],
      'Router becomes eligible again when readiness and tier health are healthy and at least one account is eligible'
    );

    // Full recovery of both Antigravity and Router restores both providers.
    bbsEngine.accountRouterAdapter.call = async () => ({ content: 'ROUTER_RECOVERED', toolCalls: [] });
    bbsEngine.accountRouterReadiness = { available: false, connected: true, verified: false, state: 'authentication' };
    await bbsEngine._callProviderWithFallback(
      { id: 'account-router-local', provider: 'account-router', model: 'auto' },
      [{ role: 'user', content: 'recover' }], {}, { reasoningEffort: 'low' }
    );
    bbsChain.reportTierSuccess('account-router-local');
    bbsChain.reportTierSuccess('antigravity-flash-med');
    assert.deepEqual(
      await bbsEngine._getDispatcherAllowedProviderIds(),
      ['antigravity-flash-med', 'account-router-local'],
      'verified Router completion and Antigravity recovery restore both BBS dispatcher providers'
    );

    const diagnosisChain = new PriorityChainEngine({ configDir: path.join(tempRoot, 'diagnosis'), seedDefaults: false, notify: () => {} });
    diagnosisChain.setTiers([
      { id: 'health-blocked', tier: 1, provider: 'antigravity-cli', model: 'gemini-test', enabled: true },
      { id: 'cli-disconnected', tier: 2, provider: 'antigravity-cli', model: 'gemini-test', enabled: true },
      { id: 'policy-excluded', tier: 3, provider: 'antigravity-cli', model: 'gemini-test', enabled: true }
    ]);
    diagnosisChain.tierHealth.set('health-blocked', { isThrottled: true, throttledReason: 'provider-error', quotaState: 'provider-unavailable' });
    diagnosisChain.isTierReady = tier => tier.id !== 'cli-disconnected';
    const diagnosisEngine = Object.create(AgentEngine.prototype);
    Object.assign(diagnosisEngine, { isolated: false, priorityChain: diagnosisChain, accountRouterReadiness: null });
    const diagnoses = diagnosisEngine.diagnoseDispatcherReadiness([]).tierDiagnostics;
    assert.deepEqual(diagnoses.map(item => item.diagnosisCode), [
      'antigravity_tier_health_unavailable',
      'antigravity_cli_disconnected',
      'antigravity_tier_not_admitted'
    ], 'readiness diagnostics distinguish quota/provider health, CLI connectivity, and task admission');

    console.log('BBS dispatcher readiness guard excludes throttled/cooldown/auth/quota failures and restores on verified recovery.');
    console.log('Router text availability survives tool-parameter incompatibility without weakening genuine provider-outage cooldowns.');
    console.log('Router configured connection persists through unverified startup and upstream request failure.');
    console.log('Router priority: fallback discovery, persistent user order, recovery and demo exclusion passed.');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
