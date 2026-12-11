'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { TaskRegistryStore, normalizePaths, pathsOverlap, hasSettledExecutorEvidence, recordBoundedCheckCallOutcome } = require('../src/core/TaskRegistryStore.js');
const { runOwnedFileMutation } = require('../src/core/FileMutationGate.js');

async function withFixture(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-task-registry-'));
  try {
    const repo = path.join(root, 'repo');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(repo);
    const store = new TaskRegistryStore({ dataDir });
    await run({ root, repo, dataDir, store });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false, 'temporary test directory must be removed');
  }
}

function taskInput(repo, overrides = {}) {
  return {
    taskKey: 'slice-1', title: 'Task slice', creatorChatId: 'creator-chat',
    repositoryPath: repo, baseSha: 'a'.repeat(40), paths: ['src/core/example.js'],
    idempotencyKey: 'create-1', nextAction: 'Implement one slice', ...overrides
  };
}

test('settles a prior read failure only when its exact recovery fingerprint is recorded', () => {
  const fingerprint = 'e'.repeat(64);
  const base = { toolNames: ['read_file'], attemptedCount: 2, successfulCount: 1, failedCount: 1,
    allowedToolViolationCount: 0, disallowedToolNames: [], failedToolCallFingerprints: [fingerprint],
    failedReadCallFingerprints: [fingerprint], recoveredReadCallFingerprints: [fingerprint] };
  assert.equal(hasSettledExecutorEvidence(base), true, 'a read failure is settled by its successful exact recovery');
  assert.equal(hasSettledExecutorEvidence({ ...base, recoveredReadCallFingerprints: [] }), false, 'an unresolved read failure blocks settlement');
  assert.equal(hasSettledExecutorEvidence({ ...base, failedToolCallFingerprints: ['f'.repeat(64)] }), false, 'an unrelated failed fingerprint blocks settlement');
  assert.equal(hasSettledExecutorEvidence({ ...base, recoveredReadCallFingerprints: ['f'.repeat(64)] }), false);
  assert.equal(hasSettledExecutorEvidence({ ...base, failedReadCallFingerprints: [], recoveredReadCallFingerprints: [fingerprint] }), false);
});

test('accepts multiline executor prompts and normalizes line endings without allowing control characters', async () => {
  await withFixture(async ({ repo, store }) => {
    const created = await store.createTask(taskInput(repo, {
      taskKey: 'multiline-plan-prompt',
      idempotencyKey: 'create-multiline-plan-prompt',
      execution: { kind: 'executor-plan', summary: 'Inspect scoped source', tasks: [{
        title: 'Read and verify', prompt: 'Inspect the owned source.\r\n\tRecord the exact evidence.',
        files: ['src/core/example.js'], allowedTools: ['read_file']
      }] }
    }));
    assert.equal(created.task.execution.tasks[0].prompt, 'Inspect the owned source.\n Record the exact evidence.');

    await assert.rejects(store.createTask(taskInput(repo, {
      taskKey: 'control-char-plan-prompt',
      idempotencyKey: 'create-control-char-plan-prompt',
      execution: { kind: 'executor-plan', summary: 'Reject control characters', tasks: [{
        title: 'Invalid prompt', prompt: 'Unsafe\u0000prompt',
        files: ['src/core/example.js'], allowedTools: ['read_file']
      }] }
    })), /execution\.tasks\[0\]\.prompt must be non-empty/u);
  });
});

test('settles only an exact bounded check rerun while preserving unrelated tool failures', () => {
  const fingerprint = 'c'.repeat(64);
  const evidence = {
    toolNames: ['read_file', 'exec_command'], attemptedCount: 3, successfulCount: 3, failedCount: 0,
    allowedToolViolationCount: 0, disallowedToolNames: [], failedToolCallFingerprints: [], boundedCheckRecoveryAuthorized: true
  };
  recordBoundedCheckCallOutcome(evidence, fingerprint, { exitCode: 1, stdout: 'one assertion failed' });
  assert.equal(hasSettledExecutorEvidence(evidence), false);
  recordBoundedCheckCallOutcome(evidence, fingerprint, { exitCode: 0, stdout: 'tests passed' });
  assert.equal(hasSettledExecutorEvidence(evidence), true);

  const permissionFailure = { ...evidence, failedToolCallFingerprints: ['d'.repeat(64)], failedCount: 1, successfulCount: 2 };
  assert.equal(hasSettledExecutorEvidence(permissionFailure), false);
  const unrecovered = { ...evidence, recoveredCheckCallFingerprints: [] };
  assert.equal(hasSettledExecutorEvidence(unrecovered), false);
});

test('settles and persists suppressed tool repeats and accepts legacy evidence without the additive count', async () => {
  await withFixture(async ({ repo, dataDir, store }) => {
    const taskKey = 'suppressed-settlement-task';
    const sessionId = 'ses_suppressed_123456';
    const execution = { kind: 'executor-plan', summary: 'Run analysis', tasks: [
      { title: 'Analyze', prompt: 'Run tools', files: ['src/core/example.js'], allowedTools: ['read_file'] }
    ] };
    await store.createTask(taskInput(repo, { taskKey, paths: ['src/core/example.js'], execution,
      idempotencyKey: 'create-suppressed-task' }));
    await store.claimTask({ taskKey, ownerChatId: 'creator-chat', idempotencyKey: 'claim-suppressed-task' });

    // Settled evidence: 21 attempts = 17 successful + 0 failed + 4 suppressed
    const settledEvidence = {
      toolNames: ['read_file'],
      attemptedCount: 21,
      successfulCount: 17,
      failedCount: 0,
      suppressedRepeatCount: 4,
      allowedToolViolationCount: 0,
      disallowedToolNames: [],
      failedToolCallFingerprints: []
    };
    assert.equal(hasSettledExecutorEvidence(settledEvidence), true);

    await store.recordExecutorProgress({
      taskKey,
      ownerChatId: 'creator-chat',
      executorId: `${taskKey}-1`,
      status: 'running',
      sessionId,
      idempotencyKey: 'start-suppressed-task'
    });
    await store.recordExecutorProgress({
      taskKey,
      ownerChatId: 'creator-chat',
      executorId: `${taskKey}-1`,
      status: 'completed',
      sessionId,
      result: 'analysis finished',
      executionEvidence: settledEvidence,
      idempotencyKey: 'complete-suppressed-task'
    });

    const task = store.getTask(taskKey);
    const persisted = task.executionProgress[0].executionEvidence;
    assert.equal(persisted.attemptedCount, 21);
    assert.equal(persisted.successfulCount, 17);
    assert.equal(persisted.failedCount, 0);
    assert.equal(persisted.suppressedRepeatCount, 4);

    // Simulate an older persisted row written before suppressedRepeatCount existed.
    const stored = JSON.parse(fs.readFileSync(store.filePath, 'utf8'));
    const storedTask = stored.tasks.find(item => item.taskKey === taskKey);
    delete storedTask.executionProgress[0].executionEvidence.suppressedRepeatCount;
    fs.writeFileSync(store.filePath, JSON.stringify(stored));
    const reloaded = new TaskRegistryStore({ dataDir }).getTask(taskKey);
    assert.equal(reloaded.executionProgress[0].executionEvidence.suppressedRepeatCount, undefined);

    // Legacy evidence without suppressedRepeatCount still settles with its historical semantics.
    const legacyEvidence = {
      toolNames: ['read_file'],
      attemptedCount: 5,
      successfulCount: 5,
      failedCount: 0,
      allowedToolViolationCount: 0,
      disallowedToolNames: [],
      failedToolCallFingerprints: []
    };
    assert.equal(hasSettledExecutorEvidence(legacyEvidence), true);

    // Unresolved failure with suppressed counts remains blocked (cannot settle)
    const unresolvedFailureEvidence = {
      ...settledEvidence,
      failedCount: 1,
      attemptedCount: 22,
      failedToolCallFingerprints: ['f'.repeat(64)]
    };
    assert.equal(hasSettledExecutorEvidence(unresolvedFailureEvidence), false);

    // Approval gate violation remains blocked
    const approvalBlockedEvidence = {
      ...settledEvidence,
      approvalBlockedCount: 1
    };
    assert.equal(hasSettledExecutorEvidence(approvalBlockedEvidence), false);

    // Invalid suppressedRepeatCount validation check
    await assert.rejects(store.recordExecutorProgress({
        taskKey,
        ownerChatId: 'creator-chat',
        executorId: `${taskKey}-1`,
        status: 'completed',
        sessionId,
        result: 'invalid evidence',
        executionEvidence: {
          ...settledEvidence,
          suppressedRepeatCount: -1
        },
        idempotencyKey: 'invalid-suppressed-count'
      }), /executionEvidence\.suppressedRepeatCount is invalid/);
  });
});

test('accepts legacy stored evidence omitting mutation fingerprint fields', async () => {
  await withFixture(async ({ repo, dataDir, store }) => {
    const taskKey = 'legacy-mutation-task';
    const sessionId = 'ses_legacy_mutation_123';
    const execution = { kind: 'executor-plan', summary: 'Run edit', tasks: [
      { title: 'Edit', prompt: 'Run edit tool', files: ['src/core/example.js'], allowedTools: ['edit_file'] }
    ] };
    await store.createTask(taskInput(repo, { taskKey, paths: ['src/core/example.js'], execution,
      idempotencyKey: 'create-legacy-mutation-task' }));
    await store.claimTask({ taskKey, ownerChatId: 'creator-chat', idempotencyKey: 'claim-legacy-mutation-task' });

    const evidence = {
      toolNames: ['edit_file'],
      attemptedCount: 1,
      successfulCount: 1,
      failedCount: 0,
      allowedToolViolationCount: 0,
      disallowedToolNames: [],
      failedToolCallFingerprints: []
    };

    await store.recordExecutorProgress({
      taskKey,
      ownerChatId: 'creator-chat',
      executorId: `${taskKey}-1`,
      status: 'running',
      sessionId,
      idempotencyKey: 'start-legacy-mutation-task'
    });
    await store.recordExecutorProgress({
      taskKey,
      ownerChatId: 'creator-chat',
      executorId: `${taskKey}-1`,
      status: 'completed',
      sessionId,
      result: 'edit done',
      executionEvidence: evidence,
      idempotencyKey: 'complete-legacy-mutation-task'
    });

    // Manually delete mutation fields from disk to simulate older stored row
    const stored = JSON.parse(fs.readFileSync(store.filePath, 'utf8'));
    const storedTask = stored.tasks.find(item => item.taskKey === taskKey);
    delete storedTask.executionProgress[0].executionEvidence.failedMutationCallFingerprints;
    delete storedTask.executionProgress[0].executionEvidence.recoveredMutationCallFingerprints;
    fs.writeFileSync(store.filePath, JSON.stringify(stored));

    // Reloading store should succeed without throwing 'executor evidence is not normalized'
    const reloadedStore = new TaskRegistryStore({ dataDir });
    const reloaded = reloadedStore.getTask(taskKey);
    assert.ok(reloaded);
    assert.equal(reloaded.executionProgress[0].executionEvidence.failedMutationCallFingerprints, undefined);
    assert.equal(reloaded.executionProgress[0].executionEvidence.recoveredMutationCallFingerprints, undefined);
    const list = reloadedStore.listTasks();
    assert.ok(list.some(t => t.taskKey === taskKey));
  });
});

test('reopens an exhausted blocked review once without requeueing completed workers', async () => {
  await withFixture(async ({ repo, store }) => {
    const target = path.join(repo, 'src/core/example.js');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'module.exports = true;\n');
    const taskKey = 'fresh-mutation-review';
    const sessionId = 'ses_0123456789abcdef';
    const execution = { kind: 'executor-plan', summary: 'Edit one file', tasks: [
      { title: 'Edit source', prompt: 'Apply the planned edit.', files: ['src/core/example.js'], allowedTools: ['edit_file'] }
    ] };
    await store.createTask(taskInput(repo, { taskKey, paths: ['src/core/example.js'], execution,
      idempotencyKey: 'create-fresh-mutation-review' }));
    await store.claimTask({ taskKey, ownerChatId: 'creator-chat', idempotencyKey: 'claim-fresh-mutation-review' });
    await store.updateCheckpoint({ taskKey, ownerChatId: 'creator-chat', status: 'executing',
      nextAction: 'Run the planned edit.', evidenceRefs: [], idempotencyKey: 'execute-fresh-mutation-review' });
    await store.recordExecutorProgress({ taskKey, ownerChatId: 'creator-chat', executorId: `${taskKey}-1`,
      status: 'running', sessionId, idempotencyKey: 'start-fresh-mutation-review' });
    await store.recordExecutorProgress({ taskKey, ownerChatId: 'creator-chat', executorId: `${taskKey}-1`,
      status: 'completed', sessionId, result: 'edit completed', executionEvidence: {
        attemptedCount: 1, successfulCount: 1, failedCount: 0, allowedToolViolationCount: 0,
        approvalBlockedCount: 0, disallowedToolNames: [], toolNames: ['edit_file'],
        failedToolCallFingerprints: []
      }, idempotencyKey: 'complete-fresh-mutation-review' });
    await store.updateCheckpoint({ taskKey, ownerChatId: 'creator-chat', status: 'verifying',
      nextAction: 'Review saved evidence.', evidenceRefs: ['manager-review-attempt:1', 'manager-review-attempt:2'],
      idempotencyKey: 'verify-fresh-mutation-review' });
    await store.updateCheckpoint({ taskKey, ownerChatId: 'creator-chat', status: 'blocked',
      nextAction: 'Review evidence after a fresh mutation receipt is available.',
      blocker: 'review_correction_exhausted', evidenceRefs: [], idempotencyKey: 'block-fresh-mutation-review' });

    const reopened = await store.reopenBlockedTaskForFreshReview({ taskKey, ownerChatId: 'creator-chat',
      idempotencyKey: 'reopen-fresh-mutation-review', evidenceSha256: 'a'.repeat(64) });
    assert.equal(reopened.accepted, true);
    assert.equal(reopened.status, 'reviewing');
    assert.equal(reopened.workerRequeued, false);
    const task = store.getTask(taskKey);
    assert.equal(task.executionProgress[0].status, 'completed');
    assert.equal(task.executionProgress[0].attempt, 1);
    assert.equal(task.executionProgress[0].sessionId, sessionId);
    assert.ok(task.checkpoint.evidenceRefs.includes(`fresh-mutation-review:${'a'.repeat(64)}`));
    const duplicate = await store.reopenBlockedTaskForFreshReview({ taskKey, ownerChatId: 'creator-chat',
      idempotencyKey: 'reopen-fresh-mutation-review-again', evidenceSha256: 'b'.repeat(64) });
    assert.equal(duplicate.accepted, false);
    assert.equal(duplicate.reason, 'fresh_review_already_used');
    const retryReview = await store.updateCheckpoint({ taskKey, ownerChatId: 'creator-chat', status: 'blocked',
      nextAction: 'Review committed source-state evidence.', blocker: 'review_correction_exhausted',
      evidenceRefs: ['manager-review-attempt:3'], idempotencyKey: 'block-source-state-review' });
    assert.equal(retryReview.updated, true);
    const sourceStateReview = await store.reopenBlockedTaskForFreshReview({ taskKey, ownerChatId: 'creator-chat',
      idempotencyKey: 'reopen-source-state-review', evidenceSha256: 'c'.repeat(64), evidenceMode: 'source-state' });
    assert.equal(sourceStateReview.accepted, true);
    assert.equal(sourceStateReview.workerRequeued, false);
    assert.ok(store.getTask(taskKey).checkpoint.evidenceRefs.includes(`fresh-source-state-review:${'c'.repeat(64)}`));
    const sourceStateDuplicate = await store.reopenBlockedTaskForFreshReview({ taskKey, ownerChatId: 'creator-chat',
      idempotencyKey: 'reopen-source-state-review-again', evidenceSha256: 'd'.repeat(64), evidenceMode: 'source-state' });
    assert.equal(sourceStateDuplicate.accepted, false);
    assert.equal(sourceStateDuplicate.reason, 'fresh_review_already_used');
    const integrationGate = await store.updateCheckpoint({ taskKey, ownerChatId: 'creator-chat', status: 'blocked',
      nextAction: 'Attach verified integration evidence.', blocker: 'completion requires an integration:commit:<sha> reference',
      evidenceRefs: ['manager-review-attempt:4', `fresh-source-state-review:${'c'.repeat(64)}`],
      idempotencyKey: 'block-integration-review' });
    assert.equal(integrationGate.updated, true);
    const integrationReview = await store.reopenBlockedTaskForFreshReview({ taskKey, ownerChatId: 'creator-chat',
      idempotencyKey: 'reopen-integration-review', evidenceSha256: 'e'.repeat(64), evidenceMode: 'integration' });
    assert.equal(integrationReview.accepted, true);
    assert.equal(integrationReview.workerRequeued, false);
    assert.ok(store.getTask(taskKey).checkpoint.evidenceRefs.includes(`fresh-integration-review:${'e'.repeat(64)}`));
    const integrationDuplicate = await store.reopenBlockedTaskForFreshReview({ taskKey, ownerChatId: 'creator-chat',
      idempotencyKey: 'reopen-integration-review-again', evidenceSha256: 'f'.repeat(64), evidenceMode: 'integration' });
    assert.equal(integrationDuplicate.accepted, false);
    assert.equal(integrationDuplicate.reason, 'fresh_review_already_used');
    const contextGate = await store.updateCheckpoint({ taskKey, ownerChatId: 'creator-chat', status: 'blocked',
      nextAction: 'Review the test companion without rerunning workers.',
      blocker: 'review_correction_exhausted; commit includes tests/adminManager.test.js and 허용된 두 파일만 변경됐다는 범위 요건을 충족하지 않습니다',
      evidenceRefs: ['manager-review-attempt:5', `fresh-source-state-review:${'c'.repeat(64)}`,
        `fresh-integration-review:${'e'.repeat(64)}`], idempotencyKey: 'block-integration-context-review' });
    assert.equal(contextGate.updated, true);
    const integrationContextReview = await store.reopenBlockedTaskForFreshReview({ taskKey, ownerChatId: 'creator-chat',
      idempotencyKey: 'reopen-integration-context-review', evidenceSha256: 'a'.repeat(64), evidenceMode: 'integration-context' });
    assert.equal(integrationContextReview.accepted, true, JSON.stringify(integrationContextReview));
    assert.equal(integrationContextReview.workerRequeued, false);
    const integrationContextDuplicate = await store.reopenBlockedTaskForFreshReview({ taskKey, ownerChatId: 'creator-chat',
      idempotencyKey: 'reopen-integration-context-review-again', evidenceSha256: 'b'.repeat(64), evidenceMode: 'integration-context' });
    assert.equal(integrationContextDuplicate.accepted, false);
    assert.equal(integrationContextDuplicate.reason, 'fresh_review_already_used');
    const directGate = await store.updateCheckpoint({ taskKey, ownerChatId: 'creator-chat', status: 'blocked',
      nextAction: 'Review direct integration evidence.', blocker: 'completion requires an integration:commit:<sha> reference',
      evidenceRefs: ['manager-review-attempt:1', 'manager-review-attempt:2'], idempotencyKey: 'block-direct-integration-review' });
    assert.equal(directGate.updated, true);
    const directReview = await store.reopenBlockedTaskForFreshReview({ taskKey, ownerChatId: 'creator-chat',
      idempotencyKey: 'reopen-direct-integration-review', evidenceSha256: 'c'.repeat(64), evidenceMode: 'direct-integration' });
    assert.equal(directReview.accepted, true);
    assert.equal(directReview.workerRequeued, false);
    assert.ok(store.getTask(taskKey).checkpoint.evidenceRefs.includes(`fresh-direct-integration-review:${'c'.repeat(64)}`));
    const directDuplicate = await store.reopenBlockedTaskForFreshReview({ taskKey, ownerChatId: 'creator-chat',
      idempotencyKey: 'reopen-direct-integration-review-again', evidenceSha256: 'd'.repeat(64), evidenceMode: 'direct-integration' });
    assert.equal(directDuplicate.accepted, false);
    assert.equal(directDuplicate.reason, 'fresh_review_already_used');
  });
});

