'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const {
  collectRestartableTasks,
  savePausedTasksSnapshot,
  consumePausedTasksSnapshot
} = require('../src/core/RestartTaskPreservation.js');
const { ParallelDispatcher } = require('../src/core/ParallelDispatcher.js');
const { DesktopServer } = require('../src/ui/desktop/server.js');

test('RestartTaskPreservation saves securely and consumes once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-restart-tasks-'));
  try {
    const filePath = path.join(dir, 'restart-paused-tasks.json');
    const tasks = collectRestartableTasks({
      queue: [
        {
          id: 'task-1',
          title: 'Paused Task',
          prompt: 'Continue work',
          allowedTools: ['read_file', 'edit_file'],
          forAiProject: 'only_chat',
          forAiReceiptKey: 'receipt-1',
          goalId: 'goal-1',
          stepIndex: 3,
          sessionId: 'ses_1234567890abcdef',
          status: 'paused',
          priority: 80
        },
        {
          id: 'task-done',
          title: 'Done Task',
          prompt: 'Done',
          allowedTools: ['read_file'],
          status: 'completed'
        }
      ],
      activeWorkers: new Map()
    });
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].resumeSessionId, 'ses_1234567890abcdef');
    assert.equal(tasks[0].resumeFromPause, true);
    assert.equal(tasks[0].goalId, 'goal-1');
    assert.equal(tasks[0].stepIndex, 3);

    const saved = savePausedTasksSnapshot(filePath, tasks);
    assert.equal(saved.savedCount, 1);
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);

    const consumed = consumePausedTasksSnapshot(filePath);
    assert.equal(consumed.length, 1);
    assert.equal(consumed[0].id, 'task-1');
    assert.equal(consumed[0].goalId, 'goal-1');
    assert.equal(consumed[0].stepIndex, 3);
    assert.equal(fs.existsSync(filePath), false);
    assert.deepEqual(consumePausedTasksSnapshot(filePath), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('RestartTaskPreservation preserves snapshots it cannot fully restore', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-invalid-restart-tasks-'));
  try {
    const filePath = path.join(dir, 'restart-paused-tasks.json');
    const invalidSnapshots = [
      '{invalid json',
      JSON.stringify({ version: 2, tasks: [] }),
      JSON.stringify({
        version: 1,
        tasks: [
          { id: 'valid', allowedTools: ['read_file'] },
          { id: 'invalid', allowedTools: [] }
        ]
      })
    ];

    for (const snapshot of invalidSnapshots) {
      fs.writeFileSync(filePath, snapshot, { mode: 0o600 });
      assert.deepEqual(consumePausedTasksSnapshot(filePath), []);
      assert.equal(fs.readFileSync(filePath, 'utf8'), snapshot);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ParallelDispatcher preserves paused state when aborted for pause', async () => {
  let startedSignal;
  const started = new Promise(resolve => { startedSignal = resolve; });
  const dispatcher = new ParallelDispatcher({
    autoStart: false,
    getTotalMemory: () => 32 * 1024 ** 3,
    getFreeMemory: () => 16 * 1024 ** 3,
    readAvailablePercent: () => 60,
    executeTask: async (task, { signal }) => {
      task.sessionId = 'ses_abcdef1234567890';
      startedSignal();
      await new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          const err = new Error('paused abort');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
      });
    }
  });

  try {
    const pausedEvents = [];
    dispatcher.on('worker_paused', event => pausedEvents.push(event));
    dispatcher.enqueueTasks([{
      id: 'pause-abort-task',
      title: 'Slow Worker',
      prompt: 'Read file',
      allowedTools: ['read_file']
    }]);
    await started;

    const pauseResult = dispatcher.controlTask('pause-abort-task', 'pause');
    assert.equal(pauseResult.status, 'pausing');
    dispatcher.workerControllers.get('pause-abort-task').abort(Object.assign(new Error('pause'), { name: 'AbortError' }));

    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(dispatcher.activeWorkers.size, 0);
    assert.equal(pausedEvents.length, 1);
    assert.equal(pausedEvents[0].task.status, 'paused');
    assert.equal(pausedEvents[0].task.resumeSessionId, 'ses_abcdef1234567890');
    assert.equal(dispatcher.terminalTasks.length, 0);
  } finally {
    dispatcher.stop();
  }
});

