'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DesktopServer } = require('../src/ui/desktop/server.js');
const {
  SPACE_KEEPER_CHAT_SCHEMA_VERSION,
  SPACE_KEEPER_STORAGE_PLAN_SCHEMA,
  MAX_BODY_BYTES,
  MAX_TIMEOUT_MS,
  ALLOWED_FALLBACK_PROVIDER,
  ALLOWED_FALLBACK_MODEL,
  parseAndValidateSpaceKeeperPlan,
  formatRedactedSpaceKeeperLog
} = require('../src/ui/desktop/spaceKeeperChatRoute.js');

const VALID_PLAN = {
  summary: '안전 후보를 확인했습니다.',
  risk: 'warning',
  nextStep: '검토 카드에서 항목을 확인하세요.',
  supervisoryDirective: '최종 승인 전에는 이동하지 않습니다.',
  recommendations: [{ name: 'Homebrew', action: 'review', reason: '재생성 가능한 캐시' }],
  driveRecommendations: [],
  generatedRecommendations: [{ candidateId: 'cand-1', reason: '빌드 캐시' }],
  applicationRecommendations: [{ appId: 'com.example.old', action: 'review', reason: '오래 미사용' }]
};

function makePayload(overrides = {}) {
  return {
    schemaVersion: SPACE_KEEPER_CHAT_SCHEMA_VERSION,
    taskId: 'task-chat-task-001',
    mode: 'storage',
    model: 'auto',
    timeoutMs: 15_000,
    instructions: 'You are Space Keeper.',
    question: '정리 후보를 알려줘',
    turns: [{ role: 'user', content: '이전 질문' }],
    context: {
      freeGB: 24.5,
      goalGB: 50.0,
      generatedCandidates: [{ candidateId: 'cand-1', kind: 'generated cache' }]
    },
    ...overrides
  };
}

function invokeLocalRoute(app, body, { headers = {}, remoteAddress = '127.0.0.1', method = 'POST', url = '/api/spacekeeper/chat' } = {}) {
  const serialized = typeof body === 'string' ? body : JSON.stringify(body);
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.socket = { remoteAddress };
  req.headers = {
    host: `127.0.0.1:${app.port}`,
    'content-type': 'application/json',
    ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  };

  const res = new EventEmitter();
  res.writableEnded = false;
  res.statusCode = 200;
  res.headers = {};
  let rawResponse = '';
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });

  res.writeHead = (statusCode, hdrs = {}) => {
    res.statusCode = statusCode;
    for (const [k, v] of Object.entries(hdrs)) res.headers[k.toLowerCase()] = v;
  };
  res.end = (chunk = '') => {
    if (chunk) rawResponse += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    res.writableEnded = true;
    res.emit('finish');
    res.emit('close');
    resolveDone({
      status: res.statusCode,
      headers: res.headers,
      body: rawResponse ? JSON.parse(rawResponse) : null
    });
  };

  const handling = app._handleRequest(req, res);
  queueMicrotask(() => {
    if (serialized.length > 0) req.emit('data', Buffer.from(serialized, 'utf8'));
    req.emit('end');
  });

  return { req, res, done, handling };
}