test('persists and resumes a bounded check correction in its original session after lease expiry', async () => {
  await withFixture(async ({ repo, dataDir }) => {
    let nowMs = Date.parse('2026-11-15T00:00:00.000Z');
    const store = new TaskRegistryStore({ dataDir, clock: () => nowMs });
    const taskKey = 'bounded-check-persist';
    const fingerprint = 'b'.repeat(64);
    const validationFeedback = 'Fix only owned files, then rerun the exact failed command.';
    const execution = { kind: 'executor-plan', summary: 'Recover a failed bounded check', tasks: [
      { title: 'Fix and rerun check', prompt: 'Run the owned check.', files: ['src/core/TaskRegistryStore.js'],
        allowedTools: ['read_file', 'edit_file', 'exec_command'] }
    ] };
    await store.createTask(taskInput(repo, { taskKey, paths: ['src/core/TaskRegistryStore.js'], execution,
      idempotencyKey: 'create-bounded-check-persist' }));
    await store.claimTask({ taskKey, ownerChatId: 'manager-chat', leaseMs: 30_000, idempotencyKey: 'claim-bounded-check-persist' });
    const executorId = `${taskKey}-1`;
    await store.recordExecutorProgress({ taskKey, ownerChatId: 'manager-chat', executorId, status: 'running',
      idempotencyKey: 'bounded-check-running' });
    const failedEvidence = {
      toolNames: ['read_file', 'exec_command'], attemptedCount: 2, successfulCount: 2, failedCount: 0,
      allowedToolViolationCount: 0, disallowedToolNames: [], failedToolCallFingerprints: [],
      failedCheckCallFingerprints: [fingerprint], recoveredCheckCallFingerprints: [], boundedCheckRecoveryAuthorized: true
    };
    await store.recordExecutorProgress({ taskKey, ownerChatId: 'manager-chat', executorId, status: 'waiting',
      idempotencyKey: 'bounded-check-waiting', sessionId: 'provider-session-1', result: 'The exact check failed.',
      executionEvidence: failedEvidence, reason: 'Recover one bounded check failure.',
      recovery: { type: 'bounded_check_failure', failedCheckCallFingerprints: [fingerprint], attempt: 1,
        validationFeedback, sessionId: 'provider-session-1' } });

    const reopened = new TaskRegistryStore({ dataDir, clock: () => nowMs });
    const stored = reopened.getTask(taskKey).executionProgress[0];
    assert.equal(stored.status, 'waiting');
    assert.equal(stored.sessionId, 'provider-session-1');
    assert.deepEqual(stored.recovery.failedCheckCallFingerprints, [fingerprint]);
    assert.deepEqual(stored.executionEvidence.failedCheckCallFingerprints, [fingerprint]);

    nowMs += 30_001;
    const resumed = await reopened.resumeExecutorPlan({ taskKey, ownerChatId: 'manager-chat',
      idempotencyKey: 'resume-bounded-check-after-expiry' });
    assert.equal(resumed.accepted, true);
    assert.equal(resumed.tasks.length, 1);
    assert.equal(resumed.tasks[0].resumeSessionId, 'provider-session-1');
    assert.equal(resumed.tasks[0].validationFeedback, validationFeedback);
    assert.equal(resumed.tasks[0].boundedCheckRecoveryAttempts, 1);
    assert.deepEqual(resumed.tasks[0].boundedCheckRecovery, { failedCheckCallFingerprints: [fingerprint] });
  });
});

test('persists and resumes a pre-execution tool correction in its original Luna session', async () => {
  await withFixture(async ({ repo, dataDir }) => {
    let nowMs = Date.parse('2026-12-02T00:00:00.000Z');
    const store = new TaskRegistryStore({ dataDir, clock: () => nowMs });
    const taskKey = 'preexec-correction-persist';
    const fingerprint = 'e'.repeat(64);
    const validationFeedback = 'Use the actual tool schema and correct only the rejected arguments.';
    const execution = { kind: 'executor-plan', summary: 'Repair a rejected tool call', tasks: [
      { title: 'Correct tool arguments', prompt: 'Resume the repair in the existing session.', files: ['src/core/example.js'],
        allowedTools: ['read_file', 'edit_file', 'apply_patch'] }
    ] };
    await store.createTask(taskInput(repo, { taskKey, paths: ['src/core/example.js'], execution,
      idempotencyKey: 'create-preexec-correction-persist' }));
    await store.claimTask({ taskKey, ownerChatId: 'manager-chat', leaseMs: 30_000, idempotencyKey: 'claim-preexec-correction-persist' });
    const executorId = `${taskKey}-1`;
    await store.recordExecutorProgress({ taskKey, ownerChatId: 'manager-chat', executorId, status: 'running',
      idempotencyKey: 'preexec-running' });
    const failedEvidence = {
      toolNames: ['apply_patch'], attemptedCount: 1, successfulCount: 0, failedCount: 1,
      allowedToolViolationCount: 0, disallowedToolNames: [], failedToolCallFingerprints: [fingerprint],
      preExecutionValidationFailureFingerprints: [fingerprint], provider: 'account-router', model: 'gpt-6-luna', tierId: 'account-router-local'
    };
    await store.recordExecutorProgress({ taskKey, ownerChatId: 'manager-chat', executorId, status: 'waiting',
      idempotencyKey: 'preexec-waiting', sessionId: 'luna-repair-session', result: 'Patch arguments rejected before write.',
      executionEvidence: failedEvidence, reason: 'Correct the validated tool arguments once.',
      recovery: { type: 'pre_execution_validation_failure', failedCallFingerprints: [fingerprint], attempt: 1,
        validationFeedback, sessionId: 'luna-repair-session' } });

    nowMs += 30_001;
    const resumed = await new TaskRegistryStore({ dataDir, clock: () => nowMs }).resumeExecutorPlan({ taskKey,
      ownerChatId: 'manager-chat', idempotencyKey: 'resume-preexec-after-expiry' });
    assert.equal(resumed.accepted, true);
    assert.equal(resumed.tasks[0].resumeSessionId, 'luna-repair-session');
    assert.equal(resumed.tasks[0].validationFeedback, validationFeedback);
    assert.equal(resumed.tasks[0].preExecutionToolCorrectionAttempts, 1);
    assert.deepEqual(resumed.tasks[0].preExecutionToolRecovery, { failedCallFingerprints: [fingerprint] });
  });
});

async function createAndClaim(store, repo, taskKey = 'slice-1', ownerChatId = 'chat-a') {
  await store.createTask(taskInput(repo, { taskKey, idempotencyKey: `create-${taskKey}` }));
  return store.claimTask({ taskKey, ownerChatId, idempotencyKey: `claim-${taskKey}` });
}

async function raceProcessClaims({ root, repo, dataDir, store, claims, name }) {
  const barrierPath = path.join(root, `claim-barrier-${name}`);
  const modulePath = path.resolve(__dirname, '../src/core/TaskRegistryStore.js');
  const workerSource = `
    const fs = require('node:fs');
    const { TaskRegistryStore } = require(${JSON.stringify(modulePath)});
    const [dataDir, repo, taskKey, ownerChatId, barrierPath, idempotencyKey] = process.argv.slice(1);
    const store = new TaskRegistryStore({ dataDir, lockWaitMs: 5000 });
    process.stdout.write('READY\\n');
    const deadline = Date.now() + 5000;
    const waitForBarrier = async () => {
      while (!fs.existsSync(barrierPath)) {
        if (Date.now() >= deadline) throw new Error('claim barrier timed out');
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    };
    waitForBarrier()
      .then(() => store.claimTask({ taskKey, ownerChatId, idempotencyKey }))
      .then(result => process.stdout.write(JSON.stringify(result) + '\\n'))
      .catch(error => { process.stderr.write((error.stack || error.message) + '\\n'); process.exitCode = 1; });
  `;
  const workers = claims.map(({ taskKey, ownerChatId, idempotencyKey }) => {
    const child = spawn(process.execPath, ['-e', workerSource, dataDir, repo, taskKey, ownerChatId, barrierPath, idempotencyKey], {
      cwd: repo,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    let ready = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.split(/\r?\n/u).includes('READY')) ready = true;
    });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const result = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => {
        if (code !== 0) return reject(new Error(stderr || `claim worker exited ${code}`));
        const line = stdout.split(/\r?\n/u).filter(Boolean).at(-1);
        try { resolve(JSON.parse(line)); } catch (error) { reject(error); }
      });
    });
    return { child, result, isReady: () => ready };
  });

  try {
    const deadline = Date.now() + 5000;
    while (workers.some(worker => !worker.isReady())) {
      if (Date.now() >= deadline) throw new Error('claim workers did not reach the barrier');
      if (workers.some(worker => worker.child.exitCode !== null)) throw new Error('claim worker exited before the barrier');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    fs.writeFileSync(barrierPath, 'start', { mode: 0o600 });
    return await Promise.all(workers.map(worker => worker.result));
  } finally {
    for (const worker of workers) {
      if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill('SIGTERM');
    }
    await Promise.all(workers.map(worker => worker.result.catch(() => undefined)));
  }
}

test('creates durable tasks and replays idempotent create and claim requests', async () => {
  await withFixture(async ({ repo, dataDir, store }) => {
    const input = taskInput(repo);
    const first = await store.createTask(input);
    const replay = await store.createTask(input);
    assert.equal(first.created, true);
    assert.equal(replay.created, false);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.task, first.task);

    const claimInput = { taskKey: 'slice-1', ownerChatId: 'chat-a', idempotencyKey: 'claim-1' };
    const claim = await store.claimTask(claimInput);
    assert.equal(claim.accepted, true);
    assert.deepEqual(await store.claimTask(claimInput), claim);

    const rejected = await store.claimTask({ taskKey: 'slice-1', ownerChatId: 'other-chat', idempotencyKey: 'claim-other' });
    assert.equal(rejected.reason, 'owned_by_other_chat');
    assert.equal(rejected.blockingTask.sourceChatId, 'creator-chat');
    assert.equal(rejected.blockingTask.lastUpdatedByChatId, 'chat-a');
    assert.equal(rejected.blockingTask.ownerChatId, 'chat-a');
    assert.equal(rejected.blockingTask.sourceHostId, store.hostId);
    assert.equal(rejected.blockingTask.lastUpdatedByHostId, store.hostId);
    assert.ok(Number.isFinite(Date.parse(rejected.blockingTask.lastUpdatedAt)));
    assert.ok(Number.isFinite(Date.parse(rejected.blockingTask.leaseExpiresAt)));

    const reopened = new TaskRegistryStore({ dataDir });
    assert.equal(reopened.getTask('slice-1').ownerChatId, 'chat-a');
    if (process.platform !== 'win32') assert.equal(fs.statSync(reopened.filePath).mode & 0o777, 0o600);
  });
});

test('persists a private stable host identity and refuses corrupted identity records', async () => {
  await withFixture(async ({ root, dataDir }) => {
    const first = new TaskRegistryStore({ dataDir });
    const reopened = new TaskRegistryStore({ dataDir });
    const otherHost = new TaskRegistryStore({ dataDir: path.join(root, 'other-host') });
    assert.match(first.hostId, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu);
    assert.equal(reopened.hostId, first.hostId);
    assert.notEqual(otherHost.hostId, first.hostId);
    const identityPath = path.join(dataDir, 'task-registry', 'host-identity.json');
    if (process.platform !== 'win32') assert.equal(fs.statSync(identityPath).mode & 0o777, 0o600);
    fs.writeFileSync(identityPath, '{"schemaVersion":1,"hostId":"invalid"}\n', { mode: 0o600 });
    assert.throws(() => new TaskRegistryStore({ dataDir }), /host identity is invalid/);

    if (process.platform !== 'win32') {
      const linkedDataDir = path.join(root, 'linked-host');
      fs.mkdirSync(path.join(linkedDataDir, 'task-registry'), { recursive: true, mode: 0o700 });
      fs.symlinkSync(identityPath, path.join(linkedDataDir, 'task-registry', 'host-identity.json'));
      assert.throws(() => new TaskRegistryStore({ dataDir: linkedDataDir }), /host identity is unsafe/);
    }
  });
});

