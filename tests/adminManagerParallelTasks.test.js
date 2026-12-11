'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { AgentEngine } = require('../src/core/AgentEngine.js');
const { TaskRegistryStore } = require('../src/core/TaskRegistryStore.js');

test('BigBrother plan enqueues and starts independent tasks concurrently', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-parallel-'));
  const workspaceDir = path.join(dataDir, 'workspace');
  fs.mkdirSync(path.join(workspaceDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'src', 'alpha.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(workspaceDir, 'src', 'beta.js'), 'module.exports = 2;\n');
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Only Chat Test',
    GIT_AUTHOR_EMAIL: 'only-chat-test@example.invalid',
    GIT_COMMITTER_NAME: 'Only Chat Test',
    GIT_COMMITTER_EMAIL: 'only-chat-test@example.invalid'
  };
  execFileSync('git', ['init', '--quiet'], { cwd: workspaceDir, env: gitEnv });
  execFileSync('git', ['add', 'src/alpha.js', 'src/beta.js'], { cwd: workspaceDir, env: gitEnv });
  execFileSync('git', ['commit', '--quiet', '-m', 'parallel task fixture'], { cwd: workspaceDir, env: gitEnv });

  const started = [];
  const releaseWorkers = [];
  let signalBothWorkersStarted;
  const bothWorkersStarted = new Promise(resolve => { signalBothWorkersStarted = resolve; });
  const plan = {
    type: 'executor_plan',
    summary: 'Review two independent source files',
    feasibility: { status: 'ready', reason: 'Two separate read-only task scopes are available.' },
    tasks: [
      { title: 'Review alpha', prompt: 'Read and summarize src/alpha.js.', files: ['src/alpha.js'], allowedTools: ['read_file'], dependsOn: [] },
      { title: 'Review beta', prompt: 'Read and summarize src/beta.js.', files: ['src/beta.js'], allowedTools: ['read_file'], dependsOn: [] }
    ]
  };
  const managerTimers = [];
  const routerCalls = [];
  const routerChain = {
    enabled: true,
    providerState: 'verified',
    accounts: [{
      id: 'router-primary', provider: 'openai-compatible', model: 'gpt-test',
      availability: 'available', enabled: true
    }]
  };
  const engine = new AgentEngine({
    isolated: true,
    dataDir,
    workspaceDir,
    dispatcherAutoStart: false,
    taskRegistryStore: new TaskRegistryStore({ dataDir: path.join(dataDir, 'registry') }),
    scheduleManagerLeaseRenewal: (callback, intervalMs) => {
      const timer = { callback, intervalMs, cancelled: false, unref() {} };
      managerTimers.push(timer);
      return timer;
    },
    cancelManagerLeaseRenewal: timer => { timer.cancelled = true; },
    accountRouterAdapter: {
      getChain: async () => routerChain,
      call: async (tier, history, hooks, context) => {
        routerCalls.push({ tier, history, context });
        return { content: JSON.stringify(plan), toolCalls: [] };
      }
    },
    accountRouterReadiness: { available: true, connected: true, verified: true }
  });

  try {
    engine.priorityChain.upsertTier({ id: 'account-router-local', name: 'AI Account Router', provider: 'account-router', model: 'auto', enabled: true });
    engine.isolated = false;
    engine.dispatcher.getMemoryMetrics = () => ({ allowedWorkers: 3 });
    engine.dispatcher.executeTask = task => new Promise(resolve => {
      started.push(task);
      if (started.length === 2) signalBothWorkersStarted();
      releaseWorkers.push(resolve);
    });

    let delegation;
    const response = await engine.executeTurn('Read these files as independent delegated tasks.', {
      managerMode: true,
      reasoningEffort: 'medium',
      managerSystemMessage: { role: 'system', content: 'BigBrother work.delegate is executable.' },
      onManagerDelegation: event => { delegation = event; }
    });

    let startupTimeout;
    try {
      await Promise.race([
        bothWorkersStarted,
        new Promise((_, reject) => {
          startupTimeout = setTimeout(() => reject(new Error('Both independent dispatcher workers did not start.')), 1000);
        })
      ]);
    } finally {
      clearTimeout(startupTimeout);
    }

    assert.ok(delegation?.registryTaskKey, 'validated plan should be saved as a BigBrother task');
    assert.match(response.content, /실행자 2개 작업을 큐에 접수/);
    assert.equal(routerCalls.length, 1, 'BigBrother manager inference should use the injected AI Account Router adapter');
    assert.equal(routerCalls[0].tier.provider, 'account-router');
    assert.equal(routerCalls[0].tier.model, 'auto');
    assert.equal(routerCalls[0].context.toolProfile, 'no-tools', 'the Router manager request receives no direct tools');
    assert.deepEqual(routerCalls[0].context.allowedTools, [], 'only delegated workers receive scoped capabilities');
    assert.equal(routerCalls[0].context.reasoningEffort, 'medium');
    assert.match(routerCalls[0].history[0].content, /BigBrother work\.delegate is executable/);
    assert.deepEqual(started.map(task => task.title).sort(), ['Review alpha', 'Review beta']);
    assert.equal(engine.dispatcher.activeWorkers.size, 2, 'both independent tasks should occupy dispatcher worker slots together');
    assert.equal(engine.dispatcher.queue.filter(task => task.status === 'running').length, 2);
    assert.deepEqual(started.map(task => task.allowedTools), [['read_file'], ['read_file']]);
  } finally {
    for (const release of releaseWorkers) release({ status: 'blocked', reason: 'Synthetic test cleanup.' });
    const dispatcher = engine.dispatcher;
    if (dispatcher.activeWorkers.size) {
      await new Promise(resolve => {
        const settled = () => {
          if (dispatcher.activeWorkers.size !== 0) return;
          dispatcher.off('queue_updated', settled);
          resolve();
        };
        dispatcher.on('queue_updated', settled);
        settled();
      });
    }
    const taskKeys = [...engine.managerProgressQueues.keys()];
    await Promise.all(taskKeys.map(key => engine.managerProgressQueues.get(key)));
    engine.dispatcher.stop();
    engine.skills.stopWatching();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('executor tool lifecycle callback failure persists a blocked result and never retries another provider', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-tool-lifecycle-'));
  let providerCalls = 0;
  let toolExecutions = 0;
  const engine = new AgentEngine({
    isolated: false,
    dataDir,
    workspaceDir: dataDir,
    approvalPolicy: 'never',
    providerAdapter: async () => {
      providerCalls++;
      return {
        content: '',
        toolCalls: [{ id: 'tracked-read', name: 'read_file', args: { path: 'README.md' } }]
      };
    }
  });

  try {
    engine.priorityChain.setTiers([
      { id: 'first', tier: 1, name: 'First', provider: 'test', model: 'test-model', enabled: true },
      { id: 'fallback', tier: 2, name: 'Fallback', provider: 'test', model: 'fallback-model', enabled: true }
    ]);
    engine.priorityChain.isTierReady = () => true;
    engine._executeToolCall = async () => {
      toolExecutions++;
      return { content: 'read completed' };
    };
    engine.initSession({ title: 'tool lifecycle tracking failure' });

    await assert.rejects(engine.executeTurn('Read the scoped file.', {
      executorMode: true,
      executorSystemMessage: { role: 'system', content: 'Only use the scoped read tool.' },
      allowedTools: ['read_file'],
      reasoningEffort: 'low',
      onToolEnd: () => { throw new Error('synthetic evidence callback failure'); }
    }), /All eligible provider tiers failed/);

    assert.equal(providerCalls, 1, 'a callback failure must not retry the provider turn');
    assert.equal(toolExecutions, 1, 'the tool must not be executed a second time');
    const results = engine.sessions.readSession(engine.currentSession.sessionId).filter(item => item.type === 'tool_result');
    assert.equal(results.length, 1);
    assert.equal(results[0].tool_call_id, 'tracked-read');
    assert.equal(results[0].result.blocked, true);
    assert.match(results[0].result.error, /will not be retried/);
  } finally {
    engine.dispatcher.stop();
    engine.skills.stopWatching();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('BigBrother self-improvement plan performs a task-scoped file edit through its delegated worker', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-self-edit-'));
  const workspaceDir = path.join(dataDir, 'workspace');
  const plan = {
    type: 'executor_plan',
    summary: 'Apply the scoped BigBrother self-improvement fixture',
    feasibility: { status: 'ready', reason: 'One exact task-owned source file and a verified synthetic executor are available.' },
    tasks: [{
      title: 'Update BBS fixture',
      prompt: 'Change src/bbs.js to export the string after.',
      files: ['src/bbs.js'],
      allowedTools: ['read_file', 'write_file'],
      dependsOn: []
    }]
  };
  const workerCalls = new Map();
  const workerUserPrompts = [];
  const timers = [];
  const managerJevHistory = [];
  const jevScopes = [];
  let engine = null;

  try {
    fs.mkdirSync(path.join(workspaceDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, 'src', 'bbs.js'), "module.exports = 'before';\n");
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Only Chat Test',
      GIT_AUTHOR_EMAIL: 'only-chat-test@example.invalid',
      GIT_COMMITTER_NAME: 'Only Chat Test',
      GIT_COMMITTER_EMAIL: 'only-chat-test@example.invalid'
    };
    execFileSync('git', ['init', '--quiet'], { cwd: workspaceDir, env: gitEnv });
    execFileSync('git', ['add', 'src/bbs.js'], { cwd: workspaceDir, env: gitEnv });
    execFileSync('git', ['commit', '--quiet', '-m', 'self-improvement fixture'], { cwd: workspaceDir, env: gitEnv });

    engine = new AgentEngine({
      isolated: false,
      dataDir: path.join(dataDir, 'app-data'),
      workspaceDir,
      taskRegistryStore: new TaskRegistryStore({ dataDir: path.join(dataDir, 'registry') }),
      approvalPolicy: 'never',
      jevPreflight: async (prompt, options) => {
        assert.match(prompt, /Fix the requested Only Chat BBS behavior/);
        assert.equal(options.timeout, 25_000, 'BBS manager Jev preflight gets the bounded cold-start window');
        return { route: 'local_scout', risk: 'medium', provider: 'ollama:qwen2.5:3b' };
      },
      scheduleManagerLeaseRenewal: (callback, intervalMs) => {
        const timer = { callback, intervalMs, cancelled: false, unref() {} };
        timers.push(timer);
        return timer;
      },
      cancelManagerLeaseRenewal: timer => { timer.cancelled = true; },
      providerAdapter: async (_tier, _history, _hooks, context) => {
        if (!context.allowedTools?.length) {
          managerJevHistory.push(_history);
          return { content: JSON.stringify(plan), toolCalls: [] };
        }
        workerUserPrompts.push(..._history.filter(message => message?.role === 'user').map(message => message.content));
        const count = (workerCalls.get(context.sessionId) || 0) + 1;
        workerCalls.set(context.sessionId, count);
        if (count === 1) return {
          content: '',
          toolCalls: [{ id: 'bbs-fixture-write', name: 'write_file', args: {
            path: 'src/bbs.js', content: "module.exports = 'after';\n"
          } }]
        };
        return { content: 'The task-owned BBS fixture was updated.', toolCalls: [] };
      }
    });

    engine.priorityChain.setTiers([{
      id: 'synthetic-antigravity', tier: 1, name: 'Synthetic delegated provider',
      provider: 'antigravity-cli', model: 'synthetic-model', enabled: true
    }]);
    engine.priorityChain.isTierReady = () => true;
    engine.dispatcher.getMemoryMetrics = () => ({ allowedWorkers: 1 });
    engine.initSession({ title: 'synthetic BBS self-improvement' });
    const completed = new Promise(resolve => engine.dispatcher.once('worker_completed', resolve));
    let delegation = null;
    const exactUserRequest = 'Only Chat. Exactly one task. Fix the requested Only Chat BBS behavior in exact files: src/bbs.js. allowedTools: read_file, write_file';
    const managerResponse = await engine.executeTurn(exactUserRequest, {
      managerMode: true,
      managerExecutionAllowed: true,
      managerSystemMessage: { role: 'system', content: 'self-improvement and work.delegate are executable with task-scoped writes.' },
      reasoningEffort: 'low',
      onJevPreflight: advice => jevScopes.push(advice.scope),
      onManagerDelegation: event => { delegation = event; }
    });
    assert.ok(delegation?.registryTaskKey, `the manager must save and delegate a validated plan; response=${managerResponse.content}`);
    assert.match(managerResponse.content, /실행자 1개 작업을 큐에 접수/);
    assert.deepEqual(jevScopes, ['bbs-manager']);
    assert.match(managerJevHistory[0][0].content, /Local Jev preflight \(ollama:qwen2\.5:3b\)/);
    assert.match(managerJevHistory[0][0].content, /route suggestion local_scout, risk medium/);

    let timeout;
    let result;
    try {
      result = await Promise.race([
        completed,
        new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('BBS self-improvement worker did not finish.')), 3000); })
      ]);
    } finally {
      clearTimeout(timeout);
    }
    assert.equal(result.task.status, 'completed');
    assert.equal(fs.readFileSync(path.join(workspaceDir, 'src', 'bbs.js'), 'utf8'), "module.exports = 'after';\n");
    const record = engine.tools.taskRegistryStore.getTask(delegation.registryTaskKey);
    assert.equal(record.repositoryPath, fs.realpathSync(workspaceDir));
    assert.equal(record.executionProgress[0].status, 'completed');
    assert.equal(record.execution.tasks[0].allowedTools.includes('write_file'), true);
    assert.equal(record.execution.tasks[0].prompt, exactUserRequest, 'the original exact-scope request must replace a lossy manager-generated worker summary');
    assert.ok(workerUserPrompts.some(prompt => prompt.startsWith(`${exactUserRequest}\n\n[Only Chat trusted runtime priority snapshot]`)),
      'the delegated worker must receive the original user request before trusted runtime context is appended');
  } finally {
    if (engine) {
      for (const timer of timers) engine.cancelManagerLeaseRenewal(timer);
      const taskKeys = [...engine.managerProgressQueues.keys()];
      await Promise.all(taskKeys.map(key => engine.managerProgressQueues.get(key)));
      engine.dispatcher.stop();
      engine.skills.stopWatching();
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Only Chat self-improvement plans resolve to the verified app repository outside the conversation folder', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-bbs-self-target-'));
  const conversationWorkspace = path.join(dataDir, 'conversation-workspace');
  const onlyChatRepository = path.join(dataDir, 'onlychat-source');
  const timers = [];
  let engine = null;
  const plan = {
    type: 'executor_plan',
    summary: 'Repair Only Chat BBS self-improvement routing',
    repositoryTarget: 'only-chat',
    feasibility: { status: 'ready', reason: 'The server supplied its verified Only Chat source repository.' },
    tasks: [{ title: 'Inspect BBS routing', prompt: 'Inspect the scoped BBS source.',
      files: ['src/bbs.js'], allowedTools: ['read_file'] }]
  };
  try {
    fs.mkdirSync(path.join(conversationWorkspace, 'notes'), { recursive: true });
    fs.mkdirSync(path.join(onlyChatRepository, 'src'), { recursive: true });
    fs.writeFileSync(path.join(onlyChatRepository, 'src', 'bbs.js'), 'module.exports = true;\n');
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Only Chat Test',
      GIT_AUTHOR_EMAIL: 'only-chat-test@example.invalid',
      GIT_COMMITTER_NAME: 'Only Chat Test',
      GIT_COMMITTER_EMAIL: 'only-chat-test@example.invalid'
    };
    execFileSync('git', ['init', '--quiet'], { cwd: onlyChatRepository, env: gitEnv });
    execFileSync('git', ['add', 'src/bbs.js'], { cwd: onlyChatRepository, env: gitEnv });
    execFileSync('git', ['commit', '--quiet', '-m', 'canonical Only Chat fixture'], { cwd: onlyChatRepository, env: gitEnv });
    engine = new AgentEngine({
      isolated: false,
      dataDir: path.join(dataDir, 'app-data'),
      workspaceDir: conversationWorkspace,
      dispatcherAutoStart: false,
      taskRegistryStore: new TaskRegistryStore({ dataDir: path.join(dataDir, 'registry') }),
      scheduleManagerLeaseRenewal: (callback, intervalMs) => {
        const timer = { callback, intervalMs, cancelled: false, unref() {} };
        timers.push(timer);
        return timer;
      },
      cancelManagerLeaseRenewal: timer => { timer.cancelled = true; },
      providerAdapter: async () => ({ content: JSON.stringify(plan), toolCalls: [] })
    });
    engine.priorityChain.setTiers([{ id: 'synthetic-manager', tier: 1, provider: 'test', model: 'synthetic', enabled: true }]);
    engine.priorityChain.isTierReady = () => true;
    engine.initSession({ title: 'Only Chat canonical self-improvement' });
    let delegation = null;
    const response = await engine.executeTurn('Fix Only Chat BBS self-improvement routing.', {
      managerMode: true,
      managerExecutionAllowed: true,
      managerSelfImprovementAllowed: true,
      managerSelfImprovementWorkspaceDir: onlyChatRepository,
      managerSystemMessage: { role: 'system', content: 'Only Chat self-improvement is verified.' },
      onManagerDelegation: event => { delegation = event; }
    });
    assert.ok(delegation?.registryTaskKey, `the manager should persist the plan: ${response.content}`);
    const record = engine.tools.taskRegistryStore.getTask(delegation.registryTaskKey);
    assert.equal(record.repositoryPath, fs.realpathSync(onlyChatRepository));
    assert.deepEqual(record.paths, ['src/bbs.js']);
    assert.equal(fs.existsSync(path.join(conversationWorkspace, 'src', 'bbs.js')), false);
    assert.equal(record.execution.tasks[0].files[0], 'src/bbs.js', 'the persisted delegated task retains its exact repository-relative file scope');
  } finally {
    if (engine) {
      for (const timer of timers) engine.cancelManagerLeaseRenewal(timer);
      engine.dispatcher.stop();
      engine.skills.stopWatching();
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
