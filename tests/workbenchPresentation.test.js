'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const { presentWorkspaceOwnership, presentWorkbenchTasks } = require('../src/ui/desktop/workspaceOwnershipPresentation.js');

const now = Date.parse('2026-11-03T04:00:00Z');
const task = (taskKey, extra = {}) => ({ taskKey, title: taskKey, repositoryPath: '/apps/OnlyChat',
  status: 'executing', ownerChatId: 'chat-a', leaseExpiresAt: '2026-11-03T04:05:00Z',
  checkpoint: { nextAction: '확인', evidenceRefs: [] }, ...extra });

test('mailbox publish continues after a page with no eligible messages', async () => {
  const app = fs.readFileSync(require.resolve('../src/ui/desktop/app.js'), 'utf8');
  const publish = app.slice(app.indexOf('async function publishTaskMailboxConversation('), app.indexOf('function syncTaskMailbox('));
  const pages = [
    { task: { created: true }, messages: [], nextAfterMessageId: 'last-local-message' },
    { task: { replayed: true }, messages: [{ messageId: 'later-peer-reply' }], nextAfterMessageId: 'later-peer-reply' },
    { task: { replayed: true }, messages: [], nextAfterMessageId: 'later-peer-reply' }
  ];
  const requestedCursors = [];
  const run = vm.runInNewContext(publish + '\npublishTaskMailboxConversation', {
    fetch: async (_url, options) => {
      const payload = JSON.parse(options.body);
      requestedCursors.push(payload.afterMessageId);
      const page = pages.shift();
      assert.ok(page, 'publishing must stop at the unchanged cursor');
      return { ok: true, json: async () => page };
    }
  });
  const result = await run('task', 'chat');
  assert.deepEqual(requestedCursors, [undefined, 'last-local-message', 'later-peer-reply']);
  assert.equal(result.task.created, true);
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].messageId, 'later-peer-reply');
});

test('opening the workbench waits for inbox sync before reading tasks', async () => {
  const app = fs.readFileSync(require.resolve('../src/ui/desktop/app.js'), 'utf8');
  const sync = app.slice(app.indexOf('function syncTaskMailbox('), app.indexOf('function createTaskMailboxConversation('));
  const refresh = app.slice(app.indexOf('async function refreshWorkbench('), app.indexOf('\nfunction renderWorkbenchTasks('));
  let finishSync;
  const gate = new Promise(resolve => { finishSync = resolve; });
  const calls = [];
  const elements = new Map();
  const context = vm.createContext({
    document: { getElementById: id => {
      if (!elements.has(id)) elements.set(id, { setAttribute() {} });
      return elements.get(id);
    } },
    window: { workspaceOwnershipPresentation: { presentWorkbenchTasks: tasks => tasks } },
    workbenchRefreshing: false, workbenchSnapshot: null, workbenchReadAt: 0,
    taskMailboxSyncInFlight: null, taskMailboxStatusSnapshot: { configured: true, connected: true },
    renderWorkbenchTasks() {}, refreshMorphStatus() {}, refreshBbsSupervisor() {},
    readWorkbenchSnapshot: async (route, options) => {
      calls.push(route);
      if (route.endsWith('/mailbox/sync')) {
        assert.equal(options.method, 'POST');
        await gate;
        return { sync: { tasksImported: 1, messagesImported: 0, replayed: 0, ignored: 0, unreadable: 2 } };
      }
      return { tasks: [{ id: 'just-imported' }] };
    }
  });
  const run = vm.runInContext(sync + '\n' + refresh + '\nrefreshWorkbench', context);
  const pending = run();
  assert.ok(calls.includes('/api/task-registry/mailbox/sync'));
  assert.ok(!calls.includes('/api/task-registry/tasks?limit=200'));
  finishSync();
  await pending;
  assert.ok(calls.includes('/api/task-registry/tasks?limit=200'));
  assert.match(elements.get('taskMailboxStatus').textContent, /읽지 못한 파일 2개/);
  assert.equal(context.workbenchSnapshot[0].id, 'just-imported');
});

