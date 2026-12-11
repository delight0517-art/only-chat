'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { AgentEngine } = require('../src/core/AgentEngine.js');

test('resumed manager plans retain automatic-recovery intent and renew the owner lease before enqueue', async () => {
  const events = [];
  const saved = { repositoryPath: '/workspace/repo' };
  const plan = { id: 'manager-plan-1', title: 'Read one file', prompt: 'Read README.md.', files: ['README.md'], allowedTools: ['read_file'] };
  const engine = Object.create(AgentEngine.prototype);
  engine.tools = { taskRegistryStore: {
    getTask: taskKey => taskKey === 'manager-plan' ? saved : null,
    resumeExecutorPlan: async input => {
      events.push(['registry-resume', input]);
      return { accepted: true, replayed: false, tasks: [plan] };
    }
  } };
  engine.dispatcher = {
    queue: [], activeWorkers: new Map(),
    enqueueTasks: (tasks, context) => { events.push(['enqueue', tasks, context]); return tasks; }
  };
  engine._startManagerLeaseRenewal = (taskKey, ownerChatId) => events.push(['renew', taskKey, ownerChatId]);

  const result = await engine.resumeManagerPlan({ taskKey: 'manager-plan', ownerChatId: 'creator',
    idempotencyKey: 'auto-resume-once', automaticRecovery: true });

  assert.deepEqual(result, { accepted: true, taskKey: 'manager-plan', status: 'claimed', queuedCount: 1 });
  assert.equal(events[0][0], 'registry-resume');
  assert.equal(events[0][1].automaticRecovery, true);
  assert.equal(events[1][0], 'enqueue');
  assert.equal(events[1][1][0].repositoryPath, saved.repositoryPath);
  assert.deepEqual(events[1][2], { registryTaskKey: 'manager-plan', managerOwnerChatId: 'creator' });
  assert.deepEqual(events[2], ['renew', 'manager-plan', 'creator']);
});
