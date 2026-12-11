'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { AgentEngine, executorToolCallFingerprint } = require('../src/core/AgentEngine.js');
const { DEFAULT_PRESET_TIERS } = require('../src/priority/PriorityChainEngine.js');
const { assertExecutorEvidenceContract } = require('../src/core/ExecutorToolContract.js');

async function runTask({ content = 'response', toolCalls = [], allowedTools, requireToolExecution, outputContract, failTool = false, toolResult, toolResults = [], skipToolStart = false, duplicateToolStart = false, duplicateToolEnd = false, nativeProviderEvents = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-tool-evidence-'));
  const secret = 'credential-secret-should-not-persist';
  const engine = new AgentEngine({
    isolated: true,
    dataDir: root,
    workspaceDir: path.join(root, 'workspace'),
    dispatcherAutoStart: false,
    providerAdapter: async (_tier, _history, hooks) => {
      for (const [index, call] of toolCalls.entries()) {
        const providerCall = nativeProviderEvents ? { ...call, nativeProviderEvent: true } : call;
        if (!skipToolStart) {
          hooks.onToolStart?.(providerCall);
          if (duplicateToolStart) hooks.onToolStart?.(providerCall);
        }
        const result = toolResults[index] ?? toolResult ?? (failTool ? { error: secret, output: `sensitive output ${secret}` } : { ok: true, output: `sensitive output ${secret}` });
        hooks.onToolEnd?.({ call: providerCall, result });
        if (duplicateToolEnd) hooks.onToolEnd?.({ call: providerCall, result });
      }
      return { content, toolCalls: [] };
    }
  });
  engine.priorityChain.setTiers([DEFAULT_PRESET_TIERS[0]]);
  const task = { id: 'tool-evidence-case', title: 'Evidence case', prompt: `do work ${secret}`, allowedTools: allowedTools || [...new Set(toolCalls.map(call => call.name))], requireToolExecution, outputContract };
  try {
    const terminal = new Promise(resolve => {
      for (const event of ['worker_completed', 'worker_blocked', 'worker_failed']) {
        engine.dispatcher.on(event, payload => { if (payload?.task?.id === task.id) resolve(); });
      }
    });
    engine.dispatcher.queue.push(task);
    await engine.dispatcher._runWorker(task);
    if (!['completed', 'blocked', 'failed'].includes(task.status)) await terminal;
    const records = engine.sessions.readSession(task.sessionId);
    const serialized = JSON.stringify({ task: { ...task, prompt: undefined, title: undefined }, records: records.filter(item => !['user_message', 'assistant_message'].includes(item.type)) });
    assert.equal(serialized.includes(secret), false);
    assert.equal(serialized.includes('sensitive output'), false);
    assert.equal(serialized.includes('secret command'), false);
    assert.equal(serialized.includes('/private/secret'), false);
    assert.equal(serialized.includes('private'), false);
    return { task, records, snapshot: engine.dispatcher.getSnapshot() };
  } finally {
    engine.dispatcher.stop();
    engine.skills.stopWatching();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('text-only dispatched response is blocked and retained for diagnosis', async () => {
  const { task } = await runTask();
  assert.equal(task.status, 'blocked');
  assert.equal(task.result, 'response');
  assert.ok(task.sessionId);
  assert.equal(task.executionEvidence.attemptedCount, 0);
  assert.equal(task.executionEvidence.successfulCount, 0);
});

test('assertExecutorEvidenceContract enforces recovered vs unrecovered failures', () => {
  assert.equal(assertExecutorEvidenceContract({ attemptedCount: 2, successfulCount: 2, failedCount: 0 }), true);
  assert.equal(assertExecutorEvidenceContract({
    attemptedCount: 3,
    successfulCount: 2,
    failedCount: 1,
    failedCheckCallFingerprints: ['abcd'.repeat(16)],
    recoveredCheckCallFingerprints: ['abcd'.repeat(16)]
  }), true);
  assert.equal(assertExecutorEvidenceContract({
    attemptedCount: 3,
    successfulCount: 2,
    failedCount: 1,
    failedReadCallFingerprints: ['1234'.repeat(16)],
    recoveredReadCallFingerprints: ['1234'.repeat(16)]
  }), true);
  // missing failed fingerprints list
  assert.throws(() => {
    assertExecutorEvidenceContract({
      attemptedCount: 3,
      successfulCount: 2,
      failedCount: 1,
      recoveredCheckCallFingerprints: ['abcd'.repeat(16)]
    });
  }, /Unrecovered tool execution failures detected: 1/);
  // mismatch fingerprints
  assert.throws(() => {
    assertExecutorEvidenceContract({
      attemptedCount: 3,
      successfulCount: 2,
      failedCount: 1,
      failedCheckCallFingerprints: ['abcd'.repeat(16)],
      recoveredCheckCallFingerprints: ['efgh'.repeat(16)]
    });
  }, /Unrecovered tool execution failures detected: 1/);
  // excess recovery count does not deduct extra failures
  assert.throws(() => {
    assertExecutorEvidenceContract({
      attemptedCount: 4,
      successfulCount: 2,
      failedCount: 2,
      failedReadCallFingerprints: ['1234'.repeat(16)],
      recoveredReadCallFingerprints: ['1234'.repeat(16), '1234'.repeat(16)]
    });
  }, /Unrecovered tool execution failures detected: 1/);
  // other tool success / mismatch read
  assert.throws(() => {
    assertExecutorEvidenceContract({
      attemptedCount: 3,
      successfulCount: 2,
      failedCount: 1,
      failedReadCallFingerprints: ['1234'.repeat(16)],
      recoveredReadCallFingerprints: ['9999'.repeat(16)]
    });
  }, /Unrecovered tool execution failures detected: 1/);
  assert.throws(() => {
    assertExecutorEvidenceContract({ attemptedCount: 3, successfulCount: 2, failedCount: 1, recoveredCheckCallFingerprints: [] });
  }, /Unrecovered tool execution failures detected: 1/);
});

test('failed operation does not satisfy the default execution requirement', async () => {
  const { task } = await runTask({ toolCalls: [{ id: 'c1', name: 'exec_command', args: { command: 'secret command' } }], failTool: true });
  assert.equal(task.status, 'blocked');
  assert.equal(task.executionEvidence.attemptedCount, 1);
  assert.equal(task.executionEvidence.successfulCount, 0);
  assert.equal(task.executionEvidence.failedCount, 1);
});

test('duplicate tool-start events with the same call ID are counted once', async () => {
  const { task } = await runTask({
    toolCalls: [{ id: 'same-read', name: 'read_file', args: { path: 'README.md' } }],
    duplicateToolStart: true
  });
  assert.equal(task.status, 'completed');
  assert.equal(task.executionEvidence.attemptedCount, 1);
  assert.equal(task.executionEvidence.successfulCount, 1);
  assert.equal(task.executionEvidence.failedCount, 0);
});

test('native provider tool events are persisted once with the structured check result', async () => {
  const { task, records } = await runTask({
    toolCalls: [{ id: 'native-check', name: 'exec_command', args: { command: 'node --test tests/dispatcherToolEvidence.test.js' } }],
    toolResult: { exitCode: 0, stdout: 'tests 30\npass 30\nfail 0\n', stderr: '' },
    nativeProviderEvents: true,
    duplicateToolStart: true,
    duplicateToolEnd: true
  });
  const calls = records.filter(record => record.type === 'assistant_tool_calls').flatMap(record => record.toolCalls || []);
  const results = records.filter(record => record.type === 'tool_result' && record.tool_call_id === 'native-check');
  assert.equal(task.status, 'completed');
  assert.equal(calls.length, 1, 'duplicate provider start events must not duplicate saved calls');
  assert.deepEqual(calls[0], { id: 'native-check', name: 'exec_command', arguments: { command: 'node --test tests/dispatcherToolEvidence.test.js' } });
  assert.equal(results.length, 1, 'duplicate provider completion events must not duplicate saved results');
  assert.equal(results[0].result.exitCode, 0);
  assert.match(results[0].result.stdout, /pass 30/);
});

test('tool start and result without a call ID settle the same attempt', async () => {
  const { task } = await runTask({ toolCalls: [{ name: 'read_file', args: { path: 'README.md' } }] });
  assert.equal(task.status, 'completed');
  assert.equal(task.executionEvidence.attemptedCount, 1);
  assert.equal(task.executionEvidence.successfulCount, 1);
  assert.equal(task.executionEvidence.failedCount, 0);
});

test('a failed tool keeps the task blocked even when another tool succeeded', async () => {
  const { task, snapshot } = await runTask({
    toolCalls: [
      { id: 'read-source', name: 'read_file', args: { path: 'src.dart' } },
      { id: 'run-test', name: 'exec_command', args: { command: 'flutter test test/example_test.dart' } }
    ],
    toolResults: [
      { ok: true },
      { exitCode: 1, stderr: 'verification failed' }
    ]
  });
  assert.equal(task.status, 'blocked');
  assert.equal(task.executionEvidence.attemptedCount, 2);
  assert.equal(task.executionEvidence.successfulCount, 1);
  assert.equal(task.executionEvidence.failedCount, 1);
  assert.equal(snapshot.completedTasks.length, 0);
  assert.equal(snapshot.terminalTasks[0].status, 'blocked');
});

test('permission errors never become safe read-recovery candidates', async () => {
  const permission = await runTask({
    toolCalls: [{ id: 'denied-read', name: 'read_file', args: { path: 'private.md' } }],
    toolResult: { error: 'EACCES: permission denied' }
  });
  assert.equal(permission.task.status, 'blocked');
  assert.equal(permission.task.readToolRecoveryAttempts || 0, 0, 'permission failures must remain blocked');
});

test('one-shot BBS recovery resumes the same session and uses an alternate allowed read', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-safe-read-recovery-'));
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'README.md'), '# Existing report\n');
  let providerCalls = 0;
  let waitingSessionId = null;
  let resumedSessionId = null;
  let engine;
  try {
    engine = new AgentEngine({
      isolated: true,
      dataDir: root,
      workspaceDir,
      dispatcherAutoStart: false,
      providerAdapter: async (_tier, history) => {
        providerCalls++;
        if (providerCalls === 1) return { protocol: 'openai-compatible', content: '', toolCalls: [
          { id: 'missing-read', name: 'read_file', args: { path: 'missing.md' } }
        ] };
        if (providerCalls === 2) return { protocol: 'openai-compatible', content: 'The first read did not find a file.', toolCalls: [] };
        if (providerCalls === 3) {
          assert.ok(history.some(item => item.role === 'user' && /Only Chat safe read recovery/.test(item.content)));
          assert.ok(history.some(item => item.role === 'tool' && item.tool_call_id === 'missing-read'));
          return { protocol: 'openai-compatible', content: '', toolCalls: [
            { id: 'alternate-read', name: 'read_file', args: { path: 'README.md' } }
          ] };
        }
        assert.ok(history.some(item => item.role === 'tool' && item.tool_call_id === 'alternate-read'));
        return { protocol: 'openai-compatible', content: 'Read the existing report after the missing-file result.', toolCalls: [] };
      }
    });
    engine.priorityChain.setTiers([DEFAULT_PRESET_TIERS[0]]);
    engine.dispatcher.once('worker_waiting', ({ task }) => { waitingSessionId = task.sessionId; });
    engine.dispatcher.once('worker_resumed', ({ task }) => { resumedSessionId = task.sessionId; });
    const completed = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('BBS read recovery did not reach a terminal dispatcher state.')), 10000);
      for (const event of ['worker_completed', 'worker_blocked', 'worker_failed']) {
        engine.dispatcher.once(event, payload => {
          clearTimeout(timeout);
          resolve({ event, payload });
        });
      }
    });
    const [task] = engine.dispatcher.enqueueTasks([{
      id: 'safe-read-recovery-e2e', title: 'Read report after an unavailable path',
      prompt: 'Read missing.md; if it is unavailable, use the other approved report file. Do not repeat failed calls.',
      files: ['missing.md', 'README.md'], allowedTools: ['read_file']
    }]);
    const terminal = await completed;
    assert.equal(terminal.event, 'worker_completed', JSON.stringify({ reason: terminal.payload?.reason || terminal.payload?.error || terminal.payload?.task?.blockReason,
      evidence: terminal.payload?.result?.executionEvidence || terminal.payload?.task?.executionEvidence }));
    assert.equal(task.status, 'completed');
    assert.equal(providerCalls, 4);
    assert.ok(waitingSessionId);
    assert.equal(resumedSessionId, waitingSessionId, 'the correction must reuse the original internal session');
    assert.equal(task.sessionId, waitingSessionId);
    assert.equal(task.readToolRecoveryAttempts, 1);
    assert.equal(task.executionEvidence.failedCount, 0);
    assert.equal(task.executionEvidence.successfulCount, 1);
    assert.equal(task.executionEvidence.recoveredReadCallFingerprints.length, 1);
  } finally {
    engine?.dispatcher.stop();
    engine?.skills.stopWatching();
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false, 'temporary runtime profile must be removed');
  }
});

