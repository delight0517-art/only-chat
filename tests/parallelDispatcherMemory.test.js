'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  ParallelDispatcher,
  parseDarwinAvailablePercent,
  hasSuccessfulToolExecutionEvidence
} = require('../src/core/ParallelDispatcher.js');
const { AgentEngine } = require('../src/core/AgentEngine.js');
const { successfulTaskFileMutationTools } = require('../src/core/TaskFileMutationEvidence.js');
const { recordBoundedCheckCallOutcome } = require('../src/core/TaskRegistryStore.js');
const { DEFAULT_PRESET_TIERS } = require('../src/priority/PriorityChainEngine.js');

const GIB = 1024 ** 3;

test('revalidates prior file mutations from the same session against task scope and successful results', () => {
  const workspaceDir = path.resolve(__dirname, '..');
  const target = 'tests/parallelDispatcherMemory.test.js';
  const records = [
    { type: 'session_init', workspaceDir },
    { type: 'assistant_tool_calls', toolCalls: [{ id: 'edit-1', name: 'edit_file', arguments: { path: target } }] },
    { type: 'tool_result', tool_call_id: 'edit-1', tool: 'edit_file', result: { path: path.join(workspaceDir, target), modified: true } }
  ];
  assert.deepEqual(successfulTaskFileMutationTools(records, workspaceDir, [target], ['edit_file']), ['edit_file']);
  assert.deepEqual(successfulTaskFileMutationTools(records, workspaceDir, ['src/core/ParallelDispatcher.js'], ['edit_file']), []);
  assert.deepEqual(successfulTaskFileMutationTools(records, path.dirname(workspaceDir), [target], ['edit_file']), []);
  assert.deepEqual(successfulTaskFileMutationTools([
    ...records.slice(0, 2), { ...records[2], result: { path: path.join(workspaceDir, target), error: 'write denied' } }
  ], workspaceDir, [target], ['edit_file']), []);
});

test('accepts a bounded check only after its exact failed invocation is recovered', () => {
  const fingerprint = 'e'.repeat(64);
  const settled = {
    toolNames: ['read_file', 'exec_command'], attemptedCount: 3, successfulCount: 3, failedCount: 0,
    failedCheckCallFingerprints: [fingerprint], recoveredCheckCallFingerprints: [fingerprint],
    failedToolCallFingerprints: [], boundedCheckRecoveryAuthorized: true, allowedToolViolationCount: 0, disallowedToolNames: [],
    approvalBlockedCount: 0, approvalUnavailableCount: 0, approvalDeniedCount: 0,
    approvalExpiredCount: 0, approvalInvalidCount: 0, provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary',
    recoveredReadCallFingerprints: [], recoveredPreExecutionValidationFailureFingerprints: []
  };
  assert.equal(hasSuccessfulToolExecutionEvidence(settled), true);
  assert.equal(hasSuccessfulToolExecutionEvidence({ ...settled, recoveredCheckCallFingerprints: [] }), false);
  assert.equal(hasSuccessfulToolExecutionEvidence({ ...settled, failedToolCallFingerprints: ['f'.repeat(64)], failedCount: 1, successfulCount: 2 }), false);
});

test('resumes once in the same session after a bounded test fails and completes only after that check passes', async () => {
  const fingerprint = '9'.repeat(64);
  let calls = 0;
  const dispatcher = new ParallelDispatcher({
    autoStart: false,
    platform: 'linux',
    getTotalMemory: () => 16 * GIB,
    getFreeMemory: () => 8 * GIB,
    executeTask: async task => {
      calls++;
      if (calls === 1) return {
        status: 'completed', sessionId: 'bounded-check-session', result: 'The check found a failure.',
        executionEvidence: {
          attemptedCount: 2, successfulCount: 2, failedCount: 0, toolNames: ['read_file', 'exec_command'],
          failedCheckCallFingerprints: [fingerprint], recoveredCheckCallFingerprints: [], failedToolCallFingerprints: [],
          boundedCheckRecoveryAuthorized: true,
          allowedToolViolationCount: 0, disallowedToolNames: [], approvalBlockedCount: 0, approvalUnavailableCount: 0,
          approvalDeniedCount: 0, approvalExpiredCount: 0, approvalInvalidCount: 0,
          provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary',
          recoveredReadCallFingerprints: [], recoveredPreExecutionValidationFailureFingerprints: []
        }
      };
      assert.equal(task.resumeSessionId, 'bounded-check-session');
      assert.deepEqual(task.boundedCheckRecovery, { failedCheckCallFingerprints: [fingerprint] });
      assert.match(task.validationFeedback, /정확히 같은 검사 명령/, `unexpected correction: ${task.validationFeedback}`);
      return {
        status: 'completed', sessionId: 'bounded-check-session', result: 'The same check passed.',
        executionEvidence: {
          attemptedCount: 2, successfulCount: 2, failedCount: 0, toolNames: ['exec_command', 'edit_file'],
          failedCheckCallFingerprints: [fingerprint], recoveredCheckCallFingerprints: [fingerprint], failedToolCallFingerprints: [],
          boundedCheckRecoveryAuthorized: true,
          allowedToolViolationCount: 0, disallowedToolNames: [], approvalBlockedCount: 0, approvalUnavailableCount: 0,
          approvalDeniedCount: 0, approvalExpiredCount: 0, approvalInvalidCount: 0,
          provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary',
          recoveredReadCallFingerprints: [], recoveredPreExecutionValidationFailureFingerprints: []
        }
      };
    }
  });
  try {
    const completed = new Promise((resolve, reject) => {
      dispatcher.once('worker_completed', resolve);
      dispatcher.once('worker_blocked', ({ reason, result }) => reject(new Error(`bounded check recovery blocked after ${calls} calls: ${reason}; ${JSON.stringify(result?.executionEvidence)}`)));
      dispatcher.once('worker_failed', ({ error }) => reject(error instanceof Error ? error : new Error(error?.message || 'worker failed')));
    });
    const task = {
      id: 'recover-bounded-check', prompt: 'Run and fix the approved test.', targetFiles: ['tests/example.test.js'],
      allowedTools: ['read_file', 'edit_file', 'exec_command'], status: 'queued', repositoryPath: '/repo',
      registryTaskKey: 'manager-bounded-check', managerOwnerChatId: 'manager-chat'
    };
    dispatcher.queue.push(task);
    await dispatcher._runWorker(task);
    await completed;
    assert.equal(task.status, 'completed');
    assert.equal(task.boundedCheckRecoveryAttempts, 1);
    assert.equal(calls, 2);
  } finally {
    dispatcher.stop();
  }
});

