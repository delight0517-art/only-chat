'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DesktopServer, managerReviewSourceReadEvidence, managerMissingQuoteCorrection, managerReviewWorkspaceCommandEvidence,
  managerReviewFileMutationEvidence, managerReviewPathStateEvidence, managerReviewRecoveredEvidenceReady, managerPlanSafeForAutomaticRecovery,
  managerPlanRecoveryAlreadyAttempted, managerReviewDirectIntegrationEligible,
  managerReviewDirectIntegrationRetryEligible, managerReviewDirectIntegrationSnapshotChangedPaths } = require('../src/ui/desktop/server.js');
const { TaskRegistryStore } = require('../src/core/TaskRegistryStore.js');

test('blocked For AI implementation registry state reconciles inbox completion truthfully', () => {
  const taskKey = 'forai-impl-receipt123';
  const entry = { status: 'completed', implementationCompleted: true, implementationTask: { taskKey }, analysisOnly: false };
  const acceptedEntry = { status: 'completed', implementationCompleted: true,
    implementationTask: { taskKey: 'forai-impl-accepted' }, analysisOnly: false };
  const alreadyBlocked = { status: 'blocked', implementationCompleted: false,
    implementationTask: { taskKey: 'forai-impl-already-blocked' }, updatedAt: '2026-01-01T00:00:00.000Z' };
  let saves = 0;
  let registryReads = 0;
  const server = Object.create(DesktopServer.prototype);
  server.taskRegistryStore = {
    _loadState: () => { registryReads += 1; return { tasks: [
      { taskKey, status: 'blocked' },
      { taskKey: acceptedEntry.implementationTask.taskKey, status: 'completed' },
      { taskKey: alreadyBlocked.implementationTask.taskKey, status: 'blocked' }
    ] }; },
    getTask: () => assert.fail('startup reconciliation must use its single registry snapshot')
  };
  server.forAiInbox = { entries: { receipt: entry, accepted: acceptedEntry, alreadyBlocked }, _save: () => { saves += 1; } };

  assert.equal(server._reconcileForAiImplementationStatuses(), 1);
  assert.equal(registryReads, 1);
  assert.equal(entry.status, 'blocked');
  assert.equal(entry.implementationCompleted, false);
  assert.equal(entry.implementationEvidence.state, 'blocked');
  assert.equal(entry.implementationEvidence.verified, false);
  assert.equal(entry.implementationReviewPending, false);
  assert.equal(saves, 1);
  assert.equal(acceptedEntry.status, 'completed');
  assert.equal(acceptedEntry.implementationCompleted, true);
  assert.equal(alreadyBlocked.updatedAt, '2026-01-01T00:00:00.000Z');
});

test('startup recovery scan schedules only fully settled executor plans and records scan status', () => {
  const settled = { taskKey: 'settled-review', status: 'verifying', execution: { kind: 'executor-plan', tasks: [{}] },
    executionProgress: [{ status: 'completed' }] };
  const unsettled = { taskKey: 'unsettled-review', status: 'reviewing', execution: { kind: 'executor-plan', tasks: [{}] },
    executionProgress: [{ status: 'running' }] };
  const scheduled = [];
  const server = Object.create(DesktopServer.prototype);
  server.isolated = false;
  server.managerReviewStatus = { lastScanAt: null, scannedCount: 0, scheduledCount: 0, lastError: null };
  server.taskRegistryStore = { listTasks: ({ status }) => status === 'verifying' ? [settled] : [unsettled] };
  server._scheduleManagerTaskReview = taskKey => { scheduled.push(taskKey); return Promise.resolve(); };

  server._resumePendingManagerTaskReviews();
  assert.deepEqual(scheduled, ['settled-review']);
  assert.equal(server.managerReviewStatus.scannedCount, 2);
  assert.equal(server.managerReviewStatus.scheduledCount, 1);
  assert.ok(server.managerReviewStatus.lastScanAt);
});

test('startup recovery schedules only same-host leased plans with strict read-only tools', async () => {
  const hostId = 'd7927f62-9b44-4658-9985-c7851d1def02';
  const safe = { taskKey: 'safe-recover', status: 'executing', sourceHostId: hostId,
    creatorChatId: 'manager-chat', ownerChatId: 'manager-chat', leaseExpiresAt: new Date(Date.now() - 1).toISOString(),
    execution: { kind: 'executor-plan', tasks: [{ allowedTools: ['read_file', 'search_files'] }] },
    executionProgress: [{ status: 'running' }], checkpoint: { evidenceRefs: [] } };
  assert.equal(managerPlanSafeForAutomaticRecovery(safe, hostId), true);
  assert.equal(managerPlanSafeForAutomaticRecovery({ ...safe, sourceHostId: 'remote-host' }, hostId), false);
  assert.equal(managerPlanSafeForAutomaticRecovery({ ...safe, leaseExpiresAt: null }, hostId), false);
  assert.equal(managerPlanSafeForAutomaticRecovery({ ...safe, executionProgress: [{ status: 'completed' }] }, hostId), false);
  assert.equal(managerPlanSafeForAutomaticRecovery({ ...safe, execution: { ...safe.execution,
    tasks: [{ allowedTools: ['read_file', 'exec_command'] }] } }, hostId), false);
  assert.equal(managerPlanSafeForAutomaticRecovery({ ...safe, checkpoint: { evidenceRefs: ['bbs-auto-recovery:1'] } }, hostId), false);
  assert.equal(managerPlanRecoveryAlreadyAttempted({ ...safe, checkpoint: { evidenceRefs: ['bbs-auto-recovery:1'] } }, hostId), true);

  let recovered;
  const server = Object.create(DesktopServer.prototype);
  server.isolated = false;
  server.restartRequested = false;
  server.taskRegistryStore = { hostId, getTask: () => safe };
  server.engine = { resumeManagerPlan: async input => { recovered = input; return { accepted: true, queuedCount: 1 }; } };
  server.managerPlanRecoveryStatus = { recoveredCount: 0, lastError: null };
  const result = await server._runReadOnlyManagerPlanRecovery(safe.taskKey);
  assert.equal(result.accepted, true);
  assert.equal(recovered.taskKey, safe.taskKey);
  assert.equal(recovered.ownerChatId, safe.creatorChatId);
  assert.equal(recovered.automaticRecovery, true);
  assert.equal(server.managerPlanRecoveryStatus.recoveredCount, 1);

  let reconciled;
  const exhausted = { ...safe, checkpoint: { evidenceRefs: ['bbs-auto-recovery:1'] } };
  server.taskRegistryStore.getTask = () => exhausted;
  server.taskRegistryStore.reconcileExpiredTask = async input => { reconciled = input; return { reconciled: true }; };
  await server._reconcileFailedReadOnlyManagerPlanRecovery(safe.taskKey, 'path_content_changed');
  assert.equal(reconciled.taskKey, safe.taskKey);
  assert.equal(reconciled.actorChatId, 'bigbrother-supervisor');
  assert.match(reconciled.blocker, /path_content_changed/u);
});