test('BBS read recovery instructions require one successful read per failed read call', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-multi-read-recovery-'));
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'README.md'), '# Readme evidence\n');
  fs.writeFileSync(path.join(workspaceDir, 'CHANGELOG.md'), '# Changelog evidence\n');
  let providerCalls = 0;
  let engine;
  try {
    engine = new AgentEngine({
      isolated: true,
      dataDir: root,
      workspaceDir,
      dispatcherAutoStart: false,
      providerAdapter: async (_tier, history) => {
        providerCalls++;
        if (providerCalls === 1) return { protocol: 'openai-compatible', content: '', toolCalls: [
          { id: 'missing-read-a', name: 'read_file', args: { path: 'missing-a.md' } },
          { id: 'missing-read-b', name: 'read_file', args: { path: 'missing-b.md' } }
        ] };
        if (providerCalls === 2) return { protocol: 'openai-compatible', content: 'Both initial reads failed.', toolCalls: [] };
        if (providerCalls === 3) {
          assert.ok(history.some(item => item.role === 'user'
            && /2개의 실패한 읽기 호출[\s\S]*성공한 읽기 도구 호출 2개[\s\S]*테스트나 셸 명령은 읽기 복구 횟수에 포함되지 않습니다/u.test(item.content)));
          return { protocol: 'openai-compatible', content: '', toolCalls: [
            { id: 'recovery-read-a', name: 'read_file', args: { path: 'README.md' } },
            { id: 'recovery-read-b', name: 'read_file', args: { path: 'CHANGELOG.md' } }
          ] };
        }
        return { protocol: 'openai-compatible', content: 'Both failed reads were recovered.', toolCalls: [] };
      }
    });
    engine.priorityChain.setTiers([DEFAULT_PRESET_TIERS[0]]);
    const completed = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('BBS multi-read recovery did not settle.')), 10000);
      for (const event of ['worker_completed', 'worker_blocked', 'worker_failed']) {
        engine.dispatcher.once(event, payload => {
          clearTimeout(timeout);
          resolve({ event, payload });
        });
      }
    });
    const [task] = engine.dispatcher.enqueueTasks([{
      id: 'safe-multi-read-recovery-e2e', title: 'Recover two failed reads',
      prompt: 'Read both requested sources, then report the result.',
      files: ['missing-a.md', 'missing-b.md', 'README.md', 'CHANGELOG.md'], allowedTools: ['read_file']
    }]);
    const terminal = await completed;
    assert.equal(terminal.event, 'worker_completed', JSON.stringify({
      reason: terminal.payload?.reason || terminal.payload?.error || terminal.payload?.task?.blockReason,
      evidence: terminal.payload?.result?.executionEvidence || terminal.payload?.task?.executionEvidence
    }));
    assert.equal(task.status, 'completed');
    assert.equal(providerCalls, 4);
    assert.equal(task.readToolRecoveryAttempts, 1);
    assert.equal(task.executionEvidence.failedReadCallFingerprints.length, 2);
    assert.deepEqual(task.executionEvidence.recoveredReadCallFingerprints,
      task.executionEvidence.failedReadCallFingerprints);
    assert.equal(task.executionEvidence.successfulCount, 2);
    assert.equal(task.executionEvidence.failedCount, 0);
  } finally {
    engine?.dispatcher.stop();
    engine?.skills.stopWatching();
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false, 'temporary runtime profile must be removed');
  }
});