test('DesktopServer.pauseAndRestart pauses active work, saves snapshot, rebuilds or restarts, and restores on startup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-pause-restart-'));
  try {
    const pausedTasksFile = path.join(dir, 'restart-paused-tasks.json');
    let releaseWorker;
    const workerRunning = new Promise(resolve => { releaseWorker = resolve; });
    const dispatcher = new ParallelDispatcher({
      autoStart: false,
      getTotalMemory: () => 32 * 1024 ** 3,
      getFreeMemory: () => 16 * 1024 ** 3,
      readAvailablePercent: () => 60,
      executeTask: async (task, { signal }) => {
        task.sessionId = 'ses_1111222233334444';
        releaseWorker();
        await new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            const err = new Error('abort for pause');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        });
      }
    });

    let restartCalls = 0;
    const spawnedScripts = [];
    const server = Object.create(DesktopServer.prototype);
    server.isolated = false;
    server.projectRoot = path.resolve(__dirname, '..');
    server.pausedTasksFile = pausedTasksFile;
    server.pauseForRestartInProgress = false;
    server.restartRequested = false;
    server.restartScheduled = false;
    server.activeTurns = 0;
    server.interactiveTurns = 0;
    server.engine = { dispatcher };
    server.forAiInbox = null;
    server.requestServerRestart = () => { restartCalls += 1; };
    server.spawnRebuildHelper = (scriptPath, env) => { spawnedScripts.push({ scriptPath, env }); };

    dispatcher.enqueueTasks([
      { id: 'active-1', title: 'Active 1', prompt: 'Do work 1', allowedTools: ['read_file'], forAiProject: 'only_chat' },
      { id: 'queued-2', title: 'Queued 2', prompt: 'Do work 2', allowedTools: ['read_file'], forAiProject: 'only_chat' }
    ]);
    await workerRunning;

    const result = await server.pauseAndRestart({ rebuildMacApp: true, waitMs: 250 });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'rebuilding');
    assert.equal(result.pausedCount, 2);
    assert.equal(dispatcher.activeWorkers.size, 0);
    assert.equal(dispatcher.queue.length, 0);
    assert.equal(spawnedScripts.length, 1);
    assert.match(spawnedScripts[0].scriptPath, /scripts\/rebuild-and-relaunch-macos\.sh$/);
    assert.equal(spawnedScripts[0].env.ONLY_CHAT_QUIT_APP, '1');
    assert.equal(fs.existsSync(pausedTasksFile), true);

    // Simulate restarted server restoring the paused tasks.
    const nextDispatcher = new ParallelDispatcher({
      autoStart: false,
      getTotalMemory: () => 32 * 1024 ** 3,
      getFreeMemory: () => 16 * 1024 ** 3,
      readAvailablePercent: () => 60,
      executeTask: async () => ({ status: 'completed', result: 'ok', executionEvidence: { attemptedCount: 1, successfulCount: 1, failedCount: 0, suppressedRepeatCount: 0, allowedToolViolationCount: 0, disallowedToolNames: [], toolNames: ['read_file'], provider: 'codex', model: 'gpt', tierId: 't1' } })
    });
    nextDispatcher.canStartTask = () => false; // hold in queue for inspection
    const nextServer = Object.create(DesktopServer.prototype);
    nextServer.isolated = false;
    nextServer.pausedTasksFile = pausedTasksFile;
    nextServer.engine = { dispatcher: nextDispatcher };
    nextServer.forAiInbox = null;

    const restored = nextServer.restorePausedTasksAfterRestart();
    assert.equal(restored.restoredCount, 2);
    assert.equal(nextDispatcher.queue.length, 2);
    assert.equal(nextDispatcher.queue[0].resumeSessionId, 'ses_1111222233334444');
    assert.equal(fs.existsSync(pausedTasksFile), false);

    // Also verify non-rebuild restart path calls requestServerRestart.
    server.pauseForRestartInProgress = false;
    server.restartRequested = false;
    server.restartScheduled = false;
    const restartOnly = await server.pauseAndRestart({ rebuildMacApp: false, waitMs: 250 });
    assert.equal(restartOnly.status, 'restarting');
    assert.equal(restartCalls, 1);

    dispatcher.stop();
    nextDispatcher.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('DesktopServer exposes pause-and-restart HTTP routes and UI buttons', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-pause-http-'));
  let httpServer;
  try {
    const dispatcher = new ParallelDispatcher({ autoStart: false });
    const server = Object.create(DesktopServer.prototype);
    server.isolated = false;
    server.projectRoot = path.resolve(__dirname, '..');
    server.pausedTasksFile = path.join(dir, 'restart-paused-tasks.json');
    server.pauseForRestartInProgress = false;
    server.restartRequested = false;
    server.restartScheduled = false;
    server.activeTurns = 0;
    server.interactiveTurns = 0;
    server.engine = { dispatcher };
    server.requestServerRestart = () => {};

    const sock = net.createServer();
    await new Promise((resolve, reject) => sock.listen(0, '127.0.0.1', resolve).once('error', reject));
    const { port } = sock.address();
    await new Promise(resolve => sock.close(resolve));
    server.port = port;

    httpServer = http.createServer((req, res) => server._handleRequest(req, res));
    await new Promise((resolve, reject) => httpServer.listen(port, '127.0.0.1', resolve).once('error', reject));

    const forbidden = await fetch(`http://127.0.0.1:${port}/api/server/pause-and-restart`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rebuildMacApp: false })
    });
    assert.equal(forbidden.status, 403);

    const statusRes = await fetch(`http://127.0.0.1:${port}/api/server/pause-and-restart/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.activeWorkers, 0);

    const accepted = await fetch(`http://127.0.0.1:${port}/api/server/pause-and-restart`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-onlychat-control': '1'
      },
      body: JSON.stringify({ rebuildMacApp: false })
    });
    assert.equal(accepted.status, 202);
    const acceptedJson = await accepted.json();
    assert.equal(acceptedJson.ok, true);
    assert.equal(acceptedJson.status, 'pause_and_restart_started');

    await new Promise(resolve => setTimeout(resolve, 40));
    dispatcher.stop();

    const html = fs.readFileSync(require.resolve('../src/ui/desktop/index.html'), 'utf8');
    const appJs = fs.readFileSync(require.resolve('../src/ui/desktop/app.js'), 'utf8');
    assert.match(html, /id="btnPauseRestartOnlyChatServer"/);
    assert.match(html, /id="btnPauseRebuildOnlyChatServer"/);
    assert.match(appJs, /\/api\/server\/pause-and-restart/);
  } finally {
    if (httpServer) {
      httpServer.closeAllConnections?.();
      await new Promise(resolve => httpServer.close(resolve));
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