test('BigBrother proves committed path state separately from worker mutation attribution', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-path-state-'));
  const repositoryPath = fs.realpathSync(root);
  const relativePath = 'src/feature.js';
  const absolutePath = path.join(repositoryPath, relativePath);
  try {
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, 'module.exports = "base";\n');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repositoryPath, stdio: 'ignore' });
    execFileSync('git', ['add', relativePath], { cwd: repositoryPath, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Base'],
      { cwd: repositoryPath, stdio: 'ignore' });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repositoryPath, encoding: 'utf8' }).trim();
    fs.writeFileSync(absolutePath, 'module.exports = "committed";\n');
    execFileSync('git', ['add', relativePath], { cwd: repositoryPath, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Implement feature'],
      { cwd: repositoryPath, stdio: 'ignore' });
    const task = { repositoryPath, baseSha, paths: [relativePath] };
    const [committed] = managerReviewPathStateEvidence(task);
    assert.equal(committed.path, relativePath);
    assert.equal(committed.changedSinceBase, true);
    assert.equal(committed.committedSinceBase, true);
    assert.equal(committed.workingTreeChanged, false);
    assert.match(committed.lastCommitSha, /^[a-f0-9]{40}$/u);
    assert.equal(JSON.stringify(committed).includes('module.exports'), false);

    fs.writeFileSync(absolutePath, 'module.exports = "uncommitted";\n');
    const [uncommitted] = managerReviewPathStateEvidence(task);
    assert.equal(uncommitted.committedSinceBase, true);
    assert.equal(uncommitted.workingTreeChanged, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false, 'temporary path-state repository must be removed');
  }
});

async function withReviewFixture(response, { evidence = true, integration = false, result = 'README read successfully' } = {}, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-review-'));
  let server = null;
  try {
    const repo = path.join(root, 'repo');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, 'README.md'), 'A stable read-only fixture.\n');
    const store = new TaskRegistryStore({ dataDir });
    const execution = { kind: 'executor-plan', summary: 'Read the README', tasks: [
      { title: 'Read README', prompt: 'Read the README.', files: ['README.md'], allowedTools: ['read_file'] }
    ] };
    await store.createTask({ taskKey: 'bbs-review-test', title: 'Review test', creatorChatId: 'manager-chat',
      repositoryPath: repo, baseSha: 'a'.repeat(40), paths: ['README.md'], execution,
      idempotencyKey: 'create-review-test', nextAction: 'Execute the read-only task.' });
    await store.claimTask({ taskKey: 'bbs-review-test', ownerChatId: 'manager-chat', idempotencyKey: 'claim-review-test' });
    await store.recordExecutorProgress({ taskKey: 'bbs-review-test', ownerChatId: 'manager-chat', executorId: 'bbs-review-test-1',
      status: 'running', idempotencyKey: 'review-test-running', sessionId: 'executor-session' });
    await store.recordExecutorProgress({ taskKey: 'bbs-review-test', ownerChatId: 'manager-chat', executorId: 'bbs-review-test-1',
      status: 'completed', idempotencyKey: 'review-test-completed', sessionId: 'executor-session', result,
      ...(evidence ? { executionEvidence: { toolNames: ['read_file'], attemptedCount: 1, successfulCount: 1,
        failedCount: 0, allowedToolViolationCount: 0, approvalBlockedCount: 0, disallowedToolNames: [] } } : {}) });

    server = Object.create(DesktopServer.prototype);
    server.isolated = false;
    server.taskRegistryStore = store;
    server.managerReviewJobs = new Map();
    server.managerReviewTimers = new Map();
    server.managerReviewRetryTimers = new Map();
    server.managerReviewRetryDelayMs = 1;
    const queuedCorrectionTasks = [];
    let responseIndex = 0;
    server.engine = {
      managerProgressQueues: new Map(),
      _startManagerLeaseRenewal() {}, _stopManagerLeaseRenewal() {},
      dispatcher: { enqueueTasks: tasks => { queuedCorrectionTasks.push(...tasks); return tasks; } },
      sessions: { resumeSession: () => ({ source: 'internal', cwd: repo }) },
      _getDispatcherAllowedProviderIds: async () => ['test-provider']
    };
    server._acquireTurnRequestSlot = async () => () => {};
    server._acquireSessionTurnSlot = async () => () => {};
    server._loadAdminManager = async () => ({ ADMIN_MANAGER_MODULE_VERSION: 'test',
      buildAdminManagerSystemMessage: () => ({ content: 'Review safely.' }) });
    server._adminManagerSnapshot = () => ({});
    server._createTurnEngine = () => ({ executeTurn: async () => {
      const content = Array.isArray(response) ? response[Math.min(responseIndex++, response.length - 1)] : response;
      if (content instanceof Error) throw content;
      return { content };
    }, dispatcher: { stop() {} } });
    await run({ server, store, queuedCorrectionTasks });
  } finally {
    for (const timer of server?.managerReviewRetryTimers?.values?.() || []) clearTimeout(timer);
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false, 'temporary review fixture must be removed');
  }
}