test('BBS read recovery through alternate search tool', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-search-read-recovery-'));
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'README.md'), '# Existing report\n');
  let providerCalls = 0;
  let waitingSessionId = null;
  let resumedSessionId = null;
  let engine;
  try {
    engine = new AgentEngine({
      isolated: true, dataDir: root, workspaceDir, dispatcherAutoStart: false,
      providerAdapter: async (_tier, history) => {
        providerCalls++;
        if (providerCalls === 1) return { protocol: 'openai-compatible', content: '', toolCalls: [
          { id: 'missing-read', name: 'read_file', args: { path: 'missing.md' } }
        ] };
        if (providerCalls === 2) return { protocol: 'openai-compatible', content: 'The first read failed.', toolCalls: [] };
        if (providerCalls === 3) {
          assert.ok(history.some(item => item.role === 'tool' && item.tool_call_id === 'missing-read'));
          return { protocol: 'openai-compatible', content: '', toolCalls: [
            { id: 'alternate-search', name: 'search_files', args: { path: '.', query: 'Existing report' } }
          ] };
        }
        assert.ok(history.some(item => item.role === 'tool' && item.tool_call_id === 'alternate-search'));
        return { protocol: 'openai-compatible', content: 'Found the existing report.', toolCalls: [] };
      }
    });
    engine.priorityChain.setTiers([DEFAULT_PRESET_TIERS[0]]);
    engine.dispatcher.once('worker_waiting', ({ task }) => { waitingSessionId = task.sessionId; });
    engine.dispatcher.once('worker_resumed', ({ task }) => { resumedSessionId = task.sessionId; });
    const completed = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('BBS search recovery did not reach a terminal dispatcher state.')), 10000);
      for (const event of ['worker_completed', 'worker_blocked', 'worker_failed']) engine.dispatcher.once(event, payload => {
        clearTimeout(timeout); resolve({ event, payload });
      });
    });
    const originalAllowedPaths = ['README.md', 'missing.md'];
    const taskDefinition = {
      id: 'search-read-recovery-e2e', title: 'Find report after unavailable path',
      prompt: 'Read missing.md; recover using search_files in the same scope.',
      files: originalAllowedPaths, allowedTools: ['read_file', 'search_files']
    };
    const [task] = engine.dispatcher.enqueueTasks([taskDefinition]);
    const terminal = await completed;
    assert.equal(terminal.event, 'worker_completed', JSON.stringify({ reason: terminal.payload?.reason || terminal.payload?.error || terminal.payload?.task?.blockReason }));
    assert.equal(providerCalls, 4);
    assert.ok(waitingSessionId);
    assert.equal(resumedSessionId, waitingSessionId);
    assert.equal(task.sessionId, waitingSessionId);
    assert.equal(task.readToolRecoveryAttempts, 1);
    assert.equal(task.executionEvidence.failedCount, 0);
    assert.equal(task.executionEvidence.successfulCount, 1);
    assert.equal(task.executionEvidence.recoveredReadCallFingerprints.length, 1);
    const records = engine.sessions.readSession(task.sessionId);
    const recordedCalls = records
      .filter(record => record.type === 'assistant_tool_calls')
      .flatMap(record => record.toolCalls || []);
    const missingRead = recordedCalls.find(call => call.id === 'missing-read');
    assert.ok(missingRead, 'the original missing-path read call must be recorded');
    assert.equal(missingRead.name, 'read_file');
    const missingReadArgs = missingRead.arguments ?? missingRead.args;
    assert.equal(missingReadArgs.path, 'missing.md');
    const missingResult = records.find(record => record.type === 'tool_result' && record.tool_call_id === 'missing-read');
    assert.ok(missingResult, 'the failed read result must be correlated with its call');
    assert.ok(missingResult.error || missingResult.result?.error || missingResult.content,
      'the original missing-path call must have its failure result recorded');

    const searchCall = recordedCalls.find(call => call.id === 'alternate-search');
    assert.ok(searchCall, 'the resumed session must record its search call');
    assert.equal(searchCall.name, 'search_files');
    const searchCallArgs = searchCall.arguments ?? searchCall.args;
    assert.deepEqual(searchCallArgs, { path: '.', query: 'Existing report' });
    const searchResult = records.find(record => record.type === 'tool_result' && record.tool_call_id === 'alternate-search');
    assert.ok(searchResult, 'the successful search result must be correlated with its call');
    assert.equal(searchResult.error || searchResult.result?.error, undefined, 'the alternate search must succeed');
    assert.match(JSON.stringify(searchResult), /Existing report/);
    assert.deepEqual(taskDefinition.files, originalAllowedPaths, 'the original task definition must retain exactly its allowed paths');
    assert.ok(originalAllowedPaths.includes(searchCallArgs.path === '.' ? 'README.md' : searchCallArgs.path),
      'the successful search target must resolve within the original allowed paths');
  } finally {
    engine?.dispatcher.stop(); engine?.skills.stopWatching();
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false);
  }
});

