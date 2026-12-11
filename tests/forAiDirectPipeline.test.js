'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  ForAiDirectRunner,
  parseChecklistItems,
  renderChecklistOutcome,
  resolveExecutionRoute,
} = require('../src/connectors/ForAiDirectRunner');
const { ForAiFeedbackInbox } = require('../src/connectors/ForAiFeedbackInbox');

function createFakeSpawn(handler) {
  return (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => handler(cmd, args, opts, child));
    return child;
  };
}

function waitForEvent(emitter, eventName, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.off(eventName, onEvent);
      reject(new Error(`Timed out waiting for ${eventName}`));
    }, timeoutMs);
    function onEvent(payload) {
      clearTimeout(timer);
      resolve(payload);
    }
    emitter.once(eventName, onEvent);
  });
}

test('Checklist slice loop continues past item failure, records reason, and finishes item 3', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forai-checklist-'));
  try {
    const message = [
      '# Todo Doc',
      '- [ ] Item one fix login',
      '- [ ] Item two broken step',
      '- [ ] Item three add test',
    ].join('\n');

    const parsed = parseChecklistItems(message);
    assert.equal(parsed.length, 3);
    assert.equal(parsed[1].text, 'Item two broken step');

    let calls = 0;
    const runner = new ForAiDirectRunner({
      dataDir: root,
      agyPath: '/fake/agy',
      execFileSync: () => 'aaaa111\n',
      spawn: createFakeSpawn((cmd, args, opts, child) => {
        calls += 1;
        const prompt = args[args.length - 1];
        if (prompt.includes('Item two broken step')) {
          child.stdout.emit('data', 'FOR_AI_RESULT: FAIL\nFOR_AI_COMMIT: none\nFOR_AI_SUMMARY: 빌드 에러 발생\n');
          child.emit('close', 1);
          return;
        }
        const sha = prompt.includes('Item one') ? '1111111' : '3333333';
        child.stdout.emit('data', `FOR_AI_RESULT: PASS\nFOR_AI_COMMIT: ${sha}\nFOR_AI_SUMMARY: 완료\n`);
        child.emit('close', 0);
      }),
    });

    const completedPromise = waitForEvent(runner, 'direct_completed');
    runner.enqueue({
      receiptKey: 'r_checklist',
      taskId: 't_checklist',
      project: 'for_ai',
      projectRoot: '/repo/for_ai',
      message,
    });

    const event = await completedPromise;
    assert.equal(calls, 3, 'all 3 items must execute sequentially even when item 2 fails');
    assert.equal(event.passedCount, 2);
    assert.equal(event.failedCount, 1);
    assert.equal(event.failedItems.length, 1);
    assert.equal(event.failedItems[0].index, 2);
    assert.match(event.failedItems[0].reason, /빌드 에러 발생/);
    assert.match(event.updatedChecklist, /- \[x\] Item one fix login <!-- DONE: 1111111 -->/);
    assert.match(event.updatedChecklist, /- \[ \] Item two broken step <!-- FAILED: 빌드 에러 발생 -->/);
    assert.match(event.updatedChecklist, /- \[x\] Item three add test <!-- DONE: 3333333 -->/);

    const manualOutcome = renderChecklistOutcome(message, event.itemResults);
    assert.equal(manualOutcome.passedCount, 2);
    assert.equal(manualOutcome.failedCount, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveExecutionRoute prefers gpt-6-luna when >10% and falls back to hydrogen-medium on <=10% or timeout', async () => {
  const healthy = await resolveExecutionRoute({
    routerEndpoint: 'http://127.0.0.1:18880',
    fetchFn: async () => ({
      ok: true,
      json: async () => ({
        accounts: [{ id: 'acc-luna', model: 'gpt-6-luna', enabled: true, quota: { fiveHourRemainingPercent: 45 } }],
      }),
    }),
  });
  assert.equal(healthy.primary, 'codex');
  assert.equal(healthy.model, 'gpt-6-luna');
  assert.equal(healthy.fallback, 'agy');
  assert.equal(healthy.fallbackModel, 'gemini-4-hydrogen-medium');

  const lowQuota = await resolveExecutionRoute({
    routerEndpoint: 'http://127.0.0.1:18880',
    fetchFn: async () => ({
      ok: true,
      json: async () => ({
        accounts: [{ id: 'acc-luna', model: 'gpt-6-luna', enabled: true, quota: { fiveHourRemainingPercent: 8 } }],
      }),
    }),
  });
  assert.equal(lowQuota.primary, 'agy');
  assert.equal(lowQuota.model, 'gemini-4-hydrogen-medium');

  const unreachable = await resolveExecutionRoute({
    routerEndpoint: 'http://127.0.0.1:18880',
    fetchFn: async () => { throw new Error('ETIMEDOUT'); },
  });
  assert.equal(unreachable.primary, 'agy');
  assert.equal(unreachable.model, 'gemini-4-hydrogen-medium');
});

test('ForAiDirectRunner runs emergency first, parallelizes different projects, and serializes same project', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forai-prio-parallel-'));
  try {
    const startedOrder = [];
    const activeByProject = new Map();
    let maxSameProjectOverlap = 0;
    let maxGlobalOverlap = 0;
    let globalActive = 0;
    const releases = [];

    const runner = new ForAiDirectRunner({
      dataDir: root,
      maxConcurrency: 2,
      agyPath: '/fake/agy',
      execFileSync: () => '1111111\n',
      spawn: createFakeSpawn((cmd, args, opts, child) => {
        startedOrder.push(`${opts.cwd}:${args[args.length - 1].includes('EMERGENCY') ? 'emergency' : 'normal'}`);
        globalActive += 1;
        maxGlobalOverlap = Math.max(maxGlobalOverlap, globalActive);
        const cur = (activeByProject.get(opts.cwd) || 0) + 1;
        activeByProject.set(opts.cwd, cur);
        maxSameProjectOverlap = Math.max(maxSameProjectOverlap, cur);
        releases.push(() => {
          globalActive -= 1;
          activeByProject.set(opts.cwd, activeByProject.get(opts.cwd) - 1);
          child.stdout.emit('data', 'FOR_AI_RESULT: PASS\nFOR_AI_COMMIT: abc1234\nFOR_AI_SUMMARY: ok\n');
          child.emit('close', 0);
        });
      }),
    });

    // Hold concurrency 0 by queuing inside a synchronous tick? Wait: enqueue schedules immediately on first 2!
    // Enqueue 4 items: p1 normal (starts immediately slot 1), p1 normal2 (queued same project), p2 normal (starts immediately slot 2), p2 emergency (queued, should jump ahead once p2 releases? Better: queue on p1 while p1 is busy!)
    const done = [];
    runner.on('direct_completed', e => done.push(e.receiptKey));

    runner.enqueue({ receiptKey: 'p1_active', taskId: 't1', project: 'for_ai', projectRoot: '/repo/p1', priority: 'normal', message: 'P1 active' });
    runner.enqueue({ receiptKey: 'p2_active', taskId: 't2', project: 'detox', projectRoot: '/repo/p2', priority: 'normal', message: 'P2 active' });
    runner.enqueue({ receiptKey: 'p1_normal', taskId: 't3', project: 'for_ai', projectRoot: '/repo/p1', priority: 'normal', message: 'P1 normal' });
    runner.enqueue({ receiptKey: 'p3_emergency', taskId: 't4', project: 'pomodoro', projectRoot: '/repo/p3', priority: 'emergency', message: 'EMERGENCY P3' });

    await new Promise(r => setTimeout(r, 20));
    assert.equal(maxGlobalOverlap, 2, 'two different projects run concurrently');
    assert.equal(maxSameProjectOverlap, 1, 'same project must stay serialized');

    while (done.length < 4) {
      while (releases.length > 0) releases.shift()();
      await new Promise(r => setTimeout(r, 15));
    }

    const p1NormalIdx = startedOrder.indexOf('/repo/p1:normal');
    const lastTwo = startedOrder.slice(2);
    assert.equal(lastTwo[0], '/repo/p3:emergency', 'emergency item must be scheduled ahead of normal queued item');
    assert.ok(p1NormalIdx >= 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ForAiFeedbackInbox.drainUnfinishedDirect drains emergency before normal and skips failed unless includeFailed=true', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forai-inbox-prio-'));
  try {
    const repo = path.join(root, 'repo');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

    const enqueuedKeys = [];
    const fakeDispatcher = Object.assign(new EventEmitter(), {
      enqueueTasks() { return []; },
    });
    const fakeDirectRunner = Object.assign(new EventEmitter(), {
      maxConcurrency: 2,
      enqueue(job) { enqueuedKeys.push(job.receiptKey); },
      getStatus() { return { enabled: true, maxConcurrency: 2, runningCount: 0, queuedCount: 0 }; },
    });

    const inbox = new ForAiFeedbackInbox({
      dataDir,
      dispatcher: fakeDispatcher,
      projects: { for_ai: repo },
      directRunner: fakeDirectRunner,
    });

    const h = v => crypto.createHash('sha256').update(v).digest('hex');
    const kNormal = h('id-normal');
    const kEmergency = h('id-emergency');
    const kFailed = h('id-failed');

    inbox.entries[kNormal] = {
      feedbackId: '11111111-1111-4111-8111-111111111111',
      digest: h('norm'),
      taskId: 'forai_norm',
      project: 'for_ai',
      priority: 'normal',
      status: 'queued',
      inboxQueued: true,
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:02:00.000Z',
    };
    inbox._saveInboxPayload(kNormal, 'Normal task');

    inbox.entries[kEmergency] = {
      feedbackId: '22222222-2222-4222-8222-222222222222',
      digest: h('emerg'),
      taskId: 'forai_emerg',
      project: 'for_ai',
      priority: 'emergency',
      status: 'interrupted',
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:01:00.000Z',
    };
    inbox._saveInboxPayload(kEmergency, '긴급 emergency task');

    inbox.entries[kFailed] = {
      feedbackId: '33333333-3333-4333-8333-333333333333',
      digest: h('fail'),
      taskId: 'forai_fail',
      project: 'for_ai',
      priority: 'high',
      status: 'failed',
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:03:00.000Z',
    };
    inbox._saveInboxPayload(kFailed, 'Previously failed task');
    inbox._save();

    const resDefault = inbox.drainUnfinishedDirect({ limit: 10 });
    assert.equal(resDefault.dispatchedCount, 2, 'failed entry must be skipped by default');
    assert.deepEqual(enqueuedKeys, [kEmergency, kNormal], 'emergency must drain before normal');

    const resIncludeFailed = inbox.drainUnfinishedDirect({ limit: 10, includeFailed: true });
    assert.equal(resIncludeFailed.dispatchedCount, 1);
    assert.equal(resIncludeFailed.dispatched[0].receiptId, kFailed);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Checklist slice loop emits direct_needs_user when items report NEEDS_USER safety boundary', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forai-checklist-needs-user-'));
  try {
    const repo = path.join(root, 'repo');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

    const runner = new ForAiDirectRunner({
      dataDir,
      maxConcurrency: 1,
      spawn: createFakeSpawn((_cmd, _args, _opts, child) => {
        child.stdout.emit('data', 'FOR_AI_RESULT: NEEDS_USER\nFOR_AI_COMMIT: none\nFOR_AI_SUMMARY: 안전한 적용 경로 없음: 서명 인증서 필요\n');
        child.emit('close', 0);
      }),
      execFileSync: () => 'deadbeef\n'
    });

    const events = [];
    runner.on('direct_needs_user', ev => events.push({ type: 'needs_user', ev }));
    runner.on('direct_failed', ev => events.push({ type: 'failed', ev }));
    runner.on('direct_completed', ev => events.push({ type: 'completed', ev }));

    const done = waitForEvent(runner, 'direct_needs_user');
    runner.enqueue({
      receiptKey: 'r_needs_user',
      taskId: 't_needs_user',
      project: 'only_chat',
      projectName: 'Only Chat',
      projectRoot: repo,
      message: [
        '- [ ] 첫 번째 안전 경계 확인',
        '- [ ] 두 번째 안전 경계 확인'
      ].join('\n'),
    });

    await done;

    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'needs_user');
    assert.equal(events[0].ev.needsUserCount, 2);
    assert.equal(events[0].ev.passedCount, 0);
    assert.match(events[0].ev.updatedChecklist, /<!-- NEEDS_USER: 안전한 적용 경로 없음: 서명 인증서 필요 -->/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ForAiFeedbackInbox persists direct_needs_user checklist metadata and safety boundary reason', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forai-inbox-needs-user-'));
  try {
    const dataDir = path.join(root, 'data');
    const connector = path.join(root, 'connector');
    const repo = path.join(root, 'repo');
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(connector, { recursive: true, mode: 0o700 });
    fs.mkdirSync(repo, { recursive: true });
    const token = 'e'.repeat(64);
    fs.writeFileSync(path.join(connector, 'plugin.json'), JSON.stringify({
      paired: true,
      enabled: true,
      token,
      scopes: ['only_chat']
    }), { mode: 0o600 });
    fs.writeFileSync(path.join(connector, 'connection.json'), JSON.stringify({
      paired: true,
      enabled: true,
      token,
      scopes: ['only_chat'],
      cloudIdentity: { username: 'owner', cloudUserId: 'verified' }
    }), { mode: 0o600 });

    const runner = new ForAiDirectRunner({
      dataDir,
      maxConcurrency: 1,
      spawn: createFakeSpawn((_cmd, _args, _opts, child) => {
        child.stdout.emit('data', 'FOR_AI_RESULT: NEEDS_USER\nFOR_AI_COMMIT: none\nFOR_AI_SUMMARY: 안전한 적용 경로 없음: 사용자 확인 필요\n');
        child.emit('close', 0);
      }),
      execFileSync: (_cmd, args) => (Array.isArray(args) && args.includes('--porcelain')
        ? ' M src/connectors/ForAiDirectRunner.js\n?? docs/notes.md\n'
        : 'deadbeef\n')
    });

    const inbox = new ForAiFeedbackInbox({
      dataDir,
      dispatcher: Object.assign(new (require('node:events').EventEmitter)(), { dispatchTask() { return null; } }),
      projects: { only_chat: repo },
      connectionDir: connector,
      directRunner: runner,
      gptNotifier: { sendAutoStartNotice: async () => ({ sent: false }) }
    });

    const done = waitForEvent(runner, 'direct_needs_user');
    const submitted = inbox.submit(
      { headers: { authorization: `Bearer ${token}` } },
      {
        feedbackId: '11111111-2222-4333-8444-555555555556',
        project: 'only_chat',
        message: '- [ ] 첫 번째 항목\n- [ ] 두 번째 항목'
      }
    );
    await done;

    const entry = inbox.entries[submitted.receiptId];
    assert.equal(entry.status, 'needs_clarification');
    assert.equal(entry.needsUserCount, 2);
    assert.equal(entry.passedCount, 0);
    assert.equal(entry.needsUserItems.length, 2);
    assert.match(entry.directSummary, /체크리스트 0\/2 완료/);
    assert.match(entry.updatedChecklist, /<!-- NEEDS_USER: 안전한 적용 경로 없음: 사용자 확인 필요 -->/);
    assert.deepEqual(entry.preparedChanges, [' M src/connectors/ForAiDirectRunner.js', '?? docs/notes.md']);
    assert.match(entry.blockerReason, /안전한 적용 경로 없음: 사용자 확인 필요/);

    const statusPayload = inbox.status(
      { headers: { authorization: `Bearer ${token}` } },
      '11111111-2222-4333-8444-555555555556'
    );
    assert.equal(statusPayload.status, 'needs_clarification');
    assert.deepEqual(statusPayload.preparedChanges, [' M src/connectors/ForAiDirectRunner.js', '?? docs/notes.md']);
    assert.match(statusPayload.blockerReason, /안전한 적용 경로 없음: 사용자 확인 필요/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveExecutionRoute reads Router health quota fields and skips throttled Luna in favor of Hydrogen', async () => {
  const realShapeThrottled = await resolveExecutionRoute({
    routerEndpoint: 'http://127.0.0.1:18880',
    fetchFn: async () => ({
      ok: true,
      json: async () => ({
        activeAccount: { id: 'antigravity-google', provider: 'antigravity-cli', model: 'gemini-4-hydrogen-medium' },
        accounts: [
          {
            id: 'yena',
            provider: 'chatgpt-plan',
            model: 'gpt-6-luna',
            enabled: true,
            health: { totalRemainingPercent: 0, isThrottled: true, quotaState: 'below-threshold' },
          },
          {
            id: 'rk',
            provider: 'chatgpt-plan',
            model: 'gpt-6-luna',
            enabled: true,
            health: { requestState: 'authentication_required' },
          },
          {
            id: 'antigravity-google',
            provider: 'antigravity-cli',
            model: 'gemini-4-hydrogen-medium',
            enabled: true,
            health: { totalRemainingPercent: 40 },
          },
        ],
      }),
    }),
  });
  assert.equal(realShapeThrottled.primary, 'agy');
  assert.equal(realShapeThrottled.model, 'gemini-4-hydrogen-medium');

  const healthyViaHealthField = await resolveExecutionRoute({
    routerEndpoint: 'http://127.0.0.1:18880',
    fetchFn: async () => ({
      ok: true,
      json: async () => ({
        activeAccount: { id: 'yena', provider: 'chatgpt-plan', model: 'gpt-6-luna' },
        accounts: [
          {
            id: 'yena',
            provider: 'chatgpt-plan',
            model: 'gpt-6-luna',
            enabled: true,
            health: { fiveHourRemainingPercent: 25, isThrottled: false },
          },
        ],
      }),
    }),
  });
  assert.equal(healthyViaHealthField.primary, 'codex');
  assert.equal(healthyViaHealthField.model, 'gpt-6-luna');
});