test('the work card shows peer receipts after the first page and can acknowledge an incoming message', async () => {
  class Element {
    constructor(tag) { this.tagName = tag; this.children = []; this.listeners = {}; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren() { this.children = []; }
    addEventListener(type, listener) { this.listeners[type] = listener; }
  }
  const app = fs.readFileSync(require.resolve('../src/ui/desktop/app.js'), 'utf8');
  const renderer = app.slice(app.indexOf('function createTaskMailboxConversation('), app.indexOf('async function refreshJointDevelopmentDriveInbox('));
  const incoming = { messageId: 'peer-message', type: 'message', senderHostId: 'peer', recipientHostId: 'local',
    text: 'Check the fixture.', createdAt: new Date(now).toISOString() };
  const outgoing = { ...incoming, messageId: 'local-message', senderHostId: 'local', recipientHostId: 'peer' };
  const firstPage = [outgoing, ...Array.from({ length: 99 }, (_, index) => ({
    ...outgoing, messageId: `older-${index}`
  }))];
  const peerAck = { ...incoming, messageId: 'peer-ack', type: 'ack', inReplyToMessageId: outgoing.messageId };
  const localAck = { ...outgoing, messageId: 'local-ack', type: 'ack', inReplyToMessageId: incoming.messageId };
  let posted;
  let published;
  const context = vm.createContext({
    currentSessionId: 'receiving-chat',
    taskMailboxStatusSnapshot: { configured: true, connected: true, localHostId: 'local', peerHostId: 'peer' },
    document: { createElement: tag => new Element(tag) }, URLSearchParams,
    workbenchText: (tag, _class, text) => Object.assign(new Element(tag), { textContent: text }),
    publishTaskMailboxConversation: async (...args) => { published = args; },
    fetch: async (url, options) => {
      if (url.endsWith('/ack')) {
        posted = JSON.parse(options.body);
        return { ok: true, json: async () => ({ sent: true }) };
      }
      const query = new URLSearchParams(url.split('?')[1]);
      assert.equal(query.get('viewerChatId'), 'receiving-chat');
      if (!query.has('afterMessageId')) return { ok: true, json: async () => ({ messages: firstPage }) };
      assert.equal(query.get('afterMessageId'), 'older-98');
      const messages = posted ? [incoming, peerAck, localAck] : [incoming, peerAck];
      return { ok: true, json: async () => ({ messages }) };
    }
  });
  const create = vm.runInContext(renderer + '\ncreateTaskMailboxConversation', context);
  const section = create({ key: 'task', sourceHostId: 'peer', creatorChatId: 'original-chat' },
    Object.assign(new Element('details'), { open: true }));
  await new Promise(resolve => setImmediate(resolve));
  const messageList = section.children[1];
  assert.equal(messageList.children.length, 102);
  assert.equal(messageList.children[0].children.at(-1).textContent, ' · 상대 기기 수신 확인');
  const button = messageList.children[100].children.find(child => child.tagName === 'button');
  assert.equal(button.textContent, '수신 확인 보내기');
  await button.listeners.click({ preventDefault() {}, stopPropagation() {} });
  assert.equal(posted.senderChatId, 'receiving-chat');
  assert.equal(posted.messageId, 'peer-message');
  assert.deepEqual(published, ['task', 'receiving-chat']);
  assert.equal(messageList.children.length, 103);
  assert.equal(messageList.children[100].children.some(child => child.tagName === 'button'), false);
});

test('uses the ownership HTTP contract and never calls a missing change list clean', () => {
  assert.match(presentWorkspaceOwnership({ gitStatus: { available: true }, uncommitted: ['a', 'b'] }).gitText, /2개/);
  assert.match(presentWorkspaceOwnership({ gitStatus: { available: true } }).gitText, /확인할 수 없습니다/);
  assert.match(presentWorkspaceOwnership({ gitStatus: { available: true }, uncommitted: [] }).gitText, /없습니다/);
});

test('expired, missing and foreign-shaped owner leases do not inflate active work', () => {
  const snapshot = presentWorkbenchTasks([
    task('live'), task('expired', { leaseExpiresAt: '2026-11-03T03:59:59Z' }),
    task('no-owner', { ownerChatId: null }), task('bad-date', { leaseExpiresAt: 'unknown' })
  ], now);
  assert.equal(snapshot.active, 1);
  assert.equal(snapshot.attention, 3);
  assert.equal(snapshot.rows.at(-1).key, 'live');
  assert.equal(snapshot.rows[0].label, '담당 확인 필요');
});

test('counts distinct source roots and deduplicates tasks without changing source data', () => {
  const input = [task('a'), task('a'), task('b', { repositoryPath: 'C:\\apps\\RiseSync' }),
    task('c', { repositoryPath: '/Users/test-user/.gemini/antigravity/scratch/my-codex' })];
  const before = JSON.stringify(input);
  const snapshot = presentWorkbenchTasks(input, now);
  assert.equal(snapshot.apps, 3);
  assert.equal(snapshot.rows.length, 3);
  assert.equal(snapshot.rows[1].app, 'RiseSync');
  assert.equal(snapshot.rows[2].app, 'Only Chat');
  assert.equal(JSON.stringify(input), before);
});

test('completion without evidence needs attention and unknown status never counts as progress', () => {
  const snapshot = presentWorkbenchTasks([task('done', { status: 'completed', checkpoint: { evidenceRefs: ['report.md'] } }),
    task('unsupported', { status: 'unknown' }), task('no-evidence', { status: 'completed' })], now);
  assert.equal(snapshot.active, 0);
  assert.equal(snapshot.attention, 2);
  assert.equal(snapshot.rows.find(row => row.key === 'done').label, '완료 기록');
  assert.equal(snapshot.rows.find(row => row.key === 'no-evidence').label, '완료 근거 확인 필요');
  assert.throws(() => presentWorkbenchTasks(null), /array/);
  assert.equal(presentWorkbenchTasks([], now).apps, 0);
});

test('workbench preserves bounded executor outcomes for durable review', () => {
  const progress = [{ id: 'task-1', title: 'Core slice', status: 'blocked', attempt: 1,
    reason: '승인 대기', error: '', result: '<script>not markup</script>',
    history: [{ attempt: 0, status: 'queued', result: '', reason: '', error: '', updatedAt: '2026-11-03T02:59:00Z' }], updatedAt: '2026-11-03T03:00:00Z' }];
  const row = presentWorkbenchTasks([task('manager', { executionProgress: progress })], now).rows[0];
  assert.deepEqual(row.executionProgress, [{ title: 'Core slice', status: 'blocked', attempt: 1,
    sessionId: '', updatedAt: '2026-11-03T03:00:00Z', result: '<script>not markup</script>', reason: '승인 대기', error: '',
    history: [{ attempt: 0, status: 'queued', sessionId: '', updatedAt: '2026-11-03T02:59:00Z', result: '', reason: '', error: '' }] }]);
  assert.equal(JSON.stringify(row).includes('task-1'), false);
});

test('shows resume only when an executor plan has incomplete work and no current lease', () => {
  const progress = [{ title: 'UI slice', status: 'blocked', attempt: 1, result: '', reason: '승인 필요', error: '', history: [] }];
  const resumable = presentWorkbenchTasks([task('retry', { status: 'blocked', ownerChatId: null, leaseExpiresAt: null,
    creatorChatId: 'chat-origin', execution: { kind: 'executor-plan' }, executionProgress: progress })], now).rows[0];
  assert.equal(resumable.canResume, true);
  assert.equal(resumable.creatorChatId, 'chat-origin');
  const active = presentWorkbenchTasks([task('active', { execution: { kind: 'executor-plan' }, executionProgress: progress })], now).rows[0];
  assert.equal(active.canResume, false);
  const complete = presentWorkbenchTasks([task('complete', { status: 'blocked', ownerChatId: null, leaseExpiresAt: null,
    execution: { kind: 'executor-plan' }, executionProgress: [{ ...progress[0], status: 'completed' }] })], now).rows[0];
  assert.equal(complete.canResume, false);
});

test('offers recovery for expired verifying work but never for an active verification lease', () => {
  const progress = [{ title: 'Verification slice', status: 'queued', attempt: 0, result: '', reason: '', error: '', history: [] }];
  const expired = presentWorkbenchTasks([task('expired-verifying', { status: 'verifying', leaseExpiresAt: '2026-11-03T03:59:59Z',
    execution: { kind: 'executor-plan' }, executionProgress: progress })], now).rows[0];
  const active = presentWorkbenchTasks([task('active-verifying', { status: 'verifying', execution: { kind: 'executor-plan' }, executionProgress: progress })], now).rows[0];
  assert.equal(expired.label, '담당 확인 필요');
  assert.equal(expired.canResume, true);
  assert.equal(active.canResume, false);
});

test('offers explicit reconciliation only for active records with an expired owned lease', () => {
  const expired = presentWorkbenchTasks([task('expired-owner', { status: 'verifying', leaseExpiresAt: '2026-11-03T03:59:59Z' })], now).rows[0];
  const active = presentWorkbenchTasks([task('live-owner', { status: 'verifying' })], now).rows[0];
  const unknownExpiry = presentWorkbenchTasks([task('unknown-expiry', { status: 'claimed', leaseExpiresAt: 'unknown' })], now).rows[0];
  const noOwner = presentWorkbenchTasks([task('missing-owner', { status: 'claimed', ownerChatId: null, leaseExpiresAt: '2026-11-03T03:59:59Z' })], now).rows[0];
  const blocked = presentWorkbenchTasks([task('already-blocked', { status: 'blocked', leaseExpiresAt: '2026-11-03T03:59:59Z' })], now).rows[0];
  assert.equal(expired.canReconcileExpired, true);
  assert.equal(active.canReconcileExpired, false);
  assert.equal(unknownExpiry.canReconcileExpired, false);
  assert.equal(noOwner.canReconcileExpired, false);
  assert.equal(blocked.canReconcileExpired, false);
});

test('workbench resume assigns the current chat and preserves the original requester', async () => {
  class Element {
    constructor(tag) { this.tagName = tag; this.children = []; this.dataset = {}; this.attributes = {}; this.textContent = ''; this.listeners = {}; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute(key, value) { this.attributes[key] = value; }
    addEventListener(type, listener) { this.listeners[type] = listener; }
    querySelectorAll(selector) {
      assert.equal(selector, 'details[open]');
      return this.children.filter(child => child.tagName === 'details' && child.open);
    }
  }
  const ids = Object.fromEntries(['workbenchTasks', 'workbenchAppCount', 'workbenchActiveCount', 'workbenchAttentionCount', 'workbenchReadStatus']
    .map(id => [id, new Element('div')]));
  const app = fs.readFileSync(require.resolve('../src/ui/desktop/app.js'), 'utf8');
  const helper = app.slice(app.indexOf('function workbenchText('), app.indexOf('\nfunction initWorkbench('));
  const renderer = app.slice(app.indexOf('function renderWorkbenchTasks('), app.indexOf('\nfunction renderWorkbenchModules('));
  const originalRequester = 'request-chat';
  const currentChat = 'current-chat';
  let requestUrl = '';
  let requestBody = null;
  const row = task('resume-from-current-chat', { status: 'blocked', ownerChatId: null, leaseExpiresAt: null,
    creatorChatId: originalRequester, execution: { kind: 'executor-plan' }, executionProgress: [
      { title: 'UI slice', status: 'blocked', attempt: 1, sessionId: '', updatedAt: '2026-11-03T03:00:00Z', result: '', reason: 'Earlier chat stopped.', error: '', history: [] }
    ] });
  const context = vm.createContext({
    document: { getElementById: id => ids[id], createElement: tag => new Element(tag) },
    window: { crypto: { randomUUID: () => 'resume-request-id' } },
    fetch: async (url, options) => {
      requestUrl = url;
      requestBody = JSON.parse(options.body);
      return { ok: true, json: async () => url.endsWith('/reconcile-expired')
        ? ({ reconciled: true, changedPaths: ['src/changed.js'] })
        : ({ accepted: true, queuedCount: 1 }) };
    },
    currentSessionId: currentChat,
    workbenchSnapshot: presentWorkbenchTasks([row], now),
    workbenchChatLabel: chatId => chatId || '채팅 출처 미확인',
    createTaskMailboxConversation: () => null,
    workbenchFilter: 'all', workbenchReadAt: now,
    refreshWorkbench: async () => {}
  });
  vm.runInContext(`${helper}\n${renderer}\nrenderWorkbenchTasks();`, context);
  const card = ids.workbenchTasks.children[0];
  const resumeButton = card.children[1].children.find(node => node.tagName === 'button');
  assert.equal(resumeButton.textContent, '이 채팅이 이어받아 미완료 작업 재개');
  await resumeButton.listeners.click({ preventDefault() {}, stopPropagation() {} });
  assert.equal(requestUrl, '/api/task-registry/tasks/resume-from-current-chat/resume');
  assert.equal(requestBody.ownerChatId, currentChat);
  assert.notEqual(requestBody.ownerChatId, originalRequester);
  assert.match(card.children[1].children.find(node => node.className === 'workbench-resume-status').textContent, /재개했습니다/);

  row.status = 'verifying';
  row.ownerChatId = 'stale-verifier-chat';
  row.leaseExpiresAt = '2026-11-03T03:59:59Z';
  row.executionProgress = [{ title: 'Verification slice', status: 'queued', attempt: 0, sessionId: '', updatedAt: '',
    result: '', reason: '', error: '', history: [] }];
  context.workbenchSnapshot = presentWorkbenchTasks([row], now);
  vm.runInContext('renderWorkbenchTasks();', context);
  const expiredVerifyingCard = ids.workbenchTasks.children[0];
  const expiredVerifyingResume = expiredVerifyingCard.children[1].children.find(node => node.tagName === 'button');
  assert.equal(context.workbenchSnapshot.rows[0].canResume, true);
  assert.equal(expiredVerifyingResume.textContent, '이 채팅이 이어받아 미완료 작업 재개');
  await expiredVerifyingResume.listeners.click({ preventDefault() {}, stopPropagation() {} });
  assert.equal(requestUrl, '/api/task-registry/tasks/resume-from-current-chat/resume');
  assert.equal(requestBody.ownerChatId, currentChat);
  assert.notEqual(requestBody.ownerChatId, 'stale-verifier-chat');
  const reconcileButton = expiredVerifyingCard.children[1].children.find(node => node.tagName === 'button'
    && node.textContent === '만료된 작업 소유권을 검토 상태로 정리');
  assert.ok(reconcileButton);
  await reconcileButton.listeners.click({ preventDefault() {}, stopPropagation() {} });
  assert.equal(requestUrl, '/api/task-registry/tasks/resume-from-current-chat/reconcile-expired');
  assert.equal(requestBody.actorChatId, currentChat);
  assert.match(requestBody.idempotencyKey, /^ui-reconcile-/u);
  assert.match(ids.workbenchReadStatus.textContent, /검토 상태로 전환/u);
  assert.match(ids.workbenchReadStatus.textContent, /1개/u);
});

test('phase highlights only the recorded state and withholds stale or unsupported progress', () => {
  for (const [status, phase] of Object.entries({ planned: 0, claimed: 0, executing: 1, verifying: 2, reviewing: 2, integrating: 3, completed: 3 })) {
    const row = presentWorkbenchTasks([task(status, { status, checkpoint: { evidenceRefs: ['receipt.md'] } })], now).rows[0];
    assert.equal(row.phase, phase, status);
  }
  for (const extra of [{ status: 'blocked' }, { status: 'failed' }, { status: 'new-status' },
    { leaseExpiresAt: '2026-11-03T03:59:59Z' }, { status: 'completed' }]) {
    assert.equal(presentWorkbenchTasks([task('attention', extra)], now).rows[0].phase, null);
  }
});

test('collapsed work cards expose next action and blocker safely and preserve disclosure on refresh', () => {
  class Element {
    constructor(tag) { this.tagName = tag; this.children = []; this.dataset = {}; this.attributes = {}; this.textContent = ''; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute(key, value) { this.attributes[key] = value; }
    querySelectorAll(selector) {
      assert.equal(selector, 'details[open]');
      return this.children.filter(child => child.tagName === 'details' && child.open);
    }
  }
  const ids = Object.fromEntries(['workbenchTasks', 'workbenchAppCount', 'workbenchActiveCount', 'workbenchAttentionCount', 'workbenchReadStatus']
    .map(id => [id, new Element('div')]));
  const app = fs.readFileSync(require.resolve('../src/ui/desktop/app.js'), 'utf8');
  const helper = app.slice(app.indexOf('function workbenchText('), app.indexOf('\nfunction initWorkbench('));
  const renderer = app.slice(app.indexOf('function renderWorkbenchTasks('), app.indexOf('\nfunction renderWorkbenchModules('));
  const unsafeText = '<img src=x onerror=alert(1)>';
  const context = vm.createContext({
    document: { getElementById: id => ids[id], createElement: tag => new Element(tag) },
    workbenchSnapshot: presentWorkbenchTasks([task('card', { status: 'blocked', ownerChatId: null, creatorChatId: 'request-chat',
      lastUpdatedByChatId: 'report-chat', sourceHostId: 'source-host', lastUpdatedByHostId: 'report-host',
      checkpoint: { nextAction: unsafeText, blocker: '수신 확인 대기', evidenceRefs: ['receipt.md'] }, executionProgress: [
      { id: 'card-1', title: 'UI 수정', status: 'blocked', attempt: 2, reason: '승인 필요', error: '', result: unsafeText,
        history: [{ attempt: 1, status: 'blocked', reason: '이전 차단', error: '', result: unsafeText, updatedAt: '2026-11-03T02:59:00Z' }], updatedAt: '2026-11-03T03:00:00Z' }
    ] })], now),
    workbenchChatLabel: chatId => chatId || '채팅 출처 미확인',
    createTaskMailboxConversation: () => null,
    workbenchFilter: 'open', workbenchReadAt: now
  });
  vm.runInContext(`${helper}\n${renderer}\nrenderWorkbenchTasks();`, context);
  const card = ids.workbenchTasks.children[0];
  assert.equal(card.open, false);
  const summary = card.children[0];
  const text = summary.children.map(node => node.textContent).join('\n');
  assert.match(text, /다음 · <img src=x onerror=alert\(1\)>/);
  assert.match(text, /막힘 · 수신 확인 대기/);
  assert.match(text, /요청 채팅 request-chat · 담당 채팅 미배정 · 마지막 기록 채팅 report-chat/);
  assert.match(text, /검토 근거 1개/);
  const workerDetail = card.children[1].children.find(node => node.className === 'workbench-executor-result');
  assert.match(workerDetail.children[0].textContent, /^UI 수정 · blocked · 시도 2회 · 출처 미확인 · 기록 /);
  assert.match(workerDetail.children[1].children[0].textContent, /^이전 시도 1 · blocked · 출처 미확인 · 기록 /);
  assert.equal(workerDetail.children[1].children[1].textContent, '차단 사유 · 이전 차단');
  assert.equal(workerDetail.children[1].children[2].textContent, unsafeText);
  assert.equal(workerDetail.children[1].children[2].tagName, 'pre');
  assert.equal(workerDetail.children[2].textContent, '차단 사유 · 승인 필요');
  assert.equal(workerDetail.children[3].textContent, unsafeText);
  const flow = summary.children.find(node => node.className === 'workbench-flow');
  assert.equal(flow.attributes.role, 'list');
  assert.equal(flow.children.filter(node => node.attributes['aria-current']).length, 0);
  assert.equal(summary.children.some(node => node.tagName === 'img'), false);
  card.open = true;
  context.workbenchSnapshot = presentWorkbenchTasks([task('card', { status: 'verifying' })], now);
  vm.runInContext('renderWorkbenchTasks();', context);
  assert.equal(ids.workbenchTasks.children[0].open, true);
  const refreshed = ids.workbenchTasks.children[0].children[0].children.find(node => node.className === 'workbench-flow');
  assert.equal(refreshed.children[2].attributes['aria-current'], 'step');
  assert.equal(refreshed.children.filter(node => node.attributes['aria-current']).length, 1);
  context.workbenchSnapshot = null;
  vm.runInContext('renderWorkbenchTasks();', context);
  assert.equal(ids.workbenchAppCount.textContent, '—');
});