test('failed read-call fingerprints are stable but change when arguments change', () => {
  const first = executorToolCallFingerprint({ name: 'read_file', args: { path: 'README.md', start_line: 1 } }, ['read_file']);
  const reordered = executorToolCallFingerprint({ name: 'read_file', args: { start_line: 1, path: 'README.md' } }, ['read_file']);
  const changed = executorToolCallFingerprint({ name: 'read_file', args: { path: 'other.md', start_line: 1 } }, ['read_file']);
  assert.equal(first, reordered);
  assert.notEqual(first, changed);
});

test('an identical failed read call is blocked before reaching its tool implementation again', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-read-replay-guard-'));
  let engine;
  let providerCalls = 0;
  let executedCalls = 0;
  const failedFingerprints = new Set();
  try {
    engine = new AgentEngine({ isolated: true, dataDir: root, workspaceDir: path.join(root, 'workspace'), dispatcherAutoStart: false });
    engine.priorityChain.setTiers([DEFAULT_PRESET_TIERS[0]]);
    engine.providerAdapter = async () => {
      providerCalls++;
      if (providerCalls <= 2) return { protocol: 'openai-compatible', content: '', toolCalls: [
        { id: `same-read-${providerCalls}`, name: 'read_file', args: { path: 'missing.md' } }
      ] };
      return { protocol: 'openai-compatible', content: 'The failed read was not repeated.', toolCalls: [] };
    };
    engine._executeToolCall = async () => { executedCalls++; return { error: 'ENOENT: file not found' }; };
    engine.initSession();
    const response = await engine._executeTurn('Read the missing file.', {
      executorMode: true,
      allowedTools: ['read_file'],
      blockedToolCallFingerprints: failedFingerprints,
      executorSystemMessage: { role: 'system', content: 'Use only read_file.' },
      onToolStart: () => {},
      onToolEnd: ({ call, result }) => {
        if (result?.error && result.blocked !== true) {
          failedFingerprints.add(executorToolCallFingerprint(call, ['read_file']));
        }
      }
    });
    assert.equal(response.content, 'The failed read was not repeated.');
    assert.equal(providerCalls, 3);
    assert.equal(executedCalls, 1, 'the identical read must be blocked before tool execution');
    assert.ok(engine.conversationHistory.some(item => item.role === 'tool'
      && /already failed in the current task/.test(item.content)));
  } finally {
    engine?.dispatcher.stop();
    engine?.skills.stopWatching();
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false, 'temporary runtime profile must be removed');
  }
});

