'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { ForAiFeedbackInbox } = require('../src/connectors/ForAiFeedbackInbox.js');
const { TaskClarityEngine } = require('../src/connectors/TaskClarityEngine.js');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'for-ai-clarity-test-'));
process.on('exit', () => fs.rmSync(temp, { recursive: true, force: true }));

function setupInbox() {
  const root = path.join(temp, crypto.randomBytes(6).toString('hex'));
  const connector = path.join(root, 'connector');
  const data = path.join(root, 'data');
  const project = path.join(root, 'project');
  fs.mkdirSync(connector, { recursive: true, mode: 0o700 });
  fs.mkdirSync(project, { recursive: true, mode: 0o700 });
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(
    path.join(connector, 'connection.json'),
    JSON.stringify({
      paired: true,
      enabled: true,
      token,
      scopes: ['for_ai'],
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
    loadCredentials: () => ({ botToken: 'mock-bot', chatId: 'mock-chat' }),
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
  dispatcher.enqueueTasks = tasks => {
    dispatcher.last = tasks;
    return tasks;
  };

  const inbox = new ForAiFeedbackInbox({
    dataDir: data,
    dispatcher,
    connectionDir: connector,
    projects: { for_ai: project },
    gptNotifier: mockNotifier
  });

  return { inbox, dispatcher, token, sentAlerts, project };
}

function req(token) {
  return { headers: { authorization: `Bearer ${token}` } };
}

test('TaskClarityEngine distinguishes clear tasks from tasks needing clarification', () => {
  const clearTask = TaskClarityEngine.evaluate('디톡스 앱에서 유튜브 차단 버튼을 추가하고 색상을 민트색으로 변경해줘');
  assert.equal(clearTask.isClear, true);
  assert.equal(clearTask.needsClarification, false);
  assert.equal(clearTask.questions.length, 0);

  const ambiguousTask = TaskClarityEngine.evaluate('디톡스 앱 타이머 방식을 어떻게 바꿀까? 물어봐줘');
  assert.equal(ambiguousTask.isClear, false);
  assert.equal(ambiguousTask.needsClarification, true);
  assert.ok(ambiguousTask.questions.length > 0);

  const questionMarkTask = TaskClarityEngine.evaluate('질문: 기존 포모도로 데이터와 통합할까요 아니면 별도로 관리할까요?');
  assert.equal(questionMarkTask.isClear, false);
  assert.equal(questionMarkTask.needsClarification, true);
  assert.ok(questionMarkTask.questions.some(q => q.includes('통합')));
});

test('Clear task automatically starts execution and sends auto-start notice', async () => {
  const { inbox, dispatcher, token, sentAlerts } = setupInbox();
  const id = '11111111-2222-3333-4444-555555555555';
  const result = inbox.submit(req(token), {
    feedbackId: id,
    project: 'for_ai',
    message: '새로운 메모 작성 시 자동 스크롤 기능 구현해줘'
  });

  assert.equal(result.status, 'queued');
  assert.equal(dispatcher.last.length, 1);
  assert.equal(dispatcher.last[0].id.startsWith('forai_'), true);
  assert.equal(inbox.status(req(token), id).outcomeCode, 'awaiting_execution');

  // Auto-start notice sent via GPT notifier
  assert.equal(sentAlerts.some(a => a.type === 'auto-start'), true);
});

test('Task requiring clarification stops at needs_clarification, alerts user, and resumes on answer', async () => {
  const { inbox, dispatcher, token, sentAlerts } = setupInbox();
  const id = '22222222-3333-4444-5555-666666666666';
  const originalRequest = '[긴급] 포모도로 휴식 시간 알림음을 어떻게 설정할까? 질문해줘';
  const result = inbox.submit(req(token), {
    feedbackId: id,
    project: 'for_ai',
    message: originalRequest
  });

  assert.equal(result.status, 'needs_clarification');
  assert.equal(result.needsClarification, true);
  assert.ok(result.questions.length > 0);
  assert.equal(dispatcher.last, undefined); // NOT enqueued yet

  const status = inbox.status(req(token), id);
  assert.equal(status.status, 'needs_clarification');
  assert.equal(status.outcomeCode, 'waiting_for_user_reply_via_gpt_notifier');
  assert.ok(status.questions.length > 0);

  // Clarification alert sent via GPT notifier (Telegram + Mac)
  assert.equal(sentAlerts.some(a => a.type === 'clarification'), true);

  // User replies to clarification
  const resumeResult = inbox.answerClarification(
    req(token),
    id,
    '부드러운 종소리로 설정하고 진동도 함께 울리게 해줘.'
  );

  assert.equal(resumeResult.status, 'queued');
  assert.equal(resumeResult.resumed, true);
  assert.equal(dispatcher.last.length, 1);
  assert.ok(dispatcher.last[0].prompt.includes(originalRequest));
  assert.ok(dispatcher.last[0].prompt.includes('부드러운 종소리'));
  assert.ok(inbox._readInboxPayload(result.receiptId).includes(originalRequest));
  assert.ok(inbox._readInboxPayload(result.receiptId).includes('부드러운 종소리'));
  assert.equal(dispatcher.last[0].priority, 100);

  const updatedStatus = inbox.status(req(token), id);
  assert.equal(updatedStatus.status, 'queued');
  assert.equal(updatedStatus.outcomeCode, 'awaiting_execution');
});

test('missing original request keeps clarification pending instead of dispatching an incomplete task', () => {
  const { inbox, dispatcher, token } = setupInbox();
  const id = '33333333-4444-5555-6666-777777777777';
  const submitted = inbox.submit(req(token), {
    feedbackId: id,
    project: 'for_ai',
    message: '[긴급] 포모도로 휴식 시간 알림음을 어떻게 설정할까? 질문해줘'
  });
  assert.equal(submitted.status, 'needs_clarification');
  fs.unlinkSync(path.join(inbox.inboxPayloadDir, `${submitted.receiptId}.json`));

  assert.throws(
    () => inbox.answerClarification(req(token), id, 'Pause the session.'),
    error => error.statusCode === 422 && error.message === 'original_request_unavailable'
  );
  assert.equal(inbox.status(req(token), id).status, 'needs_clarification');
  assert.equal(dispatcher.last, undefined);
});
