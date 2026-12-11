'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { AgentEngine } = require('../src/core/AgentEngine');
const { ParallelDispatcher } = require('../src/core/ParallelDispatcher');
const { DesktopServer } = require('../src/ui/desktop/server');

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('timed out waiting for dispatcher state');
}

test('expired registry cancellation aborts the executor and holds its slot until it settles', async () => {
  let signal;
  let finish;
  const dispatcher = new ParallelDispatcher({
    autoStart: false,
    getMemoryMetrics: () => ({ allowedWorkers: 1 }),
    executeTask: async (_task, options) => {
      signal = options.signal;
      await new Promise(resolve => { finish = resolve; });
      return { status: 'completed', result: 'late result' };
    }
  });

  try {
    const [task] = dispatcher.enqueueTasks([{
      id: 'expired-worker', registryTaskKey: 'expired-registry-task',
      prompt: 'finish bounded work', allowedTools: ['read_file']
    }], { registryTaskKey: 'expired-registry-task', managerOwnerChatId: 'owner' });
    await waitFor(() => typeof finish === 'function');

    assert.deepEqual(dispatcher.cancelByRegistryTaskKey('expired-registry-task', 'lease expired'), { cancelled: 1 });
    assert.equal(signal.aborted, true);
    assert.equal(dispatcher.activeWorkers.size, 1, 'the slot stays owned while the executor unwinds');

    finish();
    await waitFor(() => dispatcher.activeWorkers.size === 0);
    assert.equal(task.status, 'blocked');
    assert.equal(task.blockReason, 'lease expired');
    assert.equal(dispatcher.completedTasks.length, 0);
  } finally {
    dispatcher.stop();
  }
});

test('BigBrother lease reconciliation cancels a terminal matching dispatcher worker', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-expired-dispatch-'));
  const app = new DesktopServer({ dataDir: path.join(tempDir, 'data'), workspaceDir: path.join(tempDir, 'workspace'),
    port: 0, dispatcherAutoStart: false, watchSkills: false, enableQuotaRefresh: false, enableSchedules: false });
  try {
    const calls = [];
    app.taskRegistryStore = {
      getTask: taskKey => ({ taskKey, revision: 4, status: 'executing' }),
      reconcileExpiredTask: async input => ({ reconciled: true, task: { status: 'blocked', revision: 5 }, changedPaths: [] })
    };
    app.engine.dispatcher.cancelByRegistryTaskKey = (taskKey, reason) => {
      calls.push({ taskKey, reason });
      return { cancelled: 1 };
    };

    const [result] = await app.bbsSupervisor.reconcileExpiredTasks(['expired-registry-task']);
    assert.equal(result.status, 'blocked');
    assert.equal(result.cancelledWorkerCount, 1);
    assert.equal(calls[0].taskKey, 'expired-registry-task');
    assert.match(calls[0].reason, /소유권이 만료/u);
  } finally {
    app.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(tempDir), false);
  }
});

test('account-router requests receive the dispatcher abort signal', async () => {
  const signal = new AbortController().signal;
  let routedContext;
  const engine = Object.create(AgentEngine.prototype);
  engine.isolated = false;
  engine.tools = { approvalPolicy: 'never' };
  engine.accountRouterReadiness = { verified: true };
  engine._getAccountRouterAdapter = async () => ({
    call: async (_tier, _history, _hooks, context) => { routedContext = context; return { content: 'OK' }; }
  });

  await engine._callProviderWithFallback({ provider: 'account-router', model: 'auto' }, [], {}, {
    reasoningEffort: 'low', signal
  });
  assert.equal(routedContext.signal, signal);
});

test('manager lease renewal rejection aborts its active dispatcher worker', async () => {
  let renew;
  const cancelled = [];
  const engine = Object.create(AgentEngine.prototype);
  engine.managerLeaseTimers = new Map();
  engine.scheduleManagerLeaseRenewal = callback => { renew = callback; return { unref() {} }; };
  engine.cancelManagerLeaseRenewal = () => {};
  engine.tools = { taskRegistryStore: { claimTask: async () => ({ accepted: false, reason: 'path_content_changed' }) } };
  engine.dispatcher = {
    cancelByRegistryTaskKey: (taskKey, reason) => { cancelled.push({ taskKey, reason }); return { cancelled: 1 }; },
    emit() {}
  };

  engine._startManagerLeaseRenewal('lease-lost', 'owner');
  await renew();

  assert.equal(cancelled.length, 1);
  assert.equal(cancelled[0].taskKey, 'lease-lost');
  assert.match(cancelled[0].reason, /갱신이 거절/u);
  assert.equal(engine.managerLeaseTimers.has('lease-lost'), false);
});

test('failed lease check aborts the worker only when ownership is no longer valid', async () => {
  let renew;
  const cancelled = [];
  const engine = Object.create(AgentEngine.prototype);
  engine.managerLeaseTimers = new Map();
  engine.scheduleManagerLeaseRenewal = callback => { renew = callback; return { unref() {} }; };
  engine.cancelManagerLeaseRenewal = () => {};
  engine.tools = { taskRegistryStore: {
    claimTask: async () => { throw new Error('temporary store error'); },
    getTask: () => ({ ownerChatId: 'owner', status: 'executing', leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() })
  } };
  engine.dispatcher = { cancelByRegistryTaskKey: taskKey => { cancelled.push(taskKey); return { cancelled: 1 }; }, emit() {} };
  engine._startManagerLeaseRenewal('lease-transient', 'owner');
  await renew();
  assert.deepEqual(cancelled, []);

  engine.managerLeaseTimers.clear();
  engine.tools.taskRegistryStore.getTask = () => ({ ownerChatId: 'other-owner', status: 'executing', leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() });
  engine._startManagerLeaseRenewal('lease-owner-changed', 'owner');
  await renew();
  assert.deepEqual(cancelled, ['lease-owner-changed']);
});

test('exhausted read-only manager recovery cancels any matching dispatcher worker', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-expired-readonly-'));
  const app = new DesktopServer({ dataDir: path.join(tempDir, 'data'), workspaceDir: path.join(tempDir, 'workspace'),
    port: 0, dispatcherAutoStart: false, watchSkills: false, enableQuotaRefresh: false, enableSchedules: false });
  try {
    const taskKey = 'expired-readonly';
    app.taskRegistryStore = {
      hostId: 'host',
      getTask: () => ({ taskKey, sourceHostId: 'host', status: 'executing', leaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
        checkpoint: { evidenceRefs: ['bbs-auto-recovery:1'] } }),
      reconcileExpiredTask: async () => ({ reconciled: true, task: { status: 'blocked' } })
    };
    const cancelled = [];
    app.engine.dispatcher.cancelByRegistryTaskKey = (key, reason) => { cancelled.push({ key, reason }); return { cancelled: 1 }; };

    await app._reconcileFailedReadOnlyManagerPlanRecovery(taskKey, 'automatic_recovery_exhausted');

    assert.equal(cancelled.length, 1);
    assert.equal(cancelled[0].key, taskKey);
  } finally {
    app.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(tempDir), false);
  }
});