test('injects the identical bounded check across the single same-session retry and settles exact evidence', async () => {
  const command = 'node --test tests/parallelDispatcherMemory.test.js';
  const allowedTools = ['exec_command'];
  const fingerprint = 'c'.repeat(64);
  const evidence = {
    attemptedCount: 0, successfulCount: 0, failedCount: 0, toolNames: [],
    failedCheckCallFingerprints: [], recoveredCheckCallFingerprints: [], failedToolCallFingerprints: [],
    boundedCheckRecoveryAuthorized: true, allowedToolViolationCount: 0, disallowedToolNames: [],
    approvalBlockedCount: 0, approvalUnavailableCount: 0, approvalDeniedCount: 0, approvalExpiredCount: 0, approvalInvalidCount: 0,
    provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary',
    recoveredReadCallFingerprints: [], recoveredPreExecutionValidationFailureFingerprints: []
  };
  const invocations = [];
  const dispatcher = new ParallelDispatcher({
    autoStart: false, platform: 'linux', getTotalMemory: () => 16 * GIB, getFreeMemory: () => 8 * GIB,
    executeTask: async task => {
      if (invocations.length === 1) {
        assert.equal(task.resumeSessionId, 'injected-check-session');
        assert.deepEqual(task.boundedCheckRecovery, { failedCheckCallFingerprints: [fingerprint] });
      }
      const call = { name: 'exec_command', args: { command, cwd: process.cwd() } };
      invocations.push({ call, fingerprint, exitCode: invocations.length === 0 ? 1 : 0, sessionId: 'injected-check-session' });
      evidence.attemptedCount++;
      evidence.successfulCount++;
      evidence.toolNames.push('exec_command');
      recordBoundedCheckCallOutcome(evidence, fingerprint, { exitCode: invocations.at(-1).exitCode });
      return {
        status: 'completed', sessionId: 'injected-check-session', result: 'injected bounded check attempt', executionEvidence: structuredClone(evidence)
      };
    }
  });
  try {
    const completed = new Promise((resolve, reject) => {
      dispatcher.once('worker_completed', resolve);
      dispatcher.once('worker_blocked', ({ reason, result }) => reject(new Error(`${reason}; ${JSON.stringify(result?.executionEvidence)}`)));
      dispatcher.once('worker_failed', ({ error }) => reject(error instanceof Error ? error : new Error(error?.message || 'worker failed')));
    });
    const task = { id: 'injected-bounded-check', prompt: 'Run the exact allowed check.', targetFiles: ['tests/parallelDispatcherMemory.test.js'],
      allowedTools, status: 'queued', repositoryPath: process.cwd(), registryTaskKey: 'injected-bounded-check', managerOwnerChatId: 'manager-chat' };
    dispatcher.queue.push(task);
    await dispatcher._runWorker(task);
    await completed;
    assert.equal(invocations.length, 2);
    assert.deepEqual(invocations.map(item => item.call), [invocations[0].call, invocations[0].call]);
    assert.ok(invocations.every(item => item.fingerprint === fingerprint && item.sessionId === 'injected-check-session'));
    assert.deepEqual(invocations.map(item => item.exitCode), [1, 0]);
    assert.deepEqual(evidence.failedCheckCallFingerprints, [fingerprint]);
    assert.deepEqual(evidence.recoveredCheckCallFingerprints, [fingerprint]);
    assert.deepEqual(evidence.failedToolCallFingerprints, []);
    assert.equal(evidence.attemptedCount, 2);
    assert.equal(evidence.successfulCount, 2);
    assert.equal(evidence.failedCount, 0);
    assert.equal(hasSuccessfulToolExecutionEvidence(evidence), true);
    assert.equal(task.status, 'completed');
    assert.equal(task.boundedCheckRecoveryAttempts, 1);
  } finally {
    dispatcher.stop();
  }
});

test('parses only a bounded macOS memory_pressure percentage', () => {
  assert.equal(parseDarwinAvailablePercent('System-wide memory free percentage: 37%'), 37);
  assert.equal(parseDarwinAvailablePercent('System-wide memory free percentage: 37.5%'), 37.5);
  assert.equal(parseDarwinAvailablePercent('no reading'), null);
  assert.equal(parseDarwinAvailablePercent('System-wide memory free percentage: 101%'), null);
});

test('uses cached macOS available memory instead of free pages for worker limits', () => {
  let now = 100_000;
  let sample = 37;
  let sampleCount = 0;
  const dispatcher = new ParallelDispatcher({
    autoStart: false,
    platform: 'darwin',
    getTotalMemory: () => 16 * GIB,
    getFreeMemory: () => 80 * 1024 ** 2,
    readAvailablePercent: () => { sampleCount += 1; return sample; },
    now: () => now
  });

  try {
    const first = dispatcher.getMemoryMetrics();
    assert.equal(first.freePercent, 0);
    assert.equal(first.availablePercent, 37);
    assert.equal(first.memorySource, 'memory_pressure');
    assert.equal(first.allowedWorkers, 3);
    assert.ok(first.availableBytes >= 4 * GIB);

    sample = 12;
    now += 14_999;
    assert.equal(dispatcher.getMemoryMetrics().availablePercent, 37);
    assert.equal(sampleCount, 1);

    now += 1;
    const refreshed = dispatcher.getMemoryMetrics();
    assert.equal(refreshed.availablePercent, 12);
    assert.equal(refreshed.allowedWorkers, 0);
    assert.equal(refreshed.pressureLevel, 'critical (대기/스로틀링)');
    assert.equal(sampleCount, 2);
  } finally {
    dispatcher.stop();
  }
});

