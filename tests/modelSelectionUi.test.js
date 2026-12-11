'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../src/ui/desktop/app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '../src/ui/desktop/index.html'), 'utf8');

const availabilityStart = app.indexOf('function fantasyWarriorTierAvailability(status, tier) {');
const availabilityEnd = app.indexOf('\nfunction tierQuotaLabel(', availabilityStart);
assert.ok(availabilityStart >= 0 && availabilityEnd > availabilityStart, 'priority tier eligibility remains independently checkable');
const availabilityContext = {};
vm.runInNewContext(`${app.slice(availabilityStart, availabilityEnd)}\nglobalThis.resolve = fantasyWarriorTierAvailability;`, availabilityContext);
const eligibleAtBoundary = availabilityContext.resolve({ thresholds: { totalRemainingPercent: 10, fiveHourRemainingPercent: 10 } }, {
  enabled: true, providerReady: { connected: true }, health: { totalRemainingPercent: 10, fiveHourRemainingPercent: 10 }
});
assert.equal(eligibleAtBoundary.selectable, true, 'exactly 10% in both quota windows remains eligible');
const blockedByFiveHour = availabilityContext.resolve({ thresholds: { totalRemainingPercent: 10, fiveHourRemainingPercent: 10 } }, {
  enabled: true, providerReady: { connected: true }, health: { totalRemainingPercent: 72, fiveHourRemainingPercent: 9.99 }
});
assert.equal(blockedByFiveHour.depleted, true, 'the account UI blocks a tier whose five-hour quota is below threshold');
assert.equal(blockedByFiveHour.selectable, false, 'the account UI cannot manually select a five-hour-exhausted tier');
const blockedByTotal = availabilityContext.resolve({ thresholds: { totalRemainingPercent: 10, fiveHourRemainingPercent: 10 } }, {
  enabled: true, providerReady: { connected: true }, health: { totalRemainingPercent: 9.99, fiveHourRemainingPercent: 72 }
});
assert.equal(blockedByTotal.selectable, false, 'the account UI retains total-quota threshold enforcement');

