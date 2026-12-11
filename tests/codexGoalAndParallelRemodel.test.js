'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { CompletedWorkJournal } = require('../src/connectors/CompletedWorkJournal.js');
const { CodexGoalEngine } = require('../src/connectors/CodexGoalEngine.js');
const { ParallelProjectWorkerPool, ProjectWorkerLane } = require('../src/connectors/ParallelProjectWorkerPool.js');
const { ForAiFeedbackInbox } = require('../src/connectors/ForAiFeedbackInbox.js');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-goal-parallel-test-'));
process.on('exit', () => fs.rmSync(temp, { recursive: true, force: true }));

function createMockEnvironment() {
  const root = path.join(temp, crypto.randomBytes(6).toString('hex'));
  const data = path.join(root, 'data');
  const connector = path.join(root, 'connector');
  const projects = {
    for_ai: path.join(root, 'for_ai'),
    detox: path.join(root, 'detox'),
    errand_radar: path.join(root, 'errand_radar'),
    pomodoro: path.join(root, 'pomodoro')
  };

  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  fs.mkdirSync(connector, { recursive: true, mode: 0o700 });
  for (const p of Object.values(projects)) {
    fs.mkdirSync(p, { recursive: true, mode: 0o700 });
  }

  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(
    path.join(connector, 'connection.json'),
    JSON.stringify({
      paired: true,
      enabled: true,
      token,
      scopes: ['for_ai', 'detox', 'errand_radar', 'pomodoro'],
      cloudIdentity: { username: 'rogan', cloudUserId: 'rogan-verified' }
    }),
    { mode: 0o600 }
  );
  fs.writeFileSync(
    path.join(connector, 'plugin.json'),
    JSON.stringify({ token }),
    { mode: 0o600 }
  );

  const sentAlerts = [];
  const mockNotifier = {
    loadCredentials: () => ({ botToken: 'test-bot', chatId: 'test-chat' }),
    sendClarificationAlert: async (data) => {
      sentAlerts.push({ type: 'clarification', ...data });
      return { sentTelegram: true, sentMac: true };
    },
    sendAutoStartNotice: async (data) => {
      sentAlerts.push({ type: 'auto-start', ...data });
      return { sentTelegram: true, sentMac: true };
    }
  };

  const dispatcher = new EventEmitter();
  dispatcher.lastEnqueued = [];
  dispatcher.enqueueTasks = tasks => {
    dispatcher.lastEnqueued.push(...tasks);
    return tasks;
  };

  return { root, data, connector, projects, token, sentAlerts, mockNotifier, dispatcher };
}

// =========================================================================
// 1. CompletedWorkJournal: 중복 작업 원천 차단 검증
// =========================================================================
test('CompletedWorkJournal records completed work and prevents duplicate task execution', () => {
  const { data } = createMockEnvironment();
  const journal = new CompletedWorkJournal({ dataDir: data });

  const task1 = '포모도로 웨이크락 12:00 PM 컷오프 로직 방어';
  assert.equal(journal.isCompleted('pomodoro', task1), false);

  // 작업 완료 기록
  journal.recordCompletion('pomodoro', task1, {
    taskId: 'task_001',
    result: 'success',
    changedFiles: ['lib/main.dart']
  });

  // 즉시 완료 조회 가능
  assert.equal(journal.isCompleted('pomodoro', task1), true);

  // 영구 파일 보존 확인 (새 인스턴스에서 재조회)
  const freshJournal = new CompletedWorkJournal({ dataDir: data });
  assert.equal(freshJournal.isCompleted('pomodoro', task1), true);

  // 체크박스 필터링 검증
  const taskList = [
    '- [ ] 포모도로 웨이크락 12:00 PM 컷오프 로직 방어', // 이미 저널에 등록됨 -> 스킵
    '- [x] 기존 완료 항목',                              // 체크박스 마킹됨 -> 스킵
    '- [ ] 새로운 미완료 작업: 알림 사운드 추가'        // 신규 작업 -> 통과
  ];

  const { pending, skipped } = freshJournal.filterPendingTasks('pomodoro', taskList);
  assert.equal(pending.length, 1);
  assert.equal(pending[0], '- [ ] 새로운 미완료 작업: 알림 사운드 추가');
  assert.equal(skipped.length, 2);
  assert.equal(skipped[0].reason, 'already_in_journal');
});