test('non-command result with ok false does not satisfy the default execution requirement', async () => {
  const { task } = await runTask({
    toolCalls: [{ id: 'not-ok', name: 'read_file', args: { path: '/private/secret' } }],
    toolResult: { ok: false, output: 'sensitive output' }
  });
  assert.equal(task.status, 'blocked');
  assert.equal(task.executionEvidence.attemptedCount, 1);
  assert.equal(task.executionEvidence.successfulCount, 0);
});

test('approval-denied completion without a start does not satisfy execution requirement', async () => {
  const { task } = await runTask({
    toolCalls: [{ name: 'read_file', args: { path: '/private/secret' } }],
    toolResult: { error: "Tool call 'read_file' was not approved for this session.", blocked: true },
    skipToolStart: true
  });
  assert.equal(task.status, 'blocked');
  assert.equal(task.executionEvidence.attemptedCount, 1);
  assert.equal(task.executionEvidence.successfulCount, 0);
});

test('missing dispatcher approval UI is reported distinctly and never counts as execution', async () => {
  const { task } = await runTask({
    toolCalls: [{ id: 'approval-unavailable', name: 'exec_command', args: { command: 'safe command' } }],
    toolResult: { error: "Approval unavailable; blocked tool call 'exec_command'.", blocked: true },
    skipToolStart: true
  });
  assert.equal(task.status, 'blocked');
  assert.match(task.blockReason, /승인 UI가 연결되지 않아 실행을 보류/);
  assert.equal(task.executionEvidence.approvalBlockedCount, 1);
  assert.equal(task.executionEvidence.successfulCount, 0);
});