test('independent processes converge on one host identity in a shared data directory', async () => {
  await withFixture(async ({ dataDir }) => {
    const modulePath = path.resolve(__dirname, '../src/core/TaskRegistryStore.js');
    const workerSource = `
      const { TaskRegistryStore } = require(${JSON.stringify(modulePath)});
      process.stdout.write(new TaskRegistryStore({ dataDir: process.argv[1] }).hostId + '\\n');
    `;
    const workers = Array.from({ length: 8 }, () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', workerSource, dataDir], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve(stdout.trim()) : reject(new Error(stderr || `host identity worker exited ${code}`)));
    }));
    const hostIds = await Promise.all(workers);
    assert.equal(new Set(hostIds).size, 1);
    assert.match(hostIds[0], /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu);
  });
});

test('persists validated executor plans and rejects overlapping plan scopes', async () => {
  await withFixture(async ({ repo, dataDir }) => {
    const store = new TaskRegistryStore({ dataDir });
    const execution = {
      kind: 'executor-plan',
      summary: 'Split the feature safely',
      tasks: [
        { title: 'Inspect core', prompt: 'Read the core module and report its boundaries.', files: ['src/core'], allowedTools: ['read_file'] },
        { title: 'Inspect UI', prompt: 'Read the UI module and report its boundaries.', files: ['src/ui'], allowedTools: ['read_file'] }
      ]
    };
    const input = taskInput(repo, { taskKey: 'manager-plan', execution, idempotencyKey: 'create-plan' });
    const created = await store.createTask(input);
    const replay = await store.createTask(input);
    assert.equal(created.created, true);
    assert.equal(replay.created, false);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.task, created.task);
    assert.deepEqual(new TaskRegistryStore({ dataDir }).getTask('manager-plan').execution, execution);

    await assert.rejects(store.createTask(taskInput(repo, {
      taskKey: 'manager-overlap', idempotencyKey: 'create-overlap',
      execution: { ...execution, tasks: [execution.tasks[0], { ...execution.tasks[1], files: ['src/core/AgentEngine.js'] }] }
    })), /overlap/);

    await assert.rejects(store.createTask(taskInput(repo, {
      taskKey: 'manager-angle-placeholder', idempotencyKey: 'create-angle-placeholder',
      paths: ['src/core/TaskRegistryStore.js'],
      execution: { ...execution, tasks: [{ ...execution.tasks[0], files: ['<directly related TaskRegistryStore test file>'] }, execution.tasks[1]] }
    })), /placeholder/i);
    await assert.rejects(store.createTask(taskInput(repo, {
      taskKey: 'manager-prose-placeholder', idempotencyKey: 'create-prose-placeholder',
      paths: ['src/core/TaskRegistryStore.js'],
      execution: { ...execution, tasks: [{ ...execution.tasks[0], files: ['directly related TaskRegistryStore test file'] }, execution.tasks[1]] }
    })), /placeholder/i);
  });
});

test('persists each executor outcome and advances the parent only after every worker is terminal', async () => {
  await withFixture(async ({ repo, dataDir }) => {
    const store = new TaskRegistryStore({ dataDir });
    const execution = {
      kind: 'executor-plan', summary: 'Split work', tasks: [
        { title: 'Core slice', prompt: 'Implement core slice.', files: ['src/core'], allowedTools: ['read_file'] },
        { title: 'UI slice', prompt: 'Implement UI slice.', files: ['src/ui'], allowedTools: ['read_file'] }
      ]
    };
    await store.createTask(taskInput(repo, { taskKey: 'manager-results', paths: ['src/core', 'src/ui'], execution, idempotencyKey: 'create-manager-results' }));
    await store.claimTask({ taskKey: 'manager-results', ownerChatId: 'chat-a', idempotencyKey: 'claim-manager-results' });

    const firstStart = { taskKey: 'manager-results', ownerChatId: 'chat-a', executorId: 'manager-results-1', status: 'running', idempotencyKey: 'worker-1-start' };
    assert.equal((await store.recordExecutorProgress(firstStart)).task.status, 'executing');
    assert.deepEqual(await store.recordExecutorProgress(firstStart), await store.recordExecutorProgress(firstStart));
    await store.recordExecutorProgress({ ...firstStart, status: 'completed', idempotencyKey: 'worker-1-done', sessionId: 'worker-session-1', result: 'Core implementation result.' });
    assert.equal(store.getTask('manager-results').status, 'executing', 'one result cannot advance a multi-worker parent');

    await store.recordExecutorProgress({ ...firstStart, executorId: 'manager-results-2', status: 'running', idempotencyKey: 'worker-2-start' });
    const final = await store.recordExecutorProgress({ ...firstStart, executorId: 'manager-results-2', status: 'completed', idempotencyKey: 'worker-2-done', sessionId: 'worker-session-2', result: 'UI implementation result.' });
    assert.equal(final.task.status, 'verifying');
    assert.deepEqual(final.task.executionProgress.map(item => [item.status, item.sessionId, item.result]), [
      ['completed', 'worker-session-1', 'Core implementation result.'],
      ['completed', 'worker-session-2', 'UI implementation result.']
    ]);
    assert.deepEqual(final.task.checkpoint.evidenceRefs, [
      'executor-result:manager-results-1:attempt-1', 'executor-result:manager-results-2:attempt-1'
    ]);
    const reopened = new TaskRegistryStore({ dataDir });
    assert.deepEqual(reopened.getTask('manager-results').executionProgress, final.task.executionProgress);
  });
});

test('executor plan dependencies wait, advance in order, and recover after prerequisite failure', async () => {
  await withFixture(async ({ repo, dataDir }) => {
    const store = new TaskRegistryStore({ dataDir });
    const execution = { kind: 'executor-plan', summary: 'Ordered work', tasks: [
      { title: 'Prepare', prompt: 'Prepare source.', files: ['src/prepare.js'], allowedTools: ['read_file'] },
      { title: 'Build', prompt: 'Build on preparation.', files: ['src/build.js'], allowedTools: ['read_file'], dependsOn: [0] }
    ] };
    await store.createTask(taskInput(repo, { taskKey: 'dependency-plan', paths: ['src/prepare.js', 'src/build.js'], execution, idempotencyKey: 'dependency-create' }));
    const claim = await store.claimTask({ taskKey: 'dependency-plan', ownerChatId: 'chat-a', idempotencyKey: 'dependency-claim' });
    assert.equal(claim.accepted, true);
    assert.deepEqual(store.getTask('dependency-plan').executionProgress.map(item => item.status), ['queued', 'waiting']);
    const premature = { taskKey: 'dependency-plan', ownerChatId: 'chat-a', executorId: 'dependency-plan-2', status: 'running', idempotencyKey: 'dependency-premature' };
    await assert.rejects(store.recordExecutorProgress(premature), /prerequisites are not completed/);
    await store.recordExecutorProgress({ ...premature, executorId: 'dependency-plan-1', status: 'running', idempotencyKey: 'dependency-start' });
    const failed = await store.recordExecutorProgress({ ...premature, executorId: 'dependency-plan-1', status: 'failed', error: 'prepare failed', idempotencyKey: 'dependency-fail' });
    assert.deepEqual(failed.task.executionProgress.map(item => item.status), ['failed', 'blocked']);
    assert.match(failed.task.executionProgress[1].reason, /^dependency_not_completed:/);
    const resumed = await store.resumeExecutorPlan({ taskKey: 'dependency-plan', ownerChatId: 'chat-b', idempotencyKey: 'dependency-resume' });
    assert.deepEqual(resumed.tasks.map(item => item.id), ['dependency-plan-1']);
    await store.recordExecutorProgress({ taskKey: 'dependency-plan', ownerChatId: 'chat-b', executorId: 'dependency-plan-1', status: 'running', idempotencyKey: 'dependency-retry-start' });
    const advanced = await store.recordExecutorProgress({ taskKey: 'dependency-plan', ownerChatId: 'chat-b', executorId: 'dependency-plan-1', status: 'completed', result: 'prepared', idempotencyKey: 'dependency-retry-done' });
    assert.deepEqual(advanced.task.executionProgress.map(item => item.status), ['completed', 'queued']);
  });
});

test('dependency promotion preserves a competing lease and resumes only the blocked steps', async () => {
  await withFixture(async ({ repo, dataDir, store }) => {
    const tasks = [
      { title: 'Prepare', prompt: 'Prepare.', files: ['prepare.js'], allowedTools: ['read_file'] },
      { title: 'Independent', prompt: 'Read independently.', files: ['independent.js'], allowedTools: ['read_file'] },
      { title: 'Update', prompt: 'Edit after prepare.', files: ['shared.js'], allowedTools: ['edit_file'], dependsOn: [0] },
      { title: 'Check', prompt: 'Check after update.', files: ['check.js'], allowedTools: ['read_file'], dependsOn: [2] }
    ];
    const taskKey = 'ordered-conflict';
    const ownerChatId = 'owner-plan';
    const step = (number, status, key, registry = store) => registry.recordExecutorProgress({
      taskKey, ownerChatId, executorId: `${taskKey}-${number}`, status, idempotencyKey: key
    });
    const claim = (registry, key, owner) => registry.claimTask({ taskKey: key, ownerChatId: owner, idempotencyKey: `claim-${key}` });
    const approve = (registry, key, owner, file) => registry.authorizeFileMutation({ origin: 'only-chat-internal',
      originHostId: registry.hostId, taskKey: key, ownerChatId: owner, repositoryPath: repo, allowedPaths: [file], filePaths: [file] });
    const createRival = (key, file) => store.createTask(taskInput(repo, { taskKey: key, paths: [file], idempotencyKey: `create-${key}` }));
    await store.createTask(taskInput(repo, { taskKey, paths: tasks.flatMap(item => item.files), idempotencyKey: 'create-plan',
      execution: { kind: 'executor-plan', summary: 'Ordered lease conflict', tasks } }));
    assert.equal((await claim(store, taskKey, ownerChatId)).accepted, true);
    await step(1, 'running', 'prepare-start');
    await step(2, 'running', 'independent-start');
    const peer = new TaskRegistryStore({ dataDir });
    await createRival('shared-owner', 'shared.js');
    assert.equal((await claim(peer, 'shared-owner', 'owner-peer')).accepted, true);

    const promoted = await step(1, 'completed', 'prepare-done');
    assert.deepEqual(promoted.task.executionProgress.map(item => item.status), ['completed', 'running', 'blocked', 'blocked']);
    assert.match(promoted.task.executionProgress[2].reason, /path_scope_conflict:.*shared-owner.*owner-peer.*shared\.js/);
    assert.match(promoted.task.executionProgress[3].reason, /^dependency_not_completed:/);
    assert.deepEqual(promoted.task.leasePaths, ['independent.js']);
    assert.equal((await approve(store, taskKey, ownerChatId, 'shared.js')).authorized, false);
    assert.equal((await approve(peer, 'shared-owner', 'owner-peer', 'shared.js')).authorized, true);
    assert.equal((await step(2, 'completed', 'independent-done')).task.status, 'blocked');
    assert.equal(peer.getTask(taskKey).executionProgress[2].status, 'blocked');
    assert.equal((await peer.resumeExecutorPlan({ taskKey, ownerChatId, idempotencyKey: 'resume-while-held' })).accepted, false);
    await peer.updateCheckpoint({ taskKey: 'shared-owner', ownerChatId: 'owner-peer', status: 'blocked',
      blocker: 'Fixture lease released without changing files.', idempotencyKey: 'release-shared' });
    const resumed = await peer.resumeExecutorPlan({ taskKey, ownerChatId, idempotencyKey: 'resume-after-release' });
    assert.deepEqual(resumed.tasks.map(item => item.id), [`${taskKey}-3`]);
    assert.equal(peer.getTask(taskKey).executionProgress[3].status, 'blocked');
    await step(3, 'running', 'update-start', peer);
    assert.equal((await approve(peer, taskKey, ownerChatId, 'shared.js')).authorized, true);
    await createRival('released-owner', 'prepare.js');
    assert.equal((await claim(store, 'released-owner', 'owner-released')).accepted, true);
    assert.equal((await step(3, 'completed', 'update-done', peer)).task.executionProgress[3].status, 'queued');
    await step(4, 'running', 'check-start', peer);
    const final = await step(4, 'completed', 'check-done', peer);
    assert.equal(final.task.status, 'verifying');
    assert.deepEqual(final.task.leasePaths, ['check.js']);
    assert.deepEqual(final.task.executionProgress.map(item => item.status), Array(4).fill('completed'));
    assert.equal((await approve(store, 'released-owner', 'owner-released', 'prepare.js')).authorized, true);
    assert.deepEqual(store.getTask(taskKey), final.task);
  });
});

test('persists multiline executor output and bounds oversized results without losing the conclusion', async () => {
  await withFixture(async ({ repo, dataDir }) => {
    const store = new TaskRegistryStore({ dataDir });
    const execution = { kind: 'executor-plan', summary: 'Read report', tasks: [
      { title: 'Read report', prompt: 'Read the report.', files: ['README.md'], allowedTools: ['read_file'] }
    ] };
    await store.createTask(taskInput(repo, { taskKey: 'manager-long-result', paths: ['README.md'], execution }));
    await store.claimTask({ taskKey: 'manager-long-result', ownerChatId: 'chat-a', idempotencyKey: 'claim-long-result' });
    await store.recordExecutorProgress({ taskKey: 'manager-long-result', ownerChatId: 'chat-a', executorId: 'manager-long-result-1',
      status: 'running', idempotencyKey: 'long-result-start' });
    const rawResult = `BEGIN\n${'x'.repeat(8_500)}\nCONCLUSION`;
    const saved = await store.recordExecutorProgress({ taskKey: 'manager-long-result', ownerChatId: 'chat-a', executorId: 'manager-long-result-1',
      status: 'completed', idempotencyKey: 'long-result-complete', result: rawResult });
    const result = saved.task.executionProgress[0].result;
    assert.equal(saved.task.status, 'verifying');
    assert.ok(result.length <= 8_000);
    assert.ok(result.startsWith('BEGIN\n'));
    assert.ok(result.includes('executor output shortened'));
    assert.ok(result.endsWith('\nCONCLUSION'));
    assert.ok(!result.includes('\u0000'));
  });
});