// =========================================================================
// 2. CodexGoalEngine: 목표 설정 시 한 단계씩 지속 실행(Ralph loop) 검증
// =========================================================================
test('CodexGoalEngine decomposes goal and executes step-by-step autonomously until completion', async () => {
  const { data, dispatcher, mockNotifier } = createMockEnvironment();
  const journal = new CompletedWorkJournal({ dataDir: data });
  const goalEngine = new CodexGoalEngine({
    dataDir: data,
    dispatcher,
    journal,
    gptNotifier: mockNotifier
  });

  const rawGoal = [
    '# 챙겨줘 앱 릴리즈 목표',
    '- [ ] 1단계: 물품 등록 폼 유효성 검사 추가',
    '- [ ] 2단계: 블루투스 비콘 비동기 스캔 연동',
    '- [ ] 3단계: 로컬 푸시 알림 등록'
  ].join('\n');

  // 목표 등록 -> 첫 번째 스텝 자동 시작
  const goal = goalEngine.createGoal({
    goalId: 'goal_errand_01',
    project: 'errand_radar',
    title: '챙겨줘 앱 릴리즈',
    rawGoalText: rawGoal
  });

  assert.equal(goal.totalSteps, 3);
  assert.equal(goal.status, 'active');
  assert.equal(dispatcher.lastEnqueued.length, 1);
  assert.match(dispatcher.lastEnqueued[0].title, /Goal Step 1\/3/);

  // 1단계 작업 완료 이벤트 에뮬레이션
  dispatcher.emit('worker_completed', {
    task: { id: dispatcher.lastEnqueued[0].id, goalId: 'goal_errand_01', stepIndex: 1 }
  });

  // 다음 틱에서 2단계 자동 실행 확인
  await new Promise(r => setImmediate(r));
  assert.equal(dispatcher.lastEnqueued.length, 2);
  assert.match(dispatcher.lastEnqueued[1].title, /Goal Step 2\/3/);

  // 2단계 작업 완료 이벤트
  dispatcher.emit('worker_completed', {
    task: { id: dispatcher.lastEnqueued[1].id, goalId: 'goal_errand_01', stepIndex: 2 }
  });

  // 다음 틱에서 3단계 자동 실행 확인
  await new Promise(r => setImmediate(r));
  assert.equal(dispatcher.lastEnqueued.length, 3);
  assert.match(dispatcher.lastEnqueued[2].title, /Goal Step 3\/3/);

  // 3단계 작업 완료 이벤트 -> 모든 단계 완수!
  dispatcher.emit('worker_completed', {
    task: { id: dispatcher.lastEnqueued[2].id, goalId: 'goal_errand_01', stepIndex: 3 }
  });

  await new Promise(r => setImmediate(r));
  const progress = goalEngine.getGoalProgress('goal_errand_01');
  assert.equal(progress.status, 'completed');
  assert.equal(progress.completedSteps, 3);
  assert.equal(progress.progressPercent, 100);

  // 모든 단계 완료 후 저널에 3개 스텝이 모두 영구 기록되었는지 검증
  assert.equal(journal.isCompleted('errand_radar', '1단계: 물품 등록 폼 유효성 검사 추가'), true);
  assert.equal(journal.isCompleted('errand_radar', '2단계: 블루투스 비콘 비동기 스캔 연동'), true);
  assert.equal(journal.isCompleted('errand_radar', '3단계: 로컬 푸시 알림 등록'), true);
});

