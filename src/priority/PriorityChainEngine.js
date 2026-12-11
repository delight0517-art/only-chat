/**
 * @project My-Codex
 * @provenance:rogan-core
 * @author GeunHu Kim (김근후) & AI Architect
 * @license MIT
 * @description 3-Tier Priority Chain Engine ported directly from Rogan's M-Oasis architecture.
 * Manages autonomous fallback between Antigravity (Google) and ChatGPT/Codex accounts.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { isSupportedAntigravityModel, normalizeAntigravityModelId } = require('../providers/AntigravityCliAdapter');
const { GptNotifier } = require('../connectors/GptNotifier');

/**
 * Rogan's Default 3-Tier Priority Chain preset from M-Oasis:
 */
const DEFAULT_PRESET_TIERS = [
  {
    tier: 1,
    id: 'antigravity-flash-med',
    name: '1순위: Antigravity (Google)',
    provider: 'antigravity-cli',
    model: 'gemini-4-hydrogen-medium',
    account: '',
    email: 'developer@example.invalid',
    enabled: true,
    description: 'Antigravity CLI (Google developer@example.invalid) - Gemini 4 Hydrogen Medium'
  },
  {
    tier: 2,
    id: 'codex-secondary',
    name: '2순위: Codex (Secondary)',
    provider: 'codex',
    model: 'gpt-6-luna',
    account: 'b10000024d37',
    email: 'f123123ff@gmail.com',
    enabled: true,
    description: 'Codex Secondary Account (f123123ff@gmail.com) - GPT-6 Luna'
  },
  {
    tier: 3,
    id: 'codex-primary',
    name: '3순위: Codex (Primary)',
    provider: 'codex',
    model: 'gpt-6-luna',
    account: '',
    email: 'developer@example.invalid',
    enabled: true,
    description: 'Codex Primary Subscription (developer@example.invalid) - GPT-6 Luna (최종 방어선)'
  }
];

function normalizeLegacyAntigravityModel(tierId, model) {
  const m = String(model || '').trim();
  if (tierId === 'antigravity-flash-med' && m === 'gemini-3.8-flash-medium') {
    return 'gemini-4-hydrogen-medium';
  }
  return m;
}

function notifyMac(title, body, { sound = false } = {}) {
  if (process.platform !== 'darwin') return;
  if (sound) return new GptNotifier().notifyMac(title, body);
  const escape = val => String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  execFile('/usr/bin/osascript', [
    '-e',
    `display notification "${escape(body)}" with title "${escape(title)}"`
  ], { timeout: 5000 }, () => {});
}

class PriorityChainEngine {
  constructor(options = {}) {
    this.configDir = options.configDir || options.dataDir || path.join(os.homedir(), '.my-codex');
    this.seedDefaults = options.seedDefaults !== false;
    this.configFile = path.join(this.configDir, 'priority_chain.json');
    this.thresholdPercent = options.thresholdPercent ?? 10; // Switch when quota remaining is at or below 10%
    this.notify = options.notify || notifyMac;
    this.isTierReady = options.isTierReady || (() => true);
    this.tierHealth = new Map();
    this.switchHistory = [];
    this.lastActiveTierId = null;

    this.chain = this._load();
    this._normalizeRanks();
    this._initHealthStates();
  }

  _ensureDir() {
    if (!fs.existsSync(this.configDir)) {
      fs.mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
    }
  }