test('completes a read-only executor plan after review only when scoped files remain unchanged', async () => {
  await withFixture(async ({ repo, dataDir }) => {
    fs.writeFileSync(path.join(repo, 'README.md'), 'Read-only fixture\n');
    const store = new TaskRegistryStore({ dataDir });
    const execution = { kind: 'executor-plan', summary: 'Inspect README', tasks: [
      { title: 'Read README', prompt: 'Read the first heading.', files: ['README.md'], allowedTools: ['read_file'] }
    ] };
    await store.createTask(taskInput(repo, { taskKey: 'manager-readonly-complete', paths: ['README.md'], execution }));
    await store.claimTask({ taskKey: 'manager-readonly-complete', ownerChatId: 'chat-a', idempotencyKey: 'claim-readonly-complete' });
    await store.recordExecutorProgress({ taskKey: 'manager-readonly-complete', ownerChatId: 'chat-a', executorId: 'manager-readonly-complete-1',
      status: 'running', idempotencyKey: 'readonly-complete-start', sessionId: 'worker-read-session' });
    const result = await store.recordExecutorProgress({ taskKey: 'manager-readonly-complete', ownerChatId: 'chat-a', executorId: 'manager-readonly-complete-1',
      status: 'completed', idempotencyKey: 'readonly-complete-result', sessionId: 'worker-read-session', result: 'README title',
      executionEvidence: { toolNames: ['read_file'], attemptedCount: 1, successfulCount: 1, failedCount: 0, allowedToolViolationCount: 0,
        failedReadCallFingerprints: ['a'.repeat(64)], recoveredReadCallFingerprints: ['a'.repeat(64)], failedToolCallFingerprints: [] } });
    const refs = [`executor-result:manager-readonly-complete-1:attempt-1`, 'check:read-only-scope-unchanged', 'review:accepted'];
    await store.updateCheckpoint({ taskKey: 'manager-readonly-complete', ownerChatId: 'chat-a', idempotencyKey: 'readonly-review',
      status: 'reviewing', nextAction: 'Complete the reviewed read-only result.', evidenceRefs: refs });
    const completed = await store.updateCheckpoint({ taskKey: 'manager-readonly-complete', ownerChatId: 'chat-a', idempotencyKey: 'readonly-complete',
      status: 'completed', nextAction: 'Read-only report completed.', evidenceRefs: refs });
    assert.equal(result.task.status, 'verifying');
    assert.deepEqual(result.task.executionProgress[0].executionEvidence.recoveredReadCallFingerprints, ['a'.repeat(64)]);
    assert.equal(completed.updated, true);
    assert.equal(completed.task.status, 'completed');
    assert.equal(completed.task.ownerChatId, null);

    await store.createTask(taskInput(repo, { taskKey: 'manager-readonly-drift', idempotencyKey: 'create-readonly-drift', paths: ['README.md'], execution }));
    await store.claimTask({ taskKey: 'manager-readonly-drift', ownerChatId: 'chat-a', idempotencyKey: 'claim-readonly-drift' });
    await store.recordExecutorProgress({ taskKey: 'manager-readonly-drift', ownerChatId: 'chat-a', executorId: 'manager-readonly-drift-1',
      status: 'running', idempotencyKey: 'readonly-drift-start' });
    await store.recordExecutorProgress({ taskKey: 'manager-readonly-drift', ownerChatId: 'chat-a', executorId: 'manager-readonly-drift-1',
      status: 'completed', idempotencyKey: 'readonly-drift-result', result: 'README title',
      executionEvidence: { toolNames: ['read_file'], attemptedCount: 1, successfulCount: 1, failedCount: 0, allowedToolViolationCount: 0 } });
    await store.updateCheckpoint({ taskKey: 'manager-readonly-drift', ownerChatId: 'chat-a', idempotencyKey: 'readonly-drift-review',
      status: 'reviewing', nextAction: 'Review unchanged scope.', evidenceRefs: [
        'executor-result:manager-readonly-drift-1:attempt-1', 'check:read-only-scope-unchanged', 'review:accepted'
      ] });
    fs.appendFileSync(path.join(repo, 'README.md'), 'Changed after read.\n');
    await assert.rejects(store.updateCheckpoint({ taskKey: 'manager-readonly-drift', ownerChatId: 'chat-a', idempotencyKey: 'readonly-drift-complete',
      status: 'completed', nextAction: 'Do not complete changed read-only work.', evidenceRefs: [
        'executor-result:manager-readonly-drift-1:attempt-1', 'check:read-only-scope-unchanged', 'review:accepted'
      ] }), /read-only task scope changed/);
  });
});

test('read-only check plans can finish without a commit but reject commits touching task-owned paths', async () => {
  await withFixture(async ({ repo, dataDir }) => {
    const file = path.join(repo, 'README.md');
    fs.writeFileSync(file, 'baseline\n');
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, '-c', 'user.name=OnlyChat Test', '-c', 'user.email=onlychat-test@example.invalid', 'add', 'README.md']);
    execFileSync('git', ['-C', repo, '-c', 'user.name=OnlyChat Test', '-c', 'user.email=onlychat-test@example.invalid', 'commit', '-qm', 'baseline']);
    const baseSha = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const store = new TaskRegistryStore({ dataDir });
    const execution = { kind: 'executor-plan', summary: 'Read source and run a bounded check', tasks: [
      { title: 'Read and check', prompt: 'Inspect the file and run its check.', files: ['README.md'],
        allowedTools: ['read_file', 'search_files', 'exec_command'] }
    ] };
    const evidenceRefs = ['executor-result:manager-check-only-1:attempt-1', 'check:read-only-scope-unchanged', 'review:accepted'];
    await store.createTask(taskInput(repo, { taskKey: 'manager-check-only', baseSha, paths: ['README.md'], execution,
      idempotencyKey: 'create-manager-check-only' }));
    await store.claimTask({ taskKey: 'manager-check-only', ownerChatId: 'manager', idempotencyKey: 'claim-manager-check-only' });
    await store.recordExecutorProgress({ taskKey: 'manager-check-only', ownerChatId: 'manager', executorId: 'manager-check-only-1',
      status: 'running', idempotencyKey: 'manager-check-only-running', sessionId: 'check-session' });
    await store.recordExecutorProgress({ taskKey: 'manager-check-only', ownerChatId: 'manager', executorId: 'manager-check-only-1',
      status: 'completed', idempotencyKey: 'manager-check-only-completed', sessionId: 'check-session', result: 'Read baseline and test passed.',
      executionEvidence: { toolNames: ['read_file', 'exec_command'], attemptedCount: 2, successfulCount: 2,
        failedCount: 0, allowedToolViolationCount: 0, disallowedToolNames: [] } });
    await store.updateCheckpoint({ taskKey: 'manager-check-only', ownerChatId: 'manager', status: 'reviewing',
      nextAction: 'Finish read-only check.', evidenceRefs, idempotencyKey: 'manager-check-only-review' });
    const completed = await store.updateCheckpoint({ taskKey: 'manager-check-only', ownerChatId: 'manager', status: 'completed',
      nextAction: 'Finished read-only check.', evidenceRefs, idempotencyKey: 'manager-check-only-finish' });
    assert.equal(completed.updated, true);

    await store.createTask(taskInput(repo, { taskKey: 'manager-check-commit-drift', baseSha, paths: ['README.md'], execution,
      idempotencyKey: 'create-manager-check-commit-drift' }));
    await store.claimTask({ taskKey: 'manager-check-commit-drift', ownerChatId: 'manager',
      idempotencyKey: 'claim-manager-check-commit-drift' });
    await store.recordExecutorProgress({ taskKey: 'manager-check-commit-drift', ownerChatId: 'manager',
      executorId: 'manager-check-commit-drift-1', status: 'running', idempotencyKey: 'manager-check-commit-drift-running' });
    fs.writeFileSync(file, 'committed change\n');
    execFileSync('git', ['-C', repo, 'add', 'README.md']);
    execFileSync('git', ['-C', repo, '-c', 'user.name=OnlyChat Test', '-c', 'user.email=onlychat-test@example.invalid', 'commit', '-qm', 'unexpected scoped commit']);
    fs.writeFileSync(file, 'baseline\n');
    await store.recordExecutorProgress({ taskKey: 'manager-check-commit-drift', ownerChatId: 'manager',
      executorId: 'manager-check-commit-drift-1', status: 'completed', idempotencyKey: 'manager-check-commit-drift-completed',
      result: 'Read and checked.', executionEvidence: { toolNames: ['read_file', 'exec_command'], attemptedCount: 2,
        successfulCount: 2, failedCount: 0, allowedToolViolationCount: 0, disallowedToolNames: [] } });
    const scopedRefs = ['executor-result:manager-check-commit-drift-1:attempt-1', 'check:read-only-scope-unchanged', 'review:accepted'];
    await store.updateCheckpoint({ taskKey: 'manager-check-commit-drift', ownerChatId: 'manager', status: 'reviewing',
      nextAction: 'Review read-only check.', evidenceRefs: scopedRefs, idempotencyKey: 'manager-check-commit-drift-review' });
    await assert.rejects(store.updateCheckpoint({ taskKey: 'manager-check-commit-drift', ownerChatId: 'manager', status: 'completed',
      nextAction: 'Finish read-only check.', evidenceRefs: scopedRefs, idempotencyKey: 'manager-check-commit-drift-finish' }),
    /task-owned path commit since the task base/u);
  });
});

test('keeps incomplete executor plans blocked with worker result and recovery action', async () => {
  await withFixture(async ({ repo, store }) => {
    const execution = { kind: 'executor-plan', summary: 'One slice', tasks: [
      { title: 'Read source', prompt: 'Inspect and report.', files: ['src'], allowedTools: ['read_file'] }
    ] };
    await store.createTask(taskInput(repo, { taskKey: 'manager-blocked', paths: ['src'], execution, idempotencyKey: 'create-manager-blocked' }));
    await store.claimTask({ taskKey: 'manager-blocked', ownerChatId: 'chat-a', idempotencyKey: 'claim-manager-blocked' });
    await store.recordExecutorProgress({ taskKey: 'manager-blocked', ownerChatId: 'chat-a', executorId: 'manager-blocked-1', status: 'running', idempotencyKey: 'blocked-start' });
    const blocked = await store.recordExecutorProgress({ taskKey: 'manager-blocked', ownerChatId: 'chat-a', executorId: 'manager-blocked-1', status: 'blocked', idempotencyKey: 'blocked-end', reason: 'Required tool approval was unavailable.' });
    assert.equal(blocked.task.status, 'blocked');
    assert.match(blocked.task.checkpoint.nextAction, /명시적으로 재개/);
    assert.equal(blocked.task.executionProgress[0].reason, 'Required tool approval was unavailable.');
    assert.equal(blocked.task.ownerChatId, null);
  });
});

test('BigBrother can retry one rejected read-only review in the same session and scope', async () => {
  await withFixture(async ({ repo, store }) => {
    const taskKey = 'review-correction';
    const execution = { kind: 'executor-plan', summary: 'Read scoped source and report evidence', tasks: [
      { title: 'Read source', prompt: 'Read the source and report the relevant evidence.', files: ['src.js'], allowedTools: ['read_file'] }
    ] };
    await store.createTask(taskInput(repo, { taskKey, creatorChatId: 'manager', paths: ['src.js'], execution,
      idempotencyKey: 'create-review-correction' }));
    await store.claimTask({ taskKey, ownerChatId: 'manager', idempotencyKey: 'claim-review-correction' });
    await store.recordExecutorProgress({ taskKey, ownerChatId: 'manager', executorId: `${taskKey}-1`, status: 'running',
      idempotencyKey: 'review-correction-running', sessionId: 'worker-session' });
    const executionEvidence = { toolNames: ['read_file'], attemptedCount: 1, successfulCount: 1, failedCount: 0,
      allowedToolViolationCount: 0, approvalBlockedCount: 0, disallowedToolNames: [] };
    await store.recordExecutorProgress({ taskKey, ownerChatId: 'manager', executorId: `${taskKey}-1`, status: 'completed',
      idempotencyKey: 'review-correction-completed', sessionId: 'worker-session', result: 'Initial read result', executionEvidence });
    await store.updateCheckpoint({ taskKey, ownerChatId: 'manager', status: 'reviewing', nextAction: 'Review result.',
      evidenceRefs: ['executor-result:review-correction-1:attempt-1', 'manager-review-attempt:1'],
      idempotencyKey: 'review-correction-reviewing' });

    const correction = await store.resumeExecutorPlan({ taskKey, ownerChatId: 'manager', reviewCorrection: true,
      reviewerFeedback: 'Name the verified function and explain its behavior.', idempotencyKey: 'review-correction-once' });
    assert.equal(correction.accepted, true);
    assert.equal(correction.reviewCorrection, true);
    assert.equal(correction.tasks[0].resumeSessionId, 'worker-session');
    assert.match(correction.tasks[0].validationFeedback, /verified function/u);
    const saved = store.getTask(taskKey);
    assert.equal(saved.status, 'executing');
    assert.equal(saved.reviewCorrectionAttempts, 1);
    assert.equal(saved.executionProgress[0].status, 'queued');
    assert.equal(saved.executionProgress[0].history[0].result, 'Initial read result');
    assert.equal(saved.executionProgress[0].sessionId, 'worker-session');
    assert.equal((await store.resumeExecutorPlan({ taskKey, ownerChatId: 'manager', reviewCorrection: true,
      reviewerFeedback: 'Repeat.', idempotencyKey: 'review-correction-twice' })).reason, 'review_claim_not_held');
  });
});

test('BigBrother can correct one rejected edit-plan review within the unchanged approved scope', async () => {
  await withFixture(async ({ repo, store }) => {
    const taskKey = 'edit-review-correction';
    const file = path.join(repo, 'src.js');
    fs.writeFileSync(file, 'before\n');
    const execution = { kind: 'executor-plan', summary: 'Edit and verify one file', tasks: [
      { title: 'Edit source', prompt: 'Edit the approved file and verify the change.', files: ['src.js'], allowedTools: ['read_file', 'edit_file'] }
    ] };
    await store.createTask(taskInput(repo, { taskKey, paths: ['src.js'], execution,
      idempotencyKey: 'create-edit-review-correction' }));
    await store.claimTask({ taskKey, ownerChatId: 'manager', idempotencyKey: 'claim-edit-review-correction' });
    const executorId = `${taskKey}-1`;
    await store.recordExecutorProgress({ taskKey, ownerChatId: 'manager', executorId, status: 'running',
      idempotencyKey: 'edit-review-correction-running', sessionId: 'edit-worker-session' });
    const context = { origin: 'only-chat-internal', originHostId: store.hostId, taskKey, ownerChatId: 'manager',
      repositoryPath: repo, allowedPaths: ['src.js'] };
    await runOwnedFileMutation({ strict: true, store, context, filePaths: [file],
      operation: async () => fs.writeFileSync(file, 'after approved edit\n') });
    const executionEvidence = { toolNames: ['read_file', 'edit_file'], attemptedCount: 2, successfulCount: 2,
      failedCount: 0, allowedToolViolationCount: 0, approvalBlockedCount: 0, disallowedToolNames: [] };
    await store.recordExecutorProgress({ taskKey, ownerChatId: 'manager', executorId, status: 'completed',
      idempotencyKey: 'edit-review-correction-completed', sessionId: 'edit-worker-session',
      result: 'Edited the approved file and ran its check.', executionEvidence });
    await store.updateCheckpoint({ taskKey, ownerChatId: 'manager', status: 'reviewing', nextAction: 'Review edit result.',
      evidenceRefs: [`executor-result:${executorId}:attempt-1`], idempotencyKey: 'edit-review-correction-reviewing' });

    const correction = await store.resumeExecutorPlan({ taskKey, ownerChatId: 'manager', reviewCorrection: true,
      reviewerFeedback: 'Clarify the changed behavior and rerun the existing check.',
      idempotencyKey: 'edit-review-correction-once' });
    assert.equal(correction.accepted, true);
    assert.equal(correction.tasks[0].resumeSessionId, 'edit-worker-session');
    assert.deepEqual(correction.tasks[0].files, ['src.js']);
    assert.deepEqual(correction.tasks[0].allowedTools, ['read_file', 'edit_file']);
    assert.match(correction.tasks[0].validationFeedback, /rerun the existing check/u);
    assert.equal(store.getTask(taskKey).reviewCorrectionAttempts, 1);
  });
});

