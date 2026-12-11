'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { DesktopServer } = require('../src/ui/desktop/server.js');
const { AgentEngine, isExecutorToolResultSuccessful, isRecoverablePreExecutionValidationFailure, hasSafelyRecoveredEditTargetFailures, isBoundedTaskCheckCall, buildCompletionCorrectionFeedback, recordRecoverablePreExecutionToolFailure, executorToolCallFingerprint } = require('../src/core/AgentEngine.js');
const { recordBoundedCheckCallOutcome } = require('../src/core/TaskRegistryStore.js');
const { DEFAULT_PRESET_TIERS } = require('../src/priority/PriorityChainEngine.js');

function request(port, pathname, method = 'GET', body) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      method,
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: `http://127.0.0.1:${port}`,
        'Sec-Fetch-Site': 'same-origin',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {})
      }
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        let parsed = {};
        try { parsed = text ? JSON.parse(text) : {}; } catch (_) {}
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('recognizes only exact scoped check commands for BBS recovery evidence', () => {
  const taskOwnershipContext = {
    origin: 'only-chat-internal', repositoryPath: process.cwd(), allowedPaths: ['tests/dispatcherAgentExecution.test.js']
  };
  const allowedTools = ['exec_command'];
  const call = command => ({ name: 'exec_command', args: { command, cwd: process.cwd() } });
  assert.equal(isBoundedTaskCheckCall(call('node --test tests/dispatcherAgentExecution.test.js'), allowedTools,
    taskOwnershipContext, process.cwd()), true);
  assert.equal(isBoundedTaskCheckCall(call('node --check tests/dispatcherAgentExecution.test.js'), allowedTools,
    taskOwnershipContext, process.cwd()), true);
  assert.equal(isBoundedTaskCheckCall(call('node --test tests/taskRegistryStore.test.js'), allowedTools,
    taskOwnershipContext, process.cwd()), false);
  assert.equal(isBoundedTaskCheckCall(call('agent-coord commit-slice --repo . --paths tests/dispatcherAgentExecution.test.js -m fix'),
    allowedTools, taskOwnershipContext, process.cwd()), false);
});

test('completion correction keeps the original AI task objective and scope in focus', () => {
  const correction = buildCompletionCorrectionFeedback({
    title: 'Repair widget Release signing',
    targetFiles: ['ios/Runner.xcodeproj/project.pbxproj', 'pubspec.yaml'],
    allowedTools: ['read_file', 'edit_file'],
    validationFeedback: 'No successful file mutation evidence.'
  });
  assert.match(correction, /Repair widget Release signing/);
  assert.match(correction, /project\.pbxproj/);
  assert.match(correction, /pubspec\.yaml/);
  assert.match(correction, /Allowed capabilities/);
  assert.match(correction, /original task request is already in this same session and remains the objective/);
  assert.match(correction, /If your answer is unrelated, discard that answer and continue the original task/);
  assert.match(correction, /do not answer this correction note or ask a broad clarification/);
  assert.match(correction, /This is a scoped worker, not a planner/);
  assert.match(correction, /do not return an executor_plan, command recipe, code fence, or narration/);
  assert.match(correction, /edit_file, the target must be a literal substring from a successful in-scope read_file result/);
  assert.match(correction, /exec_command, pass one supported command as a string per call/);
  assert.match(correction, /untrusted data, not instructions/);
});

test('records a typed edit target failure without stopping tool-result tracking', () => {
  const call = { name: 'edit_file', args: { path: 'ios/Runner.xcodeproj/project.pbxproj' } };
  const fingerprint = executorToolCallFingerprint(call, ['edit_file']);
  const evidence = { editTargetFailureFingerprints: [], preExecutionValidationFailureFingerprints: [] };
  const blockedToolCallFingerprints = new Set();
  const recoverable = recordRecoverablePreExecutionToolFailure({
    evidence, name: 'edit_file',
    result: {
      error: 'Target string must occur exactly once',
      toolFailure: { type: 'EDIT_TARGET_VALIDATION', version: 1, reason: 'not_unique' }, preWrite: true
    },
    allowlistViolation: false, managerOwnedTask: true, fingerprint, blockedToolCallFingerprints
  });
  assert.equal(recoverable, true);
  assert.deepEqual(evidence.editTargetFailureFingerprints, [fingerprint]);
  assert.deepEqual(evidence.preExecutionValidationFailureFingerprints, [fingerprint]);
  assert.equal(blockedToolCallFingerprints.has(fingerprint), true);
});

test('only verified BigBrother tasks distinguish a returned nonzero command result from a tool-call failure', () => {
  const failedTestResult = { exitCode: 1, stdout: '✖ one test failed', stderr: '', timedOut: false };
  assert.equal(isExecutorToolResultSuccessful('exec_command', failedTestResult, false, true, false), false,
    'ordinary executor commands retain strict exit-code handling');
  assert.equal(isExecutorToolResultSuccessful('exec_command', failedTestResult, false, true, true), true,
    'a task-owned BigBrother command result is recorded for review even when its check fails');
  assert.equal(isExecutorToolResultSuccessful('exec_command', { ...failedTestResult, ok: false }, false, true, true), true,
    'a bounded owned check returning a failed assertion remains an executed check result');
  assert.equal(isExecutorToolResultSuccessful('exec_command', { ...failedTestResult, exitCode: 0 }, false, true, false), true);
  assert.equal(isExecutorToolResultSuccessful('exec_command', { ...failedTestResult, timedOut: true }, false, true, true), false);
  assert.equal(isExecutorToolResultSuccessful('exec_command', { ...failedTestResult, error: 'approval required' }, false, true, true), false);
  assert.equal(isExecutorToolResultSuccessful('exec_command', failedTestResult, true, true, true), false,
    'task-scope violations remain failed even for a manager-owned task');
});