test('fresh direct-integration evidence requires the exact clean planned integration paths', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-direct-review-'));
  let repo = path.join(root, 'repo');
  try {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    repo = fs.realpathSync(repo);
    fs.writeFileSync(path.join(repo, 'src/feature.js'), 'module.exports = "base";\n');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['add', 'src/feature.js'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Base'], { cwd: repo, stdio: 'ignore' });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(repo, 'src/feature.js'), 'module.exports = "integrated";\n');
    execFileSync('git', ['add', 'src/feature.js'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Integrate'], { cwd: repo, stdio: 'ignore' });
    const task = { repositoryPath: repo, baseSha, paths: ['src/feature.js'], checkpoint: { blocker: 'completion requires an integration:commit:<sha> reference' } };
    const { managerReviewDirectIntegrationEvidence } = require('../src/ui/desktop/server.js');
    const evidence = managerReviewDirectIntegrationEvidence(task);
    assert.equal(evidence.kind, 'direct-integration');
    assert.deepEqual(evidence.committedPaths, ['src/feature.js']);
    assert.equal(evidence.checkVerified, true);
    assert.equal(managerReviewDirectIntegrationEvidence({ ...task, checkpoint: { blocker: 'another blocker' } }), null);
    fs.writeFileSync(path.join(repo, 'src/feature.js'), 'dirty\n');
    assert.equal(managerReviewDirectIntegrationEvidence(task), null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('direct-integration re-review needs settled evidence and two blocked review attempts, not auto-recovery', () => {
  const task = { status: 'blocked', creatorChatId: 'owner', checkpoint: {
    blocker: 'completion requires an integration:commit:<sha> reference',
    evidenceRefs: ['manager-review-attempt:1', 'manager-review-attempt:2']
  }, execution: { kind: 'executor-plan', tasks: [{ allowedTools: ['read_file'] }] },
  executionProgress: [{ status: 'completed', sessionId: 'worker-session', executionEvidence: {
    toolNames: ['read_file'], attemptedCount: 1, successfulCount: 1, failedCount: 0,
    allowedToolViolationCount: 0, approvalBlockedCount: 0, disallowedToolNames: []
  } }] };
  assert.equal(managerReviewDirectIntegrationEligible(task, 'owner'), true);
  assert.equal(managerReviewDirectIntegrationEligible(task, 'other-owner'), false);
  assert.equal(managerReviewDirectIntegrationEligible({ ...task, checkpoint: { ...task.checkpoint,
    evidenceRefs: ['manager-review-attempt:1'] } }, 'owner'), false);
  assert.equal(managerReviewDirectIntegrationEligible({ ...task, checkpoint: { ...task.checkpoint,
    evidenceRefs: [...task.checkpoint.evidenceRefs, 'fresh-direct-integration-review:abc'] } }, 'owner'), false);
  const retryTask = { ...task, checkpoint: { ...task.checkpoint,
    blocker: '자동 검토가 두 번 중단되어 추가 provider 호출 없이 멈췄습니다. 기존 실행 기록은 보존했습니다.',
    evidenceRefs: [...task.checkpoint.evidenceRefs, `fresh-direct-integration-review:${'a'.repeat(64)}`] } };
  assert.equal(managerReviewDirectIntegrationRetryEligible(retryTask, 'owner'), true);
  assert.equal(managerReviewDirectIntegrationRetryEligible({ ...retryTask, checkpoint: { ...retryTask.checkpoint,
    evidenceRefs: [...retryTask.checkpoint.evidenceRefs, 'manager-review-attempt:3'] } }, 'owner'), false);
  assert.equal(managerReviewDirectIntegrationRetryEligible(retryTask, 'other-owner'), false);
});

test('direct-integration re-review reports task paths changed since the original ownership snapshot', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-stale-review-'));
  const repo = fs.realpathSync(root);
  const relativePath = 'tests/feature.test.js';
  const absolutePath = path.join(repo, relativePath);
  try {
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, "test('base', () => {});\n");
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['add', relativePath], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Base'],
      { cwd: repo, stdio: 'ignore' });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    const base = fs.readFileSync(absolutePath);
    fs.writeFileSync(absolutePath, "test('later owner edit', () => {});\n");
    execFileSync('git', ['add', relativePath], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Later edit'],
      { cwd: repo, stdio: 'ignore' });
    const task = { repositoryPath: repo, baseSha, paths: [relativePath], status: 'blocked', creatorChatId: 'owner',
      checkpoint: { blocker: 'completion requires an integration:commit:<sha> reference',
        evidenceRefs: ['manager-review-attempt:1', 'manager-review-attempt:2'] },
      execution: { kind: 'executor-plan', tasks: [{ allowedTools: ['read_file'] }] },
      executionProgress: [{ status: 'completed', sessionId: 'worker-session', executionEvidence: {
        toolNames: ['read_file'], attemptedCount: 1, successfulCount: 1, failedCount: 0,
        allowedToolViolationCount: 0, approvalBlockedCount: 0, disallowedToolNames: []
      } }],
      ownership: { scopes: [{ path: relativePath,
        expected: { exists: true, kind: 'file', sha256: crypto.createHash('sha256').update(base).digest('hex') } }] } };
    assert.deepEqual(managerReviewDirectIntegrationSnapshotChangedPaths(task, 'owner'), [relativePath]);
    assert.deepEqual(managerReviewDirectIntegrationSnapshotChangedPaths(task, 'other-owner'), []);
    task.ownership.scopes[0].expected.sha256 = crypto.createHash('sha256').update(fs.readFileSync(absolutePath)).digest('hex');
    assert.deepEqual(managerReviewDirectIntegrationSnapshotChangedPaths(task, 'owner'), []);
    task.checkpoint.blocker = '자동 검토가 두 번 중단되어 추가 provider 호출 없이 멈췄습니다.';
    task.ownership.scopes[0].expected.sha256 = crypto.createHash('sha256').update(base).digest('hex');
    assert.deepEqual(managerReviewDirectIntegrationSnapshotChangedPaths(task, 'owner'), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false, 'temporary stale-review repository must be removed');
  }
});

test('ordinary auto review passes verified integration evidence and stores integration refs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-integration-review-'));
  const repo = path.join(root, 'repo');
  let server = null;
  try {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/feature.js'), 'module.exports = "base";\\n');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['add', 'src/feature.js'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Base'], { cwd: repo, stdio: 'ignore' });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(repo, 'src/feature.js'), 'module.exports = "implemented";\\n');
    execFileSync('git', ['add', 'src/feature.js'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Implement'], { cwd: repo, stdio: 'ignore' });

    const dataDir = path.join(root, 'data');
    const store = new TaskRegistryStore({ dataDir });
    const execution = { kind: 'executor-plan', summary: 'Implement feature', tasks: [
      { title: 'Implement feature', prompt: 'Implement feature.', files: ['src/feature.js'], allowedTools: ['read_file'] }
    ] };
    await store.createTask({ taskKey: 'bbs-review-test', title: 'Review test', creatorChatId: 'manager-chat',
      repositoryPath: repo, baseSha, paths: ['src/feature.js'], execution, idempotencyKey: 'create-integration-review', nextAction: 'Review.' });
    await store.claimTask({ taskKey: 'bbs-review-test', ownerChatId: 'manager-chat', idempotencyKey: 'claim-integration-review' });
    await store.recordExecutorProgress({ taskKey: 'bbs-review-test', ownerChatId: 'manager-chat', executorId: 'bbs-review-test-1',
      status: 'running', idempotencyKey: 'integration-running', sessionId: 'integration-session' });
    await store.recordExecutorProgress({ taskKey: 'bbs-review-test', ownerChatId: 'manager-chat', executorId: 'bbs-review-test-1',
      status: 'completed', idempotencyKey: 'integration-completed', sessionId: 'integration-session', result: 'Implemented.',
      executionEvidence: { toolNames: ['read_file'], attemptedCount: 1, successfulCount: 1, failedCount: 0,
        allowedToolViolationCount: 0, approvalBlockedCount: 0, disallowedToolNames: [] } });
    server = Object.create(DesktopServer.prototype);
    server.isolated = false;
    server.taskRegistryStore = store;
    server.managerReviewJobs = new Map(); server.managerReviewTimers = new Map(); server.managerReviewRetryTimers = new Map();
    server.engine = { managerProgressQueues: new Map(), _startManagerLeaseRenewal() {}, _stopManagerLeaseRenewal() {},
      sessions: { resumeSession: () => ({ source: 'internal', cwd: repo }) }, _getDispatcherAllowedProviderIds: async () => ['test-provider'] };
    server._acquireTurnRequestSlot = async () => () => {}; server._acquireSessionTurnSlot = async () => () => {};
    server._loadAdminManager = async () => ({ ADMIN_MANAGER_MODULE_VERSION: 'test', buildAdminManagerSystemMessage: () => ({ content: 'Review safely.' }) });
    server._adminManagerSnapshot = () => ({});
    let prompt;
    server._createTurnEngine = () => ({ executeTurn: async value => { prompt = value; return { content: 'BBS_REVIEW_ACCEPTED: Integration is verified.' }; }, dispatcher: { stop() {} } });
    const result = await server._runManagerTaskReview('bbs-review-test');
    assert.equal(result.updated, true);
    const integration = JSON.parse(prompt.slice(prompt.indexOf('{'))).integrationEvidence;
    assert.equal(integration.check, 'git-diff-check');
    assert.equal(integration.committedPaths.includes('src/feature.js'), true);
    const checkpoint = store.getTask('bbs-review-test').checkpoint;
    assert.equal(store.getTask('bbs-review-test').status, 'completed');
    assert.ok(checkpoint.evidenceRefs.includes(`integration:commit:${integration.commit}`));
    assert.ok(checkpoint.evidenceRefs.includes('check:git-diff-check'));
  } finally {
    for (const timer of server?.managerReviewRetryTimers?.values?.() || []) clearTimeout(timer);
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false, 'temporary integration repository must be removed');
  }
});