test('rejects an edit-plan review correction after an out-of-band path change', async () => {
  await withFixture(async ({ repo, store }) => {
    const taskKey = 'edit-review-drift';
    const file = path.join(repo, 'src.js');
    fs.writeFileSync(file, 'before\n');
    const execution = { kind: 'executor-plan', summary: 'Edit one file', tasks: [
      { title: 'Edit source', prompt: 'Edit the approved file.', files: ['src.js'], allowedTools: ['edit_file'] }
    ] };
    await store.createTask(taskInput(repo, { taskKey, paths: ['src.js'], execution, idempotencyKey: 'create-edit-review-drift' }));
    await store.claimTask({ taskKey, ownerChatId: 'manager', idempotencyKey: 'claim-edit-review-drift' });
    const executorId = `${taskKey}-1`;
    await store.recordExecutorProgress({ taskKey, ownerChatId: 'manager', executorId, status: 'running',
      idempotencyKey: 'edit-review-drift-running', sessionId: 'edit-worker-session' });
    const context = { origin: 'only-chat-internal', originHostId: store.hostId, taskKey, ownerChatId: 'manager',
      repositoryPath: repo, allowedPaths: ['src.js'] };
    await runOwnedFileMutation({ strict: true, store, context, filePaths: [file],
      operation: async () => fs.writeFileSync(file, 'authorized edit\n') });
    await store.recordExecutorProgress({ taskKey, ownerChatId: 'manager', executorId, status: 'completed',
      idempotencyKey: 'edit-review-drift-completed', sessionId: 'edit-worker-session', result: 'Edited source.',
      executionEvidence: { toolNames: ['edit_file'], attemptedCount: 1, successfulCount: 1, failedCount: 0,
        allowedToolViolationCount: 0, approvalBlockedCount: 0, disallowedToolNames: [] } });
    await store.updateCheckpoint({ taskKey, ownerChatId: 'manager', status: 'reviewing', nextAction: 'Review edit.',
      evidenceRefs: [`executor-result:${executorId}:attempt-1`], idempotencyKey: 'edit-review-drift-reviewing' });
    fs.writeFileSync(file, 'external change\n');

    const correction = await store.resumeExecutorPlan({ taskKey, ownerChatId: 'manager', reviewCorrection: true,
      reviewerFeedback: 'Fix the review finding.', idempotencyKey: 'edit-review-drift-correction' });
    assert.equal(correction.accepted, false);
    assert.equal(correction.reason, 'path_content_changed');
    assert.equal(store.getTask(taskKey).reviewCorrectionAttempts || 0, 0);
  });
});

test('resumes only incomplete executors, preserves attempt history, and recovers expired running work', async () => {
  await withFixture(async ({ repo, dataDir }) => {
    let now = Date.parse('2026-11-03T04:00:00.000Z');
    const store = new TaskRegistryStore({ dataDir, clock: () => now });
    const execution = { kind: 'executor-plan', summary: 'Recover slices', tasks: [
      { title: 'Core', prompt: 'Core slice.', files: ['src/core'], allowedTools: ['read_file'] },
      { title: 'UI', prompt: 'UI slice.', files: ['src/ui'], allowedTools: ['read_file'] },
      { title: 'Tests', prompt: 'Test slice.', files: ['tests'], allowedTools: ['read_file'] }
    ] };
    await store.createTask(taskInput(repo, { taskKey: 'resume-plan', creatorChatId: 'creator', paths: ['src/core', 'src/ui', 'tests'], execution, idempotencyKey: 'create-resume-plan' }));
    await store.claimTask({ taskKey: 'resume-plan', ownerChatId: 'creator', idempotencyKey: 'claim-resume-plan' });
    for (const [index, status] of [[1, 'completed'], [2, 'blocked'], [3, 'completed']]) {
      const executorId = `resume-plan-${index}`;
      await store.recordExecutorProgress({ taskKey: 'resume-plan', ownerChatId: 'creator', executorId, status: 'running', idempotencyKey: `resume-initial-start-${index}` });
      await store.recordExecutorProgress({ taskKey: 'resume-plan', ownerChatId: 'creator', executorId, status,
        idempotencyKey: `resume-initial-end-${index}`, sessionId: `session-${index}`,
        result: index === 2 ? 'Partial UI notes to retain.' : `Finished ${index}.`, reason: index === 2 ? 'Approval unavailable.' : '' });
    }
    assert.equal(store.getTask('resume-plan').status, 'blocked');
    const resumed = await store.resumeExecutorPlan({ taskKey: 'resume-plan', ownerChatId: 'resume-chat', idempotencyKey: 'resume-blocked-plan' });
    assert.equal(resumed.accepted, true);
    assert.equal(resumed.ownerChatId, 'resume-chat');
    assert.deepEqual(resumed.tasks.map(item => item.id), ['resume-plan-2']);
    const afterResume = store.getTask('resume-plan');
    assert.equal(afterResume.creatorChatId, 'creator');
    assert.equal(afterResume.lastUpdatedByChatId, 'resume-chat');
    assert.equal(afterResume.executionProgress[0].status, 'completed');
    assert.equal(afterResume.executionProgress[2].status, 'completed');
    assert.equal(afterResume.executionProgress[1].status, 'queued');
    assert.equal(afterResume.executionProgress[1].history[0].result, 'Partial UI notes to retain.');
    assert.equal(afterResume.executionProgress[1].history[0].reason, 'Approval unavailable.');

    const duplicate = await store.resumeExecutorPlan({ taskKey: 'resume-plan', ownerChatId: 'resume-chat', idempotencyKey: 'resume-blocked-plan' });
    assert.equal(duplicate.replayed, true);
    assert.equal((await store.resumeExecutorPlan({ taskKey: 'resume-plan', ownerChatId: 'creator', idempotencyKey: 'resume-while-live' })).reason, 'task_still_leased');

    await store.recordExecutorProgress({ taskKey: 'resume-plan', ownerChatId: 'resume-chat', executorId: 'resume-plan-2', status: 'running', idempotencyKey: 'resume-second-start', sessionId: 'session-retry' });
    now += 16 * 60_000;
    const lateResult = await store.recordExecutorProgress({ taskKey: 'resume-plan', ownerChatId: 'resume-chat', executorId: 'resume-plan-2', status: 'completed', idempotencyKey: 'resume-second-late-result', result: 'Late result' });
    assert.equal(lateResult.reason, 'claim_not_held');
    const recovered = await store.resumeExecutorPlan({ taskKey: 'resume-plan', ownerChatId: 'resume-chat', idempotencyKey: 'resume-expired-running' });
    assert.equal(recovered.accepted, true);
    assert.deepEqual(recovered.tasks.map(item => item.id), ['resume-plan-2']);
    const recoveredRecord = new TaskRegistryStore({ dataDir, clock: () => now }).getTask('resume-plan');
    assert.equal(recoveredRecord.creatorChatId, 'creator');
    assert.equal(recoveredRecord.ownerChatId, 'resume-chat');
    assert.equal(recoveredRecord.lastUpdatedByChatId, 'resume-chat');
    assert.equal(recoveredRecord.lastUpdatedByHostId, store.hostId);
    assert.deepEqual(recoveredRecord.executionProgress[1].history.map(entry => entry.status), ['blocked', 'interrupted']);
    assert.equal(recoveredRecord.executionProgress[1].history[0].result, 'Partial UI notes to retain.');
  });
});

test('blocking a plan before executor start settles queued rows and keeps them resumable', async () => {
  await withFixture(async ({ repo, dataDir, store }) => {
    const taskKey = 'block-before-executor-start';
    const execution = { kind: 'executor-plan', summary: 'Run one checked slice', tasks: [
      { title: 'Read source', prompt: 'Read the assigned source.', files: ['src/core/example.js'], allowedTools: ['read_file'] }
    ] };
    await store.createTask(taskInput(repo, { taskKey, execution, idempotencyKey: 'create-block-before-start' }));
    await store.claimTask({ taskKey, ownerChatId: 'creator-chat', idempotencyKey: 'claim-block-before-start' });

    const blocked = await store.updateCheckpoint({ taskKey, ownerChatId: 'creator-chat', status: 'blocked',
      nextAction: 'Resolve the provider issue, then resume.', blocker: 'No approved provider is available.',
      evidenceRefs: [], idempotencyKey: 'block-before-start' });
    assert.equal(blocked.updated, true);
    assert.equal(blocked.task.status, 'blocked');
    assert.equal(blocked.task.executionProgress[0].status, 'blocked');
    assert.equal(blocked.task.executionProgress[0].reason, 'No approved provider is available.');
    assert.equal(blocked.task.executionProgress[0].attempt, 0);

    const resumed = await store.resumeExecutorPlan({ taskKey, ownerChatId: 'resume-chat', idempotencyKey: 'resume-after-before-start-block' });
    assert.equal(resumed.accepted, true);
    assert.equal(resumed.tasks.length, 1);
    const task = store.getTask(taskKey);
    assert.equal(task.status, 'claimed');
    assert.equal(task.executionProgress[0].status, 'queued');
    assert.equal(task.executionProgress[0].history[0].status, 'blocked');
    assert.equal(task.executionProgress[0].history[0].reason, 'No approved provider is available.');
  });
});

test('does not clear a task lease while an executor is still running', async () => {
  await withFixture(async ({ repo, store }) => {
    const taskKey = 'block-while-executor-running';
    const execution = { kind: 'executor-plan', summary: 'Run one checked slice', tasks: [
      { title: 'Read source', prompt: 'Read the assigned source.', files: ['src/core/example.js'], allowedTools: ['read_file'] }
    ] };
    await store.createTask(taskInput(repo, { taskKey, execution, idempotencyKey: 'create-block-while-running' }));
    await store.claimTask({ taskKey, ownerChatId: 'creator-chat', idempotencyKey: 'claim-block-while-running' });
    await store.updateCheckpoint({ taskKey, ownerChatId: 'creator-chat', status: 'executing',
      nextAction: 'Run the assigned executor.', evidenceRefs: [], idempotencyKey: 'start-plan-before-running-test' });
    await store.recordExecutorProgress({ taskKey, ownerChatId: 'creator-chat', executorId: `${taskKey}-1`,
      status: 'running', sessionId: 'running-executor-session', idempotencyKey: 'start-running-executor' });

    await assert.rejects(store.updateCheckpoint({ taskKey, ownerChatId: 'creator-chat', status: 'blocked',
      nextAction: 'Resume after inspection.', blocker: 'A sibling worker failed.', evidenceRefs: [],
      idempotencyKey: 'block-running-executor' }), /executor is still running/);
    const task = store.getTask(taskKey);
    assert.equal(task.status, 'executing');
    assert.equal(task.ownerChatId, 'creator-chat');
    assert.equal(task.executionProgress[0].status, 'running');
  });
});

test('automatic BBS recovery is local, read-only, and permanently bounded to one persisted attempt', async () => {
  await withFixture(async ({ repo, dataDir }) => {
    let now = Date.parse('2026-11-15T02:00:00.000Z');
    fs.writeFileSync(path.join(repo, 'README.md'), 'stable input\n');
    fs.writeFileSync(path.join(repo, 'COMMAND.md'), 'stable input\n');
    const store = new TaskRegistryStore({ dataDir, clock: () => now });
    const execution = { kind: 'executor-plan', summary: 'Read one file', tasks: [
      { title: 'Read README', prompt: 'Read README.md', files: ['README.md'], allowedTools: ['read_file', 'search_files'] }
    ] };
    await store.createTask(taskInput(repo, { taskKey: 'automatic-read-only-recovery', creatorChatId: 'creator',
      paths: ['README.md'], execution, idempotencyKey: 'create-automatic-read-only-recovery' }));
    await store.claimTask({ taskKey: 'automatic-read-only-recovery', ownerChatId: 'creator', leaseMs: 30_000,
      idempotencyKey: 'claim-automatic-read-only-recovery' });
    await store.recordExecutorProgress({ taskKey: 'automatic-read-only-recovery', ownerChatId: 'creator',
      executorId: 'automatic-read-only-recovery-1', status: 'running', idempotencyKey: 'automatic-read-recovery-start' });
    now += 30_001;

    const resumed = await store.resumeExecutorPlan({ taskKey: 'automatic-read-only-recovery', ownerChatId: 'creator',
      leaseMs: 30_000, automaticRecovery: true, idempotencyKey: 'automatic-read-recovery-once' });
    assert.equal(resumed.accepted, true);
    assert.equal(store.getTask('automatic-read-only-recovery').checkpoint.evidenceRefs.includes('bbs-auto-recovery:1'), true);
    assert.deepEqual(resumed.tasks.map(item => item.id), ['automatic-read-only-recovery-1']);

    now += 30_001;
    const repeated = await store.resumeExecutorPlan({ taskKey: 'automatic-read-only-recovery', ownerChatId: 'creator',
      automaticRecovery: true, idempotencyKey: 'automatic-read-recovery-twice' });
    assert.equal(repeated.accepted, false);
    assert.equal(repeated.reason, 'automatic_recovery_exhausted');

    const mutatingPlan = { kind: 'executor-plan', summary: 'Read then execute a command', tasks: [
      { title: 'Read command', prompt: 'Read COMMAND.md', files: ['COMMAND.md'], allowedTools: ['read_file', 'exec_command'] }
    ] };
    await store.createTask(taskInput(repo, { taskKey: 'automatic-mutating-recovery', creatorChatId: 'creator',
      paths: ['COMMAND.md'], execution: mutatingPlan, idempotencyKey: 'create-automatic-mutating-recovery' }));
    await store.claimTask({ taskKey: 'automatic-mutating-recovery', ownerChatId: 'creator', leaseMs: 30_000,
      idempotencyKey: 'claim-automatic-mutating-recovery' });
    await store.recordExecutorProgress({ taskKey: 'automatic-mutating-recovery', ownerChatId: 'creator',
      executorId: 'automatic-mutating-recovery-1', status: 'running', idempotencyKey: 'automatic-mutating-recovery-start' });
    now += 30_001;
    const refused = await store.resumeExecutorPlan({ taskKey: 'automatic-mutating-recovery', ownerChatId: 'creator',
      automaticRecovery: true, idempotencyKey: 'automatic-mutating-recovery-attempt' });
    assert.equal(refused.accepted, false);
    assert.equal(refused.reason, 'automatic_recovery_not_safe');
  });
});

test('resumes an expired verifying plan while preserving the live lease and path checks', async () => {
  await withFixture(async ({ repo, dataDir }) => {
    let now = Date.parse('2026-11-03T04:00:00.000Z');
    const store = new TaskRegistryStore({ dataDir, clock: () => now });
    const execution = { kind: 'executor-plan', summary: 'Verify remaining work', tasks: [
      { title: 'Finish verification', prompt: 'Complete the saved verification step.', files: ['src'], allowedTools: ['read_file'] }
    ] };
    await store.createTask(taskInput(repo, { taskKey: 'resume-verifying', paths: ['src'], execution, idempotencyKey: 'create-resume-verifying' }));
    await store.claimTask({ taskKey: 'resume-verifying', ownerChatId: 'old-owner', idempotencyKey: 'claim-resume-verifying', leaseMs: 30_000 });
    await store.updateCheckpoint({ taskKey: 'resume-verifying', ownerChatId: 'old-owner', idempotencyKey: 'resume-verifying-executing',
      status: 'executing', nextAction: 'Finish the saved verification step.' });
    await store.updateCheckpoint({ taskKey: 'resume-verifying', ownerChatId: 'old-owner', idempotencyKey: 'resume-verifying-check',
      status: 'verifying', nextAction: 'Verify the saved plan.' });

    const stillLeased = await store.resumeExecutorPlan({ taskKey: 'resume-verifying', ownerChatId: 'new-owner', idempotencyKey: 'resume-verifying-too-early' });
    assert.equal(stillLeased.reason, 'task_still_leased');
    assert.equal(store.getTask('resume-verifying').ownerChatId, 'old-owner');

    now += 31_000;
    const resumed = await store.resumeExecutorPlan({ taskKey: 'resume-verifying', ownerChatId: 'new-owner', idempotencyKey: 'resume-verifying-expired' });
    assert.equal(resumed.accepted, true);
    assert.equal(resumed.status, 'claimed');
    assert.deepEqual(resumed.tasks.map(item => item.id), ['resume-verifying-1']);
    const saved = new TaskRegistryStore({ dataDir, clock: () => now }).getTask('resume-verifying');
    assert.equal(saved.status, 'claimed');
    assert.equal(saved.ownerChatId, 'new-owner');
    assert.deepEqual(saved.leasePaths, ['src']);
    assert.equal(saved.executionProgress[0].status, 'queued');
  });
});