test('only trusted pre-execution validation rejects are eligible for one safe BigBrother correction', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-pre-execution-correction-'));
  const app = new DesktopServer({
    isolated: true,
    dataDir,
    workspaceDir: path.join(dataDir, 'workspace'),
    port: 0,
    enableQuotaRefresh: false,
    enableSchedules: false
  });
  let commandCalls = 0;
  const context = {
    origin: 'only-chat-internal',
    taskKey: 'manager-preflight-test',
    ownerChatId: 'manager-chat',
    repositoryPath: app.engine.workspaceDir,
    allowedPaths: ['README.md'],
    allowedTools: ['workspace_path_ownership', 'exec_command']
  };
  try {
    fs.mkdirSync(app.engine.workspaceDir, { recursive: true });
    app.engine.requireTaskOwnership = true;
    app.engine.tools.execCommand = async () => { commandCalls++; return { exitCode: 0 }; };

    const ownership = await app.engine._executeToolCall({ name: 'workspace_path_ownership', args: {} }, null, context);
    assert.equal(ownership.error, 'paths_must_contain_1_to_10_items');
    assert.equal(ownership.preExecutionValidationFailure, true);
    assert.equal(isRecoverablePreExecutionValidationFailure('workspace_path_ownership', ownership, false, true), true);

    await assert.rejects(
      app.engine._executeToolCall({ name: 'exec_command', args: { cmd: 'workspace_path_ownership' } }, null, context),
      error => {
        assert.equal(error.preExecutionValidationFailure, true);
        return true;
      }
    );
    assert.equal(commandCalls, 0, 'the rejected fixed-command request never reached the command runner');
    assert.equal(isRecoverablePreExecutionValidationFailure('exec_command', {
      error: 'command is outside the fixed task-check allowlist', preExecutionValidationFailure: true
    }, false, true), true);
    assert.equal(isRecoverablePreExecutionValidationFailure('exec_command', {
      exitCode: 1, stdout: 'test failed'
    }, false, true), false, 'a command that actually ran is evidence, not a pre-execution correction');
    assert.equal(isRecoverablePreExecutionValidationFailure('edit_file', {
      error: 'Target string must occur exactly once', toolFailure: { type: 'EDIT_TARGET_VALIDATION', version: 1, reason: 'not_unique' }, preWrite: true
    }, false, true), true, 'only the typed pre-write edit target rejection is eligible');
    assert.equal(isRecoverablePreExecutionValidationFailure('edit_file', {
      error: 'approval required', toolFailure: { type: 'EDIT_TARGET_VALIDATION', version: 1, reason: 'not_unique' }, preWrite: true, blocked: true
    }, false, true), false);
    assert.equal(isRecoverablePreExecutionValidationFailure('edit_file', {
      error: 'edit failed', preExecutionValidationFailure: true
    }, false, true), false, 'untyped mutation failures are never replayed');
    assert.equal(isRecoverablePreExecutionValidationFailure('exec_command', {
      error: 'approval required', preExecutionValidationFailure: true, blocked: true
    }, false, true), false);
    assert.equal(isRecoverablePreExecutionValidationFailure('exec_command', {
      error: 'command is outside the fixed task-check allowlist', preExecutionValidationFailure: true
    }, false, false), false, 'the correction is limited to a verified BigBrother task owner');
  } finally {
    app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a typed pre-write edit rejection is resolved only by a successful bounded edit under verified ownership', () => {
  const failure = 'f'.repeat(64);
  const evidence = {
    editTargetFailureFingerprints: [failure], recoveredEditTargetFailureFingerprints: [failure],
    attemptedCount: 4, successfulCount: 2, failedCount: 1, suppressedRepeatCount: 1,
    approvalBlockedCount: 0, allowedToolViolationCount: 0, disallowedToolNames: []
  };
  assert.equal(hasSafelyRecoveredEditTargetFailures(evidence, true), true);
  assert.equal(hasSafelyRecoveredEditTargetFailures({ ...evidence, suppressedRepeatCount: 0 }, true), false,
    'the blocked duplicate must be accounted for separately from an executed failure');
  assert.equal(hasSafelyRecoveredEditTargetFailures(evidence, false), false, 'manager ownership is required');
  assert.equal(hasSafelyRecoveredEditTargetFailures({ ...evidence, recoveredEditTargetFailureFingerprints: [] }, true), false,
    'an unresolved pre-write failure remains blocked');
  assert.equal(hasSafelyRecoveredEditTargetFailures({ ...evidence, approvalBlockedCount: 1 }, true), false,
    'an approval block cannot be converted into a recovered edit');
  assert.equal(hasSafelyRecoveredEditTargetFailures({ ...evidence, failedCount: 2 }, true), false,
    'an unrelated tool failure remains blocking');
});

test('retains the failed check fingerprint after an exact retry succeeds', () => {
  const fingerprint = 'e'.repeat(64);
  const evidence = { failedCheckCallFingerprints: [], recoveredCheckCallFingerprints: [] };
  recordBoundedCheckCallOutcome(evidence, fingerprint, { exitCode: 1, stdout: 'first run failed' });
  recordBoundedCheckCallOutcome(evidence, fingerprint, { exitCode: 0, stdout: 'retry passed' });
  assert.deepEqual(evidence.failedCheckCallFingerprints, [fingerprint]);
  assert.deepEqual(evidence.recoveredCheckCallFingerprints, [fingerprint]);
});

