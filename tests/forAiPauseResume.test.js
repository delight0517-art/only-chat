const test = require('node:test');
const assert = require('node:assert/strict');
const { ParallelDispatcher } = require('../src/core/ParallelDispatcher.js');

test('For AI work pauses at its dispatcher checkpoint and requeues the same task on resume', () => {
  const dispatcher = new ParallelDispatcher({ autoStart: false, canStartTask: () => false });
  const task = { id: 'forai-task', status: 'running', prompt: 'original request' };
  dispatcher.activeWorkers.set(task.id, { id: task.id, task });

  assert.deepEqual(dispatcher.controlTask(task.id, 'pause'), { ok: true, status: 'pausing' });
  assert.equal(task.pauseRequested, true);
  assert.deepEqual(dispatcher.controlTask(task.id, 'resume'), { ok: true, status: 'running' });
  assert.equal(task.pauseRequested, false);

  dispatcher.activeWorkers.delete(task.id);
  task.status = 'queued';
  dispatcher.queue.push(task);
  assert.deepEqual(dispatcher.controlTask(task.id, 'pause'), { ok: true, status: 'paused' });
  assert.equal(task.status, 'paused');
  assert.deepEqual(dispatcher.controlTask(task.id, 'resume'), { ok: true, status: 'queued' });
  assert.equal(task.resumeFromPause, true);
  assert.equal(task.status, 'queued');
  dispatcher.stop();
});