test('reviewer receives the parent-verified excerpt and a rejection never completes the task', async () => {
  await withReviewFixture('BBS_REVIEW_BLOCKED: The only issue is that original source text is redacted.', {}, async ({ server, store }) => {
    const task = store.getTask('bbs-review-test');
    const progress = task.executionProgress[0];
    progress.result = 'README.md:1\n“A stable read-only fixture.”';
    progress.sessionId = 'ses_1111111111111111';
    store.getTask = key => key === task.taskKey ? task : null;
    server.engine.sessions.readSession = () => [
      { type: 'session_init', workspaceDir: task.repositoryPath },
      { type: 'assistant_tool_calls', toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'README.md' } }] },
      { type: 'tool_result', tool: 'read_file', tool_call_id: 'r1', result: 'A stable read-only fixture.' }
    ];
    let reviewPrompt = '';
    server._createTurnEngine = () => ({ executeTurn: async prompt => {
      reviewPrompt = prompt;
      return { content: 'BBS_REVIEW_BLOCKED: The only issue is that original source text is redacted.' };
    }, dispatcher: { stop() {} } });
    await server._runManagerTaskReview('bbs-review-test');
    assert.match(reviewPrompt, /"quote":"A stable read-only fixture\."/u);
    assert.notEqual(store.getTask('bbs-review-test').status, 'completed');
    assert.equal(store.getTask('bbs-review-test').checkpoint.evidenceRefs.includes('review:accepted-redacted-verified-quotes'), false);
  });
});

test('redacted quote objection stays blocked for incomplete quote or command evidence', async () => {
  await withReviewFixture('BBS_REVIEW_BLOCKED: The only issue is that original source text is redacted; command evidence is missing.', {}, async ({ server, store }) => {
    const task = store.getTask('bbs-review-test');
    const progress = task.executionProgress[0];
    progress.sessionId = 'ses_2222222222222222';
    store.getTask = key => key === task.taskKey ? task : null;
    server.engine.sessions.readSession = () => [
      { type: 'session_init', workspaceDir: task.repositoryPath },
      { type: 'assistant_tool_calls', toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'README.md' } }] },
      { type: 'tool_result', tool: 'read_file', tool_call_id: 'r1', result: 'short' },
      { type: 'assistant_tool_calls', toolCalls: [{ id: 'c1', name: 'exec_command', arguments: { command: 'node --version' } }] },
      { type: 'tool_result', tool: 'exec_command', tool_call_id: 'c1', result: 'v22' }
    ];
    server._createTurnEngine = () => ({ executeTurn: async () => ({ content: 'BBS_REVIEW_BLOCKED: The only issue is that original source text is redacted; command evidence is missing.' }), dispatcher: { stop() {} } });
    await server._runManagerTaskReview('bbs-review-test');
    assert.notEqual(store.getTask('bbs-review-test').status, 'completed');
  });
});

test('BigBrother auto review completes only after its persisted read-only evidence passes registry validation', async () => {
  await withReviewFixture('BBS_REVIEW_ACCEPTED: The result matches the plan and every read is supported.', {}, async ({ server, store }) => {
    const result = await server._runManagerTaskReview('bbs-review-test');
    assert.equal(result.updated, true);
    assert.equal(store.getTask('bbs-review-test').status, 'completed');
    assert.ok(store.getTask('bbs-review-test').checkpoint.evidenceRefs.includes('review:accepted'));
    assert.ok(store.getTask('bbs-review-test').checkpoint.evidenceRefs.includes('check:read-only-scope-unchanged'));
  });
});

test('BigBrother does not accept path-line citations without a parent-verified read_file quote', async () => {
  await withReviewFixture('BBS_REVIEW_ACCEPTED: The result is supported.',
    { result: 'Read README.md:1 and confirmed the contents.' }, async ({ server, queuedCorrectionTasks }) => {
    const result = await server._runManagerTaskReview('bbs-review-test');

    assert.equal(result.updated, true);
    assert.equal(result.correcting, true);
    assert.equal(result.task.status, 'executing');
    assert.equal(result.task.reviewCorrectionAttempts, 1);
    assert.equal(queuedCorrectionTasks.length, 1);
    assert.match(queuedCorrectionTasks[0].validationFeedback, /README\.md:1/u);
    assert.doesNotMatch(queuedCorrectionTasks[0].validationFeedback, /BBS_REVIEW_ACCEPTED/u);
  });
});