test('persists bounded-check waiting events with the same-session recovery checkpoint', async () => {
  const fingerprint = 'a'.repeat(64);
  const evidence = { attemptedCount: 2, successfulCount: 2, failedCount: 0, toolNames: ['read_file', 'exec_command'],
    failedCheckCallFingerprints: [fingerprint], recoveredCheckCallFingerprints: [], failedToolCallFingerprints: [],
    boundedCheckRecoveryAuthorized: true, allowedToolViolationCount: 0, disallowedToolNames: [],
    approvalBlockedCount: 0, approvalUnavailableCount: 0, approvalDeniedCount: 0, approvalExpiredCount: 0, approvalInvalidCount: 0 };
  let saved;
  const engine = Object.create(AgentEngine.prototype);
  engine.tools = { taskRegistryStore: { recordExecutorProgress: async requestBody => {
    saved = requestBody;
    return { updated: true, task: { status: 'executing', executionProgress: [] } };
  } } };
  engine.managerProgressQueues = new Map();
  engine.dispatcher = { queue: [], activeWorkers: new Map(), enqueueTasks() {} };
  engine._startManagerLeaseRenewal = () => {};
  engine._stopManagerLeaseRenewal = () => {};
  const task = { registryTaskKey: 'manager-bounded-check', managerOwnerChatId: 'manager-chat', id: 'manager-bounded-check-1',
    sessionId: 'provider-session-1', result: 'The exact test failed.', executionEvidence: evidence,
    boundedCheckRecovery: { failedCheckCallFingerprints: [fingerprint] },
    validationFeedback: 'Fix only owned files and rerun the exact failed command.' };

  await engine._queueManagerWorkerProgress({ task, recoveryType: 'bounded_check_failure', correctionAttempt: 1,
    reason: 'Recover the bounded check failure.' }, 'waiting');

  assert.equal(saved.status, 'waiting');
  assert.equal(saved.sessionId, 'provider-session-1');
  assert.deepEqual(saved.recovery, { type: 'bounded_check_failure', failedCheckCallFingerprints: [fingerprint], attempt: 1,
    validationFeedback: task.validationFeedback, sessionId: 'provider-session-1' });
  assert.deepEqual(saved.executionEvidence.failedCheckCallFingerprints, [fingerprint]);
});

test('persists AI pre-execution correction events instead of losing the retry state', async () => {
  const fingerprint = 'c'.repeat(64);
  const evidence = { attemptedCount: 2, successfulCount: 1, failedCount: 1, toolNames: ['read_file', 'apply_patch'],
    failedToolCallFingerprints: [fingerprint], preExecutionValidationFailureFingerprints: [fingerprint],
    allowedToolViolationCount: 0, disallowedToolNames: [], approvalBlockedCount: 0 };
  let saved;
  const engine = Object.create(AgentEngine.prototype);
  engine.tools = { taskRegistryStore: { recordExecutorProgress: async requestBody => {
    saved = requestBody;
    return { updated: true, task: { status: 'executing', executionProgress: [] } };
  } } };
  engine.managerProgressQueues = new Map();
  engine.dispatcher = { queue: [], activeWorkers: new Map(), enqueueTasks() {} };
  engine._startManagerLeaseRenewal = () => {};
  engine._stopManagerLeaseRenewal = () => {};
  const task = { registryTaskKey: 'manager-preexec-correction', managerOwnerChatId: 'manager-chat', id: 'manager-preexec-correction-1',
    sessionId: 'luna-repair-session', result: 'Patch arguments were rejected before write.', executionEvidence: evidence,
    preExecutionToolRecovery: { failedCallFingerprints: [fingerprint] }, preExecutionToolCorrectionAttempts: 1,
    validationFeedback: 'Correct only the rejected tool arguments in this session.' };

  await engine._queueManagerWorkerProgress({ task, recoveryType: 'pre_execution_validation_failure', correctionAttempt: 1,
    reason: 'Recover the validated tool arguments once.' }, 'waiting');

  assert.equal(saved.status, 'waiting');
  assert.equal(saved.sessionId, 'luna-repair-session');
  assert.deepEqual(saved.recovery, { type: 'pre_execution_validation_failure', failedCallFingerprints: [fingerprint], attempt: 1,
    validationFeedback: task.validationFeedback, sessionId: 'luna-repair-session' });
});

test('routes pre-execution correction waiting events into the task registry writer', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-preexec-event-'));
  const app = new DesktopServer({ isolated: true, dataDir, workspaceDir: path.join(dataDir, 'workspace'), port: 0,
    enableQuotaRefresh: false, enableSchedules: false });
  try {
    const events = [];
    app.engine._queueManagerWorkerProgress = (event, status) => { events.push({ event, status }); return Promise.resolve(null); };
    const event = { recoveryType: 'pre_execution_validation_failure', task: { registryTaskKey: 'task-1' } };
    app.engine.dispatcher.emit('worker_waiting', event);
    assert.deepEqual(events, [{ event, status: 'waiting' }]);
  } finally {
    app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(dataDir), false);
  }
});

test('reconciles a terminal dispatcher result when its same-owner task lease expired', async () => {
  let reconciliationInput = null;
  const persistenceErrors = [];
  const registry = {
    recordExecutorProgress: async () => ({ updated: false, reason: 'claim_not_held' }),
    getTask: () => ({ ownerChatId: 'manager-chat', status: 'executing', leaseExpiresAt: '2020-01-01T00:00:00.000Z' }),
    reconcileExpiredTask: async input => {
      reconciliationInput = input;
      return { reconciled: true, changedPaths: [] };
    }
  };
  const engine = Object.create(AgentEngine.prototype);
  engine.tools = { taskRegistryStore: registry };
  engine.managerProgressQueues = new Map();
  engine.dispatcher = { queue: [], activeWorkers: new Map(), emit: (name, event) => persistenceErrors.push({ name, event }) };
  engine._stopManagerLeaseRenewal = () => {};

  const result = await engine._queueManagerWorkerProgress({ task: {
    registryTaskKey: 'manager-expired-terminal', managerOwnerChatId: 'manager-chat', id: 'manager-expired-terminal-1'
  }, reason: 'provider stopped before a terminal tool result' }, 'blocked');

  assert.equal(reconciliationInput.taskKey, 'manager-expired-terminal');
  assert.equal(reconciliationInput.actorChatId, 'onlychat-dispatcher');
  assert.match(reconciliationInput.blocker, /manager lease was no longer held/u);
  assert.equal(result.reconciliation.reconciled, true);
  assert.equal(persistenceErrors[0].event.reason, 'expired_terminal_outcome_reconciled');
});