test('starts the emergency task first while filling at most three independent runtime slots', async () => {
  const dispatcher = new ParallelDispatcher({ autoStart: false });
  dispatcher.getMemoryMetrics = () => ({ allowedWorkers: 4 });
  const started = [];
  dispatcher._startWorker = async task => {
    started.push(task.id);
    task.status = 'running';
    dispatcher.activeWorkers.set(task.id, { id: task.id, task });
  };

  try {
    dispatcher.enqueueTasks([
      { id: 'normal-1', title: 'normal', prompt: 'normal', forAiProject: 'a', allowedTools: ['read_file'] },
      { id: 'normal-2', title: 'normal', prompt: 'normal', forAiProject: 'b', allowedTools: ['read_file'] },
      { id: 'urgent', title: 'urgent', prompt: '[긴급][1순위] Focus Fence', priority: 100, forAiProject: 'focus_fence', allowedTools: ['read_file'] },
      { id: 'normal-3', title: 'normal', prompt: 'normal', forAiProject: 'c', allowedTools: ['read_file'] },
      { id: 'normal-4', title: 'normal', prompt: 'normal', forAiProject: 'd', allowedTools: ['read_file'] }
    ]);
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(started.length, 3);
    assert.equal(started[0], 'urgent');
    assert.equal(dispatcher.activeWorkers.size, 3);
    assert.ok(dispatcher.queue.some(task => task.id === 'normal-4' && task.status === 'queued'));
  } finally {
    dispatcher.stop();
  }
});

test('falls back to os.freemem if the macOS sample is unavailable', () => {
  const dispatcher = new ParallelDispatcher({
    autoStart: false,
    platform: 'darwin',
    getTotalMemory: () => 16 * GIB,
    getFreeMemory: () => 2 * GIB,
    readAvailablePercent: () => null,
    now: () => 100_000
  });

  try {
    const metrics = dispatcher.getMemoryMetrics();
    assert.equal(metrics.availablePercent, metrics.freePercent);
    assert.equal(metrics.availablePercent, 13);
    assert.equal(metrics.availableBytes, Math.floor((16 * GIB * 13) / 100));
    assert.equal(metrics.memorySource, 'os.freemem');
    assert.equal(metrics.allowedWorkers, 0);
  } finally {
    dispatcher.stop();
  }
});

test('keeps non-macOS memory calculations on os.freemem without spawning a sampler', () => {
  let sampleCount = 0;
  const dispatcher = new ParallelDispatcher({
    autoStart: false,
    platform: 'linux',
    getTotalMemory: () => 16 * GIB,
    getFreeMemory: () => 4.5 * GIB,
    readAvailablePercent: () => { sampleCount += 1; return 90; }
  });

  try {
    const metrics = dispatcher.getMemoryMetrics();
    assert.equal(metrics.availablePercent, metrics.freePercent);
    assert.equal(metrics.memorySource, 'os.freemem');
    assert.equal(metrics.allowedWorkers, 2);
    assert.equal(sampleCount, 0);
  } finally {
    dispatcher.stop();
  }
});

test('blocks a tool-required task when the executor reports completed without evidence', async () => {
  const dispatcher = new ParallelDispatcher({
    autoStart: false,
    getTotalMemory: () => 16 * GIB,
    getFreeMemory: () => 8 * GIB,
    executeTask: async () => ({ status: 'completed', result: 'agent response' })
  });
  try {
    const task = { id: 'completed-task', prompt: 'do work', status: 'queued' };
    await dispatcher._runWorker(task);
    assert.equal(task.status, 'blocked');
    assert.match(task.blockReason, /도구 실행 증거/);
    assert.equal(task.result, 'agent response');
    assert.deepEqual(dispatcher.completedTasks, []);
    assert.deepEqual(dispatcher.terminalTasks, [task]);
  } finally {
    dispatcher.stop();
  }
});

test('records a tool-required task completed only with successful execution evidence', async () => {
  const dispatcher = new ParallelDispatcher({
    autoStart: false,
    executeTask: async () => ({
      status: 'completed',
      result: 'agent response',
      executionEvidence: {
        attemptedCount: 1, successfulCount: 1, failedCount: 0, toolNames: ['read_file'],
        allowedToolViolationCount: 0, disallowedToolNames: [],
        provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary'
      }
    })
  });
  try {
    const task = { id: 'evidenced-completion', prompt: 'do work', allowedTools: ['read_file'], status: 'queued' };
    await dispatcher._runWorker(task);
    assert.equal(task.status, 'completed');
    assert.equal(task.executionEvidence.successfulCount, 1);
    assert.deepEqual(dispatcher.completedTasks, [task]);
  } finally {
    dispatcher.stop();
  }
});

test('retries a read-only task once when the worker reports completion without attempting an allowed tool', async () => {
  let calls = 0;
  let resumedTask;
  let resolveCompleted;
  const dispatcher = new ParallelDispatcher({
    autoStart: false,
    executeTask: async task => {
      calls++;
      if (calls === 1) return {
        status: 'completed', sessionId: 'same-read-session', result: 'I am done.',
        executionEvidence: {
          attemptedCount: 0, successfulCount: 0, failedCount: 0, toolNames: [],
          approvalBlockedCount: 0, allowedToolViolationCount: 0, disallowedToolNames: [],
          provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary'
        }
      };
      resumedTask = task;
      assert.equal(task.resumeSessionId, 'same-read-session');
      assert.match(task.validationFeedback, /성공한 허용 도구 실행 증거가 없습니다/);
      assert.match(task.validationFeedback, /허용 capability: read_file/);
      assert.match(task.validationFeedback, /정확한 대상 파일: README\.md/);
      assert.match(task.validationFeedback, /도구가 없거나 호출이 실패하면.*blocked 사유/);
      assert.deepEqual(task.allowedTools, ['read_file'], 'the correction must retain the original read-only allowlist');
      return {
        status: 'completed', sessionId: 'same-read-session', result: 'Read and summarized the approved file.',
        executionEvidence: {
          attemptedCount: 1, successfulCount: 1, failedCount: 0, toolNames: ['read_file'],
          approvalBlockedCount: 0, allowedToolViolationCount: 0, disallowedToolNames: [],
          provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary'
        }
      };
    }
  });
  try {
    const completed = new Promise(resolve => { resolveCompleted = resolve; });
    dispatcher.once('worker_completed', resolveCompleted);
    const task = {
      id: 'read-without-execution', prompt: 'Read the approved file.',
      targetFiles: ['README.md'], allowedTools: ['read_file'], status: 'queued'
    };
    dispatcher.queue.push(task);
    await dispatcher._runWorker(task);
    await completed;
    assert.equal(task.status, 'completed');
    assert.equal(calls, 2);
    assert.equal(task.executionCorrectionAttempts, 1);
    assert.equal(task.completionCorrectionAttempts || 0, 0);
    assert.equal(resumedTask, task);
  } finally {
    dispatcher.stop();
  }
});