// =========================================================================
// 3. ParallelProjectWorkerPool: 프로젝트별 병렬 신체 개조 시스템 검증
// =========================================================================
test('ParallelProjectWorkerPool processes different project tasks concurrently without blocking each other', async () => {
  const { data, projects } = createMockEnvironment();
  const journal = new CompletedWorkJournal({ dataDir: data });
  const pool = new ParallelProjectWorkerPool({
    projects,
    dataDir: data,
    journal
  });

  const executionLog = [];

  // 각 프로젝트별 장기 실행 태스크 생성
  const makeTask = (project, id, durationMs) => ({
    id,
    forAiProject: project,
    title: `${project} 태스크 ${id}`,
    executor: async () => {
      executionLog.push({ event: 'start', project, id, time: Date.now() });
      await new Promise(r => setTimeout(r, durationMs));
      executionLog.push({ event: 'end', project, id, time: Date.now() });
      return { success: true };
    }
  });

  // 3개 서로 다른 프로젝트(For AI, Detox, Pomodoro)에 동시 디스패치
  pool.dispatchTask(makeTask('for_ai', 't_forai_1', 40));
  pool.dispatchTask(makeTask('detox', 't_detox_1', 40));
  pool.dispatchTask(makeTask('pomodoro', 't_pomodoro_1', 40));

  // 3개 프로젝트 레인이 모두 활성화(activeCount === 1) 되었는지 확인 (완전 병렬)
  const status = pool.getPoolStatus();
  assert.equal(status.for_ai.activeCount, 1);
  assert.equal(status.detox.activeCount, 1);
  assert.equal(status.pomodoro.activeCount, 1);

  // 모든 작업 완료 대기
  await new Promise(r => setTimeout(r, 80));

  // 3개 프로젝트가 서로 블로킹되지 않고 동시 시작되었음을 검증
  const startEvents = executionLog.filter(e => e.event === 'start');
  assert.equal(startEvents.length, 3);
  const projectsStarted = new Set(startEvents.map(e => e.project));
  assert.equal(projectsStarted.size, 3); // for_ai, detox, pomodoro 모두 동시 시작

  // 풀 상태가 다시 idle로 복귀했는지 확인
  const finalStatus = pool.getPoolStatus();
  assert.equal(finalStatus.for_ai.isIdle, true);
  assert.equal(finalStatus.detox.isIdle, true);
  assert.equal(finalStatus.pomodoro.isIdle, true);
});

// =========================================================================
// 4. ForAiFeedbackInbox 통합: 중복 자동 스킵 & Goal 다단계 연동 검증
// =========================================================================
test('ForAiFeedbackInbox intercepts already completed work and routes multi-step goals to GoalEngine', () => {
  const { data, connector, projects, token, dispatcher } = createMockEnvironment();
  const journal = new CompletedWorkJournal({ dataDir: data });

  // 1. 이미 완료된 작업 기록
  journal.recordCompletion('for_ai', '다크 모드 색상 팔레트 일치시키기');

  const inbox = new ForAiFeedbackInbox({
    dataDir: data,
    dispatcher,
    connectionDir: connector,
    projects,
    journal
  });

  const request = { headers: { authorization: `Bearer ${token}` } };

  // 2. 이미 완료된 작업을 다시 요청 -> 중복 감지 및 자동 완료 응답
  const dupFeedbackId = '77777777-7777-7777-7777-777777777777';
  const dupResult = inbox.submit(request, {
    feedbackId: dupFeedbackId,
    project: 'for_ai',
    message: '다크 모드 색상 팔레트 일치시키기'
  });

  assert.equal(dupResult.duplicate, true);
  assert.equal(dupResult.alreadyCompleted, true);
  assert.equal(dupResult.status, 'completed');
  assert.equal(dispatcher.lastEnqueued.length, 0); // 중복이므로 디스패처에 새 태스크를 큐잉하지 않음!

  // 3. 다단계 Goal 작업 요청 -> GoalEngine으로 라우팅되어 단계별 큐잉 시작
  const goalFeedbackId = '88888888-8888-8888-8888-888888888888';
  const goalResult = inbox.submit(request, {
    feedbackId: goalFeedbackId,
    project: 'for_ai',
    message: [
      '# For AI 신규 기능 배포',
      '- [ ] 1. 에디터 폰트 설정 패널 추가',
      '- [ ] 2. 단축키 바인딩 등록',
      '- [ ] 3. 영구 저장 테스트'
    ].join('\n')
  });

  assert.equal(goalResult.goalMode, true);
  assert.equal(goalResult.status, 'running');
  assert.equal(goalResult.totalSteps, 3);
  assert.equal(dispatcher.lastEnqueued.length, 1);
  assert.match(dispatcher.lastEnqueued[0].title, /Goal Step 1\/3/);
});