test('allows only one concurrent owner and rejects overlapping active path scopes', async () => {
  await withFixture(async ({ repo, store }) => {
    await store.createTask(taskInput(repo, { idempotencyKey: 'create-race' }));
    const [left, right] = await Promise.all([
      store.claimTask({ taskKey: 'slice-1', ownerChatId: 'chat-a', idempotencyKey: 'claim-a' }),
      store.claimTask({ taskKey: 'slice-1', ownerChatId: 'chat-b', idempotencyKey: 'claim-b' })
    ]);
    assert.equal([left, right].filter(result => result.accepted).length, 1);
    assert.equal([left, right].filter(result => result.reason === 'owned_by_other_chat').length, 1);

    await store.createTask(taskInput(repo, { taskKey: 'slice-2', paths: ['src/core'], idempotencyKey: 'create-2' }));
    const conflict = await store.claimTask({ taskKey: 'slice-2', ownerChatId: 'chat-c', idempotencyKey: 'claim-2' });
    assert.equal(conflict.accepted, false);
    assert.equal(conflict.reason, 'path_scope_conflict');
  });
});

test('allows exactly one task owner when separate processes claim the same task at once', async () => {
  await withFixture(async ({ root, repo, dataDir, store }) => {
    await store.createTask(taskInput(repo, { idempotencyKey: 'create-process-race' }));
    const sameTaskResults = await raceProcessClaims({ root, repo, dataDir, store, name: 'same-task', claims: [
      { taskKey: 'slice-1', ownerChatId: 'chat-process-a', idempotencyKey: 'claim-process-a' },
      { taskKey: 'slice-1', ownerChatId: 'chat-process-b', idempotencyKey: 'claim-process-b' }
    ] });
    assert.equal(sameTaskResults.filter(result => result.accepted).length, 1);
    assert.equal(sameTaskResults.filter(result => result.reason === 'owned_by_other_chat').length, 1);
    assert.equal(store.getTask('slice-1').ownerChatId, sameTaskResults.find(result => result.accepted).ownerChatId);

    await store.createTask(taskInput(repo, { taskKey: 'overlap-a', paths: ['src/shared.js'], idempotencyKey: 'create-overlap-a' }));
    await store.createTask(taskInput(repo, { taskKey: 'overlap-b', paths: ['src/shared.js'], idempotencyKey: 'create-overlap-b' }));
    const overlapResults = await raceProcessClaims({ root, repo, dataDir, store, name: 'overlapping-paths', claims: [
      { taskKey: 'overlap-a', ownerChatId: 'chat-path-a', idempotencyKey: 'claim-path-a' },
      { taskKey: 'overlap-b', ownerChatId: 'chat-path-b', idempotencyKey: 'claim-path-b' }
    ] });
    const accepted = overlapResults.find(result => result.accepted);
    const rejected = overlapResults.find(result => !result.accepted);
    assert.ok(accepted);
    assert.equal(rejected.reason, 'path_scope_conflict');
    assert.equal(rejected.blockingTaskKey, accepted.taskKey);
    assert.equal([store.getTask('overlap-a'), store.getTask('overlap-b')].filter(task => task.ownerChatId).length, 1);
  });
});

test('permits disjoint scopes and lets an expired lease be reclaimed without implying completion', async () => {
  await withFixture(async ({ repo, dataDir }) => {
    let now = Date.parse('2026-11-03T00:00:00.000Z');
    const store = new TaskRegistryStore({ dataDir, clock: () => now });
    await createAndClaim(store, repo, 'task-a', 'chat-a');
    await store.createTask(taskInput(repo, { taskKey: 'task-b', paths: ['tests'], idempotencyKey: 'create-task-b' }));
    assert.equal((await store.claimTask({ taskKey: 'task-b', ownerChatId: 'chat-b', idempotencyKey: 'claim-task-b' })).accepted, true);

    now += 3 * 60_000;
    const takeover = await store.claimTask({ taskKey: 'task-a', ownerChatId: 'chat-c', idempotencyKey: 'claim-takeover' });
    assert.equal(takeover.accepted, true);
    assert.equal(takeover.previousStatus, 'claimed');
    assert.equal(store.getTask('task-a').status, 'claimed');
    assert.equal(store.getTask('task-a').ownerChatId, 'chat-c');
  });
});

test('reconciles an expired task to blocked without rebasing changed ownership snapshots', async () => {
  await withFixture(async ({ repo, dataDir }) => {
    let now = Date.parse('2026-11-03T00:00:00.000Z');
    const store = new TaskRegistryStore({ dataDir, clock: () => now });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const file = path.join(repo, 'src', 'owned.js');
    fs.writeFileSync(file, 'original\n');
    await store.createTask(taskInput(repo, { taskKey: 'expired-drift', paths: ['src/owned.js'], idempotencyKey: 'create-expired-drift' }));
    await store.claimTask({ taskKey: 'expired-drift', ownerChatId: 'old-owner', idempotencyKey: 'claim-expired-drift', leaseMs: 30_000 });
    const originalHash = store.getTask('expired-drift').ownership.scopes[0].expected.sha256;
    fs.writeFileSync(file, 'changed after claim\n');
    now += 31_000;

    const reconciled = await store.reconcileExpiredTask({
      taskKey: 'expired-drift', actorChatId: 'reconciler', idempotencyKey: 'reconcile-expired-drift',
      blocker: 'The prior owner lease expired.', nextAction: 'Review changed paths before creating a fresh task.'
    });
    assert.equal(reconciled.reconciled, true);
    assert.deepEqual(reconciled.changedPaths, ['src/owned.js']);
    assert.equal(reconciled.previousOwnerChatId, 'old-owner');
    assert.equal(reconciled.task.status, 'blocked');
    assert.equal(reconciled.task.ownerChatId, null);
    assert.equal(reconciled.task.leaseExpiresAt, null);
    assert.match(reconciled.task.checkpoint.blocker, /Original ownership hashes remain unchanged/u);
    assert.equal(reconciled.task.ownership.scopes[0].initial.sha256, originalHash);
    assert.equal(reconciled.task.ownership.scopes[0].expected.sha256, originalHash);
    assert.deepEqual(await store.claimTask({ taskKey: 'expired-drift', ownerChatId: 'new-owner', idempotencyKey: 'claim-after-reconcile' }).then(result => result), {
      accepted: false, reason: 'path_content_changed', taskKey: 'expired-drift', changedPaths: ['src/owned.js'], revision: reconciled.task.revision
    });
  });
});

test('blocks orphaned child progress on expired task reconciliation and preserves settled children', async () => {
  await withFixture(async ({ repo, dataDir }) => {
    let now = Date.parse('2026-11-03T00:00:00.000Z');
    const store = new TaskRegistryStore({ dataDir, clock: () => now });
    const taskKey = 'expired-child-progress';
    const settledPath = 'src/settled.js';
    const orphanedPath = 'src/orphaned.js';
    const executionEvidence = {
      toolNames: ['read_file'], attemptedCount: 1, successfulCount: 1, failedCount: 0,
      allowedToolViolationCount: 0, disallowedToolNames: [], failedToolCallFingerprints: []
    };
    await store.createTask(taskInput(repo, {
      taskKey, idempotencyKey: 'create-expired-child-progress', paths: [settledPath, orphanedPath],
      execution: { kind: 'executor-plan', summary: 'Reconcile expired children', tasks: [
        { title: 'Settled child', prompt: 'Read the scoped file.', files: [settledPath], allowedTools: ['read_file'] },
        { title: 'Orphaned child', prompt: 'Read the scoped file.', files: [orphanedPath], allowedTools: ['read_file'] }
      ] }
    }));
    await store.claimTask({ taskKey, ownerChatId: 'old-owner', idempotencyKey: 'claim-expired-child-progress', leaseMs: 30_000 });
    await store.recordExecutorProgress({ taskKey, ownerChatId: 'old-owner', executorId: `${taskKey}-1`,
      status: 'running', sessionId: 'ses_settled_12345678', idempotencyKey: 'start-settled-child' });
    await store.recordExecutorProgress({ taskKey, ownerChatId: 'old-owner', executorId: `${taskKey}-1`,
      status: 'completed', sessionId: 'ses_settled_12345678', result: 'completed before lease expiry', executionEvidence,
      idempotencyKey: 'complete-settled-child' });
    await store.recordExecutorProgress({ taskKey, ownerChatId: 'old-owner', executorId: `${taskKey}-2`,
      status: 'running', sessionId: null, idempotencyKey: 'start-orphaned-child' });
    const settledBefore = store.getTask(taskKey).executionProgress[0];
    now += 31_000;

    const reconciled = await store.reconcileExpiredTask({ taskKey, actorChatId: 'reconciler',
      idempotencyKey: 'reconcile-expired-child-progress', blocker: 'The prior owner lease expired.',
      nextAction: 'Review the orphaned child before resuming.' });

    assert.equal(reconciled.reconciled, true);
    assert.equal(reconciled.task.status, 'blocked');
    assert.deepEqual(reconciled.task.executionProgress[0], settledBefore);
    const orphaned = reconciled.task.executionProgress[1];
    assert.equal(orphaned.status, 'blocked');
    assert.equal(orphaned.reason, 'The prior owner lease expired.');
    assert.equal(orphaned.sessionId, null);
    assert.equal(orphaned.result, '');
    assert.equal(orphaned.error, '');
    assert.equal(orphaned.executionEvidence, null);
    assert.equal(orphaned.updatedAt, reconciled.task.updatedAt);
    assert.equal(reconciled.task.ownership.scopes[0].expected.sha256,
      reconciled.task.ownership.scopes[0].initial.sha256);
    const persisted = new TaskRegistryStore({ dataDir, clock: () => now }).getTask(taskKey);
    assert.equal(persisted.status, 'blocked');
    assert.equal(persisted.executionProgress[1].status, 'blocked');
    assert.equal(persisted.executionProgress[1].executionEvidence, null);
  });
});

test('reconciles an expired task to blocked when its repository root has disappeared', async () => {
  await withFixture(async ({ root, repo, dataDir }) => {
    let now = Date.parse('2026-11-03T00:00:00.000Z');
    const store = new TaskRegistryStore({ dataDir, clock: () => now });
    fs.writeFileSync(path.join(repo, 'README.md'), 'Original source.\n');
    await store.createTask(taskInput(repo, { taskKey: 'expired-missing-root', paths: ['README.md'], idempotencyKey: 'create-expired-missing-root' }));
    await store.claimTask({ taskKey: 'expired-missing-root', ownerChatId: 'old-owner', idempotencyKey: 'claim-expired-missing-root', leaseMs: 30_000 });
    await store.updateCheckpoint({ taskKey: 'expired-missing-root', ownerChatId: 'old-owner', idempotencyKey: 'start-expired-missing-root',
      status: 'executing', nextAction: 'Run the assigned work.' });
    await store.updateCheckpoint({ taskKey: 'expired-missing-root', ownerChatId: 'old-owner', idempotencyKey: 'verify-expired-missing-root',
      status: 'verifying', nextAction: 'Review persisted execution results.' });
    const originalHash = store.getTask('expired-missing-root').ownership.scopes[0].expected.sha256;
    fs.rmSync(repo, { recursive: true, force: true });
    now += 31_000;

    const reconciled = await store.reconcileExpiredTask({ taskKey: 'expired-missing-root', actorChatId: 'reconciler',
      idempotencyKey: 'reconcile-expired-missing-root', blocker: 'The prior owner lease expired.',
      nextAction: 'Restore the repository or create a new task with verified source.' });
    assert.equal(reconciled.reconciled, true);
    assert.deepEqual(reconciled.changedPaths, ['README.md']);
    assert.equal(reconciled.task.status, 'blocked');
    assert.equal(reconciled.task.ownerChatId, null);
    assert.match(reconciled.task.checkpoint.blocker, /Changed owned paths: README\.md/u);
    assert.equal(reconciled.task.ownership.scopes[0].expected.sha256, originalHash);
    assert.equal(fs.existsSync(path.join(root, 'repo')), false);
  });
});

test('rejects changed file content before claim and preserves the original SHA snapshot', async () => {
  await withFixture(async ({ repo, store }) => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const file = path.join(repo, 'src', 'owned.js');
    fs.writeFileSync(file, 'original\n');
    await store.createTask(taskInput(repo, { taskKey: 'hash-drift', paths: ['src/owned.js'], idempotencyKey: 'create-hash-drift' }));
    const original = store.getTask('hash-drift').ownership.scopes[0].initial.sha256;
    fs.writeFileSync(file, 'changed before claim\n');
    const claim = await store.claimTask({ taskKey: 'hash-drift', ownerChatId: 'chat-a', idempotencyKey: 'claim-hash-drift' });
    assert.equal(claim.accepted, false);
    assert.equal(claim.reason, 'path_content_changed');
    assert.deepEqual(claim.changedPaths, ['src/owned.js']);
    const preserved = store.getTask('hash-drift').ownership.scopes[0];
    assert.equal(preserved.initial.sha256, original);
    assert.equal(preserved.expected.sha256, original);
    assert.equal(preserved.lastWriterChatId, null);
  });
});

test('authorizes only the internal owner and exact subpath, then records the new hash', async () => {
  await withFixture(async ({ repo, store }) => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const file = path.join(repo, 'src', 'owned.js');
    fs.writeFileSync(file, 'original\n');
    await store.createTask(taskInput(repo, { taskKey: 'hash-write', paths: ['src'], idempotencyKey: 'create-hash-write' }));
    await store.claimTask({ taskKey: 'hash-write', ownerChatId: 'chat-a', idempotencyKey: 'claim-hash-write' });
    const context = {
      origin: 'only-chat-internal', originHostId: store.hostId,
      taskKey: 'hash-write', ownerChatId: 'chat-a', repositoryPath: repo,
      allowedPaths: ['src/owned.js']
    };
    assert.equal((await store.authorizeFileMutation({ ...context, originHostId: 'f86ce49e-c2b6-4aa0-a691-d2c66bd42b87', filePaths: [file] })).reason, 'unverified_only_chat_origin');
    assert.equal((await store.authorizeFileMutation({ ...context, ownerChatId: 'other-chat', filePaths: [file] })).reason, 'active_owner_lease_required');
    assert.equal(store.getTask('hash-write').ownership.events.at(-1).action, 'denied_write');
    assert.equal(store.getTask('hash-write').ownership.events.at(-1).reason, 'active_owner_lease_required');
    if (process.platform === 'win32') {
      for (const invalid of [file + ':alternate', file + '.', '\\\\?\\' + file, 'src\\owned.js']) {
        await assert.rejects(store.authorizeFileMutation({ ...context, filePaths: [invalid] }), /file path is invalid/u);
      }
      await assert.rejects(store.authorizeFileMutation({ ...context, filePaths: [path.join(repo, '..', 'other.js')] }),
        /inside the repository/u);
    }
    await assert.rejects(runOwnedFileMutation({ strict: true, store, context: { ...context, taskKey: 'hash-write' }, filePaths: [file],
      operation: async () => { throw new Error('simulated write failure'); } }), /simulated write failure/u);
    assert.equal(store.getTask('hash-write').ownership.events.at(-1).action, 'failed_write');
    assert.equal(store.getTask('hash-write').ownership.events.at(-1).reason, 'mutation_operation_failed');
    assert.equal((await store.authorizeFileMutation({ ...context, filePaths: [path.join(repo, 'src', 'sibling.js')] })).reason, 'exact_path_not_leased');

    const allowed = await store.authorizeFileMutation({ ...context, filePaths: [file] });
    assert.equal(allowed.authorized, true);
    fs.writeFileSync(file, 'written by owner\n');
    const recorded = await store.recordFileMutation({ ...context, filePaths: [file], beforeSnapshots: allowed.snapshots });
    assert.equal(recorded.updated, true);
    const scope = store.getTask('hash-write').ownership.scopes[0];
    assert.notEqual(scope.expected.sha256, scope.initial.sha256);
    assert.equal(scope.lastWriterChatId, 'chat-a');
    assert.equal(store.getTask('hash-write').ownership.events.at(-1).action, 'authorized_write');
    assert.equal((await store.authorizeFileMutation({ ...context, filePaths: [file] })).authorized, true);
  });
});

