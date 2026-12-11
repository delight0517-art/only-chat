'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { ParallelDispatcher } = require('../src/core/ParallelDispatcher.js');
const { taskPriorityFromMessage } = require('../src/connectors/ForAiFeedbackInbox.js');
const { CodexGoalEngine } = require('../src/connectors/CodexGoalEngine.js');

async function main() {
  assert.equal(taskPriorityFromMessage('[긴급][1순위] Focus Fence repair'), 100);
  assert.equal(taskPriorityFromMessage('OnlyChat 수정 후 진행 [긴급][1순위] For AI queue'), 100);
  assert.equal(taskPriorityFromMessage('[P0] restore sync'), 100);
  assert.equal(taskPriorityFromMessage('recovered [URGENT] task', 0), 100);
  assert.equal(taskPriorityFromMessage('normal follow-up', 40), 40);
  assert.equal(taskPriorityFromMessage('Please investigate an urgent warning in this log'), 0);

  const dispatcher = new ParallelDispatcher({ autoStart: false, canStartTask: () => false });
  const makeTask = (id, message) => ({
    id,
    title: id,
    prompt: message,
    priority: taskPriorityFromMessage(message),
    forAiProject: 'focus_fence',
    allowedTools: ['read_file']
  });
  dispatcher.enqueueTasks([
    makeTask('normal-first', 'Routine review'),
    makeTask('urgent-second', '[긴급][1순위] Fix emergency failure'),
    makeTask('normal-third', 'Follow-up review')
  ]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(dispatcher.queue.map(task => task.id), ['urgent-second', 'normal-first', 'normal-third']);
  assert.equal(dispatcher.activeWorkers.size, 0);
  dispatcher.stopping = true;

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-urgent-goal-'));
  try {
    const goalDispatcher = new EventEmitter();
    goalDispatcher.enqueueTasks = tasks => { goalDispatcher.last = tasks; return tasks; };
    const goalEngine = new CodexGoalEngine({ dataDir, dispatcher: goalDispatcher });
    goalEngine.createGoal({
      goalId: 'urgent-goal',
      project: 'for_ai',
      rawGoalText: '[P0] Urgent work\n- [ ] Inspect the cause\n- [ ] Apply the fix'
    });
    assert.equal(goalDispatcher.last[0].priority, 100, 'multi-step Goal dispatch keeps its emergency priority');
    assert.match(goalDispatcher.last[0].prompt, /빌드·설치\/적용·실행 확인까지 일괄 진행/);
    assert.match(goalDispatcher.last[0].prompt, /실제 앱 반영을 확인하기 전에는 완료라고 표현하지 마세요/);
    assert.match(goalDispatcher.last[0].prompt, /사용자 세션 데이터 보호와 검증된 격리 실행 경로를 우선 적용/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

main().then(() => console.log('For AI emergency priority: PASS'))
  .catch(error => { console.error(error); process.exitCode = 1; });
