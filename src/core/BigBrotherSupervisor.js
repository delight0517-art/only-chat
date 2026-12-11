'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const ID = /^[a-z0-9._:-]{1,128}$/i;
const PROVIDERS = new Set(['antigravity-cli', 'codex', 'account-router']);
const HEALTH = new Set(['healthy', 'attention', 'blocked', 'unknown']);
const ACTIONS = new Set(['none', 'inspect-evidence', 'resolve-dependency', 'reconcile-owner', 'resume-checkpoint', 'request-user']);
const EVENTS = new Set(['worker-failed', 'worker-blocked', 'worker-waiting', 'queue-pressure', 'healthy-idle', 'manual']);
const REVIEW_WINDOW_MS = 60_000;
const MAX_REVIEWS_PER_WINDOW = 6;
const MAX_PENDING_REVIEWS = 20;
const SAFE_ERROR_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'ABORT_ERR']);
const TASK_STATES = new Set(['planned', 'claimed', 'executing', 'verifying', 'integrating', 'reviewing',
  'running', 'queued', 'waiting', 'blocked', 'failed', 'completed']);

function summarizeTask(task) {
  return {
    id: task.id,
    status: TASK_STATES.has(task.status) ? task.status : 'unknown',
    revision: Number.isSafeInteger(task.revision) ? task.revision : null,
    ownership: ['held', 'expired', 'unclaimed'].includes(task.ownership) ? task.ownership : null,
    waitingDependencies: Number.isSafeInteger(task.waitingDependencies) ? task.waitingDependencies : null
  };
}