test('BigBrother retries rejected read-only evidence once in scope, then blocks with a checkpoint', async () => {
  await withReviewFixture([
    'BBS_REVIEW_BLOCKED: The saved result does not identify the requested README heading.',
    'BBS_REVIEW_BLOCKED: The corrected result still does not identify the requested README heading.'
  ], {}, async ({ server, store, queuedCorrectionTasks }) => {
    const result = await server._runManagerTaskReview('bbs-review-test');
    assert.equal(result.updated, true);
    assert.equal(result.correcting, true);
    assert.equal(store.getTask('bbs-review-test').status, 'executing');
    assert.equal(queuedCorrectionTasks.length, 1);
    assert.equal(queuedCorrectionTasks[0].resumeSessionId, 'executor-session');
    assert.deepEqual(queuedCorrectionTasks[0].allowedTools, ['read_file']);
    assert.deepEqual(queuedCorrectionTasks[0].files, ['README.md']);
    assert.match(queuedCorrectionTasks[0].validationFeedback, /README heading/u);

    await store.recordExecutorProgress({ taskKey: 'bbs-review-test', ownerChatId: 'manager-chat', executorId: 'bbs-review-test-1',
      status: 'running', idempotencyKey: 'review-correction-retry-running', sessionId: 'executor-session' });
    await store.recordExecutorProgress({ taskKey: 'bbs-review-test', ownerChatId: 'manager-chat', executorId: 'bbs-review-test-1',
      status: 'completed', idempotencyKey: 'review-correction-retry-completed', sessionId: 'executor-session',
      result: 'The correct heading is still not supported.', executionEvidence: { toolNames: ['read_file'], attemptedCount: 1,
        successfulCount: 1, failedCount: 0, allowedToolViolationCount: 0, approvalBlockedCount: 0, disallowedToolNames: [] } });
    const blocked = await server._runManagerTaskReview('bbs-review-test');
    assert.equal(blocked.updated, true);
    assert.equal(store.getTask('bbs-review-test').status, 'blocked');
    assert.match(store.getTask('bbs-review-test').checkpoint.blocker, /README heading/u);
    assert.equal(store.getTask('bbs-review-test').reviewCorrectionAttempts, 1);
  });
});

test('BigBrother fresh re-review eligibility requires precisely recovered read/check evidence', () => {
  const hash = value => crypto.createHash('sha256').update(value).digest('hex');
  const readFailure = hash('failed read'), checkFailure = hash('failed check');
  const base = { status: 'blocked', checkpoint: { evidenceRefs: ['bbs-auto-recovery:1', 'executor-result:worker-1:attempt-1'] },
    execution: { kind: 'executor-plan', tasks: [{ allowedTools: ['read_file', 'exec_command'] }] },
    executionProgress: [{ status: 'completed', executionEvidence: { toolNames: ['read_file'], attemptedCount: 2,
      successfulCount: 1, failedCount: 1, failedReadCallFingerprints: [readFailure],
      recoveredReadCallFingerprints: [readFailure], failedToolCallFingerprints: [readFailure],
      allowedToolViolationCount: 0, approvalBlockedCount: 0, disallowedToolNames: [] } }] };
  assert.equal(managerReviewRecoveredEvidenceReady(base), true);
  assert.deepEqual(base.checkpoint.evidenceRefs, ['bbs-auto-recovery:1', 'executor-result:worker-1:attempt-1']);
  assert.equal(managerReviewRecoveredEvidenceReady({ ...base, executionProgress: [{ ...base.executionProgress[0],
    executionEvidence: { ...base.executionProgress[0].executionEvidence, recoveredReadCallFingerprints: [checkFailure] } }] }), false);
  assert.equal(managerReviewRecoveredEvidenceReady({ ...base, executionProgress: [{ ...base.executionProgress[0],
    executionEvidence: { ...base.executionProgress[0].executionEvidence, recoveredReadCallFingerprints: [] } }] }), false);
  assert.equal(managerReviewRecoveredEvidenceReady({ ...base, executionProgress: [{ ...base.executionProgress[0],
    executionEvidence: { ...base.executionProgress[0].executionEvidence, approvalBlockedCount: 1, approvalUnavailableCount: 0, approvalDeniedCount: 0, approvalExpiredCount: 0, approvalInvalidCount: 0 } }] }), false);
  assert.equal(managerReviewRecoveredEvidenceReady({ ...base, executionProgress: [{ ...base.executionProgress[0],
    executionEvidence: { ...base.executionProgress[0].executionEvidence, allowedToolViolationCount: 1 } }] }), false);
  assert.equal(managerReviewRecoveredEvidenceReady({ ...base, executionProgress: [{ ...base.executionProgress[0],
    executionEvidence: { ...base.executionProgress[0].executionEvidence, disallowedToolNames: ['bash'] } }] }), false);
  assert.equal(managerReviewRecoveredEvidenceReady({ ...base, execution: { ...base.execution,
    tasks: [{ allowedTools: ['read_file'] }] }, executionProgress: [{ ...base.executionProgress[0],
    executionEvidence: { ...base.executionProgress[0].executionEvidence, toolNames: ['read_file', 'exec_command'] } }] }), false);
});

test('BigBrother auto review blocks instead of completing when executor evidence is missing or ambiguous', async () => {
  await withReviewFixture('BBS_REVIEW_ACCEPTED: Done.', { evidence: false }, async ({ server, store }) => {
    const result = await server._runManagerTaskReview('bbs-review-test');
    assert.equal(result.updated, true);
    assert.equal(store.getTask('bbs-review-test').status, 'blocked');
    assert.match(store.getTask('bbs-review-test').checkpoint.blocker, /증거가 부족/u);
  });

  await withReviewFixture('The work looks good.', {}, async ({ server, store }) => {
    const result = await server._runManagerTaskReview('bbs-review-test');
    assert.equal(result, null);
    assert.equal(store.getTask('bbs-review-test').status, 'blocked');
    assert.match(store.getTask('bbs-review-test').checkpoint.blocker, /완료\/차단 형식/u);
  });
});