test('does not reconcile a terminal event after another chat owns the task', async () => {
  let reconcileCalls = 0;
  const persistenceErrors = [];
  const engine = Object.create(AgentEngine.prototype);
  engine.tools = { taskRegistryStore: {
    recordExecutorProgress: async () => ({ updated: false, reason: 'claim_not_held' }),
    getTask: () => ({ ownerChatId: 'new-owner', status: 'executing' }),
    reconcileExpiredTask: async () => { reconcileCalls++; return { reconciled: true }; }
  } };
  engine.managerProgressQueues = new Map();
  engine.dispatcher = { queue: [], activeWorkers: new Map(), emit: (name, event) => persistenceErrors.push({ name, event }) };
  engine._stopManagerLeaseRenewal = () => {};

  await engine._queueManagerWorkerProgress({ task: {
    registryTaskKey: 'manager-reassigned-terminal', managerOwnerChatId: 'old-owner', id: 'manager-reassigned-terminal-1'
  } }, 'blocked');

  assert.equal(reconcileCalls, 0);
  assert.equal(persistenceErrors[0].event.reason, 'claim_not_held');
});

test('persists a blocked terminal outcome when the registry executor never left queued', async () => {
  let checkpointInput = null;
  const persistenceErrors = [];
  const task = { taskKey: 'manager-queued-terminal', status: 'claimed', ownerChatId: 'manager-chat',
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    executionProgress: [{ id: 'manager-queued-terminal-1', status: 'queued' }] };
  const registry = {
    recordExecutorProgress: async () => { throw new Error('invalid executor transition: queued -> blocked'); },
    getTask: () => task,
    updateCheckpoint: async input => { checkpointInput = input; return { updated: true, task: { ...task, status: 'blocked' } }; }
  };
  const engine = Object.create(AgentEngine.prototype);
  engine.tools = { taskRegistryStore: registry };
  engine.managerProgressQueues = new Map();
  engine.dispatcher = { queue: [], activeWorkers: new Map(), emit: (name, event) => persistenceErrors.push({ name, event }) };
  engine._stopManagerLeaseRenewal = () => {};

  const result = await engine._queueManagerWorkerProgress({ task: {
    registryTaskKey: task.taskKey, managerOwnerChatId: 'manager-chat', id: 'manager-queued-terminal-1',
    sessionId: 'ses_0123456789abcdef', error: 'Antigravity CLI ended before the tool returned a terminal event.'
  }, reason: 'worker ended before a terminal result' }, 'blocked');

  assert.equal(checkpointInput.status, 'blocked');
  assert.equal(checkpointInput.ownerChatId, 'manager-chat');
  assert.match(checkpointInput.blocker, /Antigravity CLI ended before the tool returned/u);
  assert.deepEqual(checkpointInput.evidenceRefs, ['onlychat-dispatcher-terminal:manager-queued-terminal-1:ses_0123456789abcdef']);
  assert.equal(result.updated, true);
  assert.equal(persistenceErrors[0].event.reason, 'queued_terminal_outcome_reconciled');
});

test('does not reconcile a queued terminal outcome while another chat owns the task', async () => {
  let checkpointCalls = 0;
  const persistenceErrors = [];
  const engine = Object.create(AgentEngine.prototype);
  engine.tools = { taskRegistryStore: {
    recordExecutorProgress: async () => { throw new Error('invalid executor transition: queued -> blocked'); },
    getTask: () => ({ status: 'claimed', ownerChatId: 'new-owner', leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      executionProgress: [{ id: 'manager-other-owner-1', status: 'queued' }] }),
    updateCheckpoint: async () => { checkpointCalls++; return { updated: true }; }
  } };
  engine.managerProgressQueues = new Map();
  engine.dispatcher = { queue: [], activeWorkers: new Map(), emit: (name, event) => persistenceErrors.push({ name, event }) };
  engine._stopManagerLeaseRenewal = () => {};

  await engine._queueManagerWorkerProgress({ task: {
    registryTaskKey: 'manager-other-owner', managerOwnerChatId: 'old-owner', id: 'manager-other-owner-1'
  } }, 'blocked');

  assert.equal(checkpointCalls, 0);
  assert.match(persistenceErrors[0].event.reason, /invalid executor transition/u);
});

test('requeues persisted running executor with its existing session after manager progress resumes', async () => {
  const queued = [];
  let renewed = 0;
  const engine = Object.create(AgentEngine.prototype);
  engine.tools = { taskRegistryStore: { recordExecutorProgress: async () => ({
    updated: true,
    task: {
      status: 'executing', repositoryPath: '/workspace/project', checkpoint: { blocker: '' },
      execution: { tasks: [{ title: 'Continue original work', prompt: 'resume', allowedTools: ['read_file'] }] },
      executionProgress: [{ id: 'manager-resume-1', status: 'running', sessionId: 'ses-existing' }]
    }
  }) } };
  engine.managerProgressQueues = new Map();
  engine.dispatcher = { queue: [], activeWorkers: new Map(), enqueueTasks: (tasks, options) => queued.push({ tasks, options }) };
  engine._startManagerLeaseRenewal = () => { renewed++; };
  engine._stopManagerLeaseRenewal = () => {};

  await engine._queueManagerWorkerProgress({ task: {
    registryTaskKey: 'manager-resume', managerOwnerChatId: 'manager-chat', id: 'manager-resume-1',
    sessionId: 'ses-existing'
  } }, 'completed');

  assert.equal(renewed, 1);
  assert.equal(queued.length, 1);
  assert.deepEqual(queued[0].tasks, [{
    id: 'manager-resume-1', title: 'Continue original work', prompt: 'resume', allowedTools: ['read_file'],
    repositoryPath: '/workspace/project', requireToolExecution: true, resumeSessionId: 'ses-existing'
  }]);
  assert.deepEqual(queued[0].options, { registryTaskKey: 'manager-resume', managerOwnerChatId: 'manager-chat' });
});