function parseAdvice(content, taskIds) {
  const advice = JSON.parse(String(content || '').trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
  if (!HEALTH.has(advice?.health) || !ACTIONS.has(advice.recommendation) || !Array.isArray(advice.priorityTaskIds)
    || typeof advice.requiresUser !== 'boolean' || !Number.isInteger(advice.inspectAfterSeconds)) throw new Error('invalid-advice');
  return {
    health: advice.health, recommendation: advice.recommendation, requiresUser: advice.requiresUser,
    priorityTaskIds: [...new Set(advice.priorityTaskIds.filter(id => taskIds.has(id)))].slice(0, 10),
    inspectAfterSeconds: Math.max(15, Math.min(7200, advice.inspectAfterSeconds))
  };
}

class BigBrotherSupervisor {
  constructor({ dataDir, getTiers, complete, jevPreflight, reconcileExpiredTasks, getReviewSnapshot,
    now = Date.now, scheduleTimeout = setTimeout, cancelTimeout = clearTimeout }) {
    this.file = path.join(dataDir, 'bigbrother-advisory-routing.json');
    this.getTiers = getTiers;
    this.complete = complete;
    this.jevPreflight = jevPreflight;
    this.reconcileExpiredTasks = typeof reconcileExpiredTasks === 'function' ? reconcileExpiredTasks : null;
    this.getReviewSnapshot = typeof getReviewSnapshot === 'function' ? getReviewSnapshot : null;
    this.now = now;
    this.scheduleTimeout = scheduleTimeout;
    this.cancelTimeout = cancelTimeout;
    this.last = null;
    this.nextReviewAt = 0;
    this.healthyInterval = 900_000;
    this.recentReviews = new Map();
    this.pendingReviews = new Map();
    this.pendingTimer = null;
    this.retryTimer = null;
    this.stopped = false;
    this.controller = null;
    try {
      this.state = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (this.state?.schemaVersion !== 1 || !Array.isArray(this.state.routeIds)
        || this.state.routeIds.length > 8 || this.state.routeIds.some(id => !ID.test(id))
        || !Number.isInteger(this.state.maxAttempts) || this.state.maxAttempts < 1 || this.state.maxAttempts > 4
        || !this.state.routes || typeof this.state.routes !== 'object' || Array.isArray(this.state.routes)) throw new Error('invalid-state');
      this.last = this.state.last || null;
      if (this.state.retry && (this.state.retry.pending !== true || !Number.isFinite(this.state.retry.dueAt)
        || !this.state.retry.snapshot || typeof this.state.retry.snapshot !== 'object')) this.state.retry = null;
    } catch (error) {
      this.state = error.code === 'ENOENT' ? { schemaVersion: 1, routeIds: [], maxAttempts: 3, routes: {} } : null;
    }
    if (this.state?.retry?.pending) this.scheduleAutomaticRetry(this.state.retry.dueAt);
  }

  save(next) {
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, this.file);
      this.state = next;
    } finally { fs.rmSync(temp, { force: true }); }
  }

  supportedTiers() {
    return this.getTiers().filter(t => t.enabled === true && ID.test(t.id) && PROVIDERS.has(t.provider));
  }

  configure(routeIds, maxAttempts = this.state?.maxAttempts) {
    const ids = new Set(this.supportedTiers().map(t => t.id));
    if (!this.state || this.controller || !Array.isArray(routeIds) || !routeIds.length || routeIds.length > 8
      || routeIds.some(id => !ids.has(id)) || new Set(routeIds).size !== routeIds.length
      || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 4) throw new Error('invalid-or-busy-advisory-route');
    this.save({ ...this.state, routeIds, maxAttempts });
    return this.status();
  }

  status() {
    return { enabled: Boolean(this.state), configured: Boolean(this.state?.routeIds.length), busy: Boolean(this.controller),
      routeIds: this.state?.routeIds || [], maxAttempts: this.state?.maxAttempts || null, last: this.last,
      nextReviewAt: this.state?.retry?.pending ? this.state.retry.dueAt : this.nextReviewAt || null,
      automaticRetry: this.state?.retry ? { pending: this.state.retry.pending === true, used: this.state.retry.used === true } : null };
  }

  cancelAutomaticRetry() {
    if (this.retryTimer) this.cancelTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  scheduleAutomaticRetry(dueAt) {
    if (this.stopped || !this.state || !this.getReviewSnapshot || this.retryTimer
      || typeof dueAt !== 'number' || !Number.isFinite(dueAt)) return;
    this.retryTimer = this.scheduleTimeout(async () => {
      this.retryTimer = null;
      const retry = this.state?.retry;
      if (this.stopped || !retry?.pending || retry.used) return;
      this.save({ ...this.state, retry: { ...retry, pending: false, used: true } });
      this.nextReviewAt = 0;
      let snapshot = retry.snapshot;
      try {
        const fresh = this.getReviewSnapshot ? await this.getReviewSnapshot() : null;
        if (fresh && typeof fresh === 'object') snapshot = fresh;
      } catch (_) {}
      if (this.stopped) return;
      await this.review('healthy-idle', { ...snapshot, automaticRetry: true });
    }, Math.max(0, dueAt - this.now()));
    this.retryTimer?.unref?.();
  }

  stop() {
    this.stopped = true;
    this.pendingReviews.clear();
    clearTimeout(this.pendingTimer);
    this.pendingTimer = null;
    this.cancelAutomaticRetry();
    this.controller?.abort();
  }

  expireRecentReviews(now) {
    for (const [fingerprint, at] of this.recentReviews) {
      if (now - at >= REVIEW_WINDOW_MS) this.recentReviews.delete(fingerprint);
    }
  }

  drainPending() {
    if (this.stopped || this.controller || !this.pendingReviews.size) return;
    const now = this.now();
    this.expireRecentReviews(now);
    if (this.recentReviews.size >= MAX_REVIEWS_PER_WINDOW) {
      if (!this.pendingTimer) {
        const oldest = this.recentReviews.values().next().value;
        this.pendingTimer = setTimeout(() => {
          this.pendingTimer = null;
          this.drainPending();
        }, Math.max(1, oldest + REVIEW_WINDOW_MS - now));
        this.pendingTimer.unref?.();
      }
      return;
    }
    const [fingerprint, request] = this.pendingReviews.entries().next().value;
    this.pendingReviews.delete(fingerprint);
    void this.runReview(request, fingerprint, now).catch(() => {});
  }

  async review(event, { active = 0, queued = 0, tasks = [], automaticRetry = false } = {}) {
    if (this.stopped || !this.state || !EVENTS.has(event)) return null;
    const now = this.now();
    const evidenceTasks = [...new Map(tasks.filter(task => typeof task?.id === 'string' && ID.test(task.id))
      .map(task => [task.id, summarizeTask(task)])).values()].slice(0, 20);
    const fingerprint = JSON.stringify({ event, active, queued, tasks: evidenceTasks });
    if ((event === 'healthy-idle' && now < this.nextReviewAt) || this.pendingReviews.has(fingerprint)) return null;
    this.expireRecentReviews(now);
    if (this.recentReviews.has(fingerprint)) return null;
    const request = { event, active, queued, evidenceTasks, automaticRetry };
    if (this.controller || this.pendingReviews.size || this.recentReviews.size >= MAX_REVIEWS_PER_WINDOW) {
      if (event === 'healthy-idle' || event === 'manual') return null;
      if (this.pendingReviews.size >= MAX_PENDING_REVIEWS) {
        const pressure = [...this.pendingReviews].find(([, item]) => item.event === 'queue-pressure');
        if (!pressure && event === 'queue-pressure') return null;
        this.pendingReviews.delete(pressure?.[0] ?? this.pendingReviews.keys().next().value);
      }
      this.pendingReviews.set(fingerprint, request);
      this.drainPending();
      return null;
    }
    return this.runReview(request, fingerprint, now);
  }

  async runReview({ event, active, queued, evidenceTasks, automaticRetry = false }, fingerprint, now) {
    this.recentReviews.set(fingerprint, now);
    if (!automaticRetry && event !== 'healthy-idle' && this.state?.retry?.pending) {
      this.cancelAutomaticRetry();
      this.save({ ...this.state, retry: null });
    }
    const healthy = event === 'healthy-idle';
    const controller = this.controller = new AbortController();
    try {
      const tiers = this.supportedTiers();
      if (!this.state.routeIds.length) {
        const seed = tiers.filter(t => t.provider !== 'account-router').slice(0, 8).map(t => t.id);
        if (seed.length) this.save({ ...this.state, routeIds: seed });
      }
      const byId = new Map(tiers.map(tier => [tier.id, tier]));
      const configured = this.state.routeIds.map(id => byId.get(id));
      const candidates = configured.filter(tier => tier?.ready === true
        && tier.quotaBlocked !== true && !(this.state.routes[tier.id]?.cooldownUntil > now));
      const jev = this.jevPreflight
        ? await this.jevPreflight(`Classify the risk of reviewing a task queue. ${fingerprint}`, { timeout: 25_000, signal: controller.signal }).catch(() => null)
        : null;
      if (controller.signal.aborted) return null;
      const evidence = JSON.stringify({ event, active, queued, tasks: evidenceTasks, ...(jev ? { localJev: jev } : {}) });
      const prompt = 'You are the BigBrother advisory supervisor. Evaluate only the bounded evidence. Do not call tools or change work. Return JSON with health (healthy|attention|blocked|unknown), recommendation (none|inspect-evidence|resolve-dependency|reconcile-owner|resume-checkpoint|request-user), priorityTaskIds (existing IDs only), requiresUser (boolean), and inspectAfterSeconds (integer). Evidence: ' + evidence;
      const attempted = [];
      for (const tier of candidates.slice(0, this.state.maxAttempts)) {
        if (controller.signal.aborted) return null;
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]);
        let advice;
        try {
          const result = await this.complete(tier, prompt, signal);
          if (signal.aborted) throw new Error('aborted');
          advice = parseAdvice(result?.content, new Set(evidenceTasks.map(task => task.id)));
        } catch (error) {
          if (controller.signal.aborted) return null;
          const safeCode = typeof error?.code === 'string' && SAFE_ERROR_CODES.has(error.code) ? error.code : null;
          const status = Number.isInteger(error?.status) && error.status >= 100 && error.status <= 599 ? error.status : null;
          attempted.push({ category: error?.name === 'SyntaxError' ? 'invalid-response' : 'provider-failure',
            provider: tier.provider, model: typeof tier.model === 'string' ? tier.model.slice(0, 80) : null,
            ...(safeCode ? { code: safeCode } : {}), ...(status ? { status } : {}),
            timeout: signal.reason?.name === 'TimeoutError' || error?.name === 'TimeoutError',
            protocol: error?.name === 'SyntaxError' });
          const previous = this.state.routes[tier.id]?.failures;
          const failures = Math.min(8, (Number.isInteger(previous) && previous >= 0 ? previous : 0) + 1);
          this.save({ ...this.state, routes: { ...this.state.routes, [tier.id]: { failures, cooldownUntil: now + Math.min(1_800_000, 30_000 * (2 ** (failures - 1))) } } });
          continue;
        }
        const last = { event, state: 'advised', at: now, routeId: tier.id, jev: jev || null, advice,
          ...(attempted.length ? { failures: attempted } : {}) };
        if (['reconcile-owner', 'inspect-evidence'].includes(advice.recommendation) && advice.requiresUser === false
            && jev?.risk === 'low' && this.reconcileExpiredTasks) {
          const selectedExpiredTasks = evidenceTasks.filter(task => advice.priorityTaskIds.includes(task.id)
            && task.ownership === 'expired'
            && ['claimed', 'executing', 'verifying', 'integrating', 'reviewing'].includes(task.status));
          if (selectedExpiredTasks.length) {
            try {
              const actions = await this.reconcileExpiredTasks(selectedExpiredTasks.map(task => task.id));
              if (Array.isArray(actions)) {
                last.autoActions = actions.slice(0, 10).map(action => ({
                  taskId: typeof action?.taskId === 'string' ? action.taskId : '',
                  reconciled: action?.reconciled === true,
                  ...(typeof action?.status === 'string' ? { status: action.status } : {}),
                  ...(typeof action?.reason === 'string' ? { reason: action.reason.slice(0, 120) } : {}),
                  ...(Number.isSafeInteger(action?.revision) ? { revision: action.revision } : {}),
                  ...(Number.isSafeInteger(action?.changedPathCount) ? { changedPathCount: action.changedPathCount } : {})
                }));
              }
            } catch (_) {
              last.autoActions = selectedExpiredTasks.slice(0, 10).map(task => ({
                taskId: task.id, reconciled: false, reason: 'safe_reconciliation_failed'
              }));
            }
          }
        }
        this.cancelAutomaticRetry();
        this.save({ ...this.state, last, retry: null, routes: { ...this.state.routes, [tier.id]: { failures: 0, cooldownUntil: 0 } } });
        this.nextReviewAt = now + Math.max(this.healthyInterval, advice.inspectAfterSeconds * 1000);
        this.healthyInterval = healthy && advice.health === 'healthy' ? Math.min(7_200_000, this.healthyInterval * 2) : 900_000;
        return this.last = last;
      }
      const last = { event, state: candidates.length ? 'advice-unavailable' : 'no-eligible-account', at: now, jev,
        ...(attempted.length ? { failures: attempted, nextAction: 'Check provider availability and retry after the route cooldown.' } : {}) };
      if (attempted.length && !automaticRetry) {
        const cooldowns = this.state.routeIds.map(id => this.state.routes[id]?.cooldownUntil)
          .filter(value => Number.isFinite(value) && value > now);
        const dueAt = cooldowns.length ? Math.min(...cooldowns) : now + 30_000;
        const snapshot = { active, queued, tasks: evidenceTasks };
        this.save({ ...this.state, last, retry: { pending: true, used: false, dueAt, snapshot } });
        this.nextReviewAt = dueAt;
        this.scheduleAutomaticRetry(dueAt);
      } else {
        this.save({ ...this.state, last, retry: this.state.retry?.used ? this.state.retry : null });
        this.nextReviewAt = now + 900_000;
      }
      return this.last = last;
    } finally {
      this.controller = null;
      this.drainPending();
    }
  }

}

module.exports = { BigBrotherSupervisor, parseAdvice };