test('BigBrother retains successful mutation evidence from an earlier correction attempt', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-mutation-history-'));
  try {
    const repositoryPath = fs.realpathSync(root);
    const relativePath = 'src/feature.js';
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, relativePath), 'module.exports = true;\n');
    const priorSession = 'ses_1111111111111111';
    const correctionSession = 'ses_2222222222222222';
    const priorRecords = [
      { type: 'session_init', workspaceDir: root },
      { type: 'assistant_tool_calls', toolCalls: [{ id: 'edit-1', name: 'edit_file',
        arguments: { path: relativePath, oldText: 'false', newText: 'true' } }] },
      { type: 'tool_result', tool: 'edit_file', tool_call_id: 'edit-1',
        result: { path: relativePath, modified: true } }
    ];
    const correctionRecords = [{ type: 'session_init', workspaceDir: root }];
    const task = {
      repositoryPath,
      paths: [relativePath],
      execution: { tasks: [{ files: [relativePath], allowedTools: ['edit_file', 'read_file'] }] },
      executionProgress: [{ id: 'worker-1', attempt: 2, sessionId: correctionSession,
        history: [{ attempt: 1, sessionId: priorSession }] }]
    };
    const evidence = managerReviewFileMutationEvidence(task, { readSession: sessionId =>
      sessionId === priorSession ? priorRecords : correctionRecords });
    assert.deepEqual(evidence, [{ executorId: 'worker-1', attempt: 1, tool: 'edit_file', paths: [relativePath],
      inScope: true, successful: true, modified: true }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false, 'temporary mutation-history repository must be removed');
  }
});

test('BigBrother unwraps persisted workspace MCP edit results before verifying mutation evidence', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-mcp-edit-evidence-'));
  try {
    const repositoryPath = fs.realpathSync(root);
    const relativePath = 'src/feature.js';
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, relativePath), 'module.exports = true;\n');
    const sessionId = 'ses_3333333333333333';
    const records = [
      { type: 'session_init', workspaceDir: root },
      { type: 'assistant_tool_calls', toolCalls: [{ id: 'edit-mcp', name: 'edit_file',
        arguments: { path: relativePath, oldText: 'false', newText: 'true' } }] },
      { type: 'tool_result', tool: 'edit_file', tool_call_id: 'edit-mcp', result: {
        name: 'call_mcp_tool',
        parameters: { Arguments: { path: relativePath }, ServerName: 'onlychat-workspace', ToolName: 'workspace_file_edit' },
        output: JSON.stringify({ path: relativePath, modified: true, bytes: 22 })
      } }
    ];
    const task = {
      repositoryPath,
      paths: [relativePath],
      execution: { tasks: [{ files: [relativePath], allowedTools: ['edit_file'] }] },
      executionProgress: [{ id: 'worker-1', attempt: 1, sessionId }]
    };
    assert.deepEqual(managerReviewFileMutationEvidence(task, { readSession: () => records }), [{
      executorId: 'worker-1', attempt: 1, tool: 'edit_file', paths: [relativePath],
      inScope: true, successful: true, modified: true
    }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false, 'temporary MCP evidence repository must be removed');
  }
});

test('BigBrother reconstructs exact-path search_files evidence and flags out-of-scope searches', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-search-evidence-'));
  const repositoryPath = fs.realpathSync(root);
  try {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'sample.js'), 'const needle = true;\n');
    const records = [
      { type: 'session_init', workspaceDir: repositoryPath },
      { type: 'assistant_tool_calls', toolCalls: [
        { id: 'search-call', name: 'search_files', arguments: { query: 'needle', path: 'src/sample.js' } },
        { id: 'read-call', name: 'read_file', arguments: { path: 'src/sample.js', start_line: 1, end_line: 1 } }
      ] },
      { type: 'tool_result', tool_call_id: 'search-call', tool: 'search_files', result: {
        query: 'needle', path: 'src/sample.js', matches: ['src/sample.js:1:const needle = true;']
      } },
      { type: 'tool_result', tool_call_id: 'read-call', tool: 'read_file', result: '1: const needle = true;' }
    ];
    const task = {
      repositoryPath,
      execution: { tasks: [{ files: ['src/sample.js'], allowedTools: ['search_files', 'read_file'] }] },
      executionProgress: [{ id: 'worker-1', attempt: 1, sessionId: 'ses_0123456789abcdef', result: 'Read src/sample.js' }]
    };
    const evidence = managerReviewSourceReadEvidence(task, { readSession: () => records });
    assert.equal(evidence.length, 2);
    assert.equal(evidence[0].tool, 'search_files');
    assert.equal(evidence[0].pathClass, 'task_scope');
    assert.equal(evidence[0].inScope, true);
    assert.equal(evidence[0].successful, true);
    assert.equal(evidence[0].querySha256, crypto.createHash('sha256').update('needle').digest('hex'));
    assert.equal(JSON.stringify(evidence[0]).includes('needle'), false);
    assert.equal(JSON.stringify(evidence[0]).includes('const needle = true;'), false);
    assert.equal(evidence[0].matchCount, 1);
    assert.deepEqual(evidence[0].matchedLineNumbers, [1]);
    assert.equal(evidence[1].tool, 'read_file');
    assert.equal(evidence[1].inScope, true);

    const outOfScopeRecords = records.map(record => record.type === 'assistant_tool_calls'
      ? { ...record, toolCalls: record.toolCalls.map(call => call.id === 'search-call'
        ? { ...call, arguments: { ...call.arguments, path: 'README.md' } } : call) }
      : record.type === 'tool_result' && record.tool_call_id === 'search-call'
        ? { ...record, result: { ...record.result, path: 'README.md' } } : record);
    const outOfScope = managerReviewSourceReadEvidence(task, { readSession: () => outOfScopeRecords });
    assert.equal(outOfScope[0].inScope, false);
    assert.equal(outOfScope[0].pathClass, 'repository_outside_task_scope');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false, 'temporary search-evidence repository must be removed');
  }
});

test('BigBrother reads saved file results wrapped in output and verifies their citations', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-wrapped-read-evidence-'));
  const repositoryPath = fs.realpathSync(root);
  const source = 'const safeMessage = "Only Chat reads are recorded";\n';
  try {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'sample.js'), source);
    const records = [
      { type: 'session_init', workspaceDir: repositoryPath },
      { type: 'assistant_tool_calls', toolCalls: [
        { id: 'wrapped-read-call', name: 'read_file', arguments: { path: 'src/sample.js' } }
      ] },
      { type: 'tool_result', tool_call_id: 'wrapped-read-call', tool: 'read_file', result: { output: source } }
    ];
    const task = {
      repositoryPath,
      execution: { tasks: [{ files: ['src/sample.js'], allowedTools: ['read_file'] }] },
      executionProgress: [{ id: 'worker-1', attempt: 1, sessionId: 'ses_0123456789abcdef',
        result: 'Read src/sample.js:1\n“const safeMessage = "Only Chat reads are recorded";”' }]
    };
    const evidence = managerReviewSourceReadEvidence(task, { readSession: () => records });
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0].successful, true);
    assert.equal(evidence[0].resultSha256, crypto.createHash('sha256').update(source).digest('hex'));
    assert.deepEqual(evidence[0].verifiedQuotes.map(item => ({ quote: item.quote, citationLine: item.citationLine })), [
      { quote: 'const safeMessage = "Only Chat reads are recorded";', citationLine: 1 }
    ]);

    records[2].result.output = JSON.stringify({ path: 'README.md', content: source });
    const mismatched = managerReviewSourceReadEvidence(task, { readSession: () => records });
    assert.equal(mismatched[0].successful, false, 'wrapped content for a different path is not accepted as source evidence');
    assert.equal(mismatched[0].verifiedQuotes, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false, 'temporary evidence fixture must be removed');
  }
});