async function main() {
  const { createAccountRouterAdapter } = await import('../src/features/provider/v1.mjs');
  const logs = [];
  let currentAdapter = null;

  const app = Object.create(DesktopServer.prototype);
  app.port = 8899;
  app.isolated = false;
  app.activeTurns = 0;
  app.interactiveTurns = 0;
  app.restartRequested = false;
  app.restartScheduled = false;
  app._publishOnlyChatActivity = async () => {};
  app._trimIdleSpaceODisplays = () => {};
  app._logSpaceKeeperChat = entry => logs.push(entry);
  app.engine = {
    _getAccountRouterAdapter: async () => currentAdapter
  };

  // 1. Cross-site browser requests are rejected by DesktopServer host/origin guard.
  const crossSite = await invokeLocalRoute(app, makePayload(), {
    headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }
  }).done;
  assert.equal(crossSite.status, 403);

  // 2. Non-loopback socket remoteAddress is rejected.
  const nonLoopback = await invokeLocalRoute(app, makePayload(), {
    remoteAddress: '192.168.1.50'
  }).done;
  assert.equal(nonLoopback.status, 403);
  assert.equal(nonLoopback.body.error.code, 'loopback_only');

  // 3. Isolated mode rejects routing.
  app.isolated = true;
  const isolatedRes = await invokeLocalRoute(app, makePayload()).done;
  assert.equal(isolatedRes.status, 403);
  assert.equal(isolatedRes.body.error.code, 'isolated_mode');
  app.isolated = false;

  // 4. Non-JSON Content-Type is rejected with 415.
  const badContentType = await invokeLocalRoute(app, makePayload(), {
    headers: { 'Content-Type': 'text/plain' }
  }).done;
  assert.equal(badContentType.status, 415);

  // 5. Oversized payload (> 512 KiB) returns 413.
  const hugePayload = JSON.stringify(makePayload({ question: 'x'.repeat(MAX_BODY_BYTES + 128) }));
  const oversizedRes = await invokeLocalRoute(app, hugePayload).done;
  assert.equal(oversizedRes.status, 413);
  assert.equal(oversizedRes.body.error.code, 'payload_too_large');

  // 6. Credential fields in payload are rejected without echoing them.
  const credRes = await invokeLocalRoute(app, makePayload({ apiKey: 'sk-secret-value-1234567890' })).done;
  assert.equal(credRes.status, 400);
  assert.equal(credRes.body.error.code, 'credentials_disallowed');
  assert.doesNotMatch(JSON.stringify(credRes.body), /sk-secret/);

  // 7. Invalid taskId is rejected.
  const badTaskRes = await invokeLocalRoute(app, makePayload({ taskId: '../bad' })).done;
  assert.equal(badTaskRes.status, 400);
  assert.equal(badTaskRes.body.error.code, 'invalid_task_id');

  // 8. Unconfigured router returns 503 router_unconfigured.
  currentAdapter = {
    getChain: async () => ({ enabled: true, accounts: [{ id: 'demo', enabled: true, provider: 'demo', model: 'demo' }] }),
    call: async () => { throw new Error('must not call when unconfigured'); }
  };
  const unconfiguredRes = await invokeLocalRoute(app, makePayload()).done;
  assert.equal(unconfiguredRes.status, 503);
  assert.equal(unconfiguredRes.body.taskId, 'task-chat-task-001');
  assert.equal(unconfiguredRes.body.error.code, 'router_unconfigured');

  // 9. End-to-end through real createAccountRouterAdapter (mock fetch): verifies skipResponseGuidance,
  //    no tools, response_format json_schema, max_tokens, taskId correlation, and secret-free metadata.
  const capturedRouterRequests = [];
  currentAdapter = createAccountRouterAdapter({
    fetch: async (url, init = {}) => {
      capturedRouterRequests.push({ url, init });
      if (url.endsWith('/api/v1/account-chain')) {
        return new Response(JSON.stringify({
          apiVersion: 1,
          enabled: true,
          accounts: [{ id: 'secret-account-email@example.com', enabled: true, provider: 'openai', model: 'gpt-6-luna-lite' }]
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: JSON.stringify(VALID_PLAN), tool_calls: [] } }],
        usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 },
        router: { accountId: 'secret-account-email@example.com', rank: 1, model: 'gpt-6-luna-lite' }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });
  const okRes = await invokeLocalRoute(app, makePayload({ taskId: 'task-chat-ok-1' })).done;
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers['cache-control'], 'no-store');
  assert.equal(okRes.body.schemaVersion, 1);
  assert.equal(okRes.body.ok, true);
  assert.equal(okRes.body.taskId, 'task-chat-ok-1');
  assert.deepEqual(okRes.body.plan, VALID_PLAN);
  assert.equal(okRes.body.route.via, 'only-chat-account-router');
  assert.equal(okRes.body.route.model, 'gpt-6-luna-lite');
  assert.equal(okRes.body.route.accountRank, 1);
  assert.equal(okRes.body.route.accountId, undefined, 'accountId/email must never leak');
  assert.doesNotMatch(JSON.stringify(okRes.body), /secret-account-email/);
  assert.equal(capturedRouterRequests.length, 2);
  const completionReq = capturedRouterRequests[1];
  assert.equal(completionReq.url, 'http://127.0.0.1:18880/v1/chat/completions');
  assert.equal(completionReq.init.headers.Authorization, undefined);
  const completionBody = JSON.parse(completionReq.init.body);
  assert.equal(completionBody.model, 'auto');
  assert.equal(completionBody.tools, undefined, 'Space Keeper chat must not expose Only Chat tools');
  assert.equal(completionBody.max_tokens, 6000);
  assert.deepEqual(completionBody.response_format.json_schema.schema, SPACE_KEEPER_STORAGE_PLAN_SCHEMA);
  assert.doesNotMatch(completionBody.messages[0].content, /“막힘”은 조사와 다음 행동이 끝난 상태가 아니라/, 'skipResponseGuidance keeps Space Keeper system prompt clean');

  // 10. Fallback retry when upstream rejects response_format parameter (via real adapter).
  let completionAttempts = 0;
  currentAdapter = createAccountRouterAdapter({
    fetch: async (url, init = {}) => {
      if (url.endsWith('/api/v1/account-chain')) {
        return new Response(JSON.stringify({
          apiVersion: 1, enabled: true,
          accounts: [{ id: 'acct-1', enabled: true, provider: 'openai', model: 'gpt-5' }]
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      completionAttempts += 1;
      const body = JSON.parse(init.body);
      if (completionAttempts === 1) {
        assert.ok(body.response_format);
        return new Response(JSON.stringify({
          error: { code: 'invalid_request_error', param: 'response_format', message: 'unsupported response_format' }
        }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
      assert.equal(body.response_format, undefined);
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: `\`\`\`json\n${JSON.stringify(VALID_PLAN)}\n\`\`\``, tool_calls: [] } }]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });
  const retryRes = await invokeLocalRoute(app, makePayload({ taskId: 'task-chat-retry-1' })).done;
  assert.equal(retryRes.status, 200);
  assert.equal(completionAttempts, 2);
  assert.deepEqual(retryRes.body.plan, VALID_PLAN);

  // 11. Tool calls returned by router are strictly rejected.
  currentAdapter = {
    getChain: async () => ({ enabled: true, accounts: [{ id: 'acct-1', enabled: true, provider: 'openai', model: 'gpt-5' }] }),
    call: async () => ({
      content: JSON.stringify(VALID_PLAN),
      toolCalls: [{ id: 'call-1', name: 'exec_command', args: { command: 'rm -rf /' } }]
    })
  };
  const toolRes = await invokeLocalRoute(app, makePayload({ taskId: 'task-chat-tool-1' })).done;
  assert.equal(toolRes.status, 502);
  assert.equal(toolRes.body.error.code, 'tool_calls_disallowed');

  // 12. Invalid plan schema is rejected with 502 invalid_plan.
  currentAdapter = {
    getChain: async () => ({ enabled: true, accounts: [{ id: 'acct-1', enabled: true, provider: 'openai', model: 'gpt-5' }] }),
    call: async () => ({ content: JSON.stringify({ summary: 'incomplete' }), toolCalls: [] })
  };
  const badPlanRes = await invokeLocalRoute(app, makePayload({ taskId: 'task-chat-badplan-1' })).done;
  assert.equal(badPlanRes.status, 502);
  assert.equal(badPlanRes.body.error.code, 'invalid_plan');

  // 12a. One bounded AI repair replaces an unknown candidate ID using the exact current allowlist.
  {
    let calls = 0;
    currentAdapter = {
      getChain: async () => ({ enabled: true, accounts: [{ id: 'acct-1', enabled: true, provider: 'openai', model: 'gpt-6-luna-lite' }] }),
      call: async (_tier, messages) => {
        calls += 1;
        if (calls === 1) return { content: JSON.stringify({ ...VALID_PLAN,
          generatedRecommendations: [{ candidateId: 'stale-candidate', reason: 'stale' }]
        }), toolCalls: [] };
        assert.match(messages[0].content, /cache-candidate|cand-1/);
        return { content: JSON.stringify(VALID_PLAN), toolCalls: [] };
      }
    };
    const healed = await invokeLocalRoute(app, makePayload({ taskId: 'task-chat-candidate-repair-1' })).done;
    assert.equal(healed.status, 200);
    assert.equal(healed.body.autoHealOutcome, 'repair_applied');
    assert.deepEqual(healed.body.plan.generatedRecommendations, VALID_PLAN.generatedRecommendations);
    assert.equal(calls, 2);
  }

  // 12b. If the repair still returns unsafe IDs, return a truthful no-action plan rather than 502.
  {
    let calls = 0;
    const invalid = { ...VALID_PLAN,
      generatedRecommendations: [{ candidateId: 'still-stale', reason: 'not in allowlist' }]
    };
    currentAdapter = {
      getChain: async () => ({ enabled: true, accounts: [{ id: 'acct-1', enabled: true, provider: 'openai', model: 'gpt-6-luna-lite' }] }),
      call: async () => { calls += 1; return { content: JSON.stringify(invalid), toolCalls: [] }; }
    };
    const safe = await invokeLocalRoute(app, makePayload({ taskId: 'task-chat-candidate-safe-fallback-1' })).done;
    assert.equal(safe.status, 200);
    assert.equal(safe.body.autoHealOutcome, 'safe_no_action');
    assert.deepEqual(safe.body.plan.generatedRecommendations, []);
    assert.match(safe.body.plan.summary, /아무것도 변경하지 않았습니다/);
    assert.equal(calls, 2);
  }

  // 13. Upstream error redacts Bearer tokens, API keys, emails, and local paths.
  currentAdapter = {
    getChain: async () => ({ enabled: true, accounts: [{ id: 'acct-1', enabled: true, provider: 'openai', model: 'gpt-5' }] }),
    call: async () => {
      throw new Error('Upstream failed with Bearer supersecrettoken sk-abcdef1234567890 user@example.com /Users/test-user/secret.txt');
    }
  };
  const redactedErrRes = await invokeLocalRoute(app, makePayload({ taskId: 'task-chat-redact-1' })).done;
  assert.equal(redactedErrRes.status, 502);
  assert.doesNotMatch(redactedErrRes.body.error.message, /supersecrettoken|sk-abcdef|user@example\.com|\/Users\/rogan/);

  // 14. Client disconnect immediately aborts upstream AbortSignal.
  let upstreamAborted = false;
  let callStartedResolve;
  const callStarted = new Promise(resolve => { callStartedResolve = resolve; });
  currentAdapter = {
    getChain: async () => ({ enabled: true, accounts: [{ id: 'acct-1', enabled: true, provider: 'openai', model: 'gpt-5' }] }),
    call: async (tier, history, hooks, context) => new Promise((resolve, reject) => {
      callStartedResolve();
      context.signal.addEventListener('abort', () => {
        upstreamAborted = true;
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      }, { once: true });
    })
  };
  const abortCall = invokeLocalRoute(app, makePayload({ taskId: 'task-chat-abort-1' }));
  await callStarted;
  abortCall.req.emit('aborted');
  await abortCall.handling;
  assert.equal(upstreamAborted, true, 'client disconnect must cancel upstream router signal');

  // 15. Redacted logs never include raw prompt, context, or credentials.
  const serializedLogs = JSON.stringify(logs);
  assert.doesNotMatch(serializedLogs, /정리 후보를 알려줘|sk-secret|secret-account-email|supersecrettoken/);
  assert.ok(logs.some(item => item.taskId === 'task-chat-ok-1' && item.status === 'ok'));
  assert.ok(logs.some(item => item.taskId === 'task-chat-abort-1' && item.status === 'cancelled'));

  // 16. Direct helper validation checks.
  assert.equal(parseAndValidateSpaceKeeperPlan('not json').ok, false);
  assert.equal(formatRedactedSpaceKeeperLog({ taskId: '../bad', status: 'ok' }).taskId, null);

  // 17. Router success remains preferred even when configured Gemini 3.8 Medium tier is ready.
  let geminiFallbackCalls = 0;
  app.antigravityAdapter = {
    call: async () => {
      geminiFallbackCalls += 1;
      return { content: JSON.stringify(VALID_PLAN), toolCalls: [] };
    }
  };
  app.engine.priorityChain = {
    chain: {
      enabled: true,
      manualTierId: null,
      tiers: [
        { tier: 1, id: 'account-router-local', provider: 'account-router', model: 'auto', enabled: true },
        { tier: 2, id: 'antigravity-flash-med', provider: 'antigravity-cli', model: 'gemini-3.8-flash-medium', email: 'private-user@example.com', enabled: true },
        { tier: 3, id: 'codex-primary', provider: 'codex', model: 'gpt-6-luna', enabled: true }
      ]
    },
    tierHealth: new Map([
      ['antigravity-flash-med', { isThrottled: false, quotaState: 'healthy', totalRemainingPercent: 95 }]
    ]),
    isTierReady: () => true,
    _isBelowQuotaThreshold: () => false
  };
  currentAdapter = {
    getChain: async () => ({ enabled: true, accounts: [{ id: 'acct-1', enabled: true, provider: 'openai', model: 'gpt-6-luna-lite' }] }),
    call: async () => ({
      content: JSON.stringify(VALID_PLAN),
      toolCalls: [],
      routing: { accountId: 'acct-1', rank: 1, model: 'gpt-6-luna-lite' }
    })
  };
  const routerHealth = { isThrottled: true, quotaState: 'provider-unavailable', lastCheckedAt: Date.now() - 1000 };
  const routerSuccessReports = [];
  app.engine.accountRouterReadiness = { available: false, connected: true, verified: false, state: 'provider_failure' };
  app.engine.priorityChain = {
    tierHealth: new Map([['account-router-local', routerHealth]]),
    _isBelowQuotaThreshold: () => false,
    reportTierSuccess(tierId, { startedAt } = {}) {
      routerSuccessReports.push({ tierId, startedAt });
      if (routerHealth.lastCheckedAt >= startedAt) return;
      routerHealth.isThrottled = false;
      routerHealth.quotaState = 'unknown';
      routerHealth.throttledReason = null;
    }
  };
  const routerPreferredRes = await invokeLocalRoute(app, makePayload({ taskId: 'task-chat-router-pref-1' })).done;
  assert.equal(routerPreferredRes.status, 200);
  assert.equal(routerPreferredRes.body.route.via, 'only-chat-account-router');
  assert.equal(routerPreferredRes.body.route.provider, 'account-router');
  assert.equal(routerSuccessReports.length, 1);
  assert.equal(routerSuccessReports[0].tierId, 'account-router-local');
  assert.equal(routerHealth.isThrottled, false, 'a validated Router plan clears its stale tier failure latch');
  assert.equal(app.engine.accountRouterReadiness.verified, true, 'validated Router success restores readiness');
  assert.equal(geminiFallbackCalls, 0, 'configured Gemini tier must not be called when account router succeeds');
  assert.equal(MAX_TIMEOUT_MS, 300_000, 'Space Keeper must leave a bounded window for one configured fallback');

  const originalRouterCall = currentAdapter.call;
  currentAdapter.call = async () => {
    Object.assign(routerHealth, { isThrottled: true, quotaState: 'provider-unavailable', lastCheckedAt: Date.now() + 10 });
    return { content: JSON.stringify(VALID_PLAN), toolCalls: [] };
  };
  app.engine.accountRouterReadiness = { available: false, connected: true, verified: false, state: 'provider_failure' };
  const concurrentFailureRes = await invokeLocalRoute(app, makePayload({ taskId: 'task-chat-router-newer-failure-1' })).done;
  assert.equal(concurrentFailureRes.status, 200);
  assert.equal(routerHealth.isThrottled, true, 'a newer failure remains latched after this older request completes');
  assert.equal(app.engine.accountRouterReadiness.state, 'provider_failure', 'newer Router failure readiness is not overwritten');
  currentAdapter.call = originalRouterCall;

  // 18. Account router provider_auth_failed falls back ONLY to the configured gemini-3.8-flash-medium tier
  //     with no-tools, medium effort, cancellation signal, and secret-free route metadata.
  const capturedGeminiCalls = [];
  app.engine.priorityChain = {
    chain: {
      enabled: true,
      manualTierId: null,
      tiers: [
        { tier: 1, id: 'codex-high', provider: 'codex', model: 'gpt-6-luna', enabled: true },
        { tier: 2, id: 'antigravity-other', provider: 'antigravity-cli', model: 'gemini-4-argon', enabled: true },
        { tier: 3, id: 'antigravity-flash-med', provider: 'antigravity-cli', model: 'gemini-3.8-flash-medium', email: 'private-gemini@example.com', enabled: true }
      ]
    },
    tierHealth: new Map([
      ['antigravity-flash-med', { isThrottled: false, quotaState: 'ok', totalRemainingPercent: 80 }]
    ]),
    isTierReady: () => true,
    _isBelowQuotaThreshold: () => false
  };
  app.antigravityAdapter = {
    call: async (tier, history, hooks, context) => {
      capturedGeminiCalls.push({ tier, history, context });
      return { content: JSON.stringify(VALID_PLAN), toolCalls: [] };
    }
  };
  currentAdapter = createAccountRouterAdapter({
    fetch: async url => {
      if (url.endsWith('/api/v1/account-chain')) {
        return new Response(JSON.stringify({
          apiVersion: 1,
          enabled: true,
          accounts: [{ id: 'acct-1', enabled: true, provider: 'openai', model: 'gpt-6-luna-lite' }]
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        error: { code: 'provider_auth_failed', message: 'Upstream OAuth expired' }
      }), { status: 401, headers: { 'content-type': 'application/json' } });
    }
  });
  const failoverRes = await invokeLocalRoute(app, makePayload({ taskId: 'task-chat-failover-1' })).done;
  assert.equal(failoverRes.status, 200);
  assert.equal(capturedGeminiCalls.length, 1);
  assert.equal(capturedGeminiCalls[0].tier.provider, ALLOWED_FALLBACK_PROVIDER);
  assert.equal(capturedGeminiCalls[0].tier.model, ALLOWED_FALLBACK_MODEL);
  assert.equal(capturedGeminiCalls[0].tier.email, undefined, 'tier email must not be forwarded');
  assert.equal(capturedGeminiCalls[0].context.toolProfile, 'no-tools');
  assert.deepEqual(capturedGeminiCalls[0].context.allowedTools, []);
  assert.equal(capturedGeminiCalls[0].context.approvalPolicy, 'read-only');
  assert.equal(capturedGeminiCalls[0].context.allowWorkspaceWrite, false);
  assert.equal(capturedGeminiCalls[0].context.reasoningEffort, 'medium');
  assert.ok(capturedGeminiCalls[0].context.signal instanceof AbortSignal);
  assert.equal(failoverRes.body.route.via, 'only-chat-priority-tier');
  assert.equal(failoverRes.body.route.provider, 'antigravity-cli');
  assert.equal(failoverRes.body.route.model, 'gemini-3.8-flash-medium');
  assert.equal(failoverRes.body.route.accountRank, 3);
  assert.deepEqual(failoverRes.body.plan, VALID_PLAN);
  assert.doesNotMatch(JSON.stringify(failoverRes.body), /private-gemini@example\.com/);

  // 18b. A per-attempt router timeout uses only the already-configured,
  // read-only Gemini fallback while the overall request budget remains.
  const timeoutFallbackCalls = [];
  app.antigravityAdapter = {
    call: async (tier, history, hooks, context) => {
      timeoutFallbackCalls.push({ tier, context });
      return { content: JSON.stringify(VALID_PLAN), toolCalls: [] };
    }
  };
  currentAdapter = {
    getChain: async () => ({ enabled: true, accounts: [{ id: 'acct-1', enabled: true, provider: 'openai', model: 'gpt-6-luna-lite' }] }),
    call: async () => {
      const error = new Error('router request timeout');
      error.name = 'TimeoutError';
      throw error;
    }
  };
  const timeoutFailoverRes = await invokeLocalRoute(app, makePayload({
    taskId: 'task-chat-timeout-failover-1', timeoutMs: 15_000
  })).done;
  assert.equal(timeoutFailoverRes.status, 200);
  assert.equal(timeoutFallbackCalls.length, 1);
  assert.equal(timeoutFallbackCalls[0].tier.provider, ALLOWED_FALLBACK_PROVIDER);
  assert.equal(timeoutFallbackCalls[0].tier.model, ALLOWED_FALLBACK_MODEL);
  assert.equal(timeoutFallbackCalls[0].context.approvalPolicy, 'read-only');
  assert.ok(timeoutFallbackCalls[0].context.timeoutMs > 0 && timeoutFallbackCalls[0].context.timeoutMs <= 15_000);
  assert.equal(timeoutFailoverRes.body.route.model, ALLOWED_FALLBACK_MODEL);

  // 19. Provider auth failure never falls back to non-gemini-3.8-flash-medium or disabled/throttled tiers.
  let forbiddenFallbackCalled = false;
  app.antigravityAdapter = {
    call: async () => {
      forbiddenFallbackCalled = true;
      return { content: JSON.stringify(VALID_PLAN), toolCalls: [] };
    }
  };
  app.engine.priorityChain = {
    chain: {
      enabled: true,
      manualTierId: null,
      tiers: [
        { tier: 1, id: 'codex-high', provider: 'codex', model: 'gpt-6-luna', enabled: true },
        { tier: 2, id: 'antigravity-other', provider: 'antigravity-cli', model: 'gemini-4-argon', enabled: true },
        { tier: 3, id: 'antigravity-flash-med', provider: 'antigravity-cli', model: 'gemini-3.8-flash-medium', enabled: false }
      ]
    },
    tierHealth: new Map([['antigravity-flash-med', { isThrottled: false, quotaState: 'ok' }]]),
    isTierReady: () => true,
    _isBelowQuotaThreshold: () => false
  };
  currentAdapter = createAccountRouterAdapter({
    fetch: async url => {
      if (url.endsWith('/api/v1/account-chain')) {
        return new Response(JSON.stringify({
          apiVersion: 1,
          enabled: true,
          accounts: [{ id: 'acct-1', enabled: true, provider: 'openai', model: 'gpt-6-luna-lite' }]
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ error: { code: 'provider_auth_failed' } }), { status: 401 });
    }
  });
  const noFallbackRes = await invokeLocalRoute(app, makePayload({ taskId: 'task-chat-nofallback-1' })).done;
  assert.equal(noFallbackRes.status, 502);
  assert.equal(noFallbackRes.body.error.code, 'upstream_error');
  assert.equal(forbiddenFallbackCalled, false, 'must not call disabled or non-allowlisted fallback tiers');

  // 19b. Fail-closed eligibility gate: disabled global chain, conflicting manual selection,
  //      missing health/readiness evidence, and unhealthy states must block fallback.
  const baseEligibleTiers = [
    { tier: 1, id: 'codex-high', provider: 'codex', model: 'gpt-6-luna', enabled: true },
    { tier: 2, id: 'antigravity-other', provider: 'antigravity-cli', model: 'gemini-4-argon', enabled: true },
    { tier: 3, id: 'antigravity-flash-med', provider: 'antigravity-cli', model: 'gemini-3.8-flash-medium', enabled: true }
  ];
  const blockedEligibilityCases = [
    {
      name: 'disabled global chain (enabled: false)',
      priorityChain: {
        chain: { enabled: false, manualTierId: null, tiers: baseEligibleTiers },
        tierHealth: new Map([['antigravity-flash-med', { isThrottled: false, quotaState: 'ok' }]]),
        isTierReady: () => true,
        _isBelowQuotaThreshold: () => false
      }
    },
    {
      name: 'disabled global chain even when manualTierId matches Gemini 3.8 Medium',
      priorityChain: {
        chain: { enabled: false, manualTierId: 'antigravity-flash-med', tiers: baseEligibleTiers },
        tierHealth: new Map([['antigravity-flash-med', { isThrottled: false, quotaState: 'ok' }]]),
        isTierReady: () => true,
        _isBelowQuotaThreshold: () => false
      }
    },
    {
      name: 'missing global chain enabled flag',
      priorityChain: {
        chain: { manualTierId: null, tiers: baseEligibleTiers },
        tierHealth: new Map([['antigravity-flash-med', { isThrottled: false, quotaState: 'ok' }]]),
        isTierReady: () => true,
        _isBelowQuotaThreshold: () => false
      }
    },
    {
      name: 'conflicting manual tier selection (codex tier)',
      priorityChain: {
        chain: { enabled: true, manualTierId: 'codex-high', tiers: baseEligibleTiers },
        tierHealth: new Map([['antigravity-flash-med', { isThrottled: false, quotaState: 'ok' }]]),
        isTierReady: () => true,
        _isBelowQuotaThreshold: () => false
      }
    },
    {
      name: 'conflicting manual tier selection (other antigravity model)',
      priorityChain: {
        chain: { enabled: true, manualTierId: 'antigravity-other', tiers: baseEligibleTiers },
        tierHealth: new Map([['antigravity-flash-med', { isThrottled: false, quotaState: 'ok' }]]),
        isTierReady: () => true,
        _isBelowQuotaThreshold: () => false
      }
    },
    {
      name: 'conflicting manual tier selection (unknown tier id)',
      priorityChain: {
        chain: { enabled: true, manualTierId: 'nonexistent-tier', tiers: baseEligibleTiers },
        tierHealth: new Map([['antigravity-flash-med', { isThrottled: false, quotaState: 'ok' }]]),
        isTierReady: () => true,
        _isBelowQuotaThreshold: () => false
      }
    },
    {
      name: 'missing isTierReady function',
      priorityChain: {
        chain: { enabled: true, manualTierId: null, tiers: baseEligibleTiers },
        tierHealth: new Map([['antigravity-flash-med', { isThrottled: false, quotaState: 'ok' }]]),
        _isBelowQuotaThreshold: () => false
      }
    },
    {
      name: 'isTierReady returns false',
      priorityChain: {
        chain: { enabled: true, manualTierId: null, tiers: baseEligibleTiers },
        tierHealth: new Map([['antigravity-flash-med', { isThrottled: false, quotaState: 'ok' }]]),
        isTierReady: () => false,
        _isBelowQuotaThreshold: () => false
      }
    },
    {
      name: 'missing tierHealth map',
      priorityChain: {
        chain: { enabled: true, manualTierId: null, tiers: baseEligibleTiers },
        isTierReady: () => true,
        _isBelowQuotaThreshold: () => false
      }
    },
    {
      name: 'missing corresponding health record for Gemini tier',
      priorityChain: {
        chain: { enabled: true, manualTierId: null, tiers: baseEligibleTiers },
        tierHealth: new Map([['codex-high', { isThrottled: false, quotaState: 'ok' }]]),
        isTierReady: () => true,
        _isBelowQuotaThreshold: () => false
      }
    },
    {
      name: 'health record missing isThrottled boolean',
      priorityChain: {
        chain: { enabled: true, manualTierId: null, tiers: baseEligibleTiers },
        tierHealth: new Map([['antigravity-flash-med', { quotaState: 'ok' }]]),
        isTierReady: () => true,
        _isBelowQuotaThreshold: () => false
      }
    },
    {
      name: 'throttled health record',
      priorityChain: {
        chain: { enabled: true, manualTierId: null, tiers: baseEligibleTiers },
        tierHealth: new Map([['antigravity-flash-med', { isThrottled: true, quotaState: 'ok' }]]),
        isTierReady: () => true,
        _isBelowQuotaThreshold: () => false
      }
    },
    {
      name: 'active cooldown health record',
      priorityChain: {
        chain: { enabled: true, manualTierId: null, tiers: baseEligibleTiers },
        tierHealth: new Map([['antigravity-flash-med', { isThrottled: false, cooldownUntil: Date.now() + 60_000, quotaState: 'ok' }]]),
        isTierReady: () => true,
        _isBelowQuotaThreshold: () => false
      }
    },
    {
      name: 'below quota threshold health record',
      priorityChain: {
        chain: { enabled: true, manualTierId: null, tiers: baseEligibleTiers },
        tierHealth: new Map([['antigravity-flash-med', { isThrottled: false, totalRemainingPercent: 5, quotaState: 'known' }]]),
        isTierReady: () => true,
        _isBelowQuotaThreshold: () => true
      }
    },
    {
      name: 'unavailable quotaState health record',
      priorityChain: {
        chain: { enabled: true, manualTierId: null, tiers: baseEligibleTiers },
        tierHealth: new Map([['antigravity-flash-med', { isThrottled: false, quotaState: 'provider-unavailable' }]]),
        isTierReady: () => true,
        _isBelowQuotaThreshold: () => false
      }
    }
  ];
  for (let i = 0; i < blockedEligibilityCases.length; i += 1) {
    const testCase = blockedEligibilityCases[i];
    forbiddenFallbackCalled = false;
    app.engine.priorityChain = testCase.priorityChain;
    const blockedRes = await invokeLocalRoute(app, makePayload({ taskId: `task-chat-gate-blocked-${i + 1}` })).done;
    assert.equal(blockedRes.status, 502, `fallback must be blocked for: ${testCase.name}`);
    assert.equal(blockedRes.body.error.code, 'upstream_error', `error code for: ${testCase.name}`);
    assert.equal(forbiddenFallbackCalled, false, `antigravityAdapter must not be called for: ${testCase.name}`);
  }

  // 19c. Positive eligible fallback when global chain is enabled, manualTierId explicitly selects
  //      the exact allowed Gemini 3.8 Medium tier, tier is ready, and health record is clean.
  let manualMatchedCalls = 0;
  app.engine.priorityChain = {
    chain: {
      enabled: true,
      manualTierId: 'antigravity-flash-med',
      tiers: baseEligibleTiers
    },
    tierHealth: new Map([
      ['antigravity-flash-med', {
        isThrottled: false,
        quotaState: 'unknown',
        throttledReason: null,
        cooldownUntil: null,
        totalRemainingPercent: null,
        fiveHourRemainingPercent: null
      }]
    ]),
    isTierReady: tier => tier.id === 'antigravity-flash-med',
    _isBelowQuotaThreshold: () => false
  };
  app.antigravityAdapter = {
    call: async tier => {
      manualMatchedCalls += 1;
      assert.equal(tier.id, 'antigravity-flash-med');
      assert.equal(tier.provider, ALLOWED_FALLBACK_PROVIDER);
      assert.equal(tier.model, ALLOWED_FALLBACK_MODEL);
      return { content: JSON.stringify(VALID_PLAN), toolCalls: [] };
    }
  };
  const manualMatchedRes = await invokeLocalRoute(app, makePayload({ taskId: 'task-chat-gate-manual-ok-1' })).done;
  assert.equal(manualMatchedRes.status, 200);
  assert.equal(manualMatchedCalls, 1);
  assert.equal(manualMatchedRes.body.route.via, 'only-chat-priority-tier');
  assert.equal(manualMatchedRes.body.route.provider, ALLOWED_FALLBACK_PROVIDER);
  assert.equal(manualMatchedRes.body.route.model, ALLOWED_FALLBACK_MODEL);
  assert.deepEqual(manualMatchedRes.body.plan, VALID_PLAN);

  // 20. Gemini fallback failure returns a sanitized error without leaking tokens, emails, or local paths.
  app.engine.priorityChain = {
    chain: {
      enabled: true,
      manualTierId: null,
      tiers: [
        { tier: 2, id: 'antigravity-flash-med', provider: 'antigravity-cli', model: 'gemini-3.8-flash-medium', enabled: true }
      ]
    },
    tierHealth: new Map([['antigravity-flash-med', { isThrottled: false, quotaState: 'ok' }]]),
    isTierReady: () => true,
    _isBelowQuotaThreshold: () => false
  };
  app.antigravityAdapter = {
    call: async () => {
      throw new Error('Gemini failed Bearer tok12345 AIzaSySecretKey1234567890 ya29.secret_oauth_token_12345 rogan@example.com /Users/test-user/private.json');
    }
  };
  const geminiFailRes = await invokeLocalRoute(app, makePayload({ taskId: 'task-chat-gemini-fail-1' })).done;
  assert.equal(geminiFailRes.status, 502);
  assert.equal(geminiFailRes.body.error.code, 'upstream_error');
  assert.doesNotMatch(geminiFailRes.body.error.message, /tok12345|AIzaSySecretKey|ya29\.secret|rogan@example\.com|\/Users\/rogan/);

  // 21. Gemini fallback honors timeout (504) and client disconnect cancellation.
  app.antigravityAdapter = {
    call: async () => {
      const err = new Error('Antigravity CLI 응답 시간이 초과됐습니다.');
      err.name = 'TimeoutError';
      throw err;
    }
  };
  const geminiTimeoutRes = await invokeLocalRoute(app, makePayload({ taskId: 'task-chat-gemini-timeout-1' })).done;
  assert.equal(geminiTimeoutRes.status, 504);
  assert.equal(geminiTimeoutRes.body.error.code, 'timeout');

  let geminiAborted = false;
  let geminiStartedResolve;
  const geminiStarted = new Promise(resolve => { geminiStartedResolve = resolve; });
  app.antigravityAdapter = {
    call: async (tier, history, hooks, context) => new Promise((resolve, reject) => {
      geminiStartedResolve();
      context.signal.addEventListener('abort', () => {
        geminiAborted = true;
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      }, { once: true });
    })
  };
  const geminiAbortCall = invokeLocalRoute(app, makePayload({ taskId: 'task-chat-gemini-abort-1' }));
  await geminiStarted;
  geminiAbortCall.req.emit('aborted');
  await geminiAbortCall.handling;
  assert.equal(geminiAborted, true, 'client disconnect must abort Gemini fallback signal');

  // 22. Invalid/unsafe plans on Gemini fallback fail closed: tool calls, model-supplied paths,
  //     stale/unknown candidateId, duplicate candidateId, and non-JSON output.
  app.antigravityAdapter = {
    call: async () => ({
      content: JSON.stringify(VALID_PLAN),
      toolCalls: [{ id: 'g-tool-1', name: 'read_file', args: { path: '/etc/passwd' } }]
    })
  };
  const geminiToolRes = await invokeLocalRoute(app, makePayload({ taskId: 'task-chat-gemini-tool-1' })).done;
  assert.equal(geminiToolRes.status, 502);
  assert.equal(geminiToolRes.body.error.code, 'tool_calls_disallowed');

  const unsafePlans = [
    { ...VALID_PLAN, path: '/Users/test-user/Desktop' },
    { ...VALID_PLAN, generatedRecommendations: [{ candidateId: 'cand-1', path: '/Users/test-user/src', reason: 'unsafe path field' }] },
    { ...VALID_PLAN, generatedRecommendations: [{ candidateId: '/Users/test-user/src', reason: 'path as candidateId' }] },
    { ...VALID_PLAN, generatedRecommendations: [{ candidateId: 'stale-unknown-cand', reason: 'not in fresh candidates' }] },
    { ...VALID_PLAN, generatedRecommendations: [{ candidateId: 'cand-1', reason: 'first' }, { candidateId: 'cand-1', reason: 'dup' }] }
  ];
  for (let i = 0; i < unsafePlans.length; i += 1) {
    const unsafePlan = unsafePlans[i];
    app.antigravityAdapter = {
      call: async () => ({ content: JSON.stringify(unsafePlan), toolCalls: [] })
    };
    const unsafeRes = await invokeLocalRoute(app, makePayload({ taskId: `task-chat-unsafe-${i + 1}` })).done;
    if (i === 3) {
      assert.equal(unsafeRes.status, 200, 'unknown candidate IDs get one repair then a safe no-action plan');
      assert.equal(unsafeRes.body.autoHealOutcome, 'safe_no_action');
      assert.deepEqual(unsafeRes.body.plan.generatedRecommendations, []);
    } else {
      assert.equal(unsafeRes.status, 502, `unsafe plan #${i + 1} must fail closed`);
      assert.equal(unsafeRes.body.error.code, 'invalid_plan');
    }
  }

  app.antigravityAdapter = {
    call: async () => ({ content: 'Here is a prose response instead of JSON.', toolCalls: [] })
  };
  const proseCall = invokeLocalRoute(app, makePayload({ taskId: 'task-chat-prose-1' }));
  const proseRes = await proseCall.done;
  await proseCall.handling;
  assert.equal(proseRes.status, 502);
  assert.equal(proseRes.body.error.code, 'invalid_plan');

  assert.equal(app.activeTurns, 0, 'all completed/failed/aborted Space Keeper requests release activeTurns');
  assert.equal(app.interactiveTurns, 0, 'all completed/failed/aborted Space Keeper requests release interactiveTurns');

  // 23. In-flight POST /api/spacekeeper/chat counts in activeTurns/interactiveTurns,
  //     defers idle server restart until completion, and re-enables dispatcher afterward.
  {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-sk-restart-defer-'));
    const previousExitCode = process.exitCode;
    const server = new DesktopServer({
      port: 0,
      isolated: true,
      dataDir,
      workspaceDir: path.join(dataDir, 'workspace')
    });
    let stopCalls = 0;
    let closeCalls = 0;
    let tickCalls = 0;
    const wait = () => new Promise(resolve => setTimeout(resolve, 150));
    try {
      server.port = 8899;
      server.isolated = false;
      server._publishOnlyChatActivity = async () => {};
      server._trimIdleSpaceODisplays = () => {};
      server._logSpaceKeeperChat = () => {};
      server.stop = () => { stopCalls += 1; };
      server.server = { close: () => {}, closeAllConnections: () => { closeCalls += 1; } };
      const origTick = server.engine.dispatcher.tick.bind(server.engine.dispatcher);
      server.engine.dispatcher.tick = () => {
        tickCalls += 1;
        return origTick();
      };

      let callStartedResolve;
      const callStarted = new Promise(resolve => { callStartedResolve = resolve; });
      let finishUpstream;
      const upstreamPromise = new Promise(resolve => { finishUpstream = resolve; });
      server.engine._getAccountRouterAdapter = async () => ({
        getChain: async () => ({ enabled: true, accounts: [{ id: 'acct-1', enabled: true, provider: 'openai', model: 'gpt-6-luna-lite' }] }),
        call: async () => {
          callStartedResolve();
          return upstreamPromise;
        }
      });

      const inFlight = invokeLocalRoute(server, makePayload({ taskId: 'task-chat-restart-defer-1' }));
      await callStarted;
      assert.equal(server.activeTurns, 1, 'in-flight Space Keeper chat must increment activeTurns');
      assert.equal(server.interactiveTurns, 1, 'in-flight Space Keeper chat must increment interactiveTurns');
      assert.equal(server.engine.dispatcher.canStartTask(), false, 'dispatcher must wait while Space Keeper chat is interactive');

      const restartRes = await invokeLocalRoute(server, '', {
        method: 'POST',
        url: '/api/server/restart',
        headers: { 'x-onlychat-control': '1' }
      }).done;
      assert.equal(restartRes.status, 202);
      assert.equal(restartRes.body.status, 'restart_pending');
      assert.equal(server.restartRequested, true);
      assert.equal(server.restartScheduled, false, 'restart must stay deferred while Space Keeper chat is in-flight');

      await wait();
      assert.equal(stopCalls, 0, 'idle restart must not stop server mid-request');
      assert.equal(closeCalls, 0, 'idle restart must not close connections mid-request');
      assert.equal(process.exitCode, previousExitCode);

      finishUpstream({
        content: JSON.stringify(VALID_PLAN),
        toolCalls: [],
        routing: { accountId: 'acct-1', rank: 1, model: 'gpt-6-luna-lite' }
      });
      const completed = await inFlight.done;
      await inFlight.handling;
      assert.equal(completed.status, 200);
      assert.equal(completed.body.ok, true);
      assert.deepEqual(completed.body.plan, VALID_PLAN);
      assert.equal(server.activeTurns, 0, 'activeTurns must return to 0 after Space Keeper chat completes');
      assert.equal(server.interactiveTurns, 0, 'interactiveTurns must return to 0 after Space Keeper chat completes');
      assert.equal(server.engine.dispatcher.canStartTask(), true);
      assert.ok(tickCalls >= 1, 'dispatcher tick runs after Space Keeper chat releases interactiveTurns');
      assert.equal(server.restartScheduled, true, 'deferred restart is scheduled once Space Keeper chat finishes');

      await wait();
      assert.equal(stopCalls, 1, 'deferred restart stops server once idle');
      assert.equal(closeCalls, 1, 'deferred restart closes connections once idle');
      assert.equal(process.exitCode, 75);
    } finally {
      server.restartRequested = false;
      process.exitCode = previousExitCode;
      DesktopServer.prototype.stop.call(server);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }

  // 24. Delayed idle restart timer rechecks activeTurns/interactiveTurns when Space Keeper chat
  //     starts before the timer fires, and still schedules restart after an upstream error.
  {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-sk-restart-recheck-'));
    const previousExitCode = process.exitCode;
    const server = new DesktopServer({
      port: 0,
      isolated: true,
      dataDir,
      workspaceDir: path.join(dataDir, 'workspace')
    });
    let stopCalls = 0;
    let closeCalls = 0;
    const wait = () => new Promise(resolve => setTimeout(resolve, 150));
    try {
      server.port = 8899;
      server.isolated = false;
      server._publishOnlyChatActivity = async () => {};
      server._trimIdleSpaceODisplays = () => {};
      server._logSpaceKeeperChat = () => {};
      server.stop = () => { stopCalls += 1; };
      server.server = { close: () => {}, closeAllConnections: () => { closeCalls += 1; } };

      let callStartedResolve;
      const callStarted = new Promise(resolve => { callStartedResolve = resolve; });
      let failUpstream;
      const upstreamPromise = new Promise((_, reject) => { failUpstream = reject; });
      server.engine._getAccountRouterAdapter = async () => ({
        getChain: async () => ({ enabled: true, accounts: [{ id: 'acct-1', enabled: true, provider: 'openai', model: 'gpt-6-luna-lite' }] }),
        call: async () => {
          callStartedResolve();
          return upstreamPromise;
        }
      });

      server.restartRequested = true;
      assert.equal(server._scheduleServerRestartAtIdle(), true);

      const inFlight = invokeLocalRoute(server, makePayload({ taskId: 'task-chat-restart-recheck-1' }));
      await callStarted;
      assert.equal(server.activeTurns, 1);
      assert.equal(server.interactiveTurns, 1);

      await wait();
      assert.equal(stopCalls, 0, 'delayed restart callback must defer when Space Keeper chat is active');
      assert.equal(closeCalls, 0, 'delayed restart callback must keep Space Keeper connection open');
      assert.equal(server.restartScheduled, false, 'deferred callback releases scheduling guard');
      assert.equal(process.exitCode, previousExitCode);

      failUpstream(new Error('upstream failed during restart window'));
      const failedRes = await inFlight.done;
      await inFlight.handling;
      assert.equal(failedRes.status, 502);
      assert.equal(server.activeTurns, 0, 'activeTurns returns to 0 after upstream failure');
      assert.equal(server.interactiveTurns, 0, 'interactiveTurns returns to 0 after upstream failure');
      assert.equal(server.restartScheduled, true, 'restart is rescheduled after Space Keeper chat error cleanup');

      await wait();
      assert.equal(stopCalls, 1);
      assert.equal(closeCalls, 1);
      assert.equal(process.exitCode, 75);
    } finally {
      server.restartRequested = false;
      process.exitCode = previousExitCode;
      DesktopServer.prototype.stop.call(server);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }

  console.log('spaceKeeperChatRoute.test.js: passed (loopback/isolated guards, 413/415/400 validation, real adapter integration, fallback retry, Gemini 3.8 Medium failover, tool-call block, strict schema/candidate-ID/path fail-closed, redaction, timeout/disconnect cancellation, activeTurns/interactiveTurns idle restart deferral)');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