test('zero-tool completion correction reports empty capability and target files as none without inventing scopes and blocks when evidence remains missing', async () => {
  let calls = 0;
  let resumedTask;
  const dispatcher = new ParallelDispatcher({
    autoStart: false,
    executeTask: async task => {
      calls++;
      if (calls === 1) return {
        status: 'completed', sessionId: 'empty-scope-session', result: 'I finished without tools.',
        executionEvidence: {
          attemptedCount: 0, successfulCount: 0, failedCount: 0, toolNames: [],
          approvalBlockedCount: 0, allowedToolViolationCount: 0, disallowedToolNames: [],
          provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary'
        }
      };
      resumedTask = task;
      assert.equal(task.resumeSessionId, 'empty-scope-session');
      assert.match(task.validationFeedback, /성공한 허용 도구 실행 증거가 없습니다/);
      assert.match(task.validationFeedback, /허용 capability: 없음/);
      assert.match(task.validationFeedback, /정확한 대상 파일: 없음/);
      assert.deepEqual(task.allowedTools, []);
      assert.deepEqual(task.targetFiles, []);
      return {
        status: 'completed', sessionId: 'empty-scope-session', result: 'Still no tool executed.',
        executionEvidence: {
          attemptedCount: 0, successfulCount: 0, failedCount: 0, toolNames: [],
          approvalBlockedCount: 0, allowedToolViolationCount: 0, disallowedToolNames: [],
          provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary'
        }
      };
    }
  });
  try {
    const blocked = new Promise(resolve => {
      dispatcher.once('worker_blocked', resolve);
    });
    const task = {
      id: 'zero-tool-empty-scope', prompt: 'Perform scoped work with no tools configured.',
      targetFiles: [], allowedTools: [], status: 'queued'
    };
    dispatcher.queue.push(task);
    await dispatcher._runWorker(task);
    await blocked;
    assert.equal(task.status, 'blocked');
    assert.match(task.blockReason, /성공한 도구 실행 증거.*부족해/);
    assert.equal(calls, 2);
    assert.equal(task.executionCorrectionAttempts, 1);
    assert.deepEqual(resumedTask.allowedTools, []);
    assert.deepEqual(resumedTask.targetFiles, []);
    assert.deepEqual(dispatcher.completedTasks, []);
  } finally {
    dispatcher.stop();
  }
});

test('does not retry after a tool was attempted and failed or approval was blocked', async () => {
  for (const approvalBlockedCount of [0, 1]) {
    let calls = 0;
    const dispatcher = new ParallelDispatcher({
      autoStart: false,
      executeTask: async () => {
        calls++;
        return {
          status: 'completed', sessionId: 'same-read-session', result: 'I am done.',
          executionEvidence: {
            attemptedCount: 1, successfulCount: 0, failedCount: 1, toolNames: ['read_file'],
            approvalBlockedCount, allowedToolViolationCount: 0, disallowedToolNames: [],
            provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary'
          }
        };
      }
    });
    try {
      const task = {
        id: `read-attempt-failed-${approvalBlockedCount}`, prompt: 'Read the approved file.',
        allowedTools: ['read_file'], status: 'queued'
      };
      await dispatcher._runWorker(task);
      assert.equal(task.status, 'blocked');
      assert.equal(calls, 1, 'failed or approval-gated tool calls must not be replayed automatically');
      assert.equal(task.completionCorrectionAttempts || 0, 0);
    } finally {
      dispatcher.stop();
    }
  }
});

test('resumes once in the same session after a failed read-only call and keeps the original task scope', async () => {
  const fingerprint = 'a'.repeat(64);
  let calls = 0;
  let resolveCompleted;
  const dispatcher = new ParallelDispatcher({
    autoStart: false,
    executeTask: async task => {
      calls++;
      if (calls === 1) return {
        status: 'blocked', sessionId: 'same-read-recovery-session', toolRecovery: { kind: 'read_only_tool_failure' },
        executionEvidence: {
          attemptedCount: 2, successfulCount: 1, failedCount: 1, toolNames: ['read_file', 'search_files'],
          failedReadCallFingerprints: [fingerprint], recoveredReadCallFingerprints: [],
          approvalBlockedCount: 0, approvalUnavailableCount: 0, approvalDeniedCount: 0,
          approvalExpiredCount: 0, approvalInvalidCount: 0, allowedToolViolationCount: 0, disallowedToolNames: [],
          provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary'
        }
      };
      assert.equal(task.resumeSessionId, 'same-read-recovery-session');
      assert.deepEqual(task.allowedTools, ['read_file', 'search_files']);
      assert.deepEqual(task.targetFiles, ['README.md', 'missing.md']);
      assert.deepEqual(task.readToolRecovery, { failedReadCallFingerprints: [fingerprint] });
      assert.match(task.validationFeedback, /같은 도구·인자 호출을 반복하지 말고/);
      return {
        status: 'completed', sessionId: 'same-read-recovery-session', result: 'Recovered using search_files.',
        executionEvidence: {
          attemptedCount: 1, successfulCount: 1, failedCount: 0, toolNames: ['search_files'],
          failedReadCallFingerprints: [fingerprint], recoveredReadCallFingerprints: [fingerprint],
          approvalBlockedCount: 0, approvalUnavailableCount: 0, approvalDeniedCount: 0,
          approvalExpiredCount: 0, approvalInvalidCount: 0, allowedToolViolationCount: 0, disallowedToolNames: [],
          provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary'
        }
      };
    }
  });
  try {
    const completed = new Promise(resolve => { resolveCompleted = resolve; });
    dispatcher.once('worker_completed', resolveCompleted);
    const task = {
      id: 'recover-safe-read-failure', prompt: 'Read the approved report.', targetFiles: ['README.md', 'missing.md'],
      allowedTools: ['read_file', 'search_files'], status: 'queued', repositoryPath: '/repo',
      registryTaskKey: 'manager-task', managerOwnerChatId: 'manager-chat'
    };
    dispatcher.queue.push(task);
    await dispatcher._runWorker(task);
    await completed;
    assert.equal(task.status, 'completed');
    assert.equal(task.readToolRecoveryAttempts, 1);
    assert.equal(task.executionEvidence.recoveredReadCallFingerprints[0], fingerprint);
    assert.equal(calls, 2);
  } finally {
    dispatcher.stop();
  }
});