test('does not resume an interrupted executor after a scoped file changed', async () => {
  await withFixture(async ({ repo, dataDir }) => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const file = path.join(repo, 'src', 'owned.js');
    fs.writeFileSync(file, 'before\n');
    const store = new TaskRegistryStore({ dataDir });
    const execution = { kind: 'executor-plan', summary: 'Resume guarded task', tasks: [
      { title: 'Edit owned file', prompt: 'Edit only the file.', files: ['src/owned.js'], allowedTools: ['edit_file'] }
    ] };
    await store.createTask(taskInput(repo, { taskKey: 'resume-hash-drift', paths: ['src/owned.js'], execution, idempotencyKey: 'create-resume-hash-drift' }));
    await store.claimTask({ taskKey: 'resume-hash-drift', ownerChatId: 'chat-a', idempotencyKey: 'claim-resume-hash-drift' });
    await store.recordExecutorProgress({ taskKey: 'resume-hash-drift', ownerChatId: 'chat-a', executorId: 'resume-hash-drift-1', status: 'running', idempotencyKey: 'resume-hash-running' });
    await store.recordExecutorProgress({ taskKey: 'resume-hash-drift', ownerChatId: 'chat-a', executorId: 'resume-hash-drift-1', status: 'blocked', reason: 'simulated interruption', idempotencyKey: 'resume-hash-blocked' });
    fs.writeFileSync(file, 'external change after interruption\n');
    const resumed = await store.resumeExecutorPlan({ taskKey: 'resume-hash-drift', ownerChatId: 'chat-b', idempotencyKey: 'resume-hash-drift-retry' });
    assert.equal(resumed.accepted, false);
    assert.equal(resumed.reason, 'path_content_changed');
    assert.deepEqual(resumed.changedPaths, ['src/owned.js']);
    assert.equal(store.getTask('resume-hash-drift').ownerChatId, null);
  });
});

test('rejects symbolic links in a reserved ownership scope', async () => {
  await withFixture(async ({ root, repo, store }) => {
    const outside = path.join(root, 'outside-owned.js');
    fs.writeFileSync(outside, 'outside\n');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.symlinkSync(outside, path.join(repo, 'src', 'escape.js'));
    await assert.rejects(store.createTask(taskInput(repo, {
      taskKey: 'symlink-scope', paths: ['src'], idempotencyKey: 'create-symlink-scope'
    })), /symbolic link/);
    fs.rmSync(outside, { force: true });
  });
});

test('partial resume preserves blocker provenance while queuing a disjoint executor', async () => {
  await withFixture(async ({ repo, dataDir }) => {
    let now = Date.parse('2026-11-03T00:00:00.000Z');
    const store = new TaskRegistryStore({ dataDir, clock: () => now });
    const execution = { kind: 'executor-plan', summary: 'Continue independent work', tasks: [
      { title: 'Shared path', prompt: 'Update the shared file.', files: ['src/shared.js'], allowedTools: ['read_file'] },
      { title: 'Independent path', prompt: 'Continue the unrelated file.', files: ['src/independent.js'], allowedTools: ['read_file'] }
    ] };
    await store.createTask(taskInput(repo, { taskKey: 'partial-resume', creatorChatId: 'request-chat', paths: ['src'],
      execution, idempotencyKey: 'create-partial-resume' }));
    await store.claimTask({ taskKey: 'partial-resume', ownerChatId: 'request-chat', idempotencyKey: 'claim-partial-resume' });
    await store.recordExecutorProgress({ taskKey: 'partial-resume', ownerChatId: 'request-chat', executorId: 'partial-resume-1',
      status: 'running', idempotencyKey: 'shared-start' });
    await store.recordExecutorProgress({ taskKey: 'partial-resume', ownerChatId: 'request-chat', executorId: 'partial-resume-1',
      status: 'blocked', reason: 'Previous chat stopped here.', idempotencyKey: 'shared-blocked' });

    now += 3 * 60_000;
    await store.createTask(taskInput(repo, { taskKey: 'path-owner', title: 'Other chat work', creatorChatId: 'other-source-chat',
      paths: ['src/shared.js'], idempotencyKey: 'create-path-owner' }));
    const blockerClaim = await store.claimTask({ taskKey: 'path-owner', ownerChatId: 'other-owner-chat', idempotencyKey: 'claim-path-owner' });
    assert.equal(blockerClaim.accepted, true, 'blocked child paths must not remain leased by the parent plan');

    const resumed = await store.resumeExecutorPlan({ taskKey: 'partial-resume', ownerChatId: 'request-chat', idempotencyKey: 'resume-partial' });
    assert.equal(resumed.accepted, true);
    assert.deepEqual(resumed.tasks.map(item => item.id), ['partial-resume-2']);
    assert.equal(resumed.blockedExecutors.length, 1);
    const blocker = resumed.blockedExecutors[0].blockingTasks[0];
    assert.equal(blocker.sourceChatId, 'other-source-chat');
    assert.equal(blocker.lastUpdatedByChatId, 'other-owner-chat');
    assert.equal(blocker.ownerChatId, 'other-owner-chat');
    assert.equal(blocker.sourceHostId, store.hostId);
    assert.equal(blocker.lastUpdatedByHostId, store.hostId);
    assert.equal(blocker.paths[0], 'src/shared.js ↔ src/shared.js');

    const reopened = new TaskRegistryStore({ dataDir, clock: () => now });
    const record = reopened.getTask('partial-resume');
    const savedReason = record.executionProgress[0].reason;
    assert.match(savedReason, /요청 채팅 other-source-chat/);
    assert.match(savedReason, /마지막 기록 채팅 other-owner-chat/);
    assert.match(savedReason, /담당 채팅 other-owner-chat/);
    assert.match(savedReason, /충돌 경로 src\/shared\.js/);
    assert.deepEqual(record.leasePaths, ['src/independent.js']);
  });
});