test('expired dispatcher approval is not reported as a user rejection', async () => {
  const { task } = await runTask({
    toolCalls: [{ id: 'approval-expired', name: 'exec_command', args: { command: 'safe command' } }],
    toolResult: { error: 'Approval request expired.', blocked: true },
    skipToolStart: true
  });
  assert.equal(task.status, 'blocked');
  assert.match(task.blockReason, /승인 대기 시간이 만료/);
  assert.equal(task.executionEvidence.approvalExpiredCount, 1);
  assert.equal(task.executionEvidence.approvalDeniedCount, 0);
});

test('exec_command only succeeds with exitCode zero', async t => {
  for (const exitCode of [2, null, 7]) {
    await t.test(`exitCode ${String(exitCode)} is blocked`, async () => {
      const { task } = await runTask({
        toolCalls: [{ id: `exit-${String(exitCode)}`, name: 'exec_command', args: { command: 'safe test command' } }],
        toolResult: { exitCode, output: 'command completed' }
      });
      assert.equal(task.status, 'blocked');
      assert.equal(task.executionEvidence.successfulCount, 0);
    });
  }
});

test('exec_command exitCode zero succeeds', async () => {
  const { task } = await runTask({
    toolCalls: [{ id: 'exit-zero', name: 'exec_command', args: { command: 'safe test command' } }],
    toolResult: { exitCode: 0, output: 'command completed' }
  });
  assert.equal(task.status, 'completed');
  assert.equal(task.executionEvidence.successfulCount, 1);
});