test('corrects only pre-execution validation failures once in the same task-owned session', async () => {
  const failedCallFingerprints = ['b'.repeat(64), 'c'.repeat(64)];
  let calls = 0;
  let resolveCompleted;
  const dispatcher = new ParallelDispatcher({
    autoStart: false,
    executeTask: async task => {
      calls++;
      if (calls === 1) return {
        status: 'blocked', sessionId: 'same-preflight-session',
        toolRecovery: { kind: 'pre_execution_validation_failure', failedCallFingerprints },
        executionEvidence: {
          attemptedCount: 4, successfulCount: 2, failedCount: 2,
          toolNames: ['workspace_path_ownership', 'search_files', 'exec_command'],
          preExecutionValidationFailureFingerprints: failedCallFingerprints,
          approvalBlockedCount: 0, approvalUnavailableCount: 0, approvalDeniedCount: 0,
          approvalExpiredCount: 0, approvalInvalidCount: 0, allowedToolViolationCount: 0, disallowedToolNames: [],
          provider: 'account-router', model: 'auto', tierId: 'account-router-local'
        }
      };
      assert.equal(task.resumeSessionId, 'same-preflight-session');
      assert.equal(task.preExecutionToolCorrectionAttempts, 1);
      assert.deepEqual(task.allowedTools, ['workspace_path_ownership', 'search_files', 'read_file', 'edit_file', 'exec_command']);
      assert.deepEqual(task.targetFiles, ['tests/example.test.js']);
      assert.deepEqual(task.preExecutionToolRecovery.failedCallFingerprints, failedCallFingerprints);
      assert.match(task.validationFeedback, /실패한 도구·인자 조합은 다시 호출하지 않습니다/);
      return {
        status: 'completed', sessionId: 'same-preflight-session', result: 'Corrected the arguments, edited the test and ran it.',
        executionEvidence: {
          attemptedCount: 3, successfulCount: 3, failedCount: 0,
          toolNames: ['workspace_path_ownership', 'edit_file', 'exec_command'],
          preExecutionValidationFailureFingerprints: [],
          recoveredPreExecutionValidationFailureFingerprints: failedCallFingerprints,
          approvalBlockedCount: 0, allowedToolViolationCount: 0, disallowedToolNames: [],
          provider: 'account-router', model: 'auto', tierId: 'account-router-local'
        }
      };
    }
  });
  try {
    const completed = new Promise(resolve => { resolveCompleted = resolve; });
    dispatcher.once('worker_completed', resolveCompleted);
    const task = {
      id: 'correct-pre-execution-inputs', prompt: 'Edit the approved test and verify it.',
      allowedTools: ['workspace_path_ownership', 'search_files', 'read_file', 'edit_file', 'exec_command'],
      targetFiles: ['tests/example.test.js'], repositoryPath: '.',
      registryTaskKey: 'manager-preflight-correction', managerOwnerChatId: 'manager-chat', status: 'queued'
    };
    dispatcher.queue.push(task);
    await dispatcher._runWorker(task);
    await completed;
    assert.equal(task.status, 'completed');
    assert.equal(task.preExecutionToolCorrectionAttempts, 1);
    assert.equal(calls, 2);
  } finally {
    dispatcher.stop();
  }
});

test('blocks repeated pre-execution validation failure without another correction or completion', async () => {
  const failedCallFingerprints = ['d'.repeat(64)];
  let calls = 0;
  const dispatcher = new ParallelDispatcher({
    autoStart: false,
    executeTask: async task => {
      calls++;
      if (calls === 2) {
        assert.equal(task.resumeSessionId, 'same-correction-session');
        assert.equal(task.preExecutionToolCorrectionAttempts, 1);
      }
      return {
        status: 'blocked', sessionId: 'same-correction-session',
        toolRecovery: { kind: 'pre_execution_validation_failure', failedCallFingerprints },
        executionEvidence: {
          attemptedCount: 1, successfulCount: 0, failedCount: 1,
          toolNames: ['search_files'],
          preExecutionValidationFailureFingerprints: failedCallFingerprints,
          approvalBlockedCount: 0, approvalUnavailableCount: 0, approvalDeniedCount: 0,
          approvalExpiredCount: 0, approvalInvalidCount: 0, allowedToolViolationCount: 0,
          disallowedToolNames: [], provider: 'account-router', model: 'auto', tierId: 'account-router-local'
        }
      };
    }
  });
  try {
    const waiting = new Promise(resolve => { dispatcher.once('worker_waiting', resolve); });
    const blocked = new Promise(resolve => { dispatcher.once('worker_blocked', resolve); });
    const task = {
      id: 'repeated-pre-execution-correction', prompt: 'Correct and retry once.',
      allowedTools: ['search_files', 'read_file', 'edit_file', 'exec_command'],
      targetFiles: ['tests/example.test.js'], repositoryPath: '.',
      registryTaskKey: 'manager-preflight-repeat', managerOwnerChatId: 'manager-chat', status: 'queued'
    };
    dispatcher.queue.push(task);
    await dispatcher._runWorker(task);
    await waiting;
    await dispatcher.tick();
    await blocked;
    assert.equal(calls, 2);
    assert.equal(task.preExecutionToolCorrectionAttempts, 1);
    assert.equal(task.status, 'blocked');
    assert.deepEqual(dispatcher.completedTasks, []);
  } finally {
    dispatcher.stop();
  }
});

