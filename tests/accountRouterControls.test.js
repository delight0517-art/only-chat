'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { DesktopServer } = require('../src/ui/desktop/server');

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-router-controls-'));
  let app;
  let routerServer;
  try {
    const quotaNow = Date.now();
    let snapshot = { apiVersion: 1, enabled: true, revision: 1, thresholdPercent: 10, activeAccountId: 'a', accounts: [
      { id: 'a', rank: 1, name: 'Primary', provider: 'chatgpt-plan', model: 'alpha', autoModAllowedModels: ['alpha'], enabled: true, remainingPercent: 7.5, fiveHourRemainingPercent: 6.5, fiveHourResetAt: quotaNow + 2 * 60 * 60 * 1000, quotaThrottled: true, quotaResetAt: quotaNow + 5 * 60 * 60 * 1000, quotaCheckedAt: quotaNow, models: [{ id: 'alpha' }, { id: 'beta' }] },
      { id: 'b', rank: 2, name: 'Secondary', provider: 'chatgpt-plan', model: 'beta', enabled: true }
    ] };
    app = new DesktopServer({ port: 0, isolated: true, dataDir: root, enableQuotaRefresh: false, notify: () => {} });
    await app.start();
    // Enable discovery with a synthetic adapter after isolated construction; no external provider is used.
    app.isolated = false;
    app.engine.isolated = false;
    let routerQuotaRefreshes = 0;
    app.engine.accountRouterAdapter = {
      getChain: async () => snapshot,
      async refreshQuotaTelemetry() { routerQuotaRefreshes += 1; return { refreshed: 2, available: 1 }; },
      async reorderAccounts(input) {
        if (input.expectedRevision !== snapshot.revision) throw Object.assign(new Error('stale_revision'), { status: 409 });
        snapshot = { ...snapshot, revision: snapshot.revision + 1, accounts: input.accountIds.map((id, index) => ({ ...snapshot.accounts.find(account => account.id === id), rank: index + 1 })) };
      },
      async setAccountModel(id, model, allowedModels) {
        const account = snapshot.accounts.find(item => item.id === id);
        account.model = model;
        account.autoModAllowedModels = allowedModels || [model];
      }
    };
    const url = `http://127.0.0.1:${app.port}`;
    const post = (endpoint, body, origin = url) => fetch(`${url}${endpoint}`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const initial = await (await fetch(`${url}/api/status`)).json();
    assert.equal(initial.tiers[0].provider, 'account-router');
    assert.equal(initial.accountRouter.accounts[0].model, 'alpha');
    assert.equal(initial.accountRouter.accounts[0].fiveHourRemainingPercent, 6.5, 'status API preserves the Router five-hour remaining percentage for the UI');
    assert.equal(initial.accountRouter.accounts[0].fiveHourResetAt, snapshot.accounts[0].fiveHourResetAt, 'status API preserves the five-hour unlock timestamp for the UI');
    const quotaRefresh = await post('/api/account-router/refresh-quota', {});
    assert.equal(quotaRefresh.status, 200);
    const quotaRefreshBody = await quotaRefresh.json();
    assert.equal(routerQuotaRefreshes, 1, 'Only Chat quota refresh route calls the Router telemetry endpoint once');
    assert.deepEqual(quotaRefreshBody.quotaRefresh, { refreshed: 2, available: 1 });
    assert.equal(quotaRefreshBody.accountRouter.accounts[0].fiveHourRemainingPercent, 6.5, 'refresh response includes the updated five-hour percentage');
    assert.equal(quotaRefreshBody.accountRouter.accounts[0].fiveHourResetAt, snapshot.accounts[0].fiveHourResetAt, 'refresh response includes the five-hour unlock timestamp');
    const reorder = await post('/api/account-router/reorder', { accountIds: ['b', 'a'], expectedRevision: 1 });
    assert.equal(reorder.status, 200);
    assert.deepEqual((await reorder.json()).accountRouter.accounts.map(account => account.id), ['b', 'a']);
    assert.equal((await post('/api/account-router/reorder', { accountIds: ['a', 'b'], expectedRevision: 1 })).status, 409);
    assert.equal((await post('/api/account-router/model', { accountId: 'a', model: 'beta', autoModAllowedModels: ['alpha', 'beta'] })).status, 200);
    assert.equal(snapshot.accounts.find(account => account.id === 'a').model, 'beta');
    assert.deepEqual(snapshot.accounts.find(account => account.id === 'a').autoModAllowedModels, ['alpha', 'beta']);
    assert.equal((await post('/api/account-router/model', { accountId: 'a', model: 'alpha' }, 'https://untrusted.example')).status, 403);

    const ui = fs.readFileSync(path.join(__dirname, '../src/ui/desktop/app.js'), 'utf8');
    const renderSource = ui.slice(ui.indexOf('function routerAccountQuotaStatus('), ui.indexOf('function bindRouterAccountControls('));
    let quotaRefreshRequests = 0;
    let quotaTimerCallback;
    let quotaTimerStarts = 0;
    const quotaTimerWindow = { setInterval(callback, delay) { assert.equal(delay, 60_000); quotaTimerStarts += 1; quotaTimerCallback = callback; return quotaTimerStarts; } };
    const expiredQuotaNode = { dataset: { remainingPercent: '7.5', quotaThrottled: 'true', quotaResetAt: String(quotaNow - 1), quotaCheckedAt: String(quotaNow - 60_000), thresholdPercent: '10' }, textContent: '' };
    const quotaDocument = { querySelectorAll: selector => selector === '[data-priority-quota-status]' ? [] : [expiredQuotaNode] };
    const controls = new Function('escapeHtml', 'window', 'document', 'loadStagePriorityTiers', 'tierQuotaLabel', `${renderSource}; return { renderRouterAccountControls, routerAccountQuotaStatus, refreshRouterQuotaCountdowns, startRouterQuotaCountdownUpdates };`)(String, quotaTimerWindow, quotaDocument, () => { quotaRefreshRequests += 1; }, () => '');
    const quotaSource = ui.slice(ui.indexOf('function routerAccountQuotaStatus('), ui.indexOf('\nfunction renderRouterAccountControls('));
    const quotaStatus = controls.routerAccountQuotaStatus;
    const quotaLabel = quotaStatus({ remainingPercent: 7.5, quotaThrottled: true, quotaResetAt: quotaNow + 5 * 60 * 60 * 1000, quotaCheckedAt: quotaNow }, 10, quotaNow);
    assert.match(quotaLabel, /전체 잔여 7\.5% · 5시간 잔여 미확인 · 요청 제한 해제 예정 .*약 5시간 0분 후 · 마지막 조회/, 'Router quota label reports total remaining usage, lock release time and observation freshness');
    const fiveHourQuotaLabel = quotaStatus({ remainingPercent: 42.5, fiveHourRemainingPercent: 6.5, quotaThrottled: true, quotaResetAt: quotaNow + 9 * 60 * 60 * 1000, fiveHourResetAt: quotaNow + 2 * 60 * 60 * 1000, quotaCheckedAt: quotaNow }, 10, quotaNow);
    assert.match(fiveHourQuotaLabel, /전체 잔여 42\.5% · 5시간 잔여 6\.5% · 5시간 요청 제한 해제 예정 .*약 2시간 0분 후/, 'five-hour quota and reset take precedence when that window triggers the lock');
    assert.match(quotaStatus({ remainingPercent: null, fiveHourRemainingPercent: null, quotaThrottled: true }, 10, quotaNow), /전체 잔여 미확인 · 5시간 잔여 미확인 · 요청 제한 · 해제 시각 미확인 · 조회 시각 미확인/, 'unknown quota/reset/freshness values remain explicit');
    const countdownNode = { dataset: { remainingPercent: '7.5', quotaThrottled: 'true', quotaResetAt: String(quotaNow + 5 * 60 * 60 * 1000), quotaCheckedAt: String(quotaNow), thresholdPercent: '10' }, textContent: '' };
    controls.refreshRouterQuotaCountdowns({ querySelectorAll: () => [countdownNode] }, quotaNow + 4 * 60 * 60 * 1000);
    assert.match(countdownNode.textContent, /약 1시간 0분 후/, 'open account settings can refresh the countdown from the stored reset timestamp');
    controls.startRouterQuotaCountdownUpdates();
    quotaTimerCallback();
    assert.equal(quotaTimerStarts, 1, 'Only Chat installs one quota countdown timer');
    assert.equal(quotaRefreshRequests, 1, 'expired quota reset triggers one fresh Router status read');
    assert.match(expiredQuotaNode.textContent, /요청 제한 · 해제 시각 미확인/, 'expired state remains explicit while the new quota snapshot is being read');
    assert.match(controls.renderRouterAccountControls(null), /Only Chat을 한 번 다시 열어/);
    assert.match(controls.renderRouterAccountControls({ accounts: [] }), /계정을 추가하면 자동으로 연결/);
    assert.doesNotMatch(controls.renderRouterAccountControls({ accounts: [] }), /다시 열어/, 'empty accounts require registration rather than another restart');
    const routerControls = controls.renderRouterAccountControls(snapshot);
    assert.match(routerControls, /Auto Mod 허용 모델/);
    assert.match(routerControls, /전체 잔여 7\.5% · 5시간 잔여 6\.5% · 5시간 요청 제한 해제 예정 .*약 2시간 0분 후 · 마지막 조회/, 'Only Chat renders the nested Router total and five-hour quotas, correct five-hour reset timing and observation freshness in visible account controls');
    assert.match(routerControls, /data-five-hour-remaining-percent="6\.5"/);
    assert.match(routerControls, new RegExp(`data-five-hour-reset-at="${snapshot.accounts[1].fiveHourResetAt}"`));
    assert.equal((routerControls.match(/data-router-active-account/g) || []).length, 1, 'Only Chat marks the Router-selected account in the ranked account list');
    assert.equal((routerControls.match(/data-router-model-allow="1"[^>]*checked/g) || []).length, 2, 'rank UI shows both Router-readback models as allowed after reordering');
    const bindSource = ui.slice(ui.indexOf('function bindRouterAccountControls('), ui.indexOf('\n// Load Priority Tiers into Settings > Models Stage'));
    const refreshButton = { disabled: false, handlers: {}, addEventListener(name, handler) { this.handlers[name] = handler; } };
    const refreshStatus = { textContent: '' };
    const refreshContainer = {
      querySelector(selector) { return selector === '[data-router-refresh-quota]' ? refreshButton : selector === '[data-router-save-status]' ? refreshStatus : null; },
      querySelectorAll() { return []; }
    };
    const refreshRequests = [];
    let statusRerenders = 0;
    const bindControls = new Function('fetch', 'loadStagePriorityTiers', 'refreshPriorityStatus', `${bindSource}; return bindRouterAccountControls;`)(
      async (url, options) => {
        refreshRequests.push({ url, options });
        return { ok: true, json: async () => ({ ok: true, quotaRefresh: { attempted: 3, refreshed: 2, available: 1 } }) };
      }, async () => { statusRerenders += 1; }, async () => {}
    );
    bindControls(refreshContainer, { accounts: [{ id: 'a' }] });
    await refreshButton.handlers.click({ currentTarget: refreshButton });
    assert.deepEqual(refreshRequests, [{ url: '/api/account-router/refresh-quota', options: { method: 'POST' } }], 'visible refresh button calls the Only Chat quota refresh route');
    assert.equal(statusRerenders, 1, 'successful refresh reloads account status and rerenders the displayed quota');
    assert.match(refreshStatus.textContent, /Router 응답 · 조회 시도 3개 · 새로 읽은 값 2개 · 수치 확인 1개/, 'refresh distinguishes attempted, refreshed and available counts');
    const zeroRefreshStatus = { textContent: '' };
    const zeroRefreshContainer = { querySelector(selector) { return selector === '[data-router-refresh-quota]' ? refreshButton : selector === '[data-router-save-status]' ? zeroRefreshStatus : null; }, querySelectorAll() { return []; } };
    const zeroRefreshControls = new Function('fetch', 'loadStagePriorityTiers', `${bindSource}; return bindRouterAccountControls;`)(async () => ({ ok: true, json: async () => ({ ok: true, quotaRefresh: { attempted: 2, refreshed: 0, available: 0 } }) }), async () => {});
    zeroRefreshControls(zeroRefreshContainer, { accounts: [{ id: 'a' }] });
    await refreshButton.handlers.click({ currentTarget: refreshButton });
    assert.match(zeroRefreshStatus.textContent, /새로 읽은 값 0개 · 수치 확인 0개 · 사용량 미확인/, 'zero refreshed values are reported as unverified, not successful lookup');
    const usageSource = ui.slice(ui.indexOf('function renderPriorityUsageRows('), ui.indexOf('\nasync function refreshPriorityStatus()'));
    const usageNode = { textContent: '', innerHTML: '' };
    const renderUsage = new Function('document', 'escapeHtml', 'window', `${usageSource}; return renderPriorityUsageRows;`)({ getElementById: id => id === 'priorityUsageRows' ? usageNode : null }, String, {});
    renderUsage({ tiers: [
      { tier: 1, name: 'Router', health: { totalRemainingPercent: null, quotaState: 'unknown' } },
      { tier: 2, name: 'Antigravity', health: { totalRemainingPercent: 25, fiveHourRemainingPercent: 20, fiveHourResetAt: quotaNow + 1000 } },
      { tier: 3, name: 'Codex', health: { totalRemainingPercent: 56, nextResetAt: quotaNow + 2000 } },
      { tier: 4, name: 'Excluded', health: { totalRemainingPercent: 100 } }
    ], accountRouter: { accounts: [
      { rank: 1, id: 'a', name: 'GPT API', remainingPercent: 34.5, enabled: true },
      { rank: 2, id: 'b', name: 'ChatGPT', remainingPercent: null, enabled: true, quotaResetAt: quotaNow + 3000, quotaWindowDurationMins: 10080 },
      { rank: 3, id: 'c', name: 'ChatGPT', remainingPercent: 9, fiveHourRemainingPercent: 8, fiveHourResetAt: quotaNow + 4000, enabled: true },
      { rank: 4, id: 'd', name: 'Ollama', remainingPercent: 99, enabled: false }
    ] } });
    assert.match(usageNode.innerHTML, /Antigravity[\s\S]*25%[\s\S]*5시간 잔여 20%[\s\S]*5시간 재설정/);
    assert.match(usageNode.innerHTML, /Codex[\s\S]*56%[\s\S]*한도 재설정/);
    assert.match(usageNode.innerHTML, /AI Router Auto Mod 순위[\s\S]*1순위 · GPT API/);
    assert.match(usageNode.innerHTML, /2순위 · ChatGPT[\s\S]*미확인[\s\S]*7일 재설정/);
    assert.match(usageNode.innerHTML, /3순위 · ChatGPT[\s\S]*5시간 잔여 8%[\s\S]*5시간 재설정/);
    assert.match(usageNode.innerHTML, /4순위 · Ollama · 사용 안 함/);
    assert.doesNotMatch(usageNode.innerHTML, /4순위 · Excluded/);
    renderUsage({ tiers: [] });
    assert.equal(usageNode.textContent, '사용량 정보 미확인');
    renderUsage({ tiers: [{ tier: 1, name: 'Router', health: {} }], accountRouter: { accounts: [] } }, true);
    assert.match(usageNode.innerHTML, /최신 조회 실패 · 기존 값 표시/);
    const popupSource = ui.slice(ui.indexOf('function showPriorityUsagePopup()'), ui.indexOf('\nasync function refreshPriorityStatus()'));
    const cachedStatus = { tiers: [{ tier: 1, name: 'Cached Router', health: { totalRemainingPercent: 42 } }] };
    let popupRefreshes = 0;
    let popupRenderedStatus;
    const showUsagePopup = new Function('priorityStatus', 'renderPriorityUsageRows', 'refreshPriorityStatus', `${popupSource}; return showPriorityUsagePopup;`)(
      cachedStatus, status => { popupRenderedStatus = status; }, () => { popupRefreshes += 1; }
    );
    showUsagePopup();
    assert.equal(popupRenderedStatus, cachedStatus, 'opening the popup immediately renders the newest cached priority snapshot');
    assert.equal(popupRefreshes, 1, 'opening the popup then requests a fresh status snapshot');
    const stage = ui.slice(ui.indexOf('async function loadStagePriorityTiers()'), ui.indexOf('// Ensure loadStagePriorityTiers'));
    const container = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [], appendChild(error) { this.error = error; } };
    const data = { enabled: true, tiers: Array.from({ length: 5 }, (_, index) => ({ id: `tier${index}`, tier: index + 1, name: `Provider ${index}`, provider: 'synthetic', health: {} })) };
    await new Function('fetch', 'document', 'escapeHtml', 'displayPriorityModel', 'resolveModelTierFromStatus', 'priorityRouteHealth', 'tierQuotaLabel', 'priorityQuotaStatusMarkup', 'bindRouterAccountControls', 'refreshRouterQuotaCountdowns', 'startRouterQuotaCountdownUpdates', `let stagePriorityLoadRequestId=0; const selectedModelId='auto'; ${stage}; return loadStagePriorityTiers();`)(
      async () => ({ ok: true, json: async () => data }), { getElementById: () => container, createElement: () => ({ dataset: {}, style: {}, setAttribute() {} }) }, String, String, () => null, () => ({ label: 'unknown' }), () => 'unknown', () => '', () => {}, () => {}, () => {}
    );
    if (!container.innerHTML) throw new Error(container.error?.textContent || 'Priority tiers were not rendered');
    for (let rank = 1; rank <= 5; rank += 1) assert.equal(container.innerHTML.split(`<span>${rank}순위</span>`).length - 1, 1, `rank ${rank} appears exactly once`);
    const { manageRouterAccount } = require('../src/ui/desktop/accountManagement.js');
    const calls = [];
    const fakeAdapter = { baseUrl: 'http://127.0.0.1:43123/', getChain: async () => ({ accounts: [{ id: 'new-id', provider: 'openai-compatible' }] }) };
    const fakeFetch = async (url, options) => {
      calls.push({ url, options });
      return { ok: true, json: async () => ({ account: { id: 'new-id', name: 'Demo', provider: 'openai-compatible', model: 'openai/gpt-4o-mini', credentialRef: 'new-id', apiKey: 'SECRET', credential: 'SECRET', models: [{ id: 'm', name: 'Model', apiKey: 'SECRET' }], autoModAllowedModels: ['m'], token: 'SECRET' } }) };
    };
    for (const invalid of [
      { name: '', apiKey: 'k', provider: 'openrouter', model: 'm' },
      { name: 'x', apiKey: '', provider: 'openrouter', model: 'm' },
      { name: 'x', apiKey: 'k', provider: 'openai-compatible', model: 'm', baseUrl: 'http://api.example/v1' },
      { name: 'x', apiKey: 'k', provider: 'openai-compatible', model: 'm', baseUrl: 'https://user:pass@api.example/v1' },
      { name: 'x', apiKey: 'k', provider: 'openai-compatible', model: 'm', baseUrl: 'https://api.example/v1?key=x' },
      { name: 'x', apiKey: 'k', provider: 'openai-compatible', model: 'm', baseUrl: 'https://localhost/v1' }
    ]) await assert.rejects(() => manageRouterAccount(fakeAdapter, { ...invalid, action: 'register-api-account' }), { status: 400 });
    assert.equal(calls.length, 0, 'invalid registration inputs never reach Router');
    const registered = await manageRouterAccount(fakeAdapter, { action: 'register-api-account', provider: 'openrouter', name: 'Demo', apiKey: 'SECRET', model: 'openai/gpt-4o-mini' }, fakeFetch);
    assert.equal(calls[0].url, 'http://127.0.0.1:43123/api/accounts');
    assert.equal(calls[0].options.method, 'POST');
    assert.doesNotMatch(calls[0].url, /login/);
    assert.deepEqual(JSON.parse(calls[0].options.body), { name: 'Demo', provider: 'openai-compatible', model: 'openai/gpt-4o-mini', baseUrl: 'https://openrouter.ai/api/v1', credential: 'SECRET' });
    assert.deepEqual(registered.account, { id: 'new-id', name: 'Demo', provider: 'openai-compatible', model: 'openai/gpt-4o-mini', models: [{ id: 'm', name: 'Model' }], autoModAllowedModels: ['m'] });
    assert.doesNotMatch(JSON.stringify(registered), /SECRET|credential|token|apiKey/);
    const catalog = await manageRouterAccount(fakeAdapter, { action: 'refresh-models', accountId: 'new-id' }, async (url, options) => {
      calls.push({ url, options });
      return { ok: true, json: async () => ({ accountId: 'new-id', revision: 7, models: [
        { id: 'jev-ai', name: 'Jev AI', credential: 'SECRET' }, { id: 'chatgpt-luna-6', name: 'ChatGPT Luna 6' }, { id: 'jev-ai', name: 'duplicate' }
      ] }) };
    });
    assert.equal(calls.at(-1).url, 'http://127.0.0.1:43123/api/accounts/new-id/models');
    assert.equal(calls.at(-1).options.method, 'GET', 'model catalog refresh is scoped to the selected account');
    assert.deepEqual(catalog, { ok: true, accountId: 'new-id', models: [{ id: 'jev-ai', name: 'Jev AI' }, { id: 'chatgpt-luna-6', name: 'ChatGPT Luna 6' }], revision: 7 });
    assert.doesNotMatch(JSON.stringify(catalog), /SECRET|credential|token|apiKey/);
    await assert.rejects(() => manageRouterAccount(fakeAdapter, { action: 'refresh-models', accountId: 'missing' }, async () => { throw new Error('SECRET'); }), { status: 404 });
    await assert.rejects(() => manageRouterAccount(fakeAdapter, { action: 'refresh-models', accountId: 'new-id' }, async () => ({ ok: false, status: 503, json: async () => ({ error: { message: 'SECRET provider failure' } }) })), error => error.status === 503 && !/SECRET/.test(error.message));
    await assert.rejects(() => manageRouterAccount(fakeAdapter, { action: 'refresh-models', accountId: 'new-id' }, async () => ({ ok: true, json: async () => ({ models: [] }) })), { status: 502 });
    const custom = await manageRouterAccount(fakeAdapter, { action: 'register-api-account', provider: 'openai-compatible', name: 'Custom', apiKey: 'custom-key', model: 'custom-model', baseUrl: 'https://api.example.com/v1///' }, fakeFetch);
    assert.deepEqual(JSON.parse(calls.at(-1).options.body), { name: 'Custom', provider: 'openai-compatible', model: 'custom-model', baseUrl: 'https://api.example.com/v1', credential: 'custom-key' });
    assert.equal(custom.account.id, 'new-id');
    await assert.rejects(() => manageRouterAccount(fakeAdapter, { action: 'register-api-account', provider: 'openrouter', name: 'Demo', apiKey: 'SECRET', model: 'm' }, async () => ({ ok: false, status: 500, json: async () => ({ error: { message: 'SECRET Keychain failure' } }) })), error => error.status === 500 && !/SECRET|Keychain/.test(error.message));
    await assert.rejects(() => manageRouterAccount(fakeAdapter, { action: 'register-api-account', provider: 'openrouter', name: 'Demo', apiKey: 'SECRET', model: 'm' }, async () => { throw new Error('SECRET Keychain failure'); }), error => !/SECRET|Keychain/.test(error.message));
    await assert.rejects(() => manageRouterAccount(fakeAdapter, { action: 'register-api-account', provider: 'openrouter', name: 'Demo', apiKey: `bad\nkey`, model: 'm' }), { status: 400 });
    const serverRegistrationSource = fs.readFileSync(path.join(__dirname, '../src/ui/desktop/server.js'), 'utf8');
    assert.match(serverRegistrationSource, /pathname === '\/api\/accounts\/register'[\s\S]*?if \(!origin \|\|/);
    assert.match(serverRegistrationSource, /return this\._respondJson\(res, \{ ok: true, account: result\.account \}\)/);
    const registrationUi = fs.readFileSync(path.join(__dirname, '../src/ui/desktop/index.html'), 'utf8');
    assert.match(registrationUi, /id="routerRegisterProvider"[\s\S]*?value="openrouter"[\s\S]*?value="openai-compatible"/);
    assert.doesNotMatch(registrationUi, /newAccProvider|newAccEmail|newAccToken/);
    assert.match(ui, /fetch\('\/api\/accounts\/register'/);
    assert.match(ui, /routerRegisterKey'\)\.value = ''/);
    assert.doesNotMatch(ui, /fetch\('\/api\/accounts\/login'/);

    const adapterBeforeRegistration = app.engine.accountRouterAdapter;
    let routerRequestBody = null;
    let routerStoredCredential = null;
    let nextRegisteredProfile = 1;
    routerServer = http.createServer(async (request, response) => {
      if (request.method === 'GET' && request.url.endsWith('/models')) {
        const account = snapshot.accounts.find(item => request.url === `/api/accounts/${encodeURIComponent(item.id)}/models`);
        if (!account) { response.writeHead(404); response.end(JSON.stringify({ error: 'not found' })); return; }
        account.models = [{ id: account.model, name: 'Selected' }, { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' }];
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ ok: true, accountId: account.id, revision: 8, models: account.models }));
        return;
      }
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      routerRequestBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (routerRequestBody.name === 'Keychain failure') {
        response.writeHead(503, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { code: 'keychain_write_failed', message: `failed ${routerRequestBody.credential}` } }));
        return;
      }
      routerStoredCredential = routerRequestBody.credential;
      const account = { id: `openrouter-added-${nextRegisteredProfile++}`, name: routerRequestBody.name, provider: 'openai-compatible', model: routerRequestBody.model,
        tier: 3, enabled: true, credentialRef: 'openrouter-added', models: [{ id: routerRequestBody.model, name: 'Selected' }], autoModAllowedModels: [routerRequestBody.model] };
      snapshot.accounts.push(account);
      response.writeHead(201, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ ok: true, account: { ...account, credential: routerStoredCredential, apiKey: routerStoredCredential } }));
    });
    await new Promise((resolve, reject) => { routerServer.once('error', reject); routerServer.listen(0, '127.0.0.1', resolve); });
    app.engine.accountRouterAdapter = { ...adapterBeforeRegistration, baseUrl: `http://127.0.0.1:${routerServer.address().port}/`, getChain: async () => snapshot };
    const registrationSecret = 'synthetic-openrouter-key';
    const externalRegistration = await post('/api/accounts/register', { provider: 'openrouter', name: 'OpenRouter test', apiKey: registrationSecret, model: 'openai/gpt-4o-mini' }, 'https://untrusted.example');
    assert.equal(externalRegistration.status, 403, 'credential registration rejects untrusted browser origins');
    assert.equal(routerRequestBody, null, 'rejected origins never reach the local Router');
    const missingOriginResponse = await fetch(`${url}/api/accounts/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: 'openrouter', name: 'OpenRouter test', apiKey: registrationSecret, model: 'openai/gpt-4o-mini' }) });
    assert.equal(missingOriginResponse.status, 403, 'credential registration requires an exact local origin');
    const registrationResponse = await post('/api/accounts/register', { provider: 'openrouter', name: 'OpenRouter test', apiKey: registrationSecret, model: 'openai/gpt-4o-mini' });
    const registrationBody = await registrationResponse.json();
    assert.equal(registrationResponse.status, 200);
    assert.deepEqual(routerRequestBody, { name: 'OpenRouter test', provider: 'openai-compatible', model: 'openai/gpt-4o-mini', baseUrl: 'https://openrouter.ai/api/v1', credential: registrationSecret });
    assert.equal(routerStoredCredential, registrationSecret, 'Only Chat forwards the key only to Router so Router can store it in Keychain');
    assert.deepEqual(registrationBody.account, { id: 'openrouter-added-1', name: 'OpenRouter test', provider: 'openai-compatible', model: 'openai/gpt-4o-mini', tier: 3, models: [{ id: 'openai/gpt-4o-mini', name: 'Selected' }], autoModAllowedModels: ['openai/gpt-4o-mini'] });
    assert.doesNotMatch(JSON.stringify(registrationBody), new RegExp(registrationSecret));
    assert.equal(registrationBody.accountRouter, undefined, 'success response does not return an unfiltered Router chain');
    const secondRegistrationResponse = await post('/api/accounts/register', { provider: 'openrouter', name: 'OpenRouter second', apiKey: 'second-synthetic-key', model: 'jev-ai' });
    const secondRegistration = await secondRegistrationResponse.json();
    assert.equal(secondRegistration.account.id, 'openrouter-added-2', 'a second same-provider profile receives an independent Router account identity');
    const refreshedCatalogResponse = await post('/api/account-router/account', { action: 'refresh-models', accountId: 'openrouter-added-1' });
    const refreshedCatalog = await refreshedCatalogResponse.json();
    assert.equal(refreshedCatalogResponse.status, 200);
    assert.deepEqual(refreshedCatalog.models.map(model => model.id), ['openai/gpt-4o-mini', 'anthropic/claude-sonnet-4']);
    assert.doesNotMatch(JSON.stringify(refreshedCatalog), new RegExp(registrationSecret));
    const firstAllowlistResponse = await post('/api/account-router/model', { accountId: 'openrouter-added-1', model: 'anthropic/claude-sonnet-4', autoModAllowedModels: ['anthropic/claude-sonnet-4'] });
    assert.equal(firstAllowlistResponse.status, 200, 'the refreshed model can be selected for profile 1');
    const secondAllowlistResponse = await post('/api/account-router/model', { accountId: 'openrouter-added-2', model: 'jev-ai', autoModAllowedModels: ['jev-ai'] });
    assert.equal(secondAllowlistResponse.status, 200, 'profile 2 retains its separate allowlist');
    const statusAfterRegistration = await (await fetch(`${url}/api/status`)).json();
    const addedRouterAccount = statusAfterRegistration.accountRouter.accounts.find(account => account.id === 'openrouter-added-1');
    const secondRouterAccount = statusAfterRegistration.accountRouter.accounts.find(account => account.id === 'openrouter-added-2');
    assert.equal(addedRouterAccount.model, 'anthropic/claude-sonnet-4');
    assert.deepEqual(addedRouterAccount.models, [{ id: 'openai/gpt-4o-mini', name: 'Selected' }, { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' }]);
    assert.deepEqual(addedRouterAccount.autoModAllowedModels, ['anthropic/claude-sonnet-4']);
    assert.equal(secondRouterAccount.model, 'jev-ai');
    assert.deepEqual(secondRouterAccount.models, [{ id: 'jev-ai', name: 'Selected' }], 'one OpenRouter profile refresh does not overwrite the other profile model list');
    const keychainFailureResponse = await post('/api/accounts/register', { provider: 'openrouter', name: 'Keychain failure', apiKey: registrationSecret, model: 'openai/gpt-4o-mini' });
    const keychainFailureBody = await keychainFailureResponse.text();
    assert.equal(keychainFailureResponse.status, 503);
    assert.doesNotMatch(keychainFailureBody, new RegExp(registrationSecret), 'Keychain failures must not echo submitted credentials');
    console.log('Only Chat Router controls: registration input validation, localhost POST contract, safe metadata redaction, and Router failure sanitization passed.');
  } finally {
    await app?.stop();
    if (routerServer?.listening) await new Promise(resolve => routerServer.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
