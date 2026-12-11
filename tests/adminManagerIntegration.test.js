'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { AgentEngine } = require('../src/core/AgentEngine.js');
const { TaskRegistryStore } = require('../src/core/TaskRegistryStore.js');

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-admin-manager-'));
  const workspace = path.join(profile, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'README.md'), 'manager fixture\n');
  fs.writeFileSync(path.join(workspace, 'NOTES.md'), 'second manager fixture\n');
  fs.writeFileSync(path.join(workspace, 'NOTES2.md'), 'third manager fixture\n');
  fs.writeFileSync(path.join(workspace, 'NOTES3.md'), 'fourth manager fixture\n');
  fs.writeFileSync(path.join(workspace, 'METADATA.md'), 'metadata fixture\n');
  fs.writeFileSync(path.join(workspace, 'BBS_RESUMED.md'), 'bbs resumed fixture\n');
  fs.writeFileSync(path.join(workspace, 'DEPENDENT.md'), 'dependent fixture\n');
  fs.writeFileSync(path.join(workspace, 'outside.md'), 'outside fixture\n');
  fs.mkdirSync(path.join(workspace, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'docs/retry.md'), 'retry doc fixture\n');
  fs.writeFileSync(path.join(workspace, 'docs/retry.test.md'), 'retry test fixture\n');
  fs.mkdirSync(path.join(workspace, 'src/core'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src/core/AgentEngine.js'), 'engine fixture\n');
  fs.writeFileSync(path.join(workspace, 'src/core/TaskRegistryStore.js'), 'registry store fixture\n');
  fs.mkdirSync(path.join(workspace, 'src/providers'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src/providers/AntigravityCliAdapter.js'), 'provider adapter fixture\n');
  fs.writeFileSync(path.join(workspace, 'src/providers/PlanCaseRecovery.js'), 'case-sensitive source fixture\n');
  fs.writeFileSync(path.join(workspace, 'src/providers/ContradictionRecovery.js'), 'contradictory plan source fixture\n');
  fs.mkdirSync(path.join(workspace, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'tests/taskRegistryStore.test.js'), 'registry store test fixture\n');
  fs.writeFileSync(path.join(workspace, 'tests/dispatcherToolEvidence.test.js'), 'dispatcher evidence test fixture\n');
  fs.writeFileSync(path.join(workspace, 'tests/antigravityCliAdapter.test.js'), 'provider adapter test fixture\n');
  fs.writeFileSync(path.join(workspace, 'tests/PlanCaseRecovery.test.js'), 'case-sensitive regression fixture\n');
  fs.writeFileSync(path.join(workspace, 'tests/ContradictionRecovery.test.js'), 'contradictory plan regression fixture\n');
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'Only Chat Test', GIT_AUTHOR_EMAIL: 'only-chat-test@example.invalid', GIT_COMMITTER_NAME: 'Only Chat Test', GIT_COMMITTER_EMAIL: 'only-chat-test@example.invalid' };
  execFileSync('git', ['init', '--quiet'], { cwd: workspace, env: gitEnv });
  execFileSync('git', ['add', 'README.md', 'src/providers/PlanCaseRecovery.js', 'tests/PlanCaseRecovery.test.js'], { cwd: workspace, env: gitEnv });
  execFileSync('git', ['commit', '--quiet', '-m', 'manager fixture'], { cwd: workspace, env: gitEnv });
  let receivedHistory;
  let delegated;
  let enqueued;
  let enqueueCalls = 0;
  const leaseTimers = [];
  const taskRegistryStore = new TaskRegistryStore({ dataDir: path.join(profile, 'registry') });
  const engine = new AgentEngine({
    isolated: true,
    dataDir: profile,
    workspaceDir: workspace,
    taskRegistryStore,
    scheduleManagerLeaseRenewal: (callback, intervalMs) => {
      const timer = { callback, intervalMs, cancelled: false, unref() {} };
      leaseTimers.push(timer);
      return timer;
    },
    cancelManagerLeaseRenewal: timer => { timer.cancelled = true; },
    providerAdapter: async (_tier, history, _hooks, context) => {
      receivedHistory = history;
      assert.deepEqual(context.allowedTools, [], 'manager planning must not expose workspace tools to the provider');
      return { content: JSON.stringify({ type: 'executor_plan', summary: '설정 구현을 나눕니다', feasibility: { status: 'ready', reason: '실행자와 읽기 권한이 준비되어 있습니다.' }, tasks: [
        { title: '필요 범위 확인', prompt: '사용자 요청에서 구현 범위와 검증 조건을 정리합니다.', files: ['src/core/AgentEngine.js'], allowedTools: ['read_file'] },
        { title: '후속 구현', prompt: '앞선 범위 확인 결과를 바탕으로 구현합니다.', files: ['DEPENDENT.md'], allowedTools: ['read_file'], dependsOn: [0] }
      ] }), toolCalls: [] };
    }
  });
  try {
    engine.priorityChain.upsertTier({ id: 'synthetic', name: 'Synthetic', provider: 'test', model: 'offline' });
    engine.isolated = false;
    engine._ensureAccountRouterTier = async () => false; // Never discover real providers in this synthetic fixture.
    engine.initSession();
    const managerSessionId = engine.currentSession.sessionId;
    engine.dispatcher.enqueueTasks = (tasks, managerContext = {}) => {
      enqueueCalls += 1;
      enqueued = tasks.map(task => ({ ...task, ...managerContext, status: 'queued' }));
      return enqueued;
    };
    const deltas = [];
    const response = await engine.executeTurn('이 요청을 수행해 줘', {
      managerMode: true,
      managerSystemMessage: { role: 'system', content: '실제 capability 요약' },
      onMessageDelta: text => deltas.push(text),
      onManagerDelegation: event => { delegated = event; }
    });

    assert.equal(receivedHistory[0].role, 'system');
    assert.match(receivedHistory[0].content, /실제 capability/);
    assert.deepEqual(engine.conversationHistory.map(item => item.role), ['user', 'assistant']);
    assert.equal(response.toolCalls.length, 0);
    assert.match(response.content, /실행자 1개 작업을 큐에 접수/);
    assert.match(response.content, /실행 가능:/);
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0].requireToolExecution, true);
    assert.deepEqual(enqueued[0].allowedTools, ['read_file']);
    assert.match(enqueued[0].registryTaskKey, /^manager-[a-f0-9]{48}$/);
    assert.equal(enqueued[0].id, `${enqueued[0].registryTaskKey}-1`);
    assert.equal(delegated.tasks[0].id, enqueued[0].id);
    assert.equal(delegated.registryTaskKey, enqueued[0].registryTaskKey);
    const storedPlan = taskRegistryStore.getTask(delegated.registryTaskKey);
    assert.equal(storedPlan.status, 'claimed');
    assert.equal(storedPlan.repositoryPath, fs.realpathSync(workspace));
    assert.equal(storedPlan.execution.tasks[0].prompt, '사용자 요청에서 구현 범위와 검증 조건을 정리합니다.');
    assert.deepEqual(deltas, [response.content]);
    const saved = engine.sessions.readSession(engine.currentSession.sessionId);
    assert.equal(saved.some(item => item.content === '실제 capability 요약'), false);
    assert.equal(saved.some(item => item.type === 'tool_result'), false);
    assert.equal(saved.some(item => item.type === 'manager_delegation' && item.tasks[0].id === enqueued[0].id), true);
    const duplicate = await engine.executeTurn('이 요청을 수행해 줘', {
      managerMode: true,
      managerSystemMessage: { role: 'system', content: '실제 capability 요약' }
    });
    assert.equal(engine.currentSession.sessionId, managerSessionId);
    assert.match(duplicate.content, /중복 실행은 추가하지 않았습니다/);
    assert.equal(enqueueCalls, 1, 'identical manager plans must not be queued twice');
    const worker = enqueued[0];
    assert.equal(worker.managerOwnerChatId, managerSessionId);
    engine.dispatcher.emit('worker_started', { task: worker });
    await engine.managerProgressQueues.get(delegated.registryTaskKey);
    assert.equal(leaseTimers[0].intervalMs, 5 * 60_000);
    const revisionBeforeRenewal = taskRegistryStore.getTask(delegated.registryTaskKey).revision;
    await leaseTimers[0].callback();
    assert.ok(taskRegistryStore.getTask(delegated.registryTaskKey).revision > revisionBeforeRenewal);
    engine.dispatcher.emit('worker_completed', { task: worker, result: {
      status: 'completed', sessionId: 'worker-session-1', result: '작업 결과가 저장되었습니다.', executionEvidence: null
    } });
    await engine.managerProgressQueues.get(delegated.registryTaskKey);
    const completedParent = taskRegistryStore.getTask(delegated.registryTaskKey);
    assert.equal(completedParent.status, 'executing');
    assert.equal(completedParent.executionProgress[0].status, 'completed');
    assert.equal(completedParent.executionProgress[1].status, 'queued');
    assert.equal(completedParent.executionProgress[0].result, '작업 결과가 저장되었습니다.');
    assert.equal(completedParent.executionProgress[0].sessionId, 'worker-session-1');
    assert.equal(enqueued.length, 1, 'the dependent worker is queued only after its prerequisite is completed');
    const dependentWorker = enqueued[0];
    engine.dispatcher.emit('worker_started', { task: dependentWorker });
    await engine.managerProgressQueues.get(delegated.registryTaskKey);
    engine.dispatcher.emit('worker_completed', { task: dependentWorker, result: {
      status: 'completed', sessionId: 'worker-session-2', result: '후속 작업 완료', executionEvidence: null
    } });
    await engine.managerProgressQueues.get(delegated.registryTaskKey);
    assert.equal(taskRegistryStore.getTask(delegated.registryTaskKey).status, 'verifying');
    assert.equal(leaseTimers[0].cancelled, true);
    const recoveryPlan = {
      kind: 'executor-plan', summary: 'Retry only unfinished work', tasks: [
        { title: 'Review docs', prompt: 'Review the selected doc.', files: ['docs/retry.md'], allowedTools: ['read_file'] },
        { title: 'Review tests', prompt: 'Review the selected test.', files: ['docs/retry.test.md'], allowedTools: ['read_file'] }
      ]
    };
    await taskRegistryStore.createTask({ taskKey: 'manager-resume-fixture', title: recoveryPlan.summary,
      creatorChatId: managerSessionId, repositoryPath: workspace, baseSha: 'a'.repeat(40), paths: ['docs/retry.md', 'docs/retry.test.md'],
      nextAction: 'Run saved tasks', idempotencyKey: 'create-resume-fixture', execution: recoveryPlan });
    await taskRegistryStore.claimTask({ taskKey: 'manager-resume-fixture', ownerChatId: managerSessionId, idempotencyKey: 'claim-resume-fixture' });
    await taskRegistryStore.recordExecutorProgress({ taskKey: 'manager-resume-fixture', ownerChatId: managerSessionId,
      executorId: 'manager-resume-fixture-1', status: 'running', idempotencyKey: 'resume-fixture-start-1' });
    await taskRegistryStore.recordExecutorProgress({ taskKey: 'manager-resume-fixture', ownerChatId: managerSessionId,
      executorId: 'manager-resume-fixture-1', status: 'blocked', idempotencyKey: 'resume-fixture-block-1',
      reason: 'Approval unavailable.', result: 'Keep this result.' });
    await taskRegistryStore.recordExecutorProgress({ taskKey: 'manager-resume-fixture', ownerChatId: managerSessionId,
      executorId: 'manager-resume-fixture-2', status: 'running', idempotencyKey: 'resume-fixture-start-2' });
    await taskRegistryStore.recordExecutorProgress({ taskKey: 'manager-resume-fixture', ownerChatId: managerSessionId,
      executorId: 'manager-resume-fixture-2', status: 'completed', idempotencyKey: 'resume-fixture-done-2', result: 'Already done.' });
    const resumed = await engine.resumeManagerPlan({ taskKey: 'manager-resume-fixture', ownerChatId: 'different-chat', idempotencyKey: 'resume-fixture-ok' });
    assert.equal(resumed.accepted, true);
    assert.equal(resumed.queuedCount, 1);
    assert.equal(taskRegistryStore.getTask('manager-resume-fixture').creatorChatId, managerSessionId);
    assert.equal(taskRegistryStore.getTask('manager-resume-fixture').lastUpdatedByChatId, 'different-chat');
    assert.deepEqual(enqueued.map(task => task.id), ['manager-resume-fixture-1']);
    assert.equal(enqueued[0].repositoryPath, fs.realpathSync(workspace), 'resumed workers must keep the task-owned repository root');
    assert.equal(taskRegistryStore.getTask('manager-resume-fixture').executionProgress[0].history[0].result, 'Keep this result.');
    assert.equal(taskRegistryStore.getTask('manager-resume-fixture').executionProgress[1].status, 'completed');
    engine.dispatcher.emit('worker_started', { task: enqueued[0] });
    await engine.managerProgressQueues.get('manager-resume-fixture');
    const enqueueCountAfterResume = enqueueCalls;
    const replayedResume = await engine.resumeManagerPlan({ taskKey: 'manager-resume-fixture', ownerChatId: 'different-chat', idempotencyKey: 'resume-fixture-ok' });
    assert.equal(replayedResume.replayed, true);
    assert.equal(enqueueCalls, enqueueCountAfterResume, 'replayed resume must not enqueue duplicate workers');
    engine.dispatcher.emit('worker_completed', { task: enqueued[0], result: { sessionId: 'retry-session', result: 'Retry complete.', executionEvidence: null } });
    await engine.managerProgressQueues.get('manager-resume-fixture');
    assert.equal(leaseTimers[1].cancelled, true);

    fs.writeFileSync(path.join(workspace, 'BBS_RESUMED.md'), 'resumed worker fixture\n');
    const resumedProgressTaskKey = 'manager-resumed-progress-fixture';
    const resumedProgressPlan = { kind: 'executor-plan', summary: 'Persist resumed worker progress', tasks: [
      { title: 'Read the resumed fixture', prompt: 'Read BBS_RESUMED.md.', files: ['BBS_RESUMED.md'], allowedTools: ['read_file'] }
    ] };
    await taskRegistryStore.createTask({ taskKey: resumedProgressTaskKey, title: resumedProgressPlan.summary,
      creatorChatId: managerSessionId, repositoryPath: workspace,
      baseSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace, encoding: 'utf8' }).trim(),
      paths: ['BBS_RESUMED.md'], nextAction: 'Queue the resumed worker.', execution: resumedProgressPlan,
      idempotencyKey: 'create-resumed-progress-fixture' });
    await taskRegistryStore.claimTask({ taskKey: resumedProgressTaskKey, ownerChatId: managerSessionId,
      idempotencyKey: 'claim-resumed-progress-fixture' });
    const progressEvidence = { attemptedCount: 1, successfulCount: 1, failedCount: 0,
      allowedToolViolationCount: 0, approvalBlockedCount: 0, approvalUnavailableCount: 0, approvalDeniedCount: 0,
      approvalExpiredCount: 0, approvalInvalidCount: 0, disallowedToolNames: [], toolNames: ['read_file'],
      failedReadCallFingerprints: [], recoveredReadCallFingerprints: [] };
    const resumedProgressWorker = { id: `${resumedProgressTaskKey}-1`, registryTaskKey: resumedProgressTaskKey,
      managerOwnerChatId: managerSessionId, status: 'running' };
    engine.dispatcher.emit('worker_started', { task: resumedProgressWorker });
    await engine.managerProgressQueues.get(resumedProgressTaskKey);
    assert.equal(taskRegistryStore.getTask(resumedProgressTaskKey).executionProgress[0].status, 'running');
    engine.dispatcher.emit('worker_completed', { task: resumedProgressWorker, result: { sessionId: 'resumed-worker-session',
      result: 'First read completed without the reviewer quote.', executionEvidence: progressEvidence } });
    await engine.managerProgressQueues.get(resumedProgressTaskKey);
    const firstProgressCompletion = taskRegistryStore.getTask(resumedProgressTaskKey);
    assert.equal(firstProgressCompletion.executionProgress[0].status, 'completed');
    assert.equal(firstProgressCompletion.executionProgress[0].attempt, 1);
    assert.equal(firstProgressCompletion.status, 'verifying');
    await taskRegistryStore.updateCheckpoint({ taskKey: resumedProgressTaskKey, ownerChatId: managerSessionId,
      status: 'reviewing', nextAction: 'Apply the reviewer correction.', blocker: 'Add direct source evidence.',
      evidenceRefs: ['manager-review-attempt:1'], idempotencyKey: 'review-resumed-progress-fixture' });
    const reviewCorrection = await taskRegistryStore.resumeExecutorPlan({ taskKey: resumedProgressTaskKey,
      ownerChatId: managerSessionId, reviewCorrection: true, reviewerFeedback: 'Add one direct source quote.',
      idempotencyKey: 'correct-resumed-progress-fixture' });
    assert.equal(reviewCorrection.accepted, true);
    const resumedCorrectionWorker = { ...reviewCorrection.tasks[0], registryTaskKey: resumedProgressTaskKey,
      managerOwnerChatId: managerSessionId, status: 'running' };
    engine.dispatcher.emit('worker_resumed', { task: resumedCorrectionWorker });
    await engine.managerProgressQueues.get(resumedProgressTaskKey);
    const persistedResumeStart = taskRegistryStore.getTask(resumedProgressTaskKey);
    assert.equal(persistedResumeStart.executionProgress[0].status, 'running', 'resumed workers must persist the queued → running transition');
    assert.equal(persistedResumeStart.executionProgress[0].attempt, 2);
    assert.equal(persistedResumeStart.executionProgress[0].sessionId, 'resumed-worker-session');
    engine.dispatcher.emit('worker_completed', { task: resumedCorrectionWorker, result: { sessionId: 'resumed-worker-session',
      result: 'Read-only evidence recorded.', executionEvidence: progressEvidence } });
    await engine.managerProgressQueues.get(resumedProgressTaskKey);
    const persistedResumeCompletion = taskRegistryStore.getTask(resumedProgressTaskKey);
    assert.equal(persistedResumeCompletion.executionProgress[0].status, 'completed');
    assert.equal(persistedResumeCompletion.executionProgress[0].attempt, 2);
    assert.equal(persistedResumeCompletion.status, 'verifying');
    assert.equal(leaseTimers.at(-1).cancelled, true, 'the completed resumed worker releases its task lease renewal');

    let refusalRecoveryCalls = 0;
    let refusalRecoveryHistory;
    engine.providerAdapter = async (_tier, history) => {
      refusalRecoveryCalls++;
      if (refusalRecoveryCalls === 1) return { content: '요청된 경로의 실행자 작업을 큐에 넣는 기능은 이 대화에서 제공되지 않아 파일을 읽지 못했습니다.', toolCalls: [] };
      refusalRecoveryHistory = history;
      return { content: JSON.stringify({ type: 'executor_plan', summary: 'Read the scoped 3F TODO', feasibility: { status: 'ready', reason: 'One read-only task uses the available executor.' }, tasks: [
      { title: 'Read disabled integration TODO', prompt: 'Read the specified TODO section only.', files: ['README.md'], allowedTools: ['read_file'] }
      ] }), toolCalls: [] };
    };
    const queuedBeforeRefusalRecovery = enqueueCalls;
    const recoveredManagerResponse = await engine.executeTurn('3F TODO를 read-only로 확인해줘', {
      managerMode: true,
      managerExecutionAllowed: true,
      managerSystemMessage: { role: 'system', content: 'work.delegate is executable.' }
    });
    assert.equal(refusalRecoveryCalls, 2, 'a false executor-unavailable response receives one bounded replanning attempt');
    assert.equal(enqueueCalls, queuedBeforeRefusalRecovery + 1);
    assert.match(recoveredManagerResponse.content, /실행자 1개 작업을 큐에 접수/);
    assert.match(recoveredManagerResponse.content, /한 번 다시 확인했습니다/);
    assert.match(refusalRecoveryHistory.at(-1).content, /return exactly one valid executor_plan JSON object/);
    assert.equal(enqueued[0].allowedTools.includes('read_file'), true);
    let metadataRefusalRecoveryCalls = 0;
    let metadataRefusalRecoveryHistory;
    engine.providerAdapter = async (_tier, history) => {
      metadataRefusalRecoveryCalls++;
      if (metadataRefusalRecoveryCalls === 1) return { content: 'The current administrator capability metadata does not provide the verified work.delegate invocation or its task-plan schema, so I cannot execute this.', toolCalls: [] };
      metadataRefusalRecoveryHistory = history;
      return { content: JSON.stringify({ type: 'executor_plan', summary: 'Read the manager metadata refusal fixture', feasibility: { status: 'ready', reason: 'The live capability registry confirms the scoped executor is available.' }, tasks: [
        { title: 'Read the metadata refusal fixture', prompt: 'Read only METADATA.md.', files: ['METADATA.md'], allowedTools: ['read_file'] }
      ] }), toolCalls: [] };
    };
    const queuedBeforeMetadataRecovery = enqueueCalls;
    const recoveredMetadataRefusal = await engine.executeTurn('Read only METADATA.md', {
      managerMode: true,
      managerExecutionAllowed: true,
      managerSystemMessage: { role: 'system', content: 'work.delegate is executable. The executor_plan JSON schema is provided.' }
    });
    assert.equal(metadataRefusalRecoveryCalls, 2, 'capability-metadata claims that omit the executor schema receive one bounded replan');
    assert.equal(enqueueCalls, queuedBeforeMetadataRecovery + 1, 'only the recovered validated plan is queued');
    assert.match(recoveredMetadataRefusal.content, /실행자 1개 작업을 큐에 접수/);
    assert.match(metadataRefusalRecoveryHistory.at(-1).content, /did not return the required machine-readable execution plan/);
    let falseQueueClaimRecoveryCalls = 0;
    let falseQueueClaimRecoveryHistory;
    engine.providerAdapter = async (_tier, history) => {
      falseQueueClaimRecoveryCalls++;
      if (falseQueueClaimRecoveryCalls === 1) return { content: '실행 계획 manager-fake를 저장하고 실행자 1개 작업을 큐에 접수했습니다.', toolCalls: [] };
      falseQueueClaimRecoveryHistory = history;
      return { content: JSON.stringify({ type: 'executor_plan', summary: 'Read the scoped 3F TODO after a false queue claim', feasibility: { status: 'ready', reason: 'One read-only task uses the available executor.' }, tasks: [
        { title: 'Read the requested 3F files after false queue claim', prompt: 'Read only the six requested files after the manager made a false queue claim.', files: ['NOTES.md'], allowedTools: ['read_file'] }
      ] }), toolCalls: [] };
    };
    const queuedBeforeFalseQueueClaim = enqueueCalls;
    const recoveredFalseQueueClaim = await engine.executeTurn('Read the requested 3F files', {
      managerMode: true,
      managerExecutionAllowed: true,
      managerSystemMessage: { role: 'system', content: 'work.delegate is executable.' }
    });
    assert.equal(falseQueueClaimRecoveryCalls, 2, 'an unverified prose queue claim receives one bounded structured replanning attempt');
    assert.equal(enqueueCalls, queuedBeforeFalseQueueClaim + 1, `only the recovered validated plan is queued: ${recoveredFalseQueueClaim.content}`);
    assert.match(recoveredFalseQueueClaim.content, /실행자 1개 작업을 큐에 접수/);
    assert.match(falseQueueClaimRecoveryHistory.at(-1).content, /no task was actually verified as queued/);
    assert.equal(enqueued.at(-1).allowedTools.includes('read_file'), true);
    let declinedPlanRecoveryCalls = 0;
    let declinedPlanRecoveryHistory;
    let declinedPlanRecoveryAllowedTools;
    engine.providerAdapter = async (_tier, history, _hooks, context) => {
      declinedPlanRecoveryCalls++;
      if (declinedPlanRecoveryCalls === 1) return { content: '관리자 모드는 작업을 직접 실행하지 않습니다. 실행자에게 맡기려면 허용된 JSON 작업 계획을 작성해 주세요.', toolCalls: [] };
      declinedPlanRecoveryHistory = history;
      declinedPlanRecoveryAllowedTools = context.allowedTools;
      return { content: JSON.stringify({ type: 'executor_plan', summary: 'Read a separate manager fixture after declined plan', feasibility: { status: 'ready', reason: 'One read-only task uses the available executor.' }, tasks: [
        { title: 'Read the third fixture after declined plan', prompt: 'Read only NOTES2.md after replanning.', files: ['NOTES2.md'], allowedTools: ['read_file'] }
      ] }), toolCalls: [] };
    };
    const queuedBeforeDeclinedPlan = enqueueCalls;
    const recoveredDeclinedPlan = await engine.executeTurn('Read only NOTES2.md', {
      managerMode: true,
      managerExecutionAllowed: true,
      managerSystemMessage: { role: 'system', content: 'work.delegate is executable.' }
    });
    assert.equal(declinedPlanRecoveryCalls, 2, 'a manager-mode request for the user to write the plan receives one bounded recovery');
    assert.deepEqual(declinedPlanRecoveryAllowedTools, [], 'manager recovery must not expose workspace tools to the provider');
    assert.equal(enqueueCalls, queuedBeforeDeclinedPlan + 1, 'the recovered structured plan is actually enqueued');
    assert.match(recoveredDeclinedPlan.content, /실행자 1개 작업을 큐에 접수/);
    assert.match(declinedPlanRecoveryHistory.at(-1).content, /manager mode must produce the plan itself/);

    const exactReadPrompt = 'Perform exactly one delegated read-only verification task. Use only read_file. Allowed paths are exactly src/core/TaskRegistryStore.js and tests/taskRegistryStore.test.js.';
    const exactReadPlan = JSON.stringify({ type: 'executor_plan', summary: 'Read the requested source and regression test',
      feasibility: { status: 'ready', reason: 'One read-only executor can inspect the exact requested files.' }, tasks: [
        { title: 'Read the requested source and regression test', prompt: 'Read both files and report supported evidence only.',
          files: ['src/core/TaskRegistryStore.js', 'tests/taskRegistryStore.test.js'], allowedTools: ['read_file'] }
      ] });
    let invalidPlanRecoveryCalls = 0;
    let invalidPlanRecoveryHistory;
    engine.providerAdapter = async (_tier, history, _hooks, context) => {
      invalidPlanRecoveryCalls++;
      assert.deepEqual(context.allowedTools, []);
      if (invalidPlanRecoveryCalls === 1) return { content: JSON.stringify({ type: 'executor_plan',
        summary: 'Requested read-only verification', feasibility: { status: 'ready', reason: 'Read files.' }, tasks: [] }), toolCalls: [] };
      invalidPlanRecoveryHistory = history;
      return { content: exactReadPlan, toolCalls: [] };
    };
    const queuedBeforeInvalidPlanRecovery = enqueueCalls;
    const recoveredInvalidPlan = await engine.executeTurn(exactReadPrompt, {
      managerMode: true, managerExecutionAllowed: true,
      managerSystemMessage: { role: 'system', content: 'work.delegate is executable and has the executor_plan schema.' }
    });
    assert.equal(invalidPlanRecoveryCalls, 2, 'a malformed plan gets one bounded correction when the original user stated an exact read-only scope');
    assert.match(invalidPlanRecoveryHistory.at(-1).content, /exact scope: \{"repositoryPath":null,"files":\["src\/core\/TaskRegistryStore\.js","tests\/taskRegistryStore\.test\.js"\],"allowedTools":\["read_file"\]\}/);
    assert.equal(enqueueCalls, queuedBeforeInvalidPlanRecovery + 1);
    assert.match(recoveredInvalidPlan.content, /한 번 다시 확인했습니다/);
    assert.deepEqual(enqueued.at(-1).files, ['src/core/TaskRegistryStore.js', 'tests/taskRegistryStore.test.js']);
    assert.deepEqual(enqueued.at(-1).allowedTools, ['read_file']);

    let missingToolRecoveryCalls = 0;
    let missingToolRecoveryHistory;
    engine.providerAdapter = async (_tier, history, _hooks, context) => {
      missingToolRecoveryCalls++;
      assert.deepEqual(context.allowedTools, []);
      if (missingToolRecoveryCalls === 1) return { content: '현재 이 대화에서 사용할 수 있는 `read_file` 도구가 제공되지 않아 직접 확인할 수 없습니다.', toolCalls: [] };
      missingToolRecoveryHistory = history;
      return { content: exactReadPlan, toolCalls: [] };
    };
    const queuedBeforeMissingToolRecovery = enqueueCalls;
    const missingToolPrompt = `${exactReadPrompt} Confirm that delegated workers have the declared tool.`;
    const recoveredMissingToolClaim = await engine.executeTurn(missingToolPrompt, {
      managerMode: true, managerExecutionAllowed: true,
      managerSystemMessage: { role: 'system', content: 'work.delegate is executable and has the executor_plan schema.' }
    });
    assert.equal(missingToolRecoveryCalls, 2, 'the manager must distinguish its tool-free planning session from delegated worker tools');
    assert.match(missingToolRecoveryHistory.at(-1).content, /did not return the required machine-readable execution plan/);
    assert.equal(enqueueCalls, queuedBeforeMissingToolRecovery, 'an equivalent corrected plan must keep the existing idempotency guard');
    assert.match(recoveredMissingToolClaim.content, /중복 실행은 추가하지 않았습니다/);

    let widenedPlanRecoveryCalls = 0;
    engine.providerAdapter = async () => {
      widenedPlanRecoveryCalls++;
      return { content: widenedPlanRecoveryCalls === 1
        ? JSON.stringify({ type: 'executor_plan', summary: 'Invalid scoped plan', feasibility: { status: 'ready', reason: 'Retry.' }, tasks: [] })
        : JSON.stringify({ type: 'executor_plan', summary: 'Widened scope', feasibility: { status: 'ready', reason: 'Read extra file.' }, tasks: [
          { title: 'Read another file', prompt: 'Read another file.', files: ['outside.md'], allowedTools: ['read_file'] }
        ] }), toolCalls: [] };
    };
    const queuedBeforeWidenedPlanRecovery = enqueueCalls;
    const rejectedWidenedPlan = await engine.executeTurn(exactReadPrompt, {
      managerMode: true, managerExecutionAllowed: true,
      managerSystemMessage: { role: 'system', content: 'work.delegate is executable and has the executor_plan schema.' }
    });
    assert.equal(widenedPlanRecoveryCalls, 2);
    assert.equal(enqueueCalls, queuedBeforeWidenedPlanRecovery, 'a corrected plan with widened file scope is never queued');
    assert.match(rejectedWidenedPlan.content, /범위를 바꾸었습니다/);

    const exactCodeFiles = [
      'src/core/AgentEngine.js',
      'tests/dispatcherToolEvidence.test.js',
      'src/providers/AntigravityCliAdapter.js',
      'tests/antigravityCliAdapter.test.js'
    ];
    const exactCodeTools = ['workspace_path_ownership', 'read_file', 'edit_file', 'exec_command'];
    const exactCodePrompt = 'Only Chat/BBS fix its provider-tool error handling. Create exactly one task. exact files: '
      + `${exactCodeFiles.join(', ')}\nallowedTools: ${exactCodeTools.join(', ')}만.`;
    const invalidCodePromptPlan = JSON.stringify({ type: 'executor_plan', repositoryTarget: 'only-chat',
      summary: 'Fix Only Chat provider tool evidence', feasibility: { status: 'ready', reason: 'A single bounded task is available.' }, tasks: [
        { title: 'Fix provider tool evidence handling', prompt: '', files: exactCodeFiles, allowedTools: exactCodeTools }
      ] });
    const recoveredCodePlan = JSON.stringify({ type: 'executor_plan', repositoryTarget: 'only-chat',
      summary: 'Fix Only Chat provider tool evidence', feasibility: { status: 'ready', reason: 'A single bounded task is available.' }, tasks: [
        { title: 'Fix provider tool evidence handling', prompt: 'Inspect the exact files, correct provider tool evidence handling, and run the focused regression test.', files: exactCodeFiles, allowedTools: exactCodeTools }
      ] });
    let invalidCodePromptRecoveryCalls = 0;
    let invalidCodePromptRecoveryHistory;
    engine.providerAdapter = async (_tier, history, _hooks, context) => {
      invalidCodePromptRecoveryCalls++;
      assert.deepEqual(context.allowedTools, [], 'manager correction stays tool-free');
      if (invalidCodePromptRecoveryCalls === 1) return { content: invalidCodePromptPlan, toolCalls: [] };
      invalidCodePromptRecoveryHistory = history;
      return { content: recoveredCodePlan, toolCalls: [] };
    };
    const queuedBeforeInvalidCodePromptRecovery = enqueueCalls;
    const recoveredInvalidCodePromptPlan = await engine.executeTurn(exactCodePrompt, {
      managerMode: true,
      managerExecutionAllowed: true,
      managerSelfImprovementAllowed: true,
      managerSelfImprovementWorkspaceDir: workspace,
      managerSystemMessage: { role: 'system', content: 'work.delegate is executable and the executor_plan schema is available.' }
    });
    assert.equal(invalidCodePromptRecoveryCalls, 2, `one exact single-task Only Chat code plan may be corrected once after an invalid prompt: ${recoveredInvalidCodePromptPlan.content}`);
    assert.match(invalidCodePromptRecoveryHistory.at(-1).content, /Keep the sole task prompt under 1000 characters/);
    assert.equal(enqueueCalls, queuedBeforeInvalidCodePromptRecovery + 1);
    assert.match(recoveredInvalidCodePromptPlan.content, /한 번 다시 확인했습니다/);
    assert.deepEqual(enqueued.at(-1).files, exactCodeFiles);
    assert.deepEqual(enqueued.at(-1).allowedTools, exactCodeTools);

    const contradictoryFiles = ['src/providers/ContradictionRecovery.js', 'tests/ContradictionRecovery.test.js'];
    const contradictoryPrompt = 'Only Chat/BBS repair the exact planner contract. Create exactly one task. exact files: '
      + `${contradictoryFiles.join(', ')}\nallowedTools: ${exactCodeTools.join(', ')}만.`;
    const contradictoryCodePlan = JSON.stringify({ type: 'executor_plan', repositoryTarget: 'only-chat',
      summary: 'Fix Only Chat provider tool evidence with a contradictory commit condition',
      feasibility: { status: 'ready', reason: 'A single bounded task is available.' }, tasks: [
        { title: 'Fix provider tool evidence handling',
          prompt: 'Commit the fix only after tests pass. Do not commit the fix.',
          files: contradictoryFiles, allowedTools: exactCodeTools }
      ] });
    const correctedContradictoryCodePlan = JSON.stringify({ type: 'executor_plan', repositoryTarget: 'only-chat',
      summary: 'Fix Only Chat provider tool evidence after correcting the invalid commit contract',
      feasibility: { status: 'ready', reason: 'The exact single-task scope is valid.' }, tasks: [
        { title: 'Fix provider tool evidence handling',
          prompt: 'Inspect the exact files, correct provider tool evidence handling, verify the original failure is covered, and run its focused regression test.',
          files: contradictoryFiles, allowedTools: exactCodeTools }
      ] });
    let contradictoryPlanRecoveryCalls = 0;
    let contradictoryPlanRecoveryHistory;
    engine.providerAdapter = async (_tier, history, _hooks, context) => {
      contradictoryPlanRecoveryCalls++;
      assert.deepEqual(context.allowedTools, [], 'contradictory-plan recovery remains planning-only');
      if (contradictoryPlanRecoveryCalls === 1) return { content: contradictoryCodePlan, toolCalls: [] };
      contradictoryPlanRecoveryHistory = history;
      return { content: correctedContradictoryCodePlan, toolCalls: [] };
    };
    const queuedBeforeContradictoryRecovery = enqueueCalls;
    const recoveredContradictoryPlan = await engine.executeTurn(contradictoryPrompt, {
      managerMode: true,
      managerExecutionAllowed: true,
      managerSelfImprovementAllowed: true,
      managerSelfImprovementWorkspaceDir: workspace,
      managerSystemMessage: { role: 'system', content: 'work.delegate is executable and the executor_plan schema is available.' }
    });
    assert.equal(contradictoryPlanRecoveryCalls, 2,
      `an exact single-task scope receives one recovery after contradictory commit wording: ${recoveredContradictoryPlan.content}`);
    assert.match(contradictoryPlanRecoveryHistory.at(-1).content, /계약이 모순됩니다.*커밋/u);
    assert.match(contradictoryPlanRecoveryHistory.at(-1).content, /Preserve this exact scope/u);
    assert.equal(enqueueCalls, queuedBeforeContradictoryRecovery + 1);
    assert.match(recoveredContradictoryPlan.content, /한 번 다시 확인했습니다/);
    assert.deepEqual(enqueued.at(-1).files, contradictoryFiles);
    assert.deepEqual(enqueued.at(-1).allowedTools, exactCodeTools);

    const pathRecoveryFiles = ['src/providers/PlanCaseRecovery.js', 'tests/PlanCaseRecovery.test.js'];
    const pathRecoveryTools = ['read_file'];
    const pathRecoveryPrompt = 'Only Chat BBS. Create exactly one task. exact files: '
      + `${pathRecoveryFiles.join(', ')}\nallowedTools: ${pathRecoveryTools.join(', ')}`;
    const caseMismatchPlan = JSON.stringify({ type: 'executor_plan', summary: 'Verify the exact Only Chat source scope',
      feasibility: { status: 'ready', reason: 'One bounded task can inspect the requested files.' }, tasks: [
        { title: 'Verify the exact Only Chat source scope', prompt: 'Inspect and test the requested implementation.',
          files: ['src/providers/plancaseRecovery.js', pathRecoveryFiles[1]], allowedTools: pathRecoveryTools }
      ] });
    const correctedPathPlan = JSON.stringify({ type: 'executor_plan', summary: 'Verify the exact Only Chat source scope',
      feasibility: { status: 'ready', reason: 'The user supplied an exact scope and the corrected paths resolve.' }, tasks: [
        { title: 'Verify the exact Only Chat source scope', prompt: 'Inspect and test the requested implementation.',
          files: pathRecoveryFiles, allowedTools: pathRecoveryTools }
      ] });
    let pathMismatchRecoveryCalls = 0;
    let pathMismatchRecoveryHistory;
    engine.providerAdapter = async (_tier, history, _hooks, context) => {
      pathMismatchRecoveryCalls++;
      assert.deepEqual(context.allowedTools, [], 'path correction remains a planning-only request');
      if (pathMismatchRecoveryCalls === 1) return { content: caseMismatchPlan, toolCalls: [] };
      pathMismatchRecoveryHistory = history;
      return { content: correctedPathPlan, toolCalls: [] };
    };
    const queuedBeforePathMismatchRecovery = enqueueCalls;
    const recoveredPathMismatchPlan = await engine.executeTurn(pathRecoveryPrompt, {
      managerMode: true,
      managerExecutionAllowed: true,
      managerSystemMessage: { role: 'system', content: 'work.delegate is executable and the executor_plan schema is available.' }
    });
    assert.equal(pathMismatchRecoveryCalls, 2, 'an explicitly scoped manager task gets one correction after case-sensitive path validation fails');
    assert.match(pathMismatchRecoveryHistory.at(-1).content, /Preserve this exact scope/u);
    assert.match(pathMismatchRecoveryHistory.at(-1).content, /"repositoryTarget":"workspace"/u);
    assert.equal(enqueueCalls, queuedBeforePathMismatchRecovery + 1, "only the corrected plan matching the user's exact file and tool scope is queued");
    assert.match(recoveredPathMismatchPlan.content, /한 번 다시 확인했습니다/);
    assert.deepEqual(enqueued.at(-1).files, pathRecoveryFiles);
    assert.deepEqual(enqueued.at(-1).allowedTools, pathRecoveryTools);

    let widenedCodeRecoveryCalls = 0;
    engine.providerAdapter = async () => {
      widenedCodeRecoveryCalls++;
      return { content: widenedCodeRecoveryCalls === 1 ? invalidCodePromptPlan : JSON.stringify({
        type: 'executor_plan', repositoryTarget: 'only-chat', summary: 'Widened Only Chat task scope',
        feasibility: { status: 'ready', reason: 'An extra file may help.' }, tasks: [
          { title: 'Widen the task', prompt: 'Inspect extra files.', files: [...exactCodeFiles, 'outside.md'], allowedTools: exactCodeTools }
        ]
      }), toolCalls: [] };
    };
    const queuedBeforeWidenedCodeRecovery = enqueueCalls;
    const rejectedWidenedCodePlan = await engine.executeTurn(exactCodePrompt, {
      managerMode: true,
      managerExecutionAllowed: true,
      managerSelfImprovementAllowed: true,
      managerSelfImprovementWorkspaceDir: workspace,
      managerSystemMessage: { role: 'system', content: 'work.delegate is executable and the executor_plan schema is available.' }
    });
    assert.equal(widenedCodeRecoveryCalls, 2);
    assert.equal(enqueueCalls, queuedBeforeWidenedCodeRecovery, 'a recovered plan that adds a file is never queued');
    assert.match(rejectedWidenedCodePlan.content, /범위를 바꾸었습니다/);

    const wrappedPlan = JSON.stringify({ type: 'executor_plan', summary: 'Read fixture after wrapped plan',
      feasibility: { status: 'ready', reason: 'One read-only task uses the available executor.' }, tasks: [
        { title: 'Read fixture after wrapped plan', prompt: 'Read only NOTES3.md.', files: ['NOTES3.md'], allowedTools: ['read_file'] }
      ] });
    let wrappedPlanCalls = 0;
    engine.providerAdapter = async (_tier, history, _hooks, context) => {
      if (++wrappedPlanCalls === 1) return { content: `요청한 작업을 위임합니다.\n\n${wrappedPlan}`, toolCalls: [] };
      assert.match(history.at(-1).content, /surrounded an executor_plan with prose or formatting/);
      assert.deepEqual(context.allowedTools, []);
      return { content: wrappedPlan, toolCalls: [] };
    };
    const wrappedOptions = { managerMode: true, managerExecutionAllowed: true,
      managerSystemMessage: { role: 'system', content: 'work.delegate is executable.' } };
    const queuedBeforeWrappedPlan = enqueueCalls;
    const recoveredWrappedPlan = await engine.executeTurn('Read only NOTES3.md', wrappedOptions);
    assert.equal(wrappedPlanCalls, 2);
    assert.equal(enqueueCalls, queuedBeforeWrappedPlan + 1);
    assert.match(recoveredWrappedPlan.content, /실행자 1개 작업을 큐에 접수/);
    wrappedPlanCalls = 0;
    engine.providerAdapter = async () => {
      wrappedPlanCalls++;
      return { content: `\x60\x60\x60json\n${wrappedPlan}\n\x60\x60\x60`, toolCalls: [] };
    };
    const stillWrapped = await engine.executeTurn('Read only NOTES3.md', wrappedOptions);
    assert.equal(wrappedPlanCalls, 2);
    assert.equal(enqueueCalls, queuedBeforeWrappedPlan + 1);
    assert.match(stillWrapped.content, /작업을 대기열에 넣지 않았습니다/);

    const priorIsolated = engine.isolated;
    const priorProviderAdapter = engine.providerAdapter;
    const workerContexts = [];
    let workerProviderCalls = 0;
    engine.isolated = true;
    engine.providerAdapter = async (_tier, history, _hooks, context) => {
      workerContexts.push(context);
      workerProviderCalls++;
      if (workerProviderCalls === 1) {
        return { content: 'README is probably a manager fixture.', toolCalls: [], protocol: 'openai-compatible' };
      }
      if (workerProviderCalls === 2) {
        assert.match(history.at(-1).content, /omitted the required tool call/,
          'a prose-only read-only response must be corrected with a required tool call');
        return { content: '', toolCalls: [{ id: 'read-file-profile-fixture', name: 'read_file', args: { path: 'README.md' } }], protocol: 'openai-compatible' };
      }
      assert.ok(history.some(message => message.role === 'tool' && /manager fixture/.test(message.content)),
        'the dispatched worker must receive the actual read_file result');
      return { content: 'Read README after tool result.', toolCalls: [], protocol: 'openai-compatible' };
    };
    let readFileWorker;
    try {
      readFileWorker = await engine._executeDispatchedTask({
        id: 'read-file-profile-fixture',
        title: 'Read README in delegated executor',
        prompt: 'Do not use tools other than read_file. Read README.md.',
        targetFiles: ['README.md'],
        allowedTools: ['read_file'],
        requireToolExecution: true
      });
    } finally {
      engine.isolated = priorIsolated;
      engine.providerAdapter = priorProviderAdapter;
    }
    assert.equal(readFileWorker.status, 'completed');
    assert.equal(readFileWorker.result, 'Read README after tool result.');
    assert.equal(readFileWorker.executionEvidence.attemptedCount, 1);
    assert.equal(readFileWorker.executionEvidence.successfulCount, 1);
    assert.equal(workerProviderCalls, 3);
    assert.deepEqual(workerContexts.map(context => context.requiredToolNames), [['read_file'], ['read_file'], null],
      'read_file remains required until a permitted read-only call succeeds');
    assert.deepEqual(workerContexts.map(context => context.toolProfile), ['file-read', null, 'file-read'],
      'the explicit single read_file allowlist must override no-tools prompt wording');
    engine.providerAdapter = async () => ({ content: JSON.stringify({ type: 'executor_plan', summary: '대상 파일을 특정하지 못했습니다', feasibility: { status: 'blocked', reason: '변경 범위와 소유 파일을 확인할 수 없습니다.' }, tasks: [] }), toolCalls: [] });
    let blockedEnqueueCount = 0;
    engine.dispatcher.enqueueTasks = () => { blockedEnqueueCount += 1; return []; };
    const blocked = await engine.executeTurn('실행 가능성을 확인해 주세요', { managerMode: true, managerSystemMessage: { role: 'system', content: '실제 capability 요약' } });
    assert.match(blocked.content, /실행 불가/);
    assert.equal(blockedEnqueueCount, 0);
    console.log('manager plan validation and executor queue handoff passed');
  } finally {
    engine.skills.stopWatching();
    engine.dispatcher.stop();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