test('requires stage evidence before integration, review and completion, retaining the audit trail', async () => {
  await withFixture(async ({ repo, store }) => {
    const sourcePath = path.join(repo, 'src/core/example.js');
    fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
    fs.writeFileSync(sourcePath, 'module.exports = "base";\n');
    execFileSync('git', ['init', '--quiet', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Only Chat Test']);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'only-chat-test@example.invalid']);
    execFileSync('git', ['-C', repo, 'add', 'src/core/example.js']);
    execFileSync('git', ['-C', repo, 'commit', '--quiet', '-m', 'task base']);
    const baseSha = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    await store.createTask(taskInput(repo, { baseSha, paths: ['src/core'] }));
    await store.claimTask({ taskKey: 'slice-1', ownerChatId: 'chat-a', idempotencyKey: 'claim-slice-1' });
    await assert.rejects(store.updateCheckpoint({ taskKey: 'slice-1', ownerChatId: 'chat-a', idempotencyKey: 'bad-complete', status: 'completed', evidenceRefs: ['log:test'] }), /invalid task transition/);
    await assert.rejects(store.updateCheckpoint({ taskKey: 'slice-1', ownerChatId: 'chat-a', idempotencyKey: 'bad-block', status: 'blocked' }), /blocker description/);

    fs.writeFileSync(sourcePath, 'module.exports = "integrated";\n');
    execFileSync('git', ['-C', repo, 'add', 'src/core/example.js']);
    execFileSync('git', ['-C', repo, 'commit', '--quiet', '-m', 'integrate owned slice']);
    const integrationSha = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const steps = [
      ['executing', 'step-1', []], ['verifying', 'step-2', ['source:sha256:abc']],
      ['integrating', 'step-3', ['check:focused-tests:pass']], ['reviewing', 'step-4', [`integration:commit:${integrationSha}`]]
    ];
    for (const [status, idempotencyKey, evidenceRefs] of steps) {
      if (['integrating', 'reviewing'].includes(status)) {
        await assert.rejects(store.updateCheckpoint({ taskKey: 'slice-1', ownerChatId: 'chat-a', idempotencyKey: `${idempotencyKey}-without-evidence`, status }), new RegExp(`${status} requires`));
      }
      const result = await store.updateCheckpoint({ taskKey: 'slice-1', ownerChatId: 'chat-a', idempotencyKey, status, evidenceRefs });
      assert.equal(result.updated, true);
    }
    await assert.rejects(store.updateCheckpoint({ taskKey: 'slice-1', ownerChatId: 'chat-a', idempotencyKey: 'complete-no-evidence', status: 'completed' }), /completion requires/);
    fs.writeFileSync(sourcePath, 'module.exports = "uncommitted";\n');
    await assert.rejects(store.updateCheckpoint({ taskKey: 'slice-1', ownerChatId: 'chat-a', idempotencyKey: 'complete-with-evidence', status: 'completed', evidenceRefs: ['review:accepted'] }), /task-owned paths still have uncommitted changes/);
    assert.equal(store.getTask('slice-1').status, 'reviewing');
    assert.equal(store.getTask('slice-1').ownerChatId, 'chat-a');
    fs.writeFileSync(sourcePath, 'module.exports = "integrated";\n');
    const untrackedPath = path.join(repo, 'src/core/new.js');
    fs.writeFileSync(untrackedPath, 'module.exports = true;\n');
    await assert.rejects(store.updateCheckpoint({ taskKey: 'slice-1', ownerChatId: 'chat-a', idempotencyKey: 'complete-with-untracked', status: 'completed', evidenceRefs: ['review:accepted'] }), /task-owned paths still have uncommitted changes/);
    fs.rmSync(untrackedPath);
    const completed = await store.updateCheckpoint({ taskKey: 'slice-1', ownerChatId: 'chat-a', idempotencyKey: 'complete-with-evidence', status: 'completed', evidenceRefs: ['review:accepted'] });
    assert.equal(completed.updated, true);
    assert.deepEqual(completed.task.checkpoint.evidenceRefs, ['source:sha256:abc', 'check:focused-tests:pass', `integration:commit:${integrationSha}`, 'review:accepted']);
    assert.equal(completed.task.ownerChatId, null);
    assert.equal((await store.claimTask({ taskKey: 'slice-1', ownerChatId: 'chat-b', idempotencyKey: 'claim-completed' })).reason, 'task_completed');
  });
});

test('stores bounded decision attribution with task checkpoints and reloads it from durable storage', async () => {
  await withFixture(async ({ repo, dataDir, store }) => {
    await createAndClaim(store, repo);
    const decisionTrace = {
      decisionId: 'wake-check-001',
      ruleId: 'wake.shared-confirmed-wake-v1',
      decision: 'Did observed signals establish a wake event?',
      outcome: 'Confirmed wake starts the two-hour lock countdown.',
      contributors: [
        { sourceType: 'human', sourceRef: 'event:wake-42', effect: 'supports', reason: 'User-confirmed wake event.' },
        { sourceType: 'ai-agent', sourceRef: 'tool:computer_presence', effect: 'excludes', reason: 'Presence alone has no wake authority.' }
      ]
    };
    const updated = await store.updateCheckpoint({
      taskKey: 'slice-1', ownerChatId: 'chat-a', idempotencyKey: 'wake-trace-1',
      status: 'executing', decisionTrace
    });
    assert.equal(updated.updated, true);
    assert.equal(updated.task.checkpoint.decisionTraces.length, 1);
    assert.equal(updated.task.checkpoint.decisionTraces[0].recordedByChatId, 'chat-a');
    assert.ok(Number.isFinite(Date.parse(updated.task.checkpoint.decisionTraces[0].recordedAt)));
    assert.deepEqual(new TaskRegistryStore({ dataDir }).getTask('slice-1').checkpoint.decisionTraces, updated.task.checkpoint.decisionTraces);
    await assert.rejects(store.updateCheckpoint({
      taskKey: 'slice-1', ownerChatId: 'chat-a', idempotencyKey: 'wake-trace-invalid',
      status: 'executing', decisionTrace: { ...decisionTrace, decisionId: 'bad-source', contributors: [
        { ...decisionTrace.contributors[0], sourceType: 'unverified-secret' }
      ] }
    }), /unsupported sourceType or effect/u);
  });
});

test('validates repository-relative paths and detects parent-child overlap', () => {
  assert.deepEqual(normalizePaths(['src/core/a.js', 'src/core']), ['src/core']);
  assert.equal(pathsOverlap(['src/core'], ['src/core/a.js']), true);
  assert.equal(pathsOverlap(['src/core/a.js'], ['tests/a.test.js']), false);
  assert.throws(() => normalizePaths(['../outside']), /cannot escape/);
  assert.throws(() => normalizePaths(['/absolute/path']), /repository-relative/);
  assert.throws(() => normalizePaths(['src\\core\\file.js']), /repository-relative/);
});

test('fails closed on a symlinked or malformed registry file', async () => {
  await withFixture(async ({ store, root }) => {
    fs.writeFileSync(path.join(root, 'outside.json'), JSON.stringify({ schemaVersion: 1, tasks: [], idempotency: [] }));
    fs.symlinkSync(path.join(root, 'outside.json'), store.filePath);
    assert.throws(() => store.getTask('slice-1'), /unreadable/);
    fs.unlinkSync(store.filePath);
    fs.writeFileSync(store.filePath, '{invalid json');
    assert.throws(() => store.getTask('slice-1'), /unreadable/);
  });
});

test('quarantines legacy task records with placeholder scopes and keeps the registry usable', async () => {
  await withFixture(async ({ repo, dataDir, store }) => {
    await createAndClaim(store, repo, 'legacy-placeholder');
    const document = JSON.parse(fs.readFileSync(store.filePath, 'utf8'));
    const legacy = document.tasks[0];
    legacy.status = 'verifying';
    legacy.paths = ['directly related TaskRegistryStore test file'];
    legacy.leasePaths = ['directly related TaskRegistryStore test file'];
    document.tasks[0] = legacy;
    fs.writeFileSync(store.filePath, JSON.stringify(document), { mode: 0o600 });

    const recovered = await store.recoverInvalidScopes();
    assert.equal(recovered.quarantinedCount, 1);
    assert.equal(recovered.activeTaskCount, 0);
    assert.deepEqual(recovered.quarantinedTaskKeys, ['legacy-placeholder']);
    assert.equal(store.getTask('legacy-placeholder'), null);
    assert.deepEqual(store.listTasks(), []);
    await store.createTask(taskInput(repo, { taskKey: 'new-after-recovery', idempotencyKey: 'create-after-recovery' }));

    const persisted = JSON.parse(fs.readFileSync(store.filePath, 'utf8'));
    assert.equal(persisted.tasks.some(task => task.taskKey === 'legacy-placeholder'), false);
    assert.equal(persisted.tasks.some(task => task.taskKey === 'new-after-recovery'), true);
    assert.equal(persisted.recoveryQuarantine.length, 1);
    assert.equal(persisted.recoveryQuarantine[0].record.taskKey, 'legacy-placeholder');
    assert.deepEqual(persisted.recoveryQuarantine[0].record.paths, ['directly related TaskRegistryStore test file']);
    assert.match(persisted.recoveryQuarantine[0].recordSha256, /^[a-f0-9]{64}$/u);
  });
});

test('rejects attempts to mutate another chat task and terminal failed tasks', async () => {
  await withFixture(async ({ repo, store }) => {
    await createAndClaim(store, repo);
    const result = await store.updateCheckpoint({ taskKey: 'slice-1', ownerChatId: 'chat-b', idempotencyKey: 'foreign-update', status: 'executing' });
    assert.equal(result.updated, false);
    assert.equal(result.reason, 'claim_not_held');

    for (const [status, key] of [['executing', 'f1'], ['failed', 'f2']]) {
      assert.equal((await store.updateCheckpoint({ taskKey: 'slice-1', ownerChatId: 'chat-a', idempotencyKey: key, status })).updated, true);
    }
    assert.equal((await store.claimTask({ taskKey: 'slice-1', ownerChatId: 'chat-b', idempotencyKey: 'claim-failed' })).reason, 'task_failed');
  });
});

test('task mailbox is durable, idempotent, recipient-scoped, and supports explicit ACK readback', async () => {
  await withFixture(async ({ repo, dataDir, store }) => {
    await createAndClaim(store, repo, 'mail-task', 'session-a');
    const input = { taskKey: 'mail-task', senderChatId: 'session-a', recipientChatId: 'session-b',
      text: 'I found the canonical source and exact owned files.', idempotencyKey: 'message-1' };
    const sent = await store.sendMessage(input);
    assert.equal(sent.sent, true);
    assert.equal(sent.message.type, 'message');
    assert.equal(sent.message.senderHostId, store.hostId);
    assert.equal(sent.message.recipientHostId, store.hostId);
    const replay = await store.sendMessage(input);
    assert.equal(replay.replayed, true);
    assert.equal(replay.message.messageId, sent.message.messageId);

    assert.equal(store.listMessages({ taskKey: 'mail-task', viewerChatId: 'session-a' }).length, 1);
    assert.equal(store.listMessages({ taskKey: 'mail-task', viewerChatId: 'session-b' })[0].text, input.text);
    assert.equal(store.listMessages({ taskKey: 'mail-task', viewerChatId: 'session-c' }).length, 0);

    await assert.rejects(store.sendMessage({ taskKey: 'mail-task', senderChatId: 'session-c', type: 'ack',
      inReplyToMessageId: sent.message.messageId, text: 'Received', idempotencyKey: 'ack-forged' }), /only the message recipient/);
    const ack = await store.sendMessage({ taskKey: 'mail-task', senderChatId: 'session-b', type: 'ack',
      inReplyToMessageId: sent.message.messageId, text: 'Received and understood.', idempotencyKey: 'ack-1' });
    assert.equal(ack.message.type, 'ack');
    assert.equal(ack.message.senderHostId, store.hostId);
    assert.equal(ack.message.recipientHostId, store.hostId);
    assert.equal(ack.message.recipientChatId, 'session-a');
    assert.equal(store.listMessages({ taskKey: 'mail-task', viewerChatId: 'session-a' }).length, 2);
    assert.equal(store.listMessages({ taskKey: 'mail-task', viewerChatId: 'session-b', afterMessageId: sent.message.messageId })[0].messageId, ack.message.messageId);

    const reopened = new TaskRegistryStore({ dataDir });
    assert.equal(reopened.listMessages({ taskKey: 'mail-task', viewerChatId: 'session-a' }).length, 2);
  });
});

test('host-qualified mailbox visibility and ACK reject a reused chat ID from another host', async () => {
  await withFixture(async ({ root, repo, dataDir, store }) => {
    await createAndClaim(store, repo, 'hosted-mail-task', 'same-chat-id');
    const remoteHost = new TaskRegistryStore({ dataDir: path.join(root, 'remote-host') });
    const sent = await store.sendMessage({ taskKey: 'hosted-mail-task', senderChatId: 'same-chat-id',
      recipientChatId: 'same-chat-id', recipientHostId: remoteHost.hostId,
      text: 'Scoped to the remote host.', idempotencyKey: 'hosted-message' });
    assert.equal(store.listMessages({ taskKey: 'hosted-mail-task', viewerChatId: 'same-chat-id' })[0].messageId, sent.message.messageId);

    fs.writeFileSync(remoteHost.filePath, JSON.stringify({ schemaVersion: 1, tasks: [store.getTask('hosted-mail-task')],
      idempotency: [], messages: [sent.message], verificationCache: [] }), { mode: 0o600 });
    assert.equal(remoteHost.listMessages({ taskKey: 'hosted-mail-task', viewerChatId: 'same-chat-id' })[0].messageId, sent.message.messageId);
    assert.equal(store.listMessages({ taskKey: 'hosted-mail-task', viewerChatId: 'unrelated-chat' }).length, 0);

    await assert.rejects(store.sendMessage({ taskKey: 'hosted-mail-task', senderChatId: 'same-chat-id', type: 'ack',
      inReplyToMessageId: sent.message.messageId, text: 'Forged remote ACK', idempotencyKey: 'wrong-host-ack' }), /only the message recipient host/);
    const acknowledged = await remoteHost.sendMessage({ taskKey: 'hosted-mail-task', senderChatId: 'same-chat-id', type: 'ack',
      inReplyToMessageId: sent.message.messageId, text: 'Received on the addressed host.', idempotencyKey: 'remote-ack' });
    assert.equal(acknowledged.sent, true);
    assert.equal(acknowledged.message.senderHostId, remoteHost.hostId);
    assert.equal(acknowledged.message.recipientHostId, store.hostId);

    const unrelated = new TaskRegistryStore({ dataDir: path.join(root, 'unrelated-host') });
    fs.writeFileSync(unrelated.filePath, JSON.stringify({ schemaVersion: 1, tasks: [store.getTask('hosted-mail-task')],
      idempotency: [], messages: [sent.message], verificationCache: [] }), { mode: 0o600 });
    assert.equal(unrelated.listMessages({ taskKey: 'hosted-mail-task', viewerChatId: 'same-chat-id' }).length, 0);
  });
});

test('exports repository-free conversation tasks and imports a remote shell idempotently', async () => {
  await withFixture(async ({ root, repo, dataDir, store }) => {
    await store.createTask(taskInput(repo, { taskKey: 'shared-conversation', idempotencyKey: 'create-shared-conversation' }));
    const envelope = store.exportConversationTask('shared-conversation');
    assert.deepEqual(Object.keys(envelope).sort(), ['createdAt', 'creatorChatId', 'schemaVersion', 'sourceHostId', 'taskKey', 'title']);
    assert.doesNotMatch(JSON.stringify(envelope), /repositoryPath|baseSha|paths/);

    const remote = new TaskRegistryStore({ dataDir: path.join(root, 'remote-conversation') });
    const imported = await remote.importConversationTask(envelope);
    assert.equal(imported.imported, true);
    assert.equal(imported.task.conversationOnly, true);
    assert.equal(imported.task.repositoryPath, null);
    assert.equal(imported.task.baseSha, null);
    assert.deepEqual(imported.task.paths, []);
    assert.equal((await remote.importConversationTask(envelope)).replayed, true);

    const claim = await remote.claimTask({ taskKey: envelope.taskKey, ownerChatId: 'remote-chat', idempotencyKey: 'claim-remote-conversation' });
    assert.equal(claim.accepted, false);
    assert.equal(claim.reason, 'conversation_only');
    const reopened = new TaskRegistryStore({ dataDir: remote.dataDir });
    assert.equal(reopened.getTask(envelope.taskKey).repositoryPath, null);
    assert.equal(store.exportConversationTask(envelope.taskKey).sourceHostId, store.hostId);
  });
});

test('fails closed when a persisted task origin host ID is malformed', async () => {
  await withFixture(async ({ repo, store }) => {
    await store.createTask(taskInput(repo, { taskKey: 'invalid-origin-host', idempotencyKey: 'create-invalid-origin-host' }));
    const document = JSON.parse(fs.readFileSync(store.filePath, 'utf8'));
    document.tasks[0].sourceHostId = 'not-a-host-id';
    fs.writeFileSync(store.filePath, JSON.stringify(document), { mode: 0o600 });
    assert.throws(() => store.getTask('invalid-origin-host'), /invalid task registry record/);
  });
});

test('imports remote messages by recipient host, deduplicates, and verifies durable ACK round trips', async () => {
  await withFixture(async ({ root, repo, dataDir, store }) => {
    await store.createTask(taskInput(repo, { taskKey: 'remote-mailbox', idempotencyKey: 'create-remote-mailbox' }));
    const envelope = store.exportConversationTask('remote-mailbox');
    const receiverDataDir = path.join(root, 'receiver');
    const receiver = new TaskRegistryStore({ dataDir: receiverDataDir });
    await receiver.importConversationTask(envelope);
    const sent = await store.sendMessage({ taskKey: envelope.taskKey, senderChatId: 'mac-chat', recipientChatId: 'windows-chat',
      recipientHostId: receiver.hostId, text: 'Task-scoped Mac message.', idempotencyKey: 'mac-message-1' });

    assert.equal((await receiver.importRemoteMessage(sent.message)).imported, true);
    assert.equal((await receiver.importRemoteMessage(sent.message)).replayed, true);
    await assert.rejects(() => receiver.importRemoteMessage({ ...sent.message, text: 'Changed content under same ID.' }), /ID was reused/);
    const unrelated = new TaskRegistryStore({ dataDir: path.join(root, 'unrelated') });
    await unrelated.importConversationTask(envelope);
    await assert.rejects(() => unrelated.importRemoteMessage(sent.message), /not addressed to this host/);

    const ack = await receiver.sendMessage({ taskKey: envelope.taskKey, senderChatId: 'windows-chat', type: 'ack',
      inReplyToMessageId: sent.message.messageId, text: 'Received on Windows.', idempotencyKey: 'windows-ack-1' });
    assert.equal((await store.importRemoteMessage(ack.message)).imported, true);
    assert.equal((await store.importRemoteMessage(ack.message)).replayed, true);
    await assert.rejects(() => store.importRemoteMessage({ ...ack.message, messageId: crypto.randomUUID(), senderHostId: unrelated.hostId }), /does not match/);

    const reopenedSender = new TaskRegistryStore({ dataDir });
    const reopenedReceiver = new TaskRegistryStore({ dataDir: receiverDataDir });
    assert.equal(reopenedSender.listMessages({ taskKey: envelope.taskKey, viewerChatId: 'mac-chat' }).length, 2);
    assert.equal(reopenedReceiver.listMessages({ taskKey: envelope.taskKey, viewerChatId: 'windows-chat' }).length, 2);
    assert.equal(reopenedSender.listMessages({ taskKey: envelope.taskKey, viewerChatId: 'other-chat' }).length, 0);
  });
});

test('reuses exact completed verification inputs and invalidates only the changed check input', async () => {
  await withFixture(async ({ repo, dataDir, store }) => {
    const base = { verificationKey: 'onlychat-source-tests', repositoryPath: repo,
      inputSha256: 'a'.repeat(64), commandSha256: 'b'.repeat(64), environmentSha256: 'c'.repeat(64) };
    assert.deepEqual(store.lookupVerification(base), { hit: false, invalidatedEvidenceRefs: [] });
    const saved = await store.recordVerification({ ...base, evidenceRef: 'receipt:source-tests:run-1', idempotencyKey: 'verify-1' });
    assert.equal(saved.recorded, true);
    const reopened = new TaskRegistryStore({ dataDir });
    assert.equal(reopened.lookupVerification(base).hit, true);
    assert.equal(reopened.lookupVerification(base).record.evidenceRef, 'receipt:source-tests:run-1');

    const changed = { ...base, inputSha256: 'd'.repeat(64) };
    assert.deepEqual(reopened.lookupVerification(changed), { hit: false, invalidatedEvidenceRefs: ['receipt:source-tests:run-1'] });
    const replacement = await reopened.recordVerification({ ...changed, evidenceRef: 'receipt:source-tests:run-2', idempotencyKey: 'verify-2' });
    assert.equal(replacement.invalidatedEvidenceRef, 'receipt:source-tests:run-1');
    assert.equal(reopened.lookupVerification(base).hit, false);
    assert.equal(reopened.lookupVerification(changed).record.evidenceRef, 'receipt:source-tests:run-2');
    assert.throws(() => reopened.lookupVerification({ ...base, commandSha256: 'secret' }), /SHA-256/);
  });
});

test('accepts a legacy task registry file without mailbox array and fails closed on invalid message cursors', async () => {
  await withFixture(async ({ repo, store }) => {
    await store.createTask(taskInput(repo));
    const state = JSON.parse(fs.readFileSync(store.filePath, 'utf8'));
    delete state.messages;
    fs.writeFileSync(store.filePath, JSON.stringify(state), { mode: 0o600 });
    assert.deepEqual(store.listMessages({ taskKey: 'slice-1', viewerChatId: 'chat-a' }), []);
    await assert.rejects(store.sendMessage({ taskKey: 'slice-1', senderChatId: 'chat-a', type: 'ack',
      inReplyToMessageId: 'no-such-message', text: 'Not valid', idempotencyKey: 'bad-ack' }), /ACK must reference a message/);
    assert.throws(() => store.listMessages({ taskKey: 'slice-1', viewerChatId: 'chat-a', afterMessageId: 'missing' }), /message cursor/);
  });
});

test('preserves unknown registry and task provenance fields across a checkpoint write', async () => {
  await withFixture(async ({ repo, dataDir, store }) => {
    await createAndClaim(store, repo, 'provenance-preservation', 'owner-chat');
    const document = JSON.parse(fs.readFileSync(store.filePath, 'utf8'));
    document.compatibilityEnvelope = { source: 'windows-bbs', revision: 42 };
    document.tasks[0].legacyProvenance = { importedFrom: 'windows', originalOwner: 'codex' };
    fs.writeFileSync(store.filePath, JSON.stringify(document), { mode: 0o600 });

    const reopened = new TaskRegistryStore({ dataDir });
    await reopened.updateCheckpoint({ taskKey: 'provenance-preservation', ownerChatId: 'owner-chat',
      idempotencyKey: 'preserve-provenance-checkpoint', status: 'executing', nextAction: 'Continue safely' });
    const persisted = JSON.parse(fs.readFileSync(reopened.filePath, 'utf8'));
    assert.deepEqual(persisted.compatibilityEnvelope, { source: 'windows-bbs', revision: 42 });
    assert.deepEqual(persisted.tasks[0].legacyProvenance, { importedFrom: 'windows', originalOwner: 'codex' });
  });
});

test('rejects generated directory roots in task paths while allowing explicit nested files', async () => {
  await withFixture(async ({ repo, store }) => {
    for (const badPath of ['node_modules', 'packages/app/.dart_tool', 'target/', 'build']) {
      await assert.rejects(
        () => store.createTask(taskInput(repo, {
          taskKey: `bad-path-${badPath.replace(/[^a-z0-9]/gi, '-')}`,
          idempotencyKey: `create-bad-${badPath.replace(/[^a-z0-9]/gi, '-')}`,
          paths: [badPath],
        })),
        /generated directory/i
      );
    }

    const created = await store.createTask(taskInput(repo, {
      taskKey: 'explicit-nested-file-in-generated-dir',
      idempotencyKey: 'create-nested-file-ok',
      paths: ['node_modules/pkg/index.js'],
    }));
    assert.deepEqual(created.task.paths, ['node_modules/pkg/index.js']);
  });
});

test('bounds stored idempotency records via rolling retention while keeping latest keys replayable', async () => {
  await withFixture(async ({ repo, dataDir }) => {
    const store = new TaskRegistryStore({ dataDir, idempotencyRetentionLimit: 3 });
    for (let i = 1; i <= 5; i += 1) {
      await store.createTask(taskInput(repo, {
        taskKey: `retention-slice-${i}`,
        paths: [`src/core/retention-${i}.js`],
        idempotencyKey: `create-retention-${i}`,
      }));
    }
    const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'task-registry', 'index.json'), 'utf8'));
    assert.equal(persisted.idempotency.length, 3);
    assert.deepEqual(
      persisted.idempotency.map(entry => entry.key),
      ['create:create-retention-3', 'create:create-retention-4', 'create:create-retention-5']
    );
    const replayed = await store.createTask(taskInput(repo, {
      taskKey: 'retention-slice-5',
      paths: ['src/core/retention-5.js'],
      idempotencyKey: 'create-retention-5',
    }));
    assert.equal(replayed.replayed, true);
  });
});