test('ForAiFeedbackInbox infers explicit target project from feedback body when tagged with wrong repo', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forai-target-infer-'));
  try {
    const repoWrong = path.join(root, 'threef');
    const repoRight = path.join(root, 'only_chat');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(repoWrong, { recursive: true });
    fs.mkdirSync(repoRight, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

    const jobs = [];
    const fakeDispatcher = Object.assign(new EventEmitter(), { enqueueTasks() { return []; } });
    const fakeRunner = Object.assign(new EventEmitter(), {
      maxConcurrency: 2,
      enqueue(job) { jobs.push(job); },
      getStatus() { return { enabled: true, maxConcurrency: 2, runningCount: 0, queuedCount: 0 }; },
    });

    const inbox = new ForAiFeedbackInbox({
      dataDir,
      dispatcher: fakeDispatcher,
      projects: { threef_browser: repoWrong, only_chat: repoRight },
      directRunner: fakeRunner,
      gptNotifier: { sendAutoStartNotice: async () => ({ sent: false }) },
    });

    const key = crypto.createHash('sha256').update('target-infer').digest('hex');
    inbox.entries[key] = {
      feedbackId: '44444444-4444-4444-8444-444444444444',
      digest: crypto.createHash('sha256').update('msg').digest('hex'),
      taskId: 'forai_infer',
      project: 'threef_browser',
      status: 'queued',
      inboxQueued: true,
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:00:00.000Z',
    };
    const body = '# 작업\n- **대상 앱**: `only_chat`\n- [ ] Fix limit';
    inbox._saveInboxPayload(key, body);
    inbox._save();

    const drained = inbox.drainUnfinishedDirect({ limit: 5 });
    assert.equal(drained.dispatchedCount, 1);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].project, 'only_chat');
    assert.equal(jobs[0].projectRoot, fs.realpathSync(repoRight));
    assert.equal(inbox.entries[key].resolvedProject, 'only_chat');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ForAiFeedbackInbox preserves blockerReason and preparedChanges when direct_completed has partial needsUserCount', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forai-partial-blocker-'));
  try {
    const repo = path.join(root, 'repo');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

    const fakeDispatcher = Object.assign(new EventEmitter(), { enqueueTasks() { return []; } });
    const fakeRunner = Object.assign(new EventEmitter(), {
      maxConcurrency: 2,
      enqueue() {},
      getStatus() { return { enabled: true, maxConcurrency: 2, runningCount: 0, queuedCount: 0 }; },
    });

    const inbox = new ForAiFeedbackInbox({
      dataDir,
      dispatcher: fakeDispatcher,
      projects: { only_chat: repo },
      directRunner: fakeRunner,
    });

    const key = crypto.createHash('sha256').update('partial-blocker').digest('hex');
    inbox.entries[key] = {
      feedbackId: '55555555-5555-4555-8555-555555555555',
      digest: crypto.createHash('sha256').update('msg').digest('hex'),
      taskId: 'forai_partial_blocker',
      project: 'only_chat',
      status: 'running',
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:00:00.000Z',
    };

    fakeRunner.emit('direct_completed', {
      receiptKey: key,
      commitSha: 'abc1234',
      summary: '체크리스트 1/2 완료 · 확인필요 1건',
      passedCount: 1,
      failedCount: 0,
      needsUserCount: 1,
      blockerReason: '#2: 안전한 격리 실행 경로가 없어 적용을 중단했습니다.',
      preparedChanges: [' M src/connectors/ForAiDirectRunner.js'],
    });

    assert.equal(inbox.entries[key].status, 'completed');
    assert.equal(inbox.entries[key].blockerReason, '#2: 안전한 격리 실행 경로가 없어 적용을 중단했습니다.');
    assert.deepEqual(inbox.entries[key].preparedChanges, [' M src/connectors/ForAiDirectRunner.js']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