  _load() {
    this._ensureDir();
    if (fs.existsSync(this.configFile)) {
      try {
        const raw = fs.readFileSync(this.configFile, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.tiers)) {
          const tiers = parsed.tiers.map(t => (
            t && typeof t === 'object' && t.id === 'antigravity-flash-med'
              ? { ...t, model: normalizeLegacyAntigravityModel(t.id, t.model) }
              : t
          ));
          return {
            enabled: parsed.enabled !== false,
            mode: parsed.mode || 'priority-first',
            manualTierId: typeof parsed.manualTierId === 'string' ? parsed.manualTierId : null,
            routerAutoLinked: parsed.routerAutoLinked === true,
            thresholds: parsed.thresholds || { totalRemainingPercent: 10, fiveHourRemainingPercent: 10 },
            tiers,
            tierHealth: parsed.tierHealth && typeof parsed.tierHealth === 'object' ? parsed.tierHealth : {},
            updatedAt: parsed.updatedAt || Date.now()
          };
        }
      } catch (err) {
        console.warn('[PriorityChain] Failed to load config, using default preset:', err.message);
      }
    }
    const defaultChain = {
      enabled: true,
      mode: 'priority-first',
      manualTierId: null,
      thresholds: { totalRemainingPercent: 10, fiveHourRemainingPercent: 10 },
      tiers: this.seedDefaults ? JSON.parse(JSON.stringify(DEFAULT_PRESET_TIERS)) : [],
      tierHealth: {},
      updatedAt: Date.now()
    };
    this._save(defaultChain);
    return defaultChain;
  }

  _save(data = this.chain) {
    this._ensureDir();
    const persisted = {
      ...data,
      tierHealth: Object.fromEntries([...this.tierHealth.entries()].map(([id, health]) => [id, { ...health }]))
    };
    fs.writeFileSync(this.configFile, JSON.stringify(persisted, null, 2), { mode: 0o600 });
  }

  _normalizeRanks() {
    this.chain.tiers.sort((a, b) => (Number(a.tier) || Infinity) - (Number(b.tier) || Infinity));
    this.chain.tiers.forEach((tier, index) => {
      tier.tier = index + 1;
      if (tier.name) tier.name = tier.name.replace(/^\d+순위:\s*/, '');
    });
  }

  adoptAccountRouter() {
    if (this.chain.routerAutoLinked) return false;
    const router = this.chain.tiers.find(tier => tier.provider === 'account-router');
    if (!router) return false;
    // upsertTier appends a newly discovered Router after configured providers.
    // Keep that rank so it remains a healthy fallback and does not displace
    // higher-priority tokens; resolveActiveTier will select it when they fail.
    this.chain.routerAutoLinked = true;
    this._save();
    return true;
  }

  _initHealthStates() {
    for (const tier of this.chain.tiers) {
      if (!this.tierHealth.has(tier.id)) {
        const saved = this.chain.tierHealth?.[tier.id];
        this.tierHealth.set(tier.id, {
          totalRemainingPercent: null,
          fiveHourRemainingPercent: null,
          isThrottled: false,
          quotaState: 'unknown',
          throttledReason: null,
          cooldownUntil: null,
          fiveHourResetAt: null,
          nextResetAt: null,
          lastQuotaRefreshAttemptAt: null,
          lastQuotaRefreshAt: null,
          quotaRefreshError: null,
          lastCheckedAt: null,
          ...(saved && typeof saved === 'object' ? saved : {})
        });
      }
    }
  }

  _quotaThresholds() {
    const fiveHourThreshold = this.chain.thresholds?.fiveHourRemainingPercent;
    return {
      totalRemainingPercent: this.thresholdPercent,
      fiveHourRemainingPercent: Number.isFinite(fiveHourThreshold) ? fiveHourThreshold : this.thresholdPercent
    };
  }

  _belowQuotaWindows(health) {
    if (!health) return [];
    const thresholds = this._quotaThresholds();
    const windows = [];
    if (Number.isFinite(health.totalRemainingPercent)
      && health.totalRemainingPercent <= thresholds.totalRemainingPercent) windows.push('total');
    if (Number.isFinite(health.fiveHourRemainingPercent)
      && health.fiveHourRemainingPercent <= thresholds.fiveHourRemainingPercent) windows.push('five-hour');
    return windows;
  }

  _isBelowQuotaThreshold(health) {
    return this._belowQuotaWindows(health).length > 0;
  }

  /**
   * Resolve the active tier based on priority and health/quota state
   */
  resolveActiveTier(overrideTierId = null, preferredModel = null, options = {}) {
    const now = Date.now();
    let healthChanged = false;
    const normalizedPreferredModel = typeof preferredModel === 'string' ? preferredModel.trim().toLowerCase() : '';
    const antigravityPreferredModel = isSupportedAntigravityModel(normalizedPreferredModel)
      ? normalizeAntigravityModelId(normalizedPreferredModel)
      : '';
    const matchesPreferredModel = tier => !normalizedPreferredModel
      || String(tier?.model || '').trim().toLowerCase() === normalizedPreferredModel
      || (Boolean(antigravityPreferredModel) && tier?.provider === 'antigravity-cli');
    const applyPreferredModel = tier => (antigravityPreferredModel && tier?.provider === 'antigravity-cli'
      ? { ...tier, model: antigravityPreferredModel }
      : tier);
    const allowedProviderIds = Array.isArray(options.allowedProviderIds) ? new Set(options.allowedProviderIds) : null;
    const matchesAllowedProvider = tier => !options.excludedProviderIds?.has(tier?.id)
      && (!allowedProviderIds || allowedProviderIds.has(tier?.id));

    // Check for expired cooldowns
    for (const [id, health] of this.tierHealth.entries()) {
      if (health.isThrottled && health.cooldownUntil && now >= health.cooldownUntil) {
        const tier = this.chain.tiers.find(item => item.id === id);
        if (tier?.provider === 'account-router' && health.quotaState === 'provider-unavailable') {
          // Permit a real retry after the transient cooldown, but retain the
          // last-request failure for status until a completion succeeds.
          health.isThrottled = false;
          health.cooldownUntil = null;
          healthChanged = true;
          continue;
        }
        if (health.quotaState === 'limit-detected' || health.quotaState === 'limit-reported') {
          if (tier?.provider === 'account-router' && health.quotaState === 'limit-detected') {
            // The Router is an aggregate route that may fail over across its
            // own accounts. After the bounded cooldown, allow one real request
            // to probe that chain; do not infer recovery from account metadata.
            health.isThrottled = false;
            health.totalRemainingPercent = null;
            health.fiveHourRemainingPercent = null;
            health.quotaState = 'unknown';
            health.throttledReason = null;
            health.cooldownUntil = null;
            health.fiveHourResetAt = null;
            health.nextResetAt = null;
            healthChanged = true;
            continue;
          }
          // Time passing is not proof that provider quota recovered. Keep using
          // the healthy lower-ranked tier until a fresh quota read confirms it.
          health.cooldownUntil = null;
          healthChanged = true;
          continue;
        }
        health.isThrottled = false;
        health.totalRemainingPercent = null;
        health.fiveHourRemainingPercent = null;
        health.quotaState = 'unknown';
        health.throttledReason = null;
        health.cooldownUntil = null;
        health.fiveHourResetAt = null;
        health.nextResetAt = null;
        healthChanged = true;
        console.log(`[PriorityChain] Cooldown expired for tier '${id}', returning to available pool.`);
      }
    }
    if (healthChanged) this._save();

    if (!this.chain.enabled) {
      const manual = this.chain.tiers.find(t => t.id === (overrideTierId || this.chain.manualTierId) && t.enabled && matchesAllowedProvider(t));
      const health = manual ? this.tierHealth.get(manual.id) : null;
      if (manual && matchesPreferredModel(manual) && health && !health.isThrottled && this.isTierReady(manual)
        && !this._isBelowQuotaThreshold(health)) {
        this.lastActiveTierId = manual.id;
        return applyPreferredModel(manual);
      }
      this.lastActiveTierId = null;
      return null;
    }

    if (overrideTierId && this.chain.enabled) {
      const explicit = this.chain.tiers.find(t => t.id === overrideTierId && t.enabled);
      const health = explicit ? this.tierHealth.get(explicit.id) : null;
      if (explicit && matchesPreferredModel(explicit) && matchesAllowedProvider(explicit) && health && !health.isThrottled && this.isTierReady(explicit)
        && !this._isBelowQuotaThreshold(health)) {
        return applyPreferredModel(explicit);
      }
    }

    // Traverse sorted tiers by priority (1 -> 2 -> 3)
    const sorted = [...this.chain.tiers]
      .filter(t => t.enabled && matchesAllowedProvider(t))
      .sort((a, b) => a.tier - b.tier);

    for (const tier of sorted) {
      if (!matchesPreferredModel(tier)) continue;
      // Skip lightweight-only tiers (like Ollama default) on heavy tasks
      if (options.isHeavyTask && (tier.taskScope === 'light_only' || (tier.provider === 'ollama' && tier.taskScope !== 'all'))) {
        continue;
      }
      const health = this.tierHealth.get(tier.id) || { isThrottled: false, totalRemainingPercent: null };
      if (!health.isThrottled && this.isTierReady(tier) && !this._isBelowQuotaThreshold(health)) {
        if (this.lastActiveTierId && this.lastActiveTierId !== tier.id) {
          const oldTier = this.chain.tiers.find(t => t.id === this.lastActiveTierId);
          const msg = `모델 전환: [${oldTier?.name || this.lastActiveTierId}] ➔ [${tier.name}]`;
          console.log(`[PriorityChain] ${msg}`);
          this.notify('Only Chat · 우선순위 체인 전환', msg);
          this.switchHistory.push({ from: this.lastActiveTierId, to: tier.id, at: now });
        }
        this.lastActiveTierId = tier.id;
        return applyPreferredModel(tier);
      }
    }

    // Never report an exhausted or throttled tier as active when the chain is unavailable.
    this.lastActiveTierId = null;
    return null;
  }

  /**
   * Set or reorder tiers explicitly (e.g. from UI settings)
   */
  setTiers(tiers) {
    if (!Array.isArray(tiers) || tiers.length === 0) return false;
    this.chain.tiers = tiers;
    this._normalizeRanks();
    this.chain.updatedAt = Date.now();
    this._save();
    this._initHealthStates();
    return true;
  }

  /**
   * Add or update a provider/model tier
   */
  upsertTier(tierData) {
    const idx = this.chain.tiers.findIndex(t => t.id === tierData.id);
    if (idx >= 0) {
      this.chain.tiers[idx] = { ...this.chain.tiers[idx], ...tierData };
    } else {
      const nextTierNum = this.chain.tiers.length + 1;
      this.chain.tiers.push({
        tier: tierData.tier || nextTierNum,
        id: tierData.id || `tier-${Date.now()}`,
        name: tierData.name || `${nextTierNum}순위: ${tierData.provider || 'Custom'}`,
        provider: tierData.provider || 'custom',
        model: tierData.model || 'auto',
        account: tierData.account || '',
        email: tierData.email || '',
        enabled: tierData.enabled !== false,
        description: tierData.description || ''
      });
    }
    this._normalizeRanks();
    this.chain.updatedAt = Date.now();
    this._save();
    this._initHealthStates();
    return true;
  }

  /**
   * Set per-tier limits, pinned model, enabled state, and task scope
   */
  setTierLimits(tierId, { maxReasoningEffort, model, enabled, taskScope } = {}) {
    const tier = this.chain.tiers.find(t => t.id === tierId);
    if (!tier) return { ok: false, error: '해당 우선순위 계정을 찾을 수 없습니다.' };
    if (enabled !== undefined) {
      tier.enabled = Boolean(enabled);
      if (!tier.enabled && this.chain.manualTierId === tierId) {
        const fallback = this.chain.tiers.find(t => t.id !== tierId && t.enabled);
        this.chain.manualTierId = fallback?.id || null;
      }
      if (!tier.enabled && this.lastActiveTierId === tierId) {
        this.lastActiveTierId = null;
      }
    }
    if (taskScope !== undefined) {
      const normalizedScope = String(taskScope).trim().toLowerCase();
      if (['all', 'light_only'].includes(normalizedScope)) {
        tier.taskScope = normalizedScope;
      }
    }
    if (maxReasoningEffort !== undefined) {
      const normalized = maxReasoningEffort === null || maxReasoningEffort === ''
        ? null
        : String(maxReasoningEffort).trim().toLowerCase();
      if (normalized !== null && !['low', 'medium', 'high', 'xhigh', 'max'].includes(normalized)) {
        return { ok: false, error: '지원하지 않는 최대 난이도 제한 값입니다.' };
      }
      if (normalized === null) delete tier.maxReasoningEffort;
      else tier.maxReasoningEffort = normalized;
    }
    if (typeof model === 'string' && model.trim()) {
      const nextModel = normalizeLegacyAntigravityModel(tierId, model);
      const modelChanged = tier.model !== nextModel;
      tier.model = nextModel;
      if (modelChanged) {
        const health = this.tierHealth.get(tierId);
        if (health) {
          health.totalRemainingPercent = null;
          health.fiveHourRemainingPercent = null;
          health.isThrottled = false;
          health.quotaState = 'unknown';
          health.throttledReason = null;
          health.cooldownUntil = null;
          health.fiveHourResetAt = null;
          health.nextResetAt = null;
          health.quotaRefreshError = null;
        }
      }
    }
    this.chain.updatedAt = Date.now();
    this._save();
    return { ok: true, tier };
  }

  /**
   * Enable or disable a specific tier in priority chain
   */
  setTierEnabled(tierId, enabled) {
    if (typeof enabled !== 'boolean') return { ok: false, error: '활성화 여부(enabled: boolean)를 지정해 주세요.' };
    return this.setTierLimits(tierId, { enabled });
  }

  /**
   * Remove a provider/account tier by id
   */
  removeTier(tierId) {
    const idx = this.chain.tiers.findIndex(t => t.id === tierId);
    if (idx < 0) return false;
    this.chain.tiers.splice(idx, 1);
    this.tierHealth.delete(tierId);
    if (this.chain.manualTierId === tierId) {
      this.chain.manualTierId = this.chain.tiers[0]?.id || null;
    }
    if (this.lastActiveTierId === tierId) {
      this.lastActiveTierId = null;
    }
    this._normalizeRanks();
    this.chain.updatedAt = Date.now();
    this._save();
    return true;
  }

  /**
   * Assign rank (1순위, 2순위, 3순위) to a specific tier
   */
  setTierRank(tierId, rank) {
    if (!Number.isInteger(rank) || rank < 1 || rank > this.chain.tiers.length) return false;
    const targetIdx = this.chain.tiers.findIndex(t => t.id === tierId);
    if (targetIdx < 0) return false;
    const target = this.chain.tiers.splice(targetIdx, 1)[0];
    const newIdx = Math.max(0, Math.min(this.chain.tiers.length, rank - 1));
    this.chain.tiers.splice(newIdx, 0, target);
    // Re-index
    this.chain.tiers.forEach((t, i) => {
      t.tier = i + 1;
      if (t.name) t.name = t.name.replace(/^\d+순위:\s*/, '');
    });
    this.chain.updatedAt = Date.now();
    this._save();
    return true;
  }

  configureMainTier(mainTierId, { enableTierIds = [], disableTierIds = [] } = {}) {
    if (typeof mainTierId !== 'string' || !mainTierId
      || !Array.isArray(enableTierIds) || !Array.isArray(disableTierIds)
      || [...enableTierIds, ...disableTierIds].some(id => typeof id !== 'string' || !id)
      || new Set([...enableTierIds, ...disableTierIds]).size !== enableTierIds.length + disableTierIds.length) {
      return { ok: false, error: '주 모델과 활성화/비활성화할 티어 ID를 확인해 주세요.' };
    }
    const main = this.chain.tiers.find(tier => tier.id === mainTierId);
    const known = new Set(this.chain.tiers.map(tier => tier.id));
    if (!main || [...enableTierIds, ...disableTierIds].some(id => !known.has(id))) {
      return { ok: false, error: '설정할 모델 티어를 찾을 수 없습니다.' };
    }
    if (disableTierIds.includes(mainTierId)) {
      return { ok: false, error: '주 모델은 비활성화할 수 없습니다.' };
    }
    const enable = new Set(enableTierIds);
    const disable = new Set(disableTierIds);
    const ordered = [main, ...this.chain.tiers.filter(tier => tier.id !== mainTierId)];
    this.chain.tiers = ordered.map((tier, index) => ({
      ...tier,
      tier: index + 1,
      enabled: tier.id === mainTierId ? true : disable.has(tier.id) ? false : enable.has(tier.id) ? true : tier.enabled !== false
    }));
    this.chain.enabled = true;
    this.chain.mode = 'priority-first';
    this.chain.manualTierId = null;
    this.chain.updatedAt = Date.now();
    this._save();
    this._initHealthStates();
    return { ok: true, mainTierId, tiers: this.chain.tiers.map(({ id, tier, provider, model, enabled }) => ({ id, tier, provider, model, enabled })) };
  }

  setAutomaticPriority(enabled) {
    if (typeof enabled !== 'boolean') return false;
    if (!enabled) {
      const active = this.resolveActiveTier();
      if (active) this.chain.manualTierId = active.id;
      this.chain.enabled = false;
      this.chain.mode = 'manual';
    } else {
      this.chain.enabled = true;
      this.chain.mode = 'priority-first';
    }
    this.chain.updatedAt = Date.now();
    this._save();
    return true;
  }

  setManualTier(tierId) {
    const tier = this.chain.tiers.find(item => item.id === tierId && item.enabled);
    const health = tier && this.tierHealth.get(tier.id);
    if (!tier || !health || health.isThrottled || this._isBelowQuotaThreshold(health)
      || !this.isTierReady(tier)) return false;
    this.chain.enabled = false;
    this.chain.mode = 'manual';
    this.chain.manualTierId = tier.id;
    this.chain.updatedAt = Date.now();
    this.lastActiveTierId = tier.id;
    this._save();
    return true;
  }

  /**
   * Report an error or rate limit for a tier to trigger autonomous failover
   */
  reportTierFailure(tierId, error, { startedAt } = {}) {
    const health = this.tierHealth.get(tierId);
    if (!health) return;

    const errMsg = String(error?.message || error || '');
    if (error?.toolCapabilityFailure === true || error?.toolRequestFailure === true) {
      const tier = this.chain.tiers.find(item => item.id === tierId);
      console.warn(`[PriorityChain] Tier '${tier?.name || tierId}' failed a tool request; avoiding a provider cooldown.`);
      return this.resolveActiveTier();
    }
    if (Number.isFinite(startedAt) && (health.lastQuotaRefreshAt > startedAt
      || health.lastSuccessfulRequestStartedAt > startedAt)) return this.resolveActiveTier();
    const isRateLimit = error?.status === 429
      || /\b429\b|too many requests|quota|rate[\s_-]?limit|resource.?exhausted|token.{0,40}(?:exhaust|deplet|limit)|(?:exhaust|deplet).{0,40}token/i.test(errMsg);
    if (isRateLimit) return this.markTierQuotaExhausted(tierId, 'provider');

    // Brief cooldown for a transient provider or network error.
    const tier = this.chain.tiers.find(t => t.id === tierId);
    const cooldownMs = tier?.provider === 'account-router' ? 30 * 1000 : 2 * 60 * 1000;
    const unconfigured = error?.code === 'provider_unconfigured';
    health.isThrottled = true;
    health.totalRemainingPercent = null;
    health.fiveHourRemainingPercent = null;
    health.fiveHourResetAt = null;
    health.quotaState = unconfigured ? 'provider-unconfigured' : 'provider-unavailable';
    health.throttledReason = unconfigured ? 'provider-unconfigured' : 'provider-error';
    health.cooldownUntil = unconfigured ? null : Date.now() + cooldownMs;
    health.lastCheckedAt = Date.now();
    this._save();

    const fallback = this.chain.enabled;
    console.warn(`[PriorityChain] Tier '${tier?.name || tierId}' unavailable (${health.throttledReason}). ${fallback ? 'Triggering auto-fallback.' : 'Automatic failover is disabled.'}`);
    this.notify('Only Chat · 우선순위 전환', fallback
      ? `[${tier?.name || tierId}] 사용 불가. 다음 우선순위 계정으로 전환합니다.`
      : `[${tier?.name || tierId}] 사용 불가. 자동 전환이 꺼져 있어 계정을 직접 선택해야 합니다.`);

    return this.resolveActiveTier();
  }

  markTierQuotaExhausted(tierId, source = 'provider') {
    const health = this.tierHealth.get(tierId);
    if (!health) return null;
    health.isThrottled = true;
    health.totalRemainingPercent = null;
    health.fiveHourRemainingPercent = null;
    health.fiveHourResetAt = null;
    health.quotaState = source === 'user-report' ? 'limit-reported' : 'limit-detected';
    health.throttledReason = source === 'user-report' ? 'user-reported-quota-exhaustion' : 'provider-rate-limit';
    health.nextResetAt = null;
    // A user-reported exhausted quota has no known reset time. Keep it out of
    // rotation until a fresh quota snapshot or successful provider response clears it.
    health.cooldownUntil = source === 'user-report' ? null : Date.now() + 15 * 60 * 1000;
    health.lastCheckedAt = Date.now();
    this._save();

    const tier = this.chain.tiers.find(t => t.id === tierId);
    const fallback = this.chain.enabled;
    console.warn(`[PriorityChain] Tier '${tier?.name || tierId}' quota unavailable (${health.throttledReason}). ${fallback ? 'Triggering auto-fallback.' : 'Automatic failover is disabled.'}`);
    this.notify('Only Chat · 우선순위 전환', fallback
      ? `[${tier?.name || tierId}] 사용 한도 소진. 다음 우선순위 계정으로 전환합니다.`
      : `[${tier?.name || tierId}] 사용 한도 소진. 자동 전환이 꺼져 있어 계정을 직접 선택해야 합니다.`,
    { sound: true });
    return this.resolveActiveTier();
  }

  /**
   * Update known quota for a tier (e.g. from app-server snapshot)
   */
  updateTierQuota(tierId, remainingPercent, details = {}) {
    const health = this.tierHealth.get(tierId);
    if (health && Number.isFinite(remainingPercent)) {
      health.totalRemainingPercent = Math.max(0, Math.min(100, remainingPercent));
      health.fiveHourRemainingPercent = Number.isFinite(details.fiveHourRemainingPercent)
        ? Math.max(0, Math.min(100, details.fiveHourRemainingPercent)) : null;
      const fiveHourResetAt = typeof details.fiveHourResetAt === 'number'
        ? new Date(details.fiveHourResetAt).toISOString() : details.fiveHourResetAt;
      health.fiveHourResetAt = typeof fiveHourResetAt === 'string' && Number.isFinite(Date.parse(fiveHourResetAt))
        ? new Date(fiveHourResetAt).toISOString() : null;
      health.nextResetAt = typeof details.nextResetAt === 'string' && Number.isFinite(Date.parse(details.nextResetAt))
        ? new Date(details.nextResetAt).toISOString() : null;
      health.lastQuotaRefreshAttemptAt = Date.now();
      health.lastQuotaRefreshAt = Date.now();
      health.quotaRefreshError = null;
      health.lastCheckedAt = Date.now();
      const belowWindows = this._belowQuotaWindows(health);
      if (belowWindows.length > 0) {
        health.isThrottled = true;
        health.quotaState = 'below-threshold';
        health.throttledReason = `Remaining quota at or below threshold for ${belowWindows.join(' and ')} window(s)`;
        health.cooldownUntil = null;
      } else if (health.quotaState === 'below-threshold' || health.quotaState === 'limit-detected' || health.quotaState === 'limit-reported') {
        health.isThrottled = false;
        health.quotaState = 'known';
        health.throttledReason = null;
        health.cooldownUntil = null;
      }
      this._save();
    }
  }

  markQuotaRefreshAttempt(tierId) {
    const health = this.tierHealth.get(tierId);
    if (!health) return;
    health.lastQuotaRefreshAttemptAt = Date.now();
  }

  markQuotaRefreshFailure(tierId, reason = 'read-failed') {
    const health = this.tierHealth.get(tierId);
    if (!health) return;
    health.lastQuotaRefreshAttemptAt = Date.now();
    health.quotaRefreshError = reason;
    this._save();
  }

  reportTierSuccess(tierId, { startedAt } = {}) {
    const health = this.tierHealth.get(tierId);
    if (!health) return;
    // Keep newer quota observations when an earlier request finishes later.
    if (Number.isFinite(startedAt) && startedAt > (health.lastSuccessfulRequestStartedAt ?? -Infinity)) {
      health.lastSuccessfulRequestStartedAt = startedAt;
    }
    if ((startedAt !== undefined && (health.lastCheckedAt ?? 0) >= startedAt)
      || this._isBelowQuotaThreshold(health)) return;
    health.isThrottled = false;
    health.quotaState = Number.isFinite(health.totalRemainingPercent) ? 'known' : 'unknown';
    health.throttledReason = null;
    health.cooldownUntil = null;
    health.lastCheckedAt = Date.now();
    this._save();
  }

  /**
   * Detect installed Ollama models and assess lightweight capability
   */
  static async detectOllamaCapabilities(baseUrl = 'http://127.0.0.1:11434', fetchImpl = globalThis.fetch) {
    if (typeof fetchImpl !== 'function') {
      return { available: false, error: 'fetch API를 사용할 수 없습니다.' };
    }
    try {
      const cleanUrl = String(baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
      const parsedUrl = new URL(cleanUrl);
      const response = await fetchImpl(`${cleanUrl}/api/tags`, {
        headers: { Host: parsedUrl.host, Accept: 'application/json' },
        signal: AbortSignal.timeout(2000)
      });
      if (!response.ok) {
        return { available: false, error: `Ollama 응답 오류 (HTTP ${response.status})` };
      }
      const data = await response.json().catch(() => null);
      const rawModels = Array.isArray(data?.models) ? data.models : [];
      if (!rawModels.length) {
        return {
          available: true,
          baseUrl: cleanUrl,
          installedCount: 0,
          models: [],
          recommendedLightModel: null,
          recommendedStandardModel: null,
          summary: '설치된 Ollama 모델이 없습니다.'
        };
      }

      const models = rawModels.map(m => {
        const name = String(m.name || m.model || '').trim();
        const details = m.details || {};
        const paramSizeStr = String(details.parameter_size || '').trim();
        let paramB = null;
        if (/([0-9.]+)B/i.test(paramSizeStr)) {
          paramB = parseFloat(paramSizeStr);
        } else if (/([0-9.]+)M/i.test(paramSizeStr)) {
          paramB = parseFloat(paramSizeStr) / 1000;
        }
        const capabilities = Array.isArray(m.capabilities) ? m.capabilities : [];
        const isEmbeddingOnly = capabilities.length === 1 && capabilities[0] === 'embedding';
        const hasTools = capabilities.includes('tools');

        let category = 'standard';
        if (isEmbeddingOnly) {
          category = 'embedding';
        } else if (paramB !== null && paramB <= 4.0) {
          category = 'lightweight';
        } else if (paramB !== null && paramB > 14.0) {
          category = 'heavy';
        }

        return {
          name,
          paramSize: paramSizeStr,
          paramB,
          quant: details.quantization_level || '',
          family: details.family || '',
          contextLength: details.context_length || 32768,
          capabilities,
          hasTools,
          category,
          sizeBytes: m.size || 0
        };
      }).filter(m => m.category !== 'embedding');

      const lightCandidates = models
        .filter(m => m.category === 'lightweight')
        .sort((a, b) => {
          const aQwen = a.name.includes('qwen') ? 1 : 0;
          const bQwen = b.name.includes('qwen') ? 1 : 0;
          if (bQwen !== aQwen) return bQwen - aQwen;
          if (b.hasTools !== a.hasTools) return (b.hasTools ? 1 : 0) - (a.hasTools ? 1 : 0);
          return (a.paramB || 99) - (b.paramB || 99);
        });

      const standardCandidates = models
        .filter(m => m.category === 'standard')
        .sort((a, b) => {
          const aQwen = a.name.includes('qwen') ? 1 : 0;
          const bQwen = b.name.includes('qwen') ? 1 : 0;
          if (bQwen !== aQwen) return bQwen - aQwen;
          return (a.paramB || 0) - (b.paramB || 0);
        });

      const recommendedLightModel = lightCandidates[0]?.name || standardCandidates[0]?.name || models[0]?.name || null;
      const recommendedStandardModel = standardCandidates[0]?.name || recommendedLightModel;

      return {
        available: true,
        baseUrl: cleanUrl,
        installedCount: models.length,
        models,
        recommendedLightModel,
        recommendedStandardModel,
        summary: `Ollama 감지 완료 (총 ${models.length}개 모델). 가벼운 작업 추천: ${recommendedLightModel}`
      };
    } catch (err) {
      return { available: false, error: `Ollama 연결 실패 (${err.message})` };
    }
  }

  /**
   * Automatically detect Ollama capability and setup optimal lightweight model in priority chain
   */
  async autoSetupOllama({ baseUrl = 'http://127.0.0.1:11434', enableTier = false, taskScope = 'light_only', fetchImpl = globalThis.fetch } = {}) {
    const detection = await PriorityChainEngine.detectOllamaCapabilities(baseUrl, fetchImpl);
    if (!detection.available || !detection.recommendedLightModel) {
      return { ok: false, error: detection.error || '사용 가능한 Ollama 모델이 없습니다.' };
    }
    const chosenModel = detection.recommendedLightModel;
    let tier = this.chain.tiers.find(t => t.provider === 'ollama');
    if (tier) {
      tier.model = chosenModel;
      tier.name = `Ollama Local (${chosenModel})`;
      tier.taskScope = taskScope;
      tier.enabled = Boolean(enableTier);
      tier.description = `Ollama Local (${chosenModel}) - 가벼운 작업 전용 (자동 감지됨)`;
    } else {
      const nextRank = this.chain.tiers.length + 1;
      tier = {
        tier: nextRank,
        id: `ollama-local-${chosenModel.replace(/[^A-Za-z0-9]/g, '-').slice(0, 32)}`,
        name: `Ollama Local (${chosenModel})`,
        provider: 'ollama',
        model: chosenModel,
        account: '',
        email: '',
        enabled: Boolean(enableTier),
        taskScope,
        description: `Ollama Local (${chosenModel}) - 가벼운 작업 전용 (자동 감지됨)`
      };
      this.chain.tiers.push(tier);
      this._initHealthStates();
    }
    this.chain.updatedAt = Date.now();
    this._save();
    return { ok: true, tier, detection };
  }

  getStatus() {
    return {
      enabled: this.chain.enabled,
      mode: this.chain.mode,
      thresholds: {
        ...this.chain.thresholds,
        ...this._quotaThresholds()
      },
      activeTier: this.resolveActiveTier(),
      tiers: this.chain.tiers.map(tier => ({
        ...tier,
        health: this.tierHealth.get(tier.id)
      })),
      history: this.switchHistory.slice(-10)
    };
  }
}

module.exports = { PriorityChainEngine, DEFAULT_PRESET_TIERS, notifyMac };