test('does not auto-resume permission, approval, mutation, or scope failures', async () => {
  const fingerprint = 'b'.repeat(64);
  const cases = [
    { name: 'permission', evidence: { failedReadCallFingerprints: [], approvalBlockedCount: 0, allowedToolViolationCount: 0 } },
    { name: 'approval', evidence: { failedReadCallFingerprints: [fingerprint], approvalBlockedCount: 1, allowedToolViolationCount: 0 } },
    { name: 'mutation', evidence: { failedReadCallFingerprints: [], approvalBlockedCount: 0, allowedToolViolationCount: 0 } },
    { name: 'scope', evidence: { failedReadCallFingerprints: [fingerprint], approvalBlockedCount: 0, allowedToolViolationCount: 1 } }
  ];
  for (const item of cases) {
    let calls = 0;
    const dispatcher = new ParallelDispatcher({
      autoStart: false,
      executeTask: async () => {
        calls++;
        return {
          status: 'blocked', sessionId: 'must-not-resume', toolRecovery: { kind: 'read_only_tool_failure' },
          executionEvidence: {
            attemptedCount: 1, successfulCount: 0, failedCount: 1,
            toolNames: item.name === 'mutation' ? ['exec_command'] : ['read_file'],
            failedReadCallFingerprints: item.evidence.failedReadCallFingerprints,
            recoveredReadCallFingerprints: [],
            approvalBlockedCount: item.evidence.approvalBlockedCount,
            approvalUnavailableCount: item.name === 'approval' ? 1 : 0,
            approvalDeniedCount: 0, approvalExpiredCount: 0, approvalInvalidCount: 0,
            allowedToolViolationCount: item.evidence.allowedToolViolationCount, disallowedToolNames: [],
            provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary'
          }
        };
      }
    });
    try {
      const task = { id: `unsafe-recovery-${item.name}`, prompt: 'Do scoped work.', allowedTools: ['read_file'], status: 'queued' };
      await dispatcher._runWorker(task);
      assert.equal(task.status, 'blocked', item.name);
      assert.equal(calls, 1, item.name);
      assert.equal(task.readToolRecoveryAttempts || 0, 0, item.name);
    } finally {
      dispatcher.stop();
    }
  }
});

test('separately bounds a no-tool correction and a missing-mutation correction', async () => {
  let calls = 0;
  let resolveCompleted;
  const dispatcher = new ParallelDispatcher({
    autoStart: false,
    executeTask: async task => {
      calls++;
      if (calls === 1) return {
        status: 'completed', sessionId: 'same-edit-session', result: 'Finished.',
        executionEvidence: {
          attemptedCount: 0, successfulCount: 0, failedCount: 0, toolNames: [],
          approvalBlockedCount: 0, allowedToolViolationCount: 0, disallowedToolNames: [],
          provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary'
        }
      };
      assert.equal(task.resumeSessionId, 'same-edit-session');
      if (calls === 2) {
        assert.equal(task.executionCorrectionAttempts, 1);
        assert.equal(task.completionCorrectionAttempts || 0, 0);
        return {
          status: 'completed', sessionId: 'same-edit-session', result: 'I inspected the file.',
          executionEvidence: {
            attemptedCount: 1, successfulCount: 1, failedCount: 0, toolNames: ['read_file'],
            approvalBlockedCount: 0, allowedToolViolationCount: 0, disallowedToolNames: [],
            provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary'
          }
        };
      }
      assert.equal(task.completionCorrectionAttempts, 1);
      assert.equal(task.executionCorrectionAttempts, 1);
      assert.match(task.validationFeedback, /파일 변경 실행 증거/);
      assert.deepEqual(task.allowedTools, ['read_file', 'edit_file']);
      return {
        status: 'completed', sessionId: 'same-edit-session', result: 'File updated.',
        executionEvidence: {
          attemptedCount: 1, successfulCount: 1, failedCount: 0, toolNames: ['edit_file'],
          approvalBlockedCount: 0, allowedToolViolationCount: 0, disallowedToolNames: [],
          provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary'
        }
      };
    }
  });
  try {
    const completed = new Promise(resolve => { resolveCompleted = resolve; });
    dispatcher.once('worker_completed', resolveCompleted);
    const task = {
      id: 'edit-recover-no-tool-then-read', prompt: 'Read and update the approved file.',
      allowedTools: ['read_file', 'edit_file'], status: 'queued'
    };
    dispatcher.queue.push(task);
    await dispatcher._runWorker(task);
    await completed;
    assert.equal(task.status, 'completed');
    assert.equal(calls, 3);
    assert.deepEqual(dispatcher.completedTasks, [task]);
  } finally {
    dispatcher.stop();
  }
});

test('continues an edit-capable BigBrother task once when it reports completion after read-only work', async () => {
  let calls = 0;
  let resumedTask;
  let resolveCompleted;
  const dispatcher = new ParallelDispatcher({
    autoStart: false,
    executeTask: async task => {
      calls++;
      if (calls === 1) return {
        status: 'completed', sessionId: 'same-worker-session',
        result: 'I inspected the file and finished.',
        executionEvidence: {
          attemptedCount: 1, successfulCount: 1, failedCount: 0, toolNames: ['read_file'],
          allowedToolViolationCount: 0, disallowedToolNames: [],
          provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary'
        }
      };
      resumedTask = task;
      assert.equal(task.resumeSessionId, 'same-worker-session');
      assert.match(task.validationFeedback, /파일 변경 실행 증거/);
      return {
        status: 'completed', result: 'Updated the implementation.',
        executionEvidence: {
          attemptedCount: 1, successfulCount: 1, failedCount: 0, toolNames: ['edit_file'],
          allowedToolViolationCount: 0, disallowedToolNames: [],
          provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary'
        }
      };
    }
  });
  try {
    const completed = new Promise(resolve => { resolveCompleted = resolve; });
    dispatcher.once('worker_completed', resolveCompleted);
    const task = {
      id: 'edit-without-mutation', prompt: 'Update the implementation.',
      allowedTools: ['read_file', 'edit_file'], status: 'queued'
    };
    dispatcher.queue.push(task);
    await dispatcher._runWorker(task);
    await completed;
    assert.equal(task.status, 'completed');
    assert.equal(calls, 2);
    assert.equal(task.completionCorrectionAttempts, 1);
    assert.equal(resumedTask, task);
    assert.deepEqual(dispatcher.completedTasks, [task]);
  } finally {
    dispatcher.stop();
  }
});