test('completed file_change succeeds without an exec exit code', async () => {
  const { task } = await runTask({
    toolCalls: [{ id: 'edit-complete', name: 'file_change', args: { path: '/private/secret' } }],
    toolResult: { changes: [{ path: '/private/secret' }] }
  });
  assert.equal(task.status, 'completed');
  assert.equal(task.executionEvidence.successfulCount, 1);
});

test('successful operation completes and stores redacted execution evidence', async () => {
  const { task, records, snapshot } = await runTask({ toolCalls: [{ id: 'c2', name: 'read_file', args: { path: '/private/secret' } }] });
  assert.equal(task.status, 'completed');
  assert.deepEqual(task.executionEvidence.toolNames, ['read_file']);
  assert.equal(task.executionEvidence.attemptedCount, 1);
  assert.equal(task.executionEvidence.successfulCount, 1);
  assert.equal(task.executionEvidence.failedCount, 0);
  assert.deepEqual(records.find(item => item.type === 'session_metadata')?.metadata.executionEvidence, task.executionEvidence);
  assert.equal(snapshot.completedTasks[0].executionEvidence.successfulCount, 1);
});

test('successful tool execution does not complete a task when required answer markers are missing', async () => {
  const { task, snapshot } = await runTask({
    content: 'Generic network test summary without the requested code-path details.',
    toolCalls: [{ id: 'read-source', name: 'read_file', args: { path: 'context.md' } }],
    outputContract: { requiredPhrases: ['HealthProbe.swift', 'A→B→A'] }
  });
  assert.equal(task.status, 'blocked');
  assert.match(task.blockReason, /필수 응답 항목 2\/2개가 누락/);
  assert.equal(task.result, 'Generic network test summary without the requested code-path details.');
  assert.deepEqual(task.outputContractResult, { required: true, passed: false, missingCount: 2, requiredCount: 2 });
  assert.equal(snapshot.completedTasks.length, 0);
  assert.equal(snapshot.terminalTasks[0].status, 'blocked');
});

test('task completes when every required answer marker is present', async () => {
  const { task, snapshot } = await runTask({
    content: 'Consumer status: partial. HealthProbe.swift needs the app-start path, and A→B→A remains unverified.',
    toolCalls: [{ id: 'read-source', name: 'read_file', args: { path: 'context.md' } }],
    outputContract: { requiredPhrases: ['HealthProbe.swift', 'A→B→A'] }
  });
  assert.equal(task.status, 'completed');
  assert.deepEqual(task.outputContractResult, { required: true, passed: true, missingCount: 0, requiredCount: 2 });
  assert.equal(snapshot.completedTasks.length, 1);
});

test('malformed output contracts are rejected before enqueue', () => {
  const { ParallelDispatcher } = require('../src/core/ParallelDispatcher.js');
  const dispatcher = new ParallelDispatcher({ autoStart: false });
  try {
    assert.throws(() => dispatcher.enqueueTasks([{
      id: 'invalid-output-contract',
      prompt: 'review',
      allowedTools: ['read_file'],
      outputContract: { requiredPhrases: [] }
    }]), /Output contract requires 1–16 non-empty phrases/);
  } finally {
    dispatcher.stop();
  }
});

test('provider-native tool events outside the task allowlist cannot complete a task', async () => {
  const { task } = await runTask({
    toolCalls: [{ id: 'native-shell', name: 'exec_command', args: { command: 'read-only probe' } }],
    allowedTools: ['read_file']
  });
  assert.equal(task.status, 'blocked');
  assert.match(task.blockReason, /허용 목록 밖의 제공자 도구 이벤트/);
  assert.deepEqual(task.executionEvidence.disallowedToolNames, ['exec_command']);
  assert.equal(task.executionEvidence.allowedToolViolationCount, 1);
  assert.equal(task.executionEvidence.successfulCount, 0);
});

test('duplicate tool-end notifications cannot inflate execution evidence', async () => {
  const { task, snapshot } = await runTask({
    toolCalls: [{ id: 'duplicate-end', name: 'read_file', args: { path: 'fixture.txt' } }],
    duplicateToolEnd: true
  });
  assert.equal(task.status, 'completed');
  assert.equal(task.executionEvidence.attemptedCount, 1);
  assert.equal(task.executionEvidence.successfulCount, 1);
  assert.equal(task.executionEvidence.failedCount, 0);
  assert.equal(snapshot.completedTasks.length, 1);
});