assert.match(app, /modelSelection:\s*selectedModelId/, 'composer requests must carry the visible model choice');
assert.match(app, /function syncAvailableModelOptions\(\)/, 'model choices must come from configured priority tiers');
assert.match(app, /priorityStatus\.routerModels[\s\S]*account-router:/, 'explicit models enabled in AI Account Router are offered separately from local priority tiers');
assert.match(app, /status\.accountRouterReadiness/, 'explicit Router model labels use verified runtime readiness');
assert.match(app, /function displaySelectedModel\(modelId\)/, 'the selected Router model is visibly distinguished from an identically named local tier');
assert.match(app, /autoOption\?\.classList\.toggle\('selected', selectedModelId === 'auto'\)/, 'the automatic choice keeps its visual and aria selection state in sync');
assert.match(app, /function resolveSelectedModelTier\(\)/, 'the displayed account route must match the selected model');
assert.match(app, /function priorityRouteHealth\(tier\)/, 'provider health is rendered separately from CLI readiness');
assert.match(app, /data-router-refresh-models="\$\{escapeHtml\(account\.id\)\}"/, 'each Router account receives an independent model-catalog refresh control');
assert.match(app, /action: 'refresh-models', accountId/, 'Only Chat refreshes the model catalog for the selected Router account');
assert.match(app, /Auto Mod 허용 모델 · \$\{allowedModels\.length\}개/, 'each Router profile keeps its own visible Auto Mod allowlist');
const healthHelperStart = app.indexOf('function priorityRouteHealth(tier) {');
const healthHelperEnd = app.indexOf('\nfunction renderActiveModelSelection()', healthHelperStart);
assert.ok(healthHelperStart >= 0 && healthHelperEnd > healthHelperStart, 'provider health helper remains independently checkable');
const healthContext = {};
vm.runInNewContext(`${app.slice(healthHelperStart, healthHelperEnd)}\nglobalThis.resolve = priorityRouteHealth;`, healthContext);
assert.deepEqual(JSON.parse(JSON.stringify(healthContext.resolve({ providerReady: { connected: true }, health: { quotaState: 'provider-unavailable', throttledReason: 'provider-error' } }))), { label: '최근 생성 실패', className: 'disconnected' }, 'a connected CLI with a failed provider request must show the failure');
assert.deepEqual(JSON.parse(JSON.stringify(healthContext.resolve({ providerReady: { connected: true }, health: { quotaState: 'available' } }))), { label: '실행 경로 연결됨', className: 'connected' }, 'healthy provider status retains its connected label');
assert.deepEqual(JSON.parse(JSON.stringify(healthContext.resolve({ provider: 'account-router', providerReady: { connected: true }, health: { quotaState: 'unknown', totalRemainingPercent: null } }))), { label: '실행 연결됨 · 한도 미확인', className: 'connected' }, 'Router connection must not imply that its unknown quota is healthy');
assert.deepEqual(JSON.parse(JSON.stringify(healthContext.resolve({ provider: 'account-router', providerReady: { connected: true }, health: { quotaState: 'available', totalRemainingPercent: 75 } }))), { label: '실행 경로 연결됨', className: 'connected' }, 'Router with a known quota retains its connected label');
const connectionLabelStart = app.indexOf('function tierConnectionLabel(tier) {');
const connectionLabelEnd = app.indexOf('\nfunction tierQuotaCheckedLabel(', connectionLabelStart);
assert.ok(connectionLabelStart >= 0 && connectionLabelEnd > connectionLabelStart, 'account drawer connection label helper remains independently checkable');
const labelContext = { priorityRouteHealth: healthContext.resolve };
vm.runInNewContext(`${app.slice(connectionLabelStart, connectionLabelEnd)}\nglobalThis.resolve = tierConnectionLabel;`, labelContext);
assert.equal(labelContext.resolve({ provider: 'antigravity-cli', providerReady: { connected: true }, health: { quotaState: 'provider-unavailable', throttledReason: 'provider-error' } }), '최근 생성 실패', 'account drawer must expose a recent provider error even when CLI readiness is connected');
assert.equal(labelContext.resolve({ provider: 'antigravity-cli', providerReady: { connected: true }, health: { quotaState: 'unknown' } }), '실행 경로 연결됨', 'healthy connected provider retains its connection status');
const quotaLabelStart = app.indexOf('function tierQuotaLabel(tier, now = Date.now()) {');
const quotaLabelEnd = app.indexOf('\nfunction tierConnectionLabel(', quotaLabelStart);
assert.ok(quotaLabelStart >= 0 && quotaLabelEnd > quotaLabelStart, 'account drawer quota label helper remains independently checkable');
const quotaNow = 1_800_000_000_000;
const quotaContext = { priorityStatus: { thresholds: { totalRemainingPercent: 10 } }, Date: class extends Date { static now() { return quotaNow; } } };
vm.runInNewContext(`${app.slice(quotaLabelStart, quotaLabelEnd)}\nglobalThis.resolve = tierQuotaLabel;`, quotaContext);
const fiveHourLock = quotaContext.resolve({ health: {
  totalRemainingPercent: 12.4, fiveHourRemainingPercent: 7.5, quotaState: 'below-threshold',
  nextResetAt: quotaNow + 5 * 60 * 60 * 1000
} });
assert.match(fiveHourLock, /전체 잔여 12\.4% · 5시간 한도 잔여 7\.5%/, 'rank card shows overall and five-hour quota separately');
assert.match(fiveHourLock, /제한 해제 예정 .*약 5시간 0분 후/, 'rank card shows the exact reset time and remaining lock duration');
const distinctFiveHourLock = quotaContext.resolve({ health: {
  totalRemainingPercent: 2, fiveHourRemainingPercent: 8, quotaState: 'below-threshold',
  fiveHourResetAt: quotaNow + 2 * 60 * 60 * 1000, nextResetAt: quotaNow + 9 * 60 * 60 * 1000
} });
assert.match(distinctFiveHourLock, /5시간 제한 해제 예정 .*약 2시간 0분 후/, 'the visible lock countdown uses the five-hour window reset');
assert.doesNotMatch(distinctFiveHourLock, /약 9시간/, 'the weekly reset is not mislabeled as the five-hour lock release');
const countdownNode = { dataset: {
  totalRemainingPercent: '2', fiveHourRemainingPercent: '8', fiveHourResetAt: String(quotaNow + 2 * 60 * 60 * 1000),
  nextResetAt: String(quotaNow + 9 * 60 * 60 * 1000), quotaResetAt: '', cooldownUntil: '',
  isThrottled: 'true', quotaState: 'below-threshold', throttledReason: ''
}, textContent: '' };
const countdownContext = { ...quotaContext, document: { querySelectorAll: selector => selector === '[data-priority-quota-status]' ? [countdownNode] : [] } };
const countdownStart = app.indexOf('function refreshPriorityQuotaCountdowns(root = document, now = Date.now()) {');
const countdownEnd = app.indexOf('\nfunction bindRouterAccountControls(', countdownStart);
assert.ok(countdownStart >= 0 && countdownEnd > countdownStart, 'priority quota countdown helper remains independently checkable');
vm.runInNewContext(`${app.slice(countdownStart, countdownEnd)}\nglobalThis.refresh = refreshPriorityQuotaCountdowns;`, countdownContext);
countdownContext.refresh(countdownContext.document, quotaNow);
assert.match(countdownNode.textContent, /약 2시간 0분 후/);
countdownContext.refresh(countdownContext.document, quotaNow + 60_000);
assert.match(countdownNode.textContent, /약 1시간 59분 후/, 'the five-hour lock countdown advances while the drawer remains open');
assert.match(quotaContext.resolve({ health: { isThrottled: true, totalRemainingPercent: null } }), /제한 중 · 해제 시각 미확인/, 'missing quota/reset data stays explicitly unknown');
assert.match(quotaContext.resolve({ health: {} }), /잔여 한도 수치 미확인/, 'missing provider quota is never presented as a measured percentage');
assert.match(app, /const routeState = isCodex \? \(routeReady \? '연결됨' : routeTier\.providerReady\?\.message \|\| '로그인 필요'\) : routeHealth\.label;/, 'non-Codex route shows provider health instead of a hard-coded connected label');
assert.match(app, /const connection = isCodex \? \(routeReady \? '실행 연결됨' : '로그인 필요'\) : routeHealth\.label;/, 'selected route badge matches the same provider health state');
assert.match(app, /priorityRouteHealth\(tier\)\.className === 'disconnected'[\s\S]*?priorityRouteHealth\(tier\)\.label/, 'priority settings account cards use the same failure-aware provider state');
assert.match(app, /const selectedRouteTier = resolveSelectedModelTier\(\)/, 'priority cards must use the same selected-model route');
assert.match(app, /resolveModelTierFromStatus\(data, selectedModelId\)/, 'provider status and settings route must use the selected model');
assert.match(app, /const requestId = beginPriorityStatusRefresh\(\);[\s\S]*?if \(!isPriorityStatusRefreshCurrent\(requestId\)\) return;/, 'late priority API responses cannot overwrite newer state');
assert.match(app, /const res = await fetch\('\/api\/status'\);\s*if \(requestId !== stagePriorityLoadRequestId\) return;\s*if \(!res\.ok\)[\s\S]*?const data = await res\.json\(\);\s*if \(requestId !== stagePriorityLoadRequestId\) return;\s*if \(!Array\.isArray\(data\?\.tiers\)\)/, 'HTTP, stale, and malformed priority responses cannot replace the last valid state');
assert.match(app, /const status = \{ \...\(priorityStatus \|\| \{\}\), \.\.\.message\.status \};[\s\S]*?setPriorityStatusSnapshot\(status\)/, 'live stream merges Router metadata and invalidates pending API snapshots');
const requestHelperStart = app.indexOf('function beginPriorityStatusRefresh() {');
const requestHelperEnd = app.indexOf('\nfunction initWindowsInboxLiveStream()', requestHelperStart);
assert.ok(requestHelperStart >= 0 && requestHelperEnd > requestHelperStart, 'priority status freshness helpers remain independently checkable');
const freshness = {};
vm.runInNewContext(`let priorityStatusRequestId = 0; let priorityStatus = null; let activeTier = null;\n${app.slice(requestHelperStart, requestHelperEnd)}\nglobalThis.begin = beginPriorityStatusRefresh; globalThis.current = isPriorityStatusRefreshCurrent; globalThis.setSnapshot = setPriorityStatusSnapshot; globalThis.getStatus = () => priorityStatus; globalThis.getActiveTier = () => activeTier;`, freshness);
const olderStatusRequest = freshness.begin();
const latestStatusRequest = freshness.begin();
assert.equal(freshness.current(olderStatusRequest), false);
assert.equal(freshness.current(latestStatusRequest), true);
const liveStatus = { activeTier: { id: 'live' } };
liveStatus.tiers = [];
assert.equal(freshness.setSnapshot({ activeTier: { id: 'invalid' } }), false, 'malformed SSE/mutation snapshots are rejected');
assert.equal(freshness.current(latestStatusRequest), true, 'malformed snapshots do not invalidate a valid pending response');
assert.equal(freshness.setSnapshot(liveStatus), true);
assert.equal(freshness.current(latestStatusRequest), false, 'newer live state invalidates any in-flight HTTP response');
assert.equal(freshness.getStatus(), liveStatus);
assert.equal(freshness.getActiveTier().id, 'live');
assert.match(app, /modelSelectorPopup\.addEventListener\('click'/, 'dynamically created model buttons must remain selectable');
assert.match(app, /modelSelectorPopup\.addEventListener\('keydown'/, 'the model list supports keyboard navigation and Escape');
assert.match(app, /modelPillTrigger\.focus\(\)/, 'closing the model list returns focus to its trigger');
assert.match(app, /container\.dataset\.modelSignature/, 'unchanged provider updates preserve model option nodes and focus');
assert.match(html, /id="availableModelOptions"/, 'model choices are rendered from live configuration');
assert.match(html, /id="automaticModelOptionTitle"/, 'automatic/manual routing mode has an accurate selector label');
assert.doesNotMatch(html, /data-model="gpt-6\.1-sol"/, 'unsupported hard-coded models must not be offered');
assert.match(app, /Auto Mod 허용 모델/, 'Router settings expose a per-rank Auto Mod model allowlist');
assert.match(app, /data-router-model-allow/, 'Auto Mod model allowlist is editable in the account controls');
assert.match(app, /autoModAllowedModels: allowedModels/, 'Only Chat sends the selected per-rank model allowlist to Router');

const helperStart = app.indexOf('function resolveModelTierFromStatus(status, modelSelection) {');
const helperEnd = app.indexOf('\nfunction tierQuotaLabel(', helperStart);
assert.ok(helperStart >= 0 && helperEnd > helperStart, 'selected model route helper remains independently checkable');
const context = {};
vm.runInNewContext(`${app.slice(helperStart, helperEnd)}\nglobalThis.resolve = resolveModelTierFromStatus; globalThis.fantasyAvailability = fantasyWarriorTierAvailability;`, context);
const first = { id: 'first', tier: 1, model: 'alpha-model' };
const second = { id: 'second', tier: 2, model: 'beta-model' };
const third = { id: 'third', tier: 3, model: 'beta-model' };
const status = {
  enabled: true,
  activeTier: first,
  thresholds: { totalRemainingPercent: 10 },
  routerModels: ['gpt-6.1-sol'],
  accountRouterReadiness: { available: null, connected: false, verified: false, state: 'unverified', message: 'AI Account Router 계정 자격 증명이 아직 검증되지 않았습니다.' },
  tiers: [first, second, third].map(tier => ({
    ...tier,
    enabled: true,
    providerReady: { connected: true },
    health: { isThrottled: false, totalRemainingPercent: null }
  }))
};
assert.equal(context.resolve(status, 'auto'), first);
assert.equal(context.resolve(status, 'beta-model').id, 'second');
const routerRoute = context.resolve(status, 'account-router:gpt-6.1-sol');
assert.equal(routerRoute.provider, 'account-router', 'explicit Router selection resolves to its own route');
assert.equal(routerRoute.providerReady.connected, false, 'discovering a Router model does not falsely prove provider authentication or a successful request');
assert.equal(routerRoute.providerReady.state, 'unverified');
assert.match(routerRoute.providerReady.message, /자격 증명이 아직 검증되지 않았습니다/, 'unverified Router routes explain the actual connection state');
assert.equal(context.resolve(status, 'account-router:gpt-not-configured'), null, 'unconfigured Router models are not selectable');
const fantasyStatus = { thresholds: { totalRemainingPercent: 15 } };
assert.equal(context.fantasyAvailability(fantasyStatus, { enabled: true, providerReady: { connected: true }, health: { totalRemainingPercent: 12 } }).selectable, false, 'fantasy UI must honor the configured routing threshold');
assert.equal(context.fantasyAvailability(fantasyStatus, { enabled: true, providerReady: { connected: true }, health: { totalRemainingPercent: 15 } }).selectable, true, 'quota exactly at the strict configured threshold remains selectable');
assert.equal(context.fantasyAvailability(fantasyStatus, { enabled: true, providerReady: { connected: true }, health: { totalRemainingPercent: 14.99 } }).selectable, false, 'quota strictly below the configured threshold is not selectable');
assert.equal(context.fantasyAvailability(fantasyStatus, { enabled: true, providerReady: { connected: true }, health: { totalRemainingPercent: 16 } }).selectable, true, 'quota above the configured threshold is selectable');
assert.equal(context.fantasyAvailability(fantasyStatus, { enabled: true, providerReady: { connected: true }, health: { totalRemainingPercent: null } }).hasKnownQuota, false, 'null quota remains unknown instead of being coerced to zero');
const connectionUnknownTier = { ...status.tiers[1], providerReady: undefined };
assert.equal(context.resolve({ ...status, tiers: [connectionUnknownTier] }, 'beta-model'), null, 'manual routing does not select an account with unknown connection state');
assert.equal(context.fantasyAvailability(fantasyStatus, connectionUnknownTier).selectable, false, 'fantasy account selection fails closed when connection state is missing');
status.tiers[1].health.isThrottled = true;
assert.equal(context.resolve(status, 'beta-model').id, 'third');
status.enabled = false;
status.activeTier = status.tiers[2];
assert.equal(context.resolve(status, 'beta-model').id, 'third');
assert.equal(context.resolve(status, 'alpha-model'), null);
console.log('modelSelectionUi passed');