test('accepts a scoped successful mutation from the same session when a correction attempt is read-only', async () => {
  let calls = 0;
  let resolveCompleted;
  const dispatcher = new ParallelDispatcher({
    autoStart: false,
    executeTask: async task => {
      calls++;
      if (calls === 1) return {
        status: 'completed', sessionId: 'same-session-prior-edit', result: 'Updated the file.',
        executionEvidence: {
          attemptedCount: 1, successfulCount: 1, failedCount: 0, toolNames: ['read_file'],
          allowedToolViolationCount: 0, disallowedToolNames: [],
          provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary'
        }
      };
      assert.equal(task.resumeSessionId, 'same-session-prior-edit');
      return {
        status: 'completed', sessionId: 'same-session-prior-edit', result: 'Confirmed the change.',
        executionEvidence: {
          attemptedCount: 1, successfulCount: 1, failedCount: 0, toolNames: ['read_file'],
          priorSuccessfulFileMutationTools: ['edit_file'],
          allowedToolViolationCount: 0, disallowedToolNames: [],
          provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary'
        }
      };
    }
  });
  try {
    const completed = new Promise(resolve => { resolveCompleted = resolve; });
    dispatcher.once('worker_completed', resolveCompleted);
    const task = {
      id: 'same-session-prior-edit', prompt: 'Update the approved file.',
      allowedTools: ['read_file', 'edit_file'], status: 'queued'
    };
    dispatcher.queue.push(task);
    await dispatcher._runWorker(task);
    await completed;
    assert.equal(task.status, 'completed');
    assert.equal(calls, 2);
  } finally {
    dispatcher.stop();
  }
});

test('stops after one completion-correction retry when mutation evidence is still missing', async () => {
  let calls = 0;
  let resolveBlocked;
  const dispatcher = new ParallelDispatcher({
    autoStart: false,
    executeTask: async () => {
      calls++;
      return {
        status: 'completed', sessionId: 'same-worker-session', result: 'I am done.',
        executionEvidence: {
          attemptedCount: 1, successfulCount: 1, failedCount: 0, toolNames: ['read_file'],
          allowedToolViolationCount: 0, disallowedToolNames: [],
          provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary'
        }
      };
    }
  });
  try {
    const blocked = new Promise(resolve => { resolveBlocked = resolve; });
    dispatcher.once('worker_blocked', resolveBlocked);
    const task = { id: 'edit-retry-exhausted', prompt: 'Update the file.', allowedTools: ['read_file', 'edit_file'], status: 'queued' };
    dispatcher.queue.push(task);
    await dispatcher._runWorker(task);
    await blocked;
    assert.equal(calls, 2);
    assert.equal(task.completionCorrectionAttempts, 1);
    assert.equal(task.status, 'blocked');
    assert.match(task.blockReason, /성공한 파일 변경 실행 증거/);
    assert.deepEqual(dispatcher.completedTasks, []);
  } finally {
    dispatcher.stop();
  }
});

test('completes an edit-capable BigBrother task after a successful file mutation', async () => {
  const dispatcher = new ParallelDispatcher({
    autoStart: false,
    executeTask: async () => ({
      status: 'completed',
      result: 'Updated the implementation.',
      executionEvidence: {
        attemptedCount: 2, successfulCount: 2, failedCount: 0, toolNames: ['read_file', 'edit_file'],
        allowedToolViolationCount: 0, disallowedToolNames: [],
        provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary'
      }
    })
  });
  try {
    const task = {
      id: 'edit-with-mutation', prompt: 'Update the implementation.',
      allowedTools: ['read_file', 'edit_file'], status: 'queued'
    };
    await dispatcher._runWorker(task);
    assert.equal(task.status, 'completed');
    assert.deepEqual(dispatcher.completedTasks, [task]);
  } finally {
    dispatcher.stop();
  }
});