test('BigBrother corrects a wrong worker line citation from a unique parent-verified quote match', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-wrong-line-correction-'));
  const repositoryPath = fs.realpathSync(root);
  const source = [
    'const header = "first line";',
    'const safeMessage = "Only Chat reads are recorded";',
    'const footer = "last line";'
  ].join('\n');
  const task = {
    repositoryPath,
    execution: { tasks: [{ files: ['src/sample.js'], allowedTools: ['read_file'] }] },
    executionProgress: [{ id: 'worker-1', attempt: 1, sessionId: 'ses_0123456789abcdef',
      result: 'Read src/sample.js:1\n“const safeMessage = "Only Chat reads are recorded";”' }]
  };
  try {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'sample.js'), source);
    const sessions = { readSession: () => [
      { type: 'session_init', workspaceDir: repositoryPath },
      { type: 'assistant_tool_calls', toolCalls: [{ id: 'read', name: 'read_file', arguments: { path: 'src/sample.js' } }] },
      { type: 'tool_result', tool: 'read_file', tool_call_id: 'read', result: source }
    ] };

    const evidence = managerReviewSourceReadEvidence(task, sessions);
    assert.deepEqual(evidence[0].verifiedQuoteLocations, [{
      quote: 'const safeMessage = "Only Chat reads are recorded";',
      workerCitedLine: 1,
      citationLine: 2,
      citationEndLine: 2
    }]);
    assert.deepEqual(managerMissingQuoteCorrection(task, evidence), [
      'src/sample.js:1 (parent-verified location src/sample.js:2; quote "const safeMessage = \\"Only Chat reads are recorded\\";")'
    ]);

    const duplicateSource = `${source}\nconst safeMessage = "Only Chat reads are recorded";`;
    const ambiguousEvidence = managerReviewSourceReadEvidence(task, { readSession: () => [
      { type: 'session_init', workspaceDir: repositoryPath },
      { type: 'assistant_tool_calls', toolCalls: [{ id: 'read', name: 'read_file', arguments: { path: 'src/sample.js' } }] },
      { type: 'tool_result', tool: 'read_file', tool_call_id: 'read', result: duplicateSource }
    ] });
    assert.equal(ambiguousEvidence[0].verifiedQuoteLocations, undefined,
      'duplicate source matches must not be presented as one verified location');
    assert.deepEqual(managerMissingQuoteCorrection(task, ambiguousEvidence), ['src/sample.js:1']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false, 'temporary citation-correction repository must be removed');
  }
});

test('BigBrother normalizes provider-cased absolute read arguments before classifying scope', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-cased-read-evidence-'));
  const repositoryPath = fs.realpathSync(root);
  const absolutePath = path.join(repositoryPath, 'src', 'sample.js');
  try {
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, 'const safe = true;\n');
    const records = [
      { type: 'session_init', workspaceDir: repositoryPath },
      { type: 'assistant_tool_calls', toolCalls: [
        { id: 'cased-read-call', name: 'read_file', arguments: { Path: absolutePath, StartLine: 10, EndLine: 12 } }
      ] },
      { type: 'tool_result', tool_call_id: 'cased-read-call', tool: 'read_file', result: { error: 'tool ended before a terminal result' } }
    ];
    const task = {
      repositoryPath,
      execution: { tasks: [{ files: ['src/sample.js'], allowedTools: ['read_file'] }] },
      executionProgress: [{ id: 'worker-1', attempt: 1, sessionId: 'ses_0123456789abcdef', result: 'Read failed.' }]
    };
    const evidence = managerReviewSourceReadEvidence(task, { readSession: () => records });
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0].path, 'src/sample.js');
    assert.equal(evidence[0].pathClass, 'task_scope');
    assert.equal(evidence[0].inScope, true);
    assert.equal(evidence[0].successful, false, 'a scoped failed call remains a failed read');
    assert.equal(evidence[0].startLine, 10);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false, 'temporary evidence fixture must be removed');
  }
});

