'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { BigBrotherSupervisor } = require('../src/core/BigBrotherSupervisor');
const { isBelowQuotaThreshold } = require('../src/ui/desktop/server');

test('Only Chat excludes the exact Auto Mod threshold from BigBrother eligibility', () => {
  assert.equal(isBelowQuotaThreshold({ totalRemainingPercent: 9.99 }, 10), true);
  assert.equal(isBelowQuotaThreshold({ totalRemainingPercent: 10 }, 10), true);
  assert.equal(isBelowQuotaThreshold({ totalRemainingPercent: 10.01 }, 10), false);
  assert.equal(isBelowQuotaThreshold({ totalRemainingPercent: null }, 10), false);
});

test('BigBrother keeps a separate persisted route and accepts only advisory evidence', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-advice-'));
  try {
    const tiers = [{ id: 'chat1', provider: 'codex', enabled: true, ready: true }, { id: 'chat2', provider: 'codex', enabled: true, ready: true }];
    const calls = [];
    const options = { dataDir, getTiers: () => tiers, now: () => 100_000,
      jevPreflight: async () => ({ route: 'chatgpt', risk: 'low', provider: 'ollama:qwen2.5:3b' }),
      complete: async (tier, prompt, signal) => {
        calls.push(tier.id);
        assert.equal(signal.aborted, false);
        assert.match(prompt, /localJev/);
        assert.match(prompt, /"ownership":"expired","waitingDependencies":1/);
        assert.doesNotMatch(prompt, /private-checkpoint/);
        if (tier.id === 'chat1') throw Error('fixture failed');
        return { content: JSON.stringify({ health: 'attention', recommendation: 'inspect-evidence', requiresUser: false,
          priorityTaskIds: ['known', 'invented'], inspectAfterSeconds: 30, unexpected: 'do not persist' }) };
      } };
    const supervisor = new BigBrotherSupervisor(options);
    const evidence = { tasks: [{ id: 'known', status: 'blocked', revision: 2, ownership: 'expired',
      waitingDependencies: 1, checkpoint: 'private-checkpoint' }] };
    const result = await supervisor.review('worker-failed', evidence);
    assert.deepEqual(calls, ['chat1', 'chat2']);
    assert.deepEqual(result.advice.priorityTaskIds, ['known']);
    assert.equal(result.routeId, 'chat2');
    assert.equal(await supervisor.review('worker-failed', evidence), null);
    tiers.reverse();
    const reloaded = new BigBrotherSupervisor(options);
    assert.deepEqual(reloaded.status().routeIds, ['chat1', 'chat2']);
    assert.deepEqual(reloaded.status().last, result, 'the filtered advice survives restart');
    assert.doesNotMatch(fs.readFileSync(reloaded.file, 'utf8'), /private-checkpoint|unexpected|invented/);
    calls.length = 0;
    await reloaded.review('manual', evidence);
    assert.deepEqual(calls, ['chat2'], 'BBS cooldown survives restart independently of chat order');
    assert.throws(() => reloaded.configure(['nonexistent']));
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('BigBrother falls back in configured order and persists only safe failure diagnostics', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-fallback-'));
  try {
    const tiers = ['first', 'second'].map(id => ({ id, provider: 'codex', model: `${id}-model`, enabled: true, ready: true }));
    const calls = [];
    const supervisor = new BigBrotherSupervisor({ dataDir, getTiers: () => tiers, complete: async tier => {
      calls.push(tier.id);
      if (tier.id === 'first') throw Object.assign(new Error('SECRET token response'), { code: 'ECONNRESET', status: 503 });
      return { content: '{"health":"healthy","recommendation":"none","requiresUser":false,"priorityTaskIds":[],"inspectAfterSeconds":30}' };
    } });
    const result = await supervisor.review('manual');
    assert.deepEqual(calls, ['first', 'second']);
    assert.equal(result.routeId, 'second');
    assert.deepEqual(result.failures, [{ category: 'provider-failure', provider: 'codex', model: 'first-model', code: 'ECONNRESET', status: 503, timeout: false, protocol: false }]);
    assert.doesNotMatch(fs.readFileSync(supervisor.file, 'utf8'), /SECRET|token response/);
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('BigBrother persists bounded safe diagnostics when every provider fails', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-failures-'));
  try {
    const tiers = ['one', 'two'].map(id => ({ id, provider: 'codex', model: id, enabled: true, ready: true }));
    const supervisor = new BigBrotherSupervisor({ dataDir, getTiers: () => tiers,
      complete: async tier => { throw Object.assign(new Error('credential SECRET body'), { code: 'EFAIL_SECRET' }); } });
    const result = await supervisor.review('manual');
    assert.equal(result.state, 'advice-unavailable');
    assert.equal(result.failures.length, 2);
    assert.equal(result.nextAction, 'Check provider availability and retry after the route cooldown.');
    assert.doesNotMatch(fs.readFileSync(supervisor.file, 'utf8'), /SECRET|credential|body/);
    assert.deepEqual(new BigBrotherSupervisor({ dataDir, getTiers: () => tiers }).status().last, result);
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('BigBrother retries one provider outage after cooldown using fresh evidence after restart', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-retry-restart-'));
  let now = 100_000;
  const timers = [];
  const scheduleTimeout = (callback, delay) => {
    const timer = { callback, delay, cancelled: false };
    timers.push(timer);
    return timer;
  };
  const cancelTimeout = timer => { timer.cancelled = true; };
  const tiers = ['first', 'second'].map(id => ({ id, provider: 'codex', model: id, enabled: true, ready: true }));
  const calls = [];
  const options = {
    dataDir, now: () => now, getTiers: () => tiers, scheduleTimeout, cancelTimeout,
    getReviewSnapshot: () => ({ active: 0, queued: 1, tasks: [{ id: 'fresh-task', status: 'queued' }] }),
    complete: async (tier, prompt) => {
      calls.push({ id: tier.id, prompt });
      if (calls.length <= 2) throw new Error('provider unavailable');
      return { content: '{"health":"healthy","recommendation":"none","requiresUser":false,"priorityTaskIds":[],"inspectAfterSeconds":30}' };
    }
  };
  let first;
  let restarted;
  try {
    first = new BigBrotherSupervisor(options);
    const result = await first.review('manual', { tasks: [{ id: 'stale-task', status: 'blocked' }] });
    assert.equal(result.state, 'advice-unavailable');
    assert.equal(first.status().automaticRetry.pending, true);
    assert.equal(timers[0].delay, 30_000);
    first.stop();

    restarted = new BigBrotherSupervisor(options);
    assert.equal(timers[1].delay, 30_000, 'the pending retry is restored after process restart');
    now += 30_000;
    await timers[1].callback();

    assert.equal(calls.length, 3);
    assert.match(calls[2].prompt, /fresh-task/);
    assert.doesNotMatch(calls[2].prompt, /stale-task/);
    assert.equal(restarted.status().last.state, 'advised');
    assert.equal(restarted.status().automaticRetry, null, 'success clears the persisted retry state');
  } finally {
    first?.stop();
    restarted?.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('BigBrother does not loop automatically when its one cooldown retry also fails', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-retry-bounded-'));
  let now = 200_000;
  const timers = [];
  const scheduleTimeout = (callback, delay) => {
    const timer = { callback, delay, cancelled: false };
    timers.push(timer);
    return timer;
  };
  const supervisor = new BigBrotherSupervisor({
    dataDir, now: () => now, scheduleTimeout, cancelTimeout: timer => { timer.cancelled = true; },
    getTiers: () => [{ id: 'codex', provider: 'codex', model: 'primary', enabled: true, ready: true }],
    getReviewSnapshot: () => ({ active: 0, queued: 0, tasks: [] }),
    complete: async () => { throw new Error('provider still unavailable'); }
  });
  try {
    await supervisor.review('manual');
    assert.equal(supervisor.status().automaticRetry.pending, true);
    now += 30_000;
    await timers[0].callback();
    assert.equal(supervisor.status().last.state, 'advice-unavailable');
    assert.deepEqual(supervisor.status().automaticRetry, { pending: false, used: true });
    assert.equal(timers.length, 1, 'a failed automatic retry does not create a retry loop');
  } finally {
    supervisor.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('BigBrother reconciles selected expired task leases after low-risk evidence inspection', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-reconcile-'));
  try {
    const reconciled = [];
    const supervisor = new BigBrotherSupervisor({
      dataDir,
      getTiers: () => [{ id: 'codex', provider: 'codex', enabled: true, ready: true }],
      jevPreflight: async () => ({ route: 'local_scout', risk: 'low' }),
      complete: async () => ({ content: JSON.stringify({ health: 'attention', recommendation: 'inspect-evidence',
        requiresUser: false, priorityTaskIds: ['expired-selected', 'held-selected'], inspectAfterSeconds: 30 }) }),
      reconcileExpiredTasks: async taskIds => {
        reconciled.push(...taskIds);
        return taskIds.map(taskId => ({ taskId, reconciled: true, status: 'blocked', revision: 4, changedPathCount: 0 }));
      }
    });
    const result = await supervisor.review('worker-failed', { tasks: [
      { id: 'expired-selected', status: 'executing', ownership: 'expired' },
      { id: 'held-selected', status: 'executing', ownership: 'held' },
      { id: 'expired-unselected', status: 'executing', ownership: 'expired' }
    ] });
    assert.deepEqual(reconciled, ['expired-selected']);
    assert.deepEqual(result.autoActions, [{ taskId: 'expired-selected', reconciled: true, status: 'blocked', revision: 4, changedPathCount: 0 }]);
    assert.deepEqual(new BigBrotherSupervisor({ dataDir, getTiers: () => [], complete: async () => ({}) }).status().last.autoActions, result.autoActions);
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('BigBrother does not auto-reconcile when Jev risk is not low or advice requires the user', async () => {
  for (const { risk, requiresUser } of [{ risk: 'medium', requiresUser: false }, { risk: 'low', requiresUser: true }]) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-reconcile-gate-'));
    try {
      let calls = 0;
      const supervisor = new BigBrotherSupervisor({ dataDir,
        getTiers: () => [{ id: 'codex', provider: 'codex', enabled: true, ready: true }],
        jevPreflight: async () => ({ route: 'local_scout', risk }),
        complete: async () => ({ content: JSON.stringify({ health: 'attention', recommendation: 'reconcile-owner',
          requiresUser, priorityTaskIds: ['expired'], inspectAfterSeconds: 30 }) }),
        reconcileExpiredTasks: async () => { calls++; return []; }
      });
      await supervisor.review('worker-failed', { tasks: [{ id: 'expired', status: 'executing', ownership: 'expired' }] });
      assert.equal(calls, 0);
    } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
  }
});

test('BigBrother preserves configured eligible-provider order', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-price-'));
  try {
    const tiers = [{ id: 'first', provider: 'codex', enabled: true, ready: true },
      { id: 'second', provider: 'codex', enabled: true, ready: true, supervisorCostPer1kTokensUsd: 0 }];
    const supervisor = new BigBrotherSupervisor({ dataDir, getTiers: () => tiers, complete: async () => ({
      content: '{"health":"healthy","recommendation":"none","requiresUser":false,"priorityTaskIds":[],"inspectAfterSeconds":900}'
    }) });
    assert.equal((await supervisor.review('manual')).routeId, 'first');
    tiers[0].supervisorCostPer1kTokensUsd = 1;
    const calls = [];
    supervisor.complete = async tier => { calls.push(tier.id); return { content: '{"health":"healthy","recommendation":"none","requiresUser":false,"priorityTaskIds":[],"inspectAfterSeconds":900}' }; };
    assert.equal((await supervisor.review('manual', { queued: 1 })).routeId, 'first');
    assert.deepEqual(calls, ['first']);
    assert.deepEqual(supervisor.status().routeIds, ['first', 'second']);
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('BigBrother preserves Jev classification during quota blocks and provider failures', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-local-'));
  try {
    const tier = { id: 'codex', provider: 'codex', enabled: true, ready: true, quotaBlocked: true };
    const jev = { route: 'local_scout', risk: 'medium', provider: 'ollama:qwen2.5:3b' };
    let attempts = 0;
    const options = { dataDir, getTiers: () => [tier], jevPreflight: async () => jev,
      complete: async () => { attempts++; throw Error('fixture unavailable'); } };
    const supervisor = new BigBrotherSupervisor(options);
    const blocked = await supervisor.review('worker-blocked');
    assert.equal(attempts, 0);
    assert.equal(blocked.state, 'no-eligible-account');
    assert.deepEqual(blocked.jev, jev);
    assert.deepEqual(new BigBrotherSupervisor(options).status().last, blocked);

    tier.quotaBlocked = false;
    const failed = await supervisor.review('manual');
    assert.equal(attempts, 1);
    assert.equal(failed.state, 'advice-unavailable');
    assert.deepEqual(failed.jev, jev);
    assert.equal(failed.advice, undefined);
    assert.deepEqual(new BigBrotherSupervisor(options).status().last, failed);
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('BigBrother reviews distinct automatic evidence after the active request, suppressing duplicates', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-overlap-'));
  let release;
  const firstCall = new Promise(resolve => { release = resolve; });
  const prompts = [];
  const supervisor = new BigBrotherSupervisor({
    dataDir, getTiers: () => [{ id: 'codex', provider: 'codex', enabled: true, ready: true }],
    complete: async (_tier, prompt) => {
      prompts.push(prompt);
      if (prompts.length === 1) await firstCall;
      return { content: '{"health":"attention","recommendation":"inspect-evidence","requiresUser":false,"priorityTaskIds":[],"inspectAfterSeconds":900}' };
    }
  });
  const failed = { tasks: [{ id: 'worker-a', status: 'failed' }] };
  const blocked = { tasks: [{ id: 'worker-b', status: 'blocked' }] };
  try {
    const active = supervisor.review('worker-failed', failed);
    await supervisor.review('worker-blocked', blocked);
    await supervisor.review('worker-blocked', blocked);
    await supervisor.review('worker-failed', failed);
    assert.equal(prompts.length, 1);
    release();
    await active;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(prompts.length, 2);
    assert.match(prompts[1], /"event":"worker-blocked".*"id":"worker-b"/);
    assert.equal(supervisor.status().last.event, 'worker-blocked');
    assert.equal(await supervisor.review('worker-failed', failed), null);
    assert.equal(prompts.length, 2);
  } finally {
    release();
    supervisor.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('BigBrother defers work at its rate limit and discards the backlog when stopped', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-review-limit-'));
  let now = 100_000;
  let calls = 0;
  const supervisor = new BigBrotherSupervisor({
    dataDir, now: () => now, getTiers: () => [{ id: 'codex', provider: 'codex', enabled: true, ready: true }],
    complete: async () => {
      calls++;
      return { content: '{"health":"attention","recommendation":"inspect-evidence","requiresUser":false,"priorityTaskIds":[],"inspectAfterSeconds":900}' };
    }
  });
  try {
    for (let n = 1; n <= 6; n++) await supervisor.review('worker-blocked', { tasks: [{ id: `worker-${n}`, status: 'blocked' }] });
    await supervisor.review('worker-failed', { tasks: [{ id: 'worker-7', status: 'failed' }] });
    assert.equal(calls, 6);
    assert.ok(supervisor.pendingTimer);
    now += 60_000;
    supervisor.drainPending();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 7);
    assert.equal(supervisor.status().last.event, 'worker-failed');
    for (let n = 1; n <= 6; n++) await supervisor.review('worker-blocked', { tasks: [{ id: `worker-${n}`, status: 'blocked' }] });
    assert.equal(calls, 12);
    supervisor.stop();
    now += 60_000;
    supervisor.drainPending();
    assert.equal(supervisor.pendingTimer, null);
    assert.equal(calls, 12);
  } finally {
    supervisor.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