test('blocks successful tool counts when route metadata or tool names are missing or malformed', async () => {
  const invalidEvidence = [
    { attemptedCount: 1, successfulCount: 1, failedCount: 0, toolNames: ['read_file'], allowedToolViolationCount: 0, disallowedToolNames: [], model: 'gpt-6-luna', tierId: 'codex-primary' },
    { attemptedCount: 1, successfulCount: 1, failedCount: 0, toolNames: ['read_file'], allowedToolViolationCount: 0, disallowedToolNames: [], provider: 'codex', tierId: 'codex-primary' },
    { attemptedCount: 1, successfulCount: 1, failedCount: 0, toolNames: ['read_file'], allowedToolViolationCount: 0, disallowedToolNames: [], provider: 'codex', model: 'gpt-6-luna' },
    { attemptedCount: 1, successfulCount: 1, failedCount: 0, toolNames: ['bad tool'], allowedToolViolationCount: 0, disallowedToolNames: [], provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary' },
    { attemptedCount: 1, successfulCount: 1, failedCount: 0, toolNames: ['read_file', 'write_file'], allowedToolViolationCount: 0, disallowedToolNames: [], provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary' },
    { attemptedCount: 1, successfulCount: 1, failedCount: 0, toolNames: ['exec_command'], disallowedToolNames: ['exec_command'], allowedToolViolationCount: 1, provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary' },
    { attemptedCount: 1, successfulCount: 1, failedCount: 0, toolNames: ['read_file'], disallowedToolNames: 'write_file', allowedToolViolationCount: 0, provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary' },
    { attemptedCount: 1, successfulCount: 1, failedCount: 0, toolNames: ['read_file'], disallowedToolNames: [], allowedToolViolationCount: '0', provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary' },
    { attemptedCount: 1, successfulCount: 1, failedCount: 0, toolNames: ['read_file'], disallowedToolNames: [], provider: 'codex', model: 'gpt-6-luna', tierId: 'codex-primary' }
  ];
  for (const [index, executionEvidence] of invalidEvidence.entries()) {
    const dispatcher = new ParallelDispatcher({
      autoStart: false,
      executeTask: async () => ({ status: 'completed', result: 'agent response', executionEvidence })
    });
    try {
      const task = { id: `incomplete-evidence-${index}`, prompt: 'do work', status: 'queued' };
      await dispatcher._runWorker(task);
      assert.equal(task.status, 'blocked');
      if (Number(executionEvidence.allowedToolViolationCount) > 0) assert.match(task.blockReason, /허용 목록 밖 도구 이벤트/);
      else assert.match(task.blockReason, /실행 계정 메타데이터가 부족/);
      assert.equal(dispatcher.completedTasks.length, 0);
    } finally {
      dispatcher.stop();
    }
  }
});

test('preserves blocked and failed executor outcomes without counting them completed', async () => {
  const dispatcher = new ParallelDispatcher({
    autoStart: false,
    executeTask: async task => task.id === 'blocked-task'
      ? { status: 'blocked', reason: 'approval required' }
      : { status: 'failed', error: 'provider failed' }
  });

  try {
    const blocked = { id: 'blocked-task', prompt: 'blocked', status: 'queued' };
    const failed = { id: 'failed-task', prompt: 'failed', status: 'queued' };
    await dispatcher._runWorker(blocked);
    await dispatcher._runWorker(failed);
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.blockReason, 'approval required');
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, 'provider failed');
    assert.equal(dispatcher.completedTasks.length, 0);
  } finally {
    dispatcher.stop();
  }
});

test('marks queued tasks blocked when no real execution handler is configured', async () => {
  const dispatcher = new ParallelDispatcher({ autoStart: false });
  try {
    const task = { id: 'no-handler', prompt: 'work', status: 'queued' };
    await dispatcher._runWorker(task);
    assert.equal(task.status, 'blocked');
    assert.match(task.blockReason, /실행기가 연결되지 않았습니다/);
    assert.equal(dispatcher.completedTasks.length, 0);
  } finally {
    dispatcher.stop();
  }
});

test('executes a queued task through an isolated AgentEngine session and preserves the active chat', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-dispatch-agent-'));
  const seenHistory = [];
  const engine = new AgentEngine({
    isolated: true,
    dataDir: tmpDir,
    workspaceDir: path.join(tmpDir, 'workspace'),
    dispatcherAutoStart: false,
    providerAdapter: async (_tier, history) => {
      seenHistory.push(history.map(item => ({ ...item })));
      return { content: 'queued agent response', toolCalls: [] };
    }
  });

  try {
    engine.priorityChain.setTiers([DEFAULT_PRESET_TIERS[0]]);
    const activeSession = engine.initSession({ title: 'active chat' });
    engine.conversationHistory = [{ role: 'user', content: 'existing chat context' }];
    engine.handoff.saveCheckpoint({ sessionId: activeSession.sessionId, lastPrompt: 'active checkpoint' });
    const checkpointBefore = engine.handoff.loadCheckpoint();
    const task = { id: 'for-ai-feedback', title: 'For AI feedback', prompt: 'Run this queued task', status: 'queued', requireToolExecution: false };

    await engine.dispatcher._runWorker(task);

    assert.equal(task.status, 'completed');
    assert.equal(task.result, 'queued agent response');
    assert.ok(task.sessionId);
    assert.notEqual(task.sessionId, activeSession.sessionId);
    assert.deepEqual(engine.conversationHistory, [{ role: 'user', content: 'existing chat context' }]);
    assert.equal(engine.currentSession.sessionId, activeSession.sessionId);
    assert.deepEqual(engine.handoff.loadCheckpoint(), checkpointBefore);
    assert.equal(seenHistory.length, 1);
    assert.equal(seenHistory[0].some(item => item.content === 'existing chat context'), false);
    assert.equal(engine.sessions.readSession(task.sessionId).some(item => item.content === 'queued agent response'), true);
    assert.equal(engine.dispatcher.getSnapshot().completedTasks[0].sessionId, task.sessionId);
  } finally {
    engine.dispatcher.stop();
    engine.skills.stopWatching();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('leaves queued tasks waiting while the workspace is busy', async () => {
  let executions = 0;
  const dispatcher = new ParallelDispatcher({
    autoStart: false,
    canStartTask: () => false,
    executeTask: async () => { executions += 1; return { status: 'completed' }; }
  });
  try {
    const [task] = dispatcher.enqueueTasks([{ id: 'busy-workspace', prompt: 'wait', allowedTools: ['read_file'] }]);
    await dispatcher.tick();
    assert.equal(task.status, 'queued');
    assert.equal(executions, 0);
  } finally {
    dispatcher.stop();
  }
});

test('enqueueTasks defaults execution requirement to true and preserves explicit opt-out', () => {
  const dispatcher = new ParallelDispatcher({ autoStart: false });
  try {
    assert.throws(() => dispatcher.enqueueTasks([{ id: 'missing-allowlist', prompt: 'must reject' }]), /allowedTools/);
    assert.equal(dispatcher.queue.length, 0, 'invalid batches are rejected before queue mutation');
    const [required, optedOut] = dispatcher.enqueueTasks([
      { id: 'default-tool-requirement', prompt: 'default', allowedTools: ['read_file'] },
      { id: 'opt-out-tool-requirement', prompt: 'pure answer', allowedTools: ['read_file'], requireToolExecution: false }
    ]);
    assert.equal(required.requireToolExecution, true);
    assert.equal(optedOut.requireToolExecution, false);
  } finally {
    dispatcher.stop();
  }
});

test('preserves the verified repository root on manager executor tasks', () => {
  const dispatcher = new ParallelDispatcher({ autoStart: false });
  try {
    const [task] = dispatcher.enqueueTasks([{
      id: 'nested-repository-task',
      prompt: 'work in the selected repository',
      files: ['src/example.js'],
      allowedTools: ['read_file'],
      repositoryPath: '/Users/test-user/.gemini/antigravity/scratch/my-codex'
    }]);
    assert.equal(task.repositoryPath, '/Users/test-user/.gemini/antigravity/scratch/my-codex');
    assert.deepEqual(task.targetFiles, ['src/example.js']);
  } finally {
    dispatcher.stop();
  }
});