test('BigBrother reconstructs scoped test output and verifies the committed paths from worker records', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-command-evidence-'));
  const repositoryPath = fs.realpathSync(root);
  const source = path.join(root, 'tests', 'sample.test.js');
  try {
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, "test('fixture', () => {});\n");
    execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['add', 'tests/sample.test.js'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Scoped fixture'],
      { cwd: root, stdio: 'ignore' });
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    const records = [
      { type: 'session_init', workspaceDir: repositoryPath },
      { type: 'assistant_tool_calls', toolCalls: [
        { id: 'test-call', name: 'exec_command', arguments: { command: 'node --test tests/sample.test.js' } },
        { id: 'commit-call', name: 'exec_command', arguments: {
          command: 'agent-coord commit-slice --repo . --paths tests/sample.test.js -m Scoped-fixture'
        } }
      ] },
      { type: 'tool_result', tool_call_id: 'test-call', tool: 'exec_command', result: {
        exitCode: 0, stdout: 'ℹ tests 1\nℹ pass 1\nℹ fail 0\n', stderr: '', timedOut: false
      } },
      { type: 'tool_result', tool_call_id: 'commit-call', tool: 'exec_command', result: {
        exitCode: 0, stdout: JSON.stringify({ ok: true, commit, workspace: repositoryPath, committed_paths: ['tests/sample.test.js'] }),
        stderr: '', timedOut: false
      } }
    ];
    const task = {
      repositoryPath,
      paths: ['tests/sample.test.js'],
      execution: { tasks: [{ allowedTools: ['exec_command'] }] },
      executionProgress: [{ id: 'worker-1', attempt: 1, sessionId: 'ses_0123456789abcdef' }]
    };
    const evidence = managerReviewWorkspaceCommandEvidence(task, { readSession: () => records });
    assert.equal(evidence.length, 2);
    assert.equal(evidence[0].testVerified, true);
    assert.deepEqual(evidence[0].testSummary, { tests: 1, passed: 1, failed: 0 });
    const structuredRecords = records.map(record => record.type === 'assistant_tool_calls'
      ? { ...record, toolCalls: record.toolCalls.map(call => call.id === 'test-call'
        ? { ...call, arguments: { kind: 'node-test', path: 'tests/sample.test.js' } } : call) }
      : record);
    const structuredEvidence = managerReviewWorkspaceCommandEvidence(task, { readSession: () => structuredRecords });
    assert.equal(structuredEvidence[0].allowed, true, 'the review derives a fixed test command from the structured MCP kind/path');
    assert.equal(structuredEvidence[0].testVerified, true, 'the structured MCP test output is validated against task-owned paths');
    assert.equal(evidence[1].commitVerified, true);
    assert.equal(evidence[1].commit, commit);
    assert.deepEqual(evidence[1].committedPaths, ['tests/sample.test.js']);

    const mismatchedCommitPaths = records.map(record => record.type === 'tool_result' && record.tool_call_id === 'commit-call'
      ? { ...record, result: { ...record.result, stdout: JSON.stringify({ ok: true, commit, workspace: repositoryPath, committed_paths: ['README.md'] }) } }
      : record);
    const mismatchedEvidence = managerReviewWorkspaceCommandEvidence(task, { readSession: () => mismatchedCommitPaths });
    assert.equal(mismatchedEvidence[1].commitVerified, false);

    const outOfScope = managerReviewWorkspaceCommandEvidence({ ...task, paths: ['README.md'] }, { readSession: () => records });
    assert.equal(outOfScope[1].allowed, false);
    assert.equal(outOfScope[1].commitVerified, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false, 'temporary command-evidence repository must be removed');
  }
});

test('BigBrother retains successful test evidence from an earlier correction attempt', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-command-history-'));
  try {
    const repositoryPath = fs.realpathSync(root);
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tests/adminManagerAutoReview.test.js'), "test('fixture', () => {});\n");
    const priorSession = 'ses_3333333333333333';
    const correctionSession = 'ses_4444444444444444';
    const priorRecords = [
      { type: 'session_init', workspaceDir: repositoryPath },
      { type: 'assistant_tool_calls', toolCalls: [{ id: 'test-call', name: 'exec_command', arguments: {
        command: 'node --test tests/adminManagerAutoReview.test.js', cwd: repositoryPath
      } }] },
      { type: 'tool_result', tool: 'exec_command', tool_call_id: 'test-call', result: {
        exitCode: 0, stdout: 'ℹ tests 1\nℹ pass 1\nℹ fail 0\n', stderr: '', timedOut: false
      } }
    ];
    const task = {
      repositoryPath,
      paths: ['tests/adminManagerAutoReview.test.js'],
      execution: { tasks: [{ files: ['tests/adminManagerAutoReview.test.js'], allowedTools: ['exec_command'] }] },
      executionProgress: [{ id: 'worker-2', attempt: 2, sessionId: correctionSession,
        history: [{ attempt: 1, sessionId: priorSession }] }]
    };
    const evidence = managerReviewWorkspaceCommandEvidence(task, { readSession: sessionId =>
      sessionId === priorSession ? priorRecords : [{ type: 'session_init', workspaceDir: repositoryPath }] });
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0].attempt, 1);
    assert.equal(evidence[0].check, 'node-test');
    assert.equal(evidence[0].testVerified, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false, 'temporary command-history repository must be removed');
  }
});

test('BigBrother retries a transient review-provider failure once with the same persisted evidence', async () => {
  const networkError = Object.assign(new Error('temporary upstream connection failure'), { category: 'network_unavailable' });
  await withReviewFixture([networkError, 'BBS_REVIEW_ACCEPTED: The saved results still match the exact plan.'], {}, async ({ server, store }) => {
    const scheduled = [];
    server._scheduleManagerTaskReview = taskKey => { scheduled.push(taskKey); return Promise.resolve(); };

    const first = await server._runManagerTaskReview('bbs-review-test');
    assert.equal(first, null);
    const pending = store.getTask('bbs-review-test');
    assert.equal(pending.status, 'verifying');
    assert.equal(pending.ownerChatId, 'manager-chat');
    assert.match(pending.checkpoint.blocker, /재시도 대기/u);
    assert.ok(pending.checkpoint.evidenceRefs.includes('manager-review-attempt:1'));
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.deepEqual(scheduled, ['bbs-review-test']);

    const second = await server._runManagerTaskReview('bbs-review-test');
    assert.equal(second.updated, true);
    assert.equal(store.getTask('bbs-review-test').status, 'completed');
    assert.ok(store.getTask('bbs-review-test').checkpoint.evidenceRefs.includes('manager-review-attempt:2'));
    assert.ok(store.getTask('bbs-review-test').checkpoint.evidenceRefs.includes('review:accepted'));
  });
});

test('BigBrother does not auto-retry an approval or authentication blocker during review', async () => {
  for (const error of [
    Object.assign(new Error('approval is required'), { category: 'approval_required' }),
    Object.assign(new Error('provider authentication failed'), { category: 'authentication' })
  ]) {
    await withReviewFixture(error, {}, async ({ server, store }) => {
      const scheduled = [];
      server._scheduleManagerTaskReview = taskKey => { scheduled.push(taskKey); return Promise.resolve(); };
      await server._runManagerTaskReview('bbs-review-test');
      assert.equal(store.getTask('bbs-review-test').status, 'blocked');
      assert.equal(server.managerReviewRetryTimers.size, 0);
      assert.deepEqual(scheduled, []);
    });
  }
});

test('BigBrother stops after its bounded transient review retry is exhausted', async () => {
  const networkError = Object.assign(new Error('temporary upstream connection failure'), { category: 'network_unavailable' });
  await withReviewFixture([networkError, networkError], {}, async ({ server, store }) => {
    const scheduled = [];
    server._scheduleManagerTaskReview = taskKey => { scheduled.push(taskKey); return Promise.resolve(); };

    await server._runManagerTaskReview('bbs-review-test');
    await new Promise(resolve => setTimeout(resolve, 15));
    await server._runManagerTaskReview('bbs-review-test');

    const task = store.getTask('bbs-review-test');
    assert.equal(task.status, 'blocked');
    assert.match(task.checkpoint.blocker, /temporary upstream/u);
    assert.equal(server.managerReviewRetryTimers.size, 0);
    assert.deepEqual(scheduled, ['bbs-review-test']);
  });
});