test('default requires execution while explicit opt-out permits pure-answer tasks', async () => {
  const required = await runTask({ content: 'diagnostic response' });
  const optedOut = await runTask({ content: 'pure answer', requireToolExecution: false });
  assert.equal(required.task.status, 'blocked');
  assert.equal(optedOut.task.status, 'completed');
});

test('blocked dispatcher outcomes preserve session, response, and evidence', async () => {
  const run = await runTask({ toolCalls: [{ id: 'c3', name: 'exec_command', args: { command: 'private' } }], failTool: true });
  assert.equal(run.snapshot.terminalTasks[0].sessionId, run.task.sessionId);
  assert.equal(run.snapshot.terminalTasks[0].result, run.task.result);
  assert.equal(run.snapshot.terminalTasks[0].executionEvidence.successfulCount, 0);
});

test('executor enforces the task allowlist before reaching the tool handler', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-allowlist-'));
  let providerCalls = 0;
  let toolExecutions = 0;
  const engine = new AgentEngine({
    isolated: true,
    dataDir: root,
    workspaceDir: path.join(root, 'workspace'),
    dispatcherAutoStart: false,
    providerAdapter: async () => {
      providerCalls++;
      return providerCalls === 1
        ? { content: '', protocol: 'openai-compatible', toolCalls: [{ id: 'blocked-shell', name: 'exec_command', args: { command: 'echo must-not-run' } }] }
        : { content: 'The requested tool was outside the task allowlist.', toolCalls: [] };
    }
  });
  engine.priorityChain.setTiers([DEFAULT_PRESET_TIERS[0]]);
  engine._executeToolCall = async () => { toolExecutions++; return { exitCode: 0 }; };
  const task = { id: 'allowlist-boundary', title: 'Allowlist boundary', prompt: 'Use read_file only.', allowedTools: ['read_file'] };
  try {
    await engine.dispatcher._runWorker(task);
    assert.equal(toolExecutions, 0, 'disallowed exec_command must never reach the handler');
    assert.equal(task.status, 'blocked', 'blocked tool calls cannot count as successful task execution');
    assert.deepEqual(task.executionEvidence.toolNames, ['exec_command']);
    assert.equal(task.executionEvidence.successfulCount, 0);
    const records = engine.sessions.readSession(task.sessionId);
    assert.ok(records.some(item => item.type === 'tool_result' && item.tool === 'exec_command' && item.result?.blocked === true));
  } finally {
    engine.dispatcher.stop();
    engine.skills.stopWatching();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dispatcher completes 17 successful tools plus 4 suppressed repeats and blocks any unresolved failure', async () => {
  const toolCalls = Array.from({ length: 21 }, (_, index) => ({
    id: `suppressed-${index + 1}`,
    name: 'read_file',
    args: { path: `src/example-${index + 1}.js` }
  }));
  const toolResults = toolCalls.map((_, index) => index < 17
    ? { ok: true, output: 'read' }
    : { blocked: true, duplicateSuppressed: true, output: 'duplicate suppressed' });
  const completed = await runTask({ toolCalls, toolResults });
  assert.equal(completed.task.status, 'completed');
  assert.deepEqual({
    attemptedCount: completed.task.executionEvidence.attemptedCount,
    successfulCount: completed.task.executionEvidence.successfulCount,
    failedCount: completed.task.executionEvidence.failedCount,
    suppressedRepeatCount: completed.task.executionEvidence.suppressedRepeatCount
  }, { attemptedCount: 21, successfulCount: 17, failedCount: 0, suppressedRepeatCount: 4 });

  const blockedResults = toolResults.map((result, index) => index === 17
    ? { error: 'read failed' }
    : result);
  const blocked = await runTask({ toolCalls, toolResults: blockedResults });
  assert.equal(blocked.task.status, 'blocked');
  assert.deepEqual({
    attemptedCount: blocked.task.executionEvidence.attemptedCount,
    successfulCount: blocked.task.executionEvidence.successfulCount,
    failedCount: blocked.task.executionEvidence.failedCount,
    suppressedRepeatCount: blocked.task.executionEvidence.suppressedRepeatCount
  }, { attemptedCount: 21, successfulCount: 17, failedCount: 1, suppressedRepeatCount: 3 });
});