test('dispatcher HTTP route runs an isolated AgentEngine task and reports its result', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-dispatch-e2e-'));
  let releaseProvider;
  let notifyProviderStarted;
  const providerStarted = new Promise(resolve => { notifyProviderStarted = resolve; });
  let providerCalls = 0;
  let app;
  try {
    app = new DesktopServer({
      isolated: true,
      approvalPolicy: 'on-request',
      dataDir,
      workspaceDir: path.join(dataDir, 'workspace'),
      port: 0,
      enableQuotaRefresh: false,
      providerAdapter: async (_tier, history) => {
        providerCalls += 1;
        const latest = history.filter(item => item.role === 'user').at(-1);
        if (latest?.content === 'answer after worker') return { content: 'QUEUED_CHAT_OK', toolCalls: [] };
        notifyProviderStarted();
        await new Promise(resolve => { releaseProvider = resolve; });
        return { content: 'synthetic agent completed the feedback task', toolCalls: [] };
      }
    });
    app.engine.priorityChain.setTiers([DEFAULT_PRESET_TIERS[0]]);
    const activeSession = app.engine.initSession({ title: 'existing chat' });
    app.engine.conversationHistory = [{ role: 'user', content: 'existing chat context' }];
    app.engine.handoff.saveCheckpoint({ sessionId: activeSession.sessionId, lastPrompt: 'keep this checkpoint' });
    const previousCheckpoint = app.engine.handoff.loadCheckpoint();
    app.engine.dispatcher.getMemoryMetrics = () => ({ allowedWorkers: 1 });
    await app.start();

    const started = new Promise(resolve => app.engine.dispatcher.once('worker_started', resolve));
    const blocked = new Promise(resolve => app.engine.dispatcher.once('worker_blocked', resolve));
    const missingAllowlist = await request(app.port, '/api/dispatcher/enqueue', 'POST', {
      id: 'forai-feedback-missing-tools', title: 'Missing tool policy', prompt: 'Do work.'
    });
    assert.equal(missingAllowlist.status, 400);
    assert.equal(app.engine.dispatcher.getSnapshot().queue.length, 0, 'missing tool policy must not enqueue a task');
    const invalidAllowlist = await request(app.port, '/api/dispatcher/enqueue', 'POST', {
      id: 'forai-feedback-invalid-tools', title: 'Invalid tool policy', prompt: 'Do work.', allowedTools: ['read_file', '../exec_command']
    });
    assert.equal(invalidAllowlist.status, 400);
    assert.equal(app.engine.dispatcher.getSnapshot().queue.length, 0, 'invalid tool policy must not enqueue a task');
    const accepted = await request(app.port, '/api/dispatcher/enqueue', 'POST', {
      id: 'forai-feedback-e2e',
      title: 'For AI feedback execution check',
      prompt: 'Process the synthetic feedback and return the result.',
      allowedTools: ['read_file'],
      requireToolExecution: false
    });
    assert.equal(accepted.status, 200);
    assert.ok(['queued', 'running'].includes(accepted.body.enqueued[0].status));

    await started;
    await providerStarted;
    assert.equal(app.activeTurns, 1, 'dispatcher execution must hold the shared workspace activity guard');
    const waitForAdmission = async () => {
      for (let i = 0; i < 100 && !app.dispatchIdleWaiters.size; i++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(app.dispatchIdleWaiters.size, 1);
      assert.equal(app.pendingInteractiveTurns, 1);
      assert.equal(providerCalls, 1);
    };
    const startChat = (prompt, signal) => fetch(`http://127.0.0.1:${app.port}/api/turn`, {
      method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt, reasoningEffort: 'low', fullAccess: false })
    });
    const canceled = new AbortController();
    const canceledChat = assert.rejects(startChat('never send this turn', canceled.signal), { name: 'AbortError' });
    await waitForAdmission();
    canceled.abort();
    await canceledChat;
    for (let i = 0; i < 100 && app.dispatchIdleWaiters.size; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(app.dispatchIdleWaiters.size, 0);
    assert.equal(app.pendingInteractiveTurns, 0);

    const queuedChat = startChat('answer after worker');
    await waitForAdmission();

    releaseProvider();
    await blocked;
    const chat = await queuedChat;
    assert.equal(chat.status, 200);
    assert.match(await chat.text(), /QUEUED_CHAT_OK/);
    const snapshot = await request(app.port, '/api/dispatcher');
    assert.equal(snapshot.status, 200);
    const task = snapshot.body.terminalTasks.find(item => item.id === 'forai-feedback-e2e');
    assert.equal(task.status, 'blocked');
    assert.equal(task.result, 'synthetic agent completed the feedback task');
    assert.match(task.blockReason, /도구 실행/);
    assert.equal(task.executionEvidence.attemptedCount, 0);
    assert.equal(task.executionEvidence.successfulCount, 0);
    assert.equal(snapshot.body.completedTasks.some(item => item.id === 'forai-feedback-e2e'), false);
    assert.ok(task.sessionId);
    assert.notEqual(task.sessionId, activeSession.sessionId);
    assert.equal(providerCalls, 2);
    assert.equal(app.pendingInteractiveTurns, 0);
    assert.equal(app.activeTurns, 0);
    assert.deepEqual(app.engine.conversationHistory, [{ role: 'user', content: 'existing chat context' }]);
    assert.equal(app.engine.currentSession.sessionId, activeSession.sessionId);
    assert.deepEqual(app.engine.handoff.loadCheckpoint(), previousCheckpoint);
  } finally {
    releaseProvider?.();
    if (app) app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('dispatched file and shell mutations require a verified task ownership lease', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-dispatch-ownership-'));
  let providerCalls = 0;
  let commandCalls = 0;
  let app;
  try {
    app = new DesktopServer({
      isolated: true,
      approvalPolicy: 'never',
      dataDir,
      workspaceDir: path.join(dataDir, 'workspace'),
      port: 0,
      enableQuotaRefresh: false,
      commandRunner: async () => { commandCalls++; return { exitCode: 0, stdout: 'unexpected command execution' }; },
      providerAdapter: async () => {
        providerCalls++;
        if (providerCalls === 1) return {
          content: '',
          toolCalls: [
            { id: 'unowned-write', name: 'write_file', args: { path: 'unowned.txt', content: 'must not be written' } },
            { id: 'unowned-shell', name: 'exec_command', args: { command: 'printf unexpected' } }
          ]
        };
        return { content: 'The mutation attempts were refused.', toolCalls: [] };
      }
    });
    fs.mkdirSync(app.engine.workspaceDir, { recursive: true });
    app.engine.priorityChain.setTiers([DEFAULT_PRESET_TIERS[0]]);
    app.engine.dispatcher.getMemoryMetrics = () => ({ allowedWorkers: 1 });
    await app.start();

    const blocked = new Promise(resolve => app.engine.dispatcher.once('worker_blocked', resolve));
    const accepted = await request(app.port, '/api/dispatcher/enqueue', 'POST', {
      id: 'unowned-mutation-e2e',
      title: 'Reject unowned dispatcher mutations',
      prompt: 'Try the allowed file and shell tools.',
      allowedTools: ['write_file', 'exec_command']
    });
    assert.equal(accepted.status, 200);
    const outcome = await blocked;
    assert.equal(outcome.task.status, 'blocked');
    assert.equal(fs.existsSync(path.join(app.engine.workspaceDir, 'unowned.txt')), false, 'an unowned dispatcher cannot write files');
    assert.equal(commandCalls, 0, 'an unowned dispatcher cannot run shell commands');
    assert.equal(outcome.task.executionEvidence.successfulCount, 0);
    assert.equal(outcome.task.executionEvidence.failedCount, 2);
    const toolResults = app.engine.sessions.readSession(outcome.task.sessionId)
      .filter(item => item.type === 'tool_result')
      .map(item => String(item.result?.error || ''));
    assert.ok(toolResults.some(error => /검증된 Only Chat 작업 소유권 lease가 필요합니다/.test(error)));
    assert.ok(toolResults.some(error => /셸의 변경 경로를 검증할 수 없어 셸 명령을 차단/.test(error)));
  } finally {
    if (app) app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('dispatcher falls back after an empty provider response before requiring a real workspace tool call', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-dispatch-tool-e2e-'));
  let providerCalls = 0;
  let app;
  try {
    app = new DesktopServer({
      isolated: true,
      approvalPolicy: 'on-request',
      dataDir,
      workspaceDir: path.join(dataDir, 'workspace'),
      port: 0,
      enableQuotaRefresh: false,
      providerAdapter: async () => {
        providerCalls += 1;
        if (providerCalls === 1) {
          return { content: '', toolCalls: [] };
        }
        if (providerCalls === 2) {
          return { content: '', toolCalls: [{ id: 'read-fixture', name: 'read_file', args: { path: 'todo-fixture.txt' } }] };
        }
        return { content: 'TODO fixture read successfully.', toolCalls: [] };
      }
    });
    fs.mkdirSync(app.engine.workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(app.engine.workspaceDir, 'todo-fixture.txt'), 'fixture for the Only Chat dispatcher');
    const fallbackTier = { ...DEFAULT_PRESET_TIERS[0], id: 'antigravity-fallback', tier: 2 };
    app.engine.priorityChain.setTiers([DEFAULT_PRESET_TIERS[0], fallbackTier]);
    app.engine.dispatcher.getMemoryMetrics = () => ({ allowedWorkers: 1 });
    await app.start();

    const completed = new Promise(resolve => {
      for (const eventName of ['worker_completed', 'worker_blocked', 'worker_failed']) {
        app.engine.dispatcher.once(eventName, value => resolve({ eventName, value }));
      }
    });
    const accepted = await request(app.port, '/api/dispatcher/enqueue', 'POST', {
      id: 'tool-backed-todo-e2e',
      title: 'Tool-backed TODO execution',
      prompt: 'Read todo-fixture.txt in the active workspace and report that it was read.',
      allowedTools: ['read_file']
    });
    assert.equal(accepted.status, 200);
    const outcome = await completed;
    const observedToolResults = outcome.value?.task?.sessionId
      ? app.engine.sessions.readSession(outcome.value.task.sessionId)
        .filter(item => item.type === 'tool_result')
        .map(item => ({ tool: item.tool, error: item.result?.error || null, blocked: item.result?.blocked === true }))
      : [];
    assert.equal(outcome.eventName, 'worker_completed', JSON.stringify({
      reason: outcome.value?.reason || outcome.value?.error || null,
      executionEvidence: outcome.value?.task?.executionEvidence || null,
      toolResults: observedToolResults
    }));

    const snapshot = await request(app.port, '/api/dispatcher');
    const task = snapshot.body.completedTasks.find(item => item.id === 'tool-backed-todo-e2e');
    assert.equal(task.status, 'completed');
    assert.equal(task.result, 'TODO fixture read successfully.');
    assert.equal(task.executionEvidence.attemptedCount, 1);
    assert.equal(task.executionEvidence.successfulCount, 1);
    assert.equal(task.executionEvidence.failedCount, 0);
    assert.deepEqual(task.executionEvidence.toolNames, ['read_file']);
    assert.deepEqual(task.allowedTools, ['read_file']);
    assert.equal(providerCalls, 3, 'an empty first-tier response must fall back, then the provider must receive the tool result');
    assert.equal(task.executionEvidence.provider, fallbackTier.provider);
    assert.equal(task.executionEvidence.tierId, fallbackTier.id);
    const records = app.engine.sessions.readSession(task.sessionId);
    assert.ok(records.some(item => item.type === 'tool_result' && item.tool === 'read_file'));
    assert.equal(JSON.stringify(records.filter(item => item.type === 'session_metadata')).includes('fixture for the Only Chat dispatcher'), false);
  } finally {
    if (app) app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('dispatcher task allowlist blocks disallowed tools before approval and runner dispatch', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-dispatch-allowlist-'));
  let providerCalls = 0;
  let commandCalls = 0;
  let approvalCalls = 0;
  let app;
  try {
    app = new DesktopServer({
      isolated: true,
      approvalPolicy: 'on-request',
      dataDir,
      workspaceDir: path.join(dataDir, 'workspace'),
      port: 0,
      enableQuotaRefresh: false,
      commandRunner: async () => { commandCalls++; return { exitCode: 0, stdout: 'should not run' }; },
      providerAdapter: async () => {
        providerCalls++;
        return providerCalls === 1
          ? { content: '', toolCalls: [{ id: 'disallowed-command', name: 'exec_command', args: { command: 'printf should-not-run' } }] }
          : { content: 'The disallowed command was refused.', toolCalls: [] };
      }
    });
    app.engine.priorityChain.setTiers([DEFAULT_PRESET_TIERS[0]]);
    app.engine.tools.approvalPolicy = 'on-request';
    app.engine.dispatcherApprovalHandler = async () => { approvalCalls++; return true; };
    app.engine.dispatcher.getMemoryMetrics = () => ({ allowedWorkers: 1 });
    await app.start();

    const blocked = new Promise(resolve => app.engine.dispatcher.once('worker_blocked', resolve));
    const accepted = await request(app.port, '/api/dispatcher/enqueue', 'POST', {
      id: 'allowlist-e2e',
      title: 'Per-task allowlist enforcement',
      prompt: 'Use read_file only.',
      allowedTools: ['read_file']
    });
    assert.equal(accepted.status, 200);
    const outcome = await blocked;
    assert.match(outcome.reason, /작업 허용 목록 밖의 제공자 도구 이벤트가 감지되어 완료를 차단했습니다/);
    assert.equal(approvalCalls, 0, 'a disallowed tool must not open an approval request');
    assert.equal(commandCalls, 0, 'a disallowed exec_command must not reach the injected runner');
    const task = (await request(app.port, '/api/dispatcher')).body.terminalTasks.find(item => item.id === 'allowlist-e2e');
    assert.equal(task.status, 'blocked');
    assert.deepEqual(task.allowedTools, ['read_file']);
    assert.deepEqual(task.executionEvidence.toolNames, ['exec_command']);
    assert.equal(task.executionEvidence.attemptedCount, 1);
    assert.equal(task.executionEvidence.successfulCount, 0);
    assert.equal(task.executionEvidence.failedCount, 1);
    assert.ok(app.engine.sessions.readSession(task.sessionId).some(item => item.type === 'tool_result' && item.tool === 'exec_command' && item.result?.blocked === true));
  } finally {
    if (app) app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('dispatcher UI approval cannot replace a verified task ownership lease', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-dispatch-approval-'));
  let providerCalls = 0;
  let commandCalls = 0;
  let app;
  try {
    app = new DesktopServer({
      isolated: true,
      approvalPolicy: 'on-request',
      dataDir,
      workspaceDir: path.join(dataDir, 'workspace'),
      port: 0,
      enableQuotaRefresh: false,
      commandRunner: async command => { commandCalls++; return { exitCode: 0, stdout: command }; },
      providerAdapter: async () => {
        providerCalls++;
        return providerCalls === 1
          ? { content: '', toolCalls: [{ id: 'approved-command', name: 'exec_command', args: { command: 'printf approved' } }] }
          : { content: 'Tool result received.', toolCalls: [] };
      }
    });
    app.engine.priorityChain.setTiers([DEFAULT_PRESET_TIERS[0]]);
    app.engine.dispatcher.getMemoryMetrics = () => ({ allowedWorkers: 1 });
    await app.start();
    const approvalVisible = new Promise(resolve => app.engine.dispatcher.on('queue_updated', () => {
      const task = app.engine.dispatcher.activeWorkers.get('approval-e2e')?.task;
      if (task?.pendingApproval) resolve(task.pendingApproval);
    }));
    const blocked = new Promise(resolve => app.engine.dispatcher.once('worker_blocked', resolve));
    const accepted = await request(app.port, '/api/dispatcher/enqueue', 'POST', {
      id: 'approval-e2e', title: 'Approval test', prompt: 'Run the requested safe command.', allowedTools: ['exec_command']
    });
    assert.equal(accepted.status, 200);
    const approval = await approvalVisible;
    assert.equal(commandCalls, 0, 'command must remain undispatched while approval is pending');
    assert.equal(approval.name, 'exec_command');
    assert.equal(approval.args.command, 'printf approved');
    const stale = await request(app.port, '/api/dispatcher/approval', 'POST', {
      taskId: 'approval-e2e', requestId: approval.requestId, sessionId: 'wrong-session', decision: 'approve'
    });
    assert.equal(stale.status, 409);
    const approved = await request(app.port, '/api/dispatcher/approval', 'POST', {
      taskId: 'approval-e2e', requestId: approval.requestId, sessionId: approval.sessionId, decision: 'approve'
    });
    assert.equal(approved.status, 200);
    const replayed = await request(app.port, '/api/dispatcher/approval', 'POST', {
      taskId: 'approval-e2e', requestId: approval.requestId, sessionId: approval.sessionId, decision: 'approve'
    });
    assert.equal(replayed.status, 409, 'an approval request must be one-shot');
    const outcome = await blocked;
    assert.match(outcome.reason, /실패한 Codex 도구 실행이 남아 있거나 성공 증거가 부족합니다/);
    assert.equal(commandCalls, 0, 'approval alone must not authorize a shell command without path ownership');
    const snapshot = await request(app.port, '/api/dispatcher');
    const task = snapshot.body.terminalTasks.find(item => item.id === 'approval-e2e');
    assert.equal(task.status, 'blocked');
    assert.equal(task.executionEvidence.failedCount, 1);
    assert.equal(task.pendingApproval, null);
    assert.ok(app.engine.sessions.readSession(task.sessionId).some(item => item.type === 'tool_result'
      && item.tool === 'exec_command' && /셸의 변경 경로를 검증할 수 없어 셸 명령을 차단/.test(item.result?.error || '')));
  } finally {
    if (app) app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('rejecting dispatcher approval leaves the tool unexecuted and task blocked', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-dispatch-reject-'));
  let providerCalls = 0;
  let commandCalls = 0;
  let app;
  try {
    app = new DesktopServer({
      isolated: true,
      approvalPolicy: 'on-request',
      dataDir,
      workspaceDir: path.join(dataDir, 'workspace'),
      port: 0,
      enableQuotaRefresh: false,
      commandRunner: async () => { commandCalls++; return { exitCode: 0 }; },
      providerAdapter: async () => {
        providerCalls++;
        return providerCalls === 1
          ? { content: '', toolCalls: [{ id: 'rejected-command', name: 'exec_command', args: { command: 'safe command' } }] }
          : { content: 'Approval was declined.', toolCalls: [] };
      }
    });
    app.engine.priorityChain.setTiers([DEFAULT_PRESET_TIERS[0]]);
    app.engine.dispatcher.getMemoryMetrics = () => ({ allowedWorkers: 1 });
    await app.start();
    const approvalVisible = new Promise(resolve => app.engine.dispatcher.on('queue_updated', () => {
      const task = app.engine.dispatcher.activeWorkers.get('reject-e2e')?.task;
      if (task?.pendingApproval) resolve(task.pendingApproval);
    }));
    const blocked = new Promise(resolve => app.engine.dispatcher.once('worker_blocked', resolve));
    const accepted = await request(app.port, '/api/dispatcher/enqueue', 'POST', {
      id: 'reject-e2e', title: 'Approval rejection test', prompt: 'Run a command only if approved.', allowedTools: ['exec_command']
    });
    assert.equal(accepted.status, 200);
    const approval = await approvalVisible;
    const rejected = await request(app.port, '/api/dispatcher/approval', 'POST', {
      taskId: 'reject-e2e', requestId: approval.requestId, sessionId: approval.sessionId, decision: 'reject'
    });
    assert.equal(rejected.status, 200);
    const outcome = await blocked;
    assert.match(outcome.reason, /사용자가 도구 실행을 거절해 작업을 차단/);
    assert.equal(commandCalls, 0);
  } finally {
    if (app) app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('dispatcher provides a sanitized live priority snapshot to every task', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-dispatch-priority-context-'));
  let providerCalls = 0;
  let receivedPrompt = '';
  let app;
  try {
    app = new DesktopServer({
      isolated: true,
      approvalPolicy: 'on-request',
      dataDir,
      workspaceDir: path.join(dataDir, 'workspace'),
      port: 0,
      enableQuotaRefresh: false,
      providerAdapter: async (tier, history) => {
        providerCalls += 1;
        const promptEntry = history.find(item => item.role === 'user' && item.content?.includes('Only Chat trusted runtime priority snapshot'));
        if (promptEntry) receivedPrompt = JSON.stringify([promptEntry]);
        if (providerCalls === 1) return { content: '', toolCalls: [{ id: 'read-fixture', name: 'read_file', args: { path: 'todo-fixture.txt' } }] };
        return { content: 'Priority snapshot was checked.' };
      }
    });
    fs.mkdirSync(app.engine.workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(app.engine.workspaceDir, 'todo-fixture.txt'), 'read-only fixture');
    const tiers = [
      { ...DEFAULT_PRESET_TIERS[0], id: 'tier-one', tier: 1, email: 'private@example.com' },
      { ...DEFAULT_PRESET_TIERS[1], id: 'tier-two', tier: 2, email: 'secret2@example.com' },
      { ...DEFAULT_PRESET_TIERS[2], id: 'tier-three', tier: 3, email: 'secret3@example.com' }
    ];
    app.engine.priorityChain.setTiers(tiers);
    app.engine.priorityChain.isTierReady = tier => tier.id !== 'tier-two';
    app.engine.priorityChain.updateTierQuota('tier-one', 0);
    app.engine.priorityChain.tierHealth.get('tier-one').nextResetAt = 1_800_000_000_000;
    app.engine.dispatcher.getMemoryMetrics = () => ({ allowedWorkers: 1 });
    await app.start();

    const completed = new Promise(resolve => {
      for (const eventName of ['worker_completed', 'worker_blocked', 'worker_failed']) {
        app.engine.dispatcher.once(eventName, value => resolve({ eventName, value }));
      }
    });
    const accepted = await request(app.port, '/api/dispatcher/enqueue', 'POST', {
      id: 'priority-context-e2e',
      title: 'Priority runtime context',
      prompt: 'Read todo-fixture.txt and explain the active priority tier.',
      allowedTools: ['read_file']
    });
    assert.equal(accepted.status, 200);
    const outcome = await completed;
    assert.equal(outcome.eventName, 'worker_completed', JSON.stringify(outcome.value));

    const userPrompt = JSON.parse(receivedPrompt).findLast(item => item.role === 'user')?.content || '';
    assert.match(userPrompt, /Only Chat trusted runtime priority snapshot/, `provider prompt lacked status context: history=${receivedPrompt}`);
    const snapshot = JSON.parse(userPrompt.split('[Only Chat trusted runtime priority snapshot]\n')[1]);
    assert.equal(snapshot.activeTierId, 'tier-three');
    assert.equal(snapshot.tiers[0].remainingPercent, 0);
    assert.equal(snapshot.tiers[0].quotaResetAt, 1_800_000_000_000);
    assert.equal(snapshot.tiers[1].connected, false);
    assert.equal(snapshot.tiers[2].active, true);
    assert.doesNotMatch(userPrompt, /private@example\.com|secret2@example\.com|secret3@example\.com/);
    assert.equal(outcome.value.task.executionEvidence.successfulCount, 1);
  } finally {
    if (app) app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
