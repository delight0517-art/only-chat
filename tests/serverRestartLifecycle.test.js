'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { DesktopServer } = require('../src/ui/desktop/server.js');

async function freePort() {
  const socket = net.createServer();
  await new Promise((resolve, reject) => socket.listen(0, '127.0.0.1', resolve).once('error', reject));
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

async function makeServer(requestServerRestart) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-restart-lifecycle-'));
  let server;
  try {
    server = new DesktopServer({
      port: await freePort(),
      isolated: true,
      dataDir,
      workspaceDir: path.join(dataDir, 'workspace'),
      requestServerRestart
    });
    const started = await server.start();
    return { server, dataDir, url: started.url };
  } catch (error) {
    server?.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    throw error;
  }
}

async function postRestart(url) {
  const response = await fetch(`${url}/api/server/restart`, {
    method: 'POST',
    headers: { 'x-onlychat-control': '1' }
  });
  return { status: response.status, body: await response.json() };
}

async function postEnqueue(url) {
  return fetch(`${url}/api/dispatcher/enqueue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-onlychat-control': '1' },
    body: JSON.stringify({ title: 'new task during restart', allowedTools: ['read_file'] })
  });
}

async function acceptedDispatcherWorkDrainsBeforeRestart() {
  let restartCalls = 0;
  const draining = await makeServer(() => { restartCalls += 1; });
  const dispatcher = draining.server.engine.dispatcher;
  let finishWork;
  let workerStarted;
  try {
    dispatcher.getMemoryMetrics = () => ({ allowedWorkers: 1 });
    dispatcher.executeTask = async () => {
      workerStarted?.();
      await new Promise(resolve => { finishWork = resolve; });
      return {
        status: 'completed',
        result: 'completed before restart',
        executionEvidence: {
          attemptedCount: 1,
          successfulCount: 1,
          failedCount: 0,
          allowedToolViolationCount: 0,
          disallowedToolNames: [],
          toolNames: ['read_file'],
          provider: 'test-provider',
          model: 'test-model',
          tierId: 'test-tier'
        }
      };
    };
    draining.server.activeTurns = 1;
    draining.server.interactiveTurns = 1;

    const acceptedTask = await postEnqueue(draining.url);
    assert.equal(acceptedTask.status, 200, 'the task is accepted before restart is requested');
    assert.equal((await acceptedTask.json()).snapshot.queue.length, 1);

    const acceptedRestart = await postRestart(draining.url);
    assert.equal(acceptedRestart.status, 202);
    assert.equal(restartCalls, 0, 'the accepted queued task keeps the server alive');

    draining.server.interactiveTurns = 0;
    draining.server._decrementActiveTurns();
    const started = new Promise(resolve => { workerStarted = resolve; });
    await dispatcher.tick();
    await started;
    assert.equal(dispatcher.activeWorkers.size, 1, 'the accepted task actually starts while restart is pending');
    assert.equal(restartCalls, 0, 'the server remains alive while the task is executing');

    const queueDrained = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        dispatcher.removeListener('queue_updated', onQueueUpdate);
        reject(new Error('accepted dispatcher task did not drain'));
      }, 2000);
      const onQueueUpdate = ({ queueLength }) => {
        if (queueLength !== 0 || dispatcher.activeWorkers.size !== 0) return;
        clearTimeout(timer);
        dispatcher.removeListener('queue_updated', onQueueUpdate);
        resolve();
      };
      dispatcher.on('queue_updated', onQueueUpdate);
    });
    finishWork();
    await queueDrained;
    assert.equal(restartCalls, 1, 'the idle restart is scheduled after the accepted task completes');
  } finally {
    draining.server.stop();
    fs.rmSync(draining.dataDir, { recursive: true, force: true });
  }
}

async function defaultRestartCallbackRechecksActivity() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-restart-idle-check-'));
  const previousExitCode = process.exitCode;
  const server = new DesktopServer({
    port: 0,
    isolated: true,
    dataDir,
    workspaceDir: path.join(dataDir, 'workspace')
  });
  let stopCalls = 0;
  let closeCalls = 0;
  server.stop = () => { stopCalls += 1; };
  server.server = { closeAllConnections: () => { closeCalls += 1; } };
  const wait = () => new Promise(resolve => setTimeout(resolve, 150));
  try {
    server.restartRequested = true;
    assert.equal(server._scheduleServerRestartAtIdle(), true);
    server.activeTurns = 1;
    server.interactiveTurns = 1;
    await wait();
    assert.equal(stopCalls, 0, 'the delayed callback rechecks activity before stopping the server');
    assert.equal(closeCalls, 0, 'active work keeps client connections open');
    assert.equal(process.exitCode, previousExitCode, 'a deferred restart does not mark the process for exit');

    server.interactiveTurns = 0;
    server._decrementActiveTurns();
    server.engine.dispatcher.queue.push({ id: 'queued-before-restart', status: 'queued' });
    server.engine.dispatcher.emit('queue_updated', { queueLength: 1 });
    assert.equal(server.engine.dispatcher.canStartTask(), true, 'accepted dispatcher work can run while restart waits');
    assert.equal(stopCalls, 0, 'the restart stays deferred while accepted work remains queued');
    await wait();
    assert.equal(stopCalls, 0, 'the delayed restart callback rechecks the accepted queue before stopping');
    assert.equal(server.restartScheduled, false, 'a deferred callback releases the restart scheduling guard');
    server.engine.dispatcher.queue.length = 0;
    server.engine.dispatcher.emit('queue_updated', { queueLength: 0 });
    await wait();
    assert.equal(stopCalls, 1, 'the restart runs after active and queued work complete');
    assert.equal(closeCalls, 1);
    assert.equal(process.exitCode, 75);
  } finally {
    server.restartRequested = false;
    process.exitCode = previousExitCode;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

async function main() {
  let restartCalls = 0;
  const idle = await makeServer(() => { restartCalls += 1; });
  try {
    const accepted = await postRestart(idle.url);
    assert.equal(accepted.status, 202);
    assert.equal(accepted.body.status, 'restart_pending');
    assert.equal(restartCalls, 1, 'an idle server schedules one restart');
    const duplicate = await postRestart(idle.url);
    assert.equal(duplicate.body.status, 'already_requested');
    assert.equal(restartCalls, 1, 'duplicate requests do not schedule another restart');
  } finally {
    idle.server.stop();
    fs.rmSync(idle.dataDir, { recursive: true, force: true });
  }

  restartCalls = 0;
  const busy = await makeServer(() => { restartCalls += 1; });
  try {
    busy.server.activeTurns = 1;
    busy.server.interactiveTurns = 1;
    const accepted = await postRestart(busy.url);
    assert.equal(accepted.status, 202);
    assert.equal(accepted.body.status, 'restart_pending');
    assert.equal(restartCalls, 0, 'an active turn defers the restart callback');
    assert.equal(busy.server.engine.dispatcher.canStartTask(), false, 'queued tasks wait for the active turn to finish');

    const duplicate = await postRestart(busy.url);
    assert.equal(duplicate.body.status, 'already_requested');
    assert.equal(restartCalls, 0, 'a duplicate busy request remains deferred');

    const rejectedNewTask = await postEnqueue(busy.url);
    assert.equal(rejectedNewTask.status, 503, 'new direct dispatcher work is rejected during restart');
    assert.equal((await rejectedNewTask.json()).error, 'server_restart_pending');

    busy.server.interactiveTurns = 0;
    busy.server.engine.dispatcher.queue.push({ id: 'accepted-before-restart', status: 'queued' });
    busy.server._decrementActiveTurns();
    assert.equal(restartCalls, 0, 'accepted dispatcher work prevents the restart');
    assert.equal(busy.server.engine.dispatcher.canStartTask(), true, 'accepted queue work can start after the active turn');
    busy.server.engine.dispatcher.queue.length = 0;
    busy.server.engine.dispatcher.emit('queue_updated', { queueLength: 0 });
    assert.equal(restartCalls, 1, 'the restart is scheduled once the accepted queue is empty');
  } finally {
    busy.server.stop();
    fs.rmSync(busy.dataDir, { recursive: true, force: true });
  }

  await defaultRestartCallbackRechecksActivity();
  await acceptedDispatcherWorkDrainsBeforeRestart();

  console.log('serverRestartLifecycle: idle scheduling, queue drain, active-turn deferral, dispatcher gate, and duplicate request handling passed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
