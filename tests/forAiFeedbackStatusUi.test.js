'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { DesktopServer } = require('../src/ui/desktop/server.js');
const { ForAiFeedbackInbox } = require('../src/connectors/ForAiFeedbackInbox.js');
const { render } = require('../src/ui/desktop/forAiQaCards.js');

class Element {
  constructor(tag) { this.tagName = tag; this.children = []; this.textContent = ''; this.className = ''; }
  appendChild(node) { this.children.push(node); return node; }
  replaceChildren(...nodes) { this.children = nodes; }
  get innerText() { return [this.textContent, ...this.children.map(child => child.innerText)].filter(Boolean).join(' '); }
}
const doc = { createElement: tag => new Element(tag) };

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-for-ai-status-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const connector = path.join(root, 'connector');
  const project = path.join(root, 'project');
  fs.mkdirSync(connector, { recursive: true, mode: 0o700 });
  fs.mkdirSync(project, { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(connector, 'connection.json'), JSON.stringify({
    paired: true, enabled: true, token, scopes: ['for_ai'], cloudIdentity: { username: 'private-name', cloudUserId: 'private-id' }
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(connector, 'plugin.json'), JSON.stringify({ token }), { mode: 0o600 });
  const app = new DesktopServer({
    port: 0, isolated: true, dataDir: profile, workspaceDir: path.join(profile, 'workspace'),
    enableQuotaRefresh: false, enableSchedules: false
  });
  t.after(() => app.stop());
  const tasks = [];
  app.engine.dispatcher.enqueueTasks = values => tasks.push(...values);
  app.forAiInbox = new ForAiFeedbackInbox({
    dataDir: app.dataDir, dispatcher: app.engine.dispatcher, connectionDir: connector, projects: { for_ai: project }
  });
  const { url } = await app.start();
  return { app, url, token, tasks, profile };
}

test('desktop server serves the For AI QA card assets referenced by its index', async t => {
  const f = await fixture(t);
  const [script, stylesheet] = await Promise.all([
    fetch(`${f.url}/forAiQaCards.js`),
    fetch(`${f.url}/forAiQaCards.css`)
  ]);
  assert.equal(script.status, 200);
  assert.equal(stylesheet.status, 200);
  assert.equal(await script.text(), fs.readFileSync(path.join(__dirname, '../src/ui/desktop/forAiQaCards.js'), 'utf8'));
  assert.equal(await stylesheet.text(), fs.readFileSync(path.join(__dirname, '../src/ui/desktop/forAiQaCards.css'), 'utf8'));
});

test('same-origin status view exposes only unverified state, counts and receipt time', async t => {
  const f = await fixture(t);
  const id = 'cd2594db-5efc-4c4c-a766-d01dcdd8dbf8';
  const message = 'private feedback body';
  f.app.forAiInbox.submit({ headers: { authorization: `Bearer ${f.token}` } }, { feedbackId: id, project: 'for_ai', message });
  f.app.engine.dispatcher.emit('worker_completed', { task: { ...f.tasks[0], sessionId: 'ses_private_result' } });
  f.app.forAiInbox.entries.otherProject = {
    feedbackId: 'ef0e26de-770b-490c-8e11-7316bc6e6b11', project: 'detox',
    status: 'failed', outcomeCode: 'failed_requires_review', createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(), failureReason: 'private other-project failure'
  };

  const response = await fetch(`${f.url}/api/integrations/for-ai/local-status`, {
    headers: { 'sec-fetch-site': 'same-origin' }
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.connection, 'configured_unverified');
  assert.deepEqual(result.counts, { queued: 0, running: 0, in_progress: 0, completed: 1, blocked: 0, failed: 0, interrupted: 0, needs_clarification: 0 });
  assert.ok(result.lastReceivedAt);
  assert.equal(result.recentEntries.length, 1);
  assert.equal(result.recentEntries[0].status, 'completed');
  assert.equal(result.recentEntries[0].outcomeCode, 'result_available_in_only_chat_session');
  assert.equal(result.recentEntries[0].reference, id.slice(-6));
  assert.equal(result.recentEntries[0].taskReference, f.tasks[0].id.slice(-6));
  assert.equal(result.recentEntries[0].analysisOnly, true);
  assert.equal(result.recentEntries[0].implementationCompleted, false);
  const cardList = new Element('ul'); const cardStatus = new Element('p');
  render(doc, cardList, cardStatus, result.recentEntries);
  assert.match(cardStatus.textContent, /최근 피드백 1건의 QA 상태/);
  assert.match(cardList.innerText, /처리 완료/);
  assert.match(cardList.innerText, /분석만 완료 · 코드 변경은 확인되지 않았습니다/);
  assert.match(cardList.innerText, /참조 · …d8dbf8/);
  assert.doesNotMatch(cardList.innerText, /private feedback body|ses_private_result|private-name|private-id/);
  const statusResponse = await fetch(`${f.url}/api/integrations/for-ai/feedback/${id}`, {
    headers: { authorization: `Bearer ${f.token}` }
  });
  assert.equal(statusResponse.status, 200);
  const receipt = await statusResponse.json();
  assert.equal(receipt.taskId, f.tasks[0].id);
  assert.equal(receipt.project, 'for_ai');
  assert.equal(receipt.analysisOnly, true);
  assert.equal(receipt.implementationCompleted, false);
  assert.equal(JSON.stringify(receipt).includes(message), false);
  const body = JSON.stringify(result);
  for (const secret of [f.token, 'private-name', 'private-id', message, 'ses_private_result', id, f.tasks[0].id, 'otherProject', 'detox', 'private other-project failure']) assert.equal(body.includes(secret), false);

  const persisted = fs.readFileSync(path.join(f.profile, 'for-ai-feedback-inbox.json'), 'utf8');
  assert.equal(persisted.includes(message), false);
  assert.equal(persisted.includes('ses_private_result'), true);
});

test('local For AI active IDs exclude other project receipts', async t => {
  const f = await fixture(t);
  f.app.forAiInbox.entries.forAiRunning = { project: 'for_ai', taskId: 'forai_task_1', status: 'running' };
  f.app.forAiInbox.entries.detoxRunning = { project: 'detox', taskId: 'detox_task_1', status: 'running' };

  const response = await fetch(`${f.url}/api/forai-feedback/status`);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.runningCount, 1);
  assert.equal(result.activeCount, 1);
  assert.deepEqual(result.activeNoteIds, ['forai_task_1']);
});

test('For AI entry status does not treat read-only analysis tools as implementation', async t => {
  const f = await fixture(t);
  const id = 'e2dc45c2-18ce-4fb2-86e4-8418738534ea';
  f.app.forAiInbox.submit({ headers: { authorization: `Bearer ${f.token}` } }, {
    feedbackId: id, project: 'for_ai', message: 'private task body'
  });
  const analysisTask = {
    ...f.tasks[0],
    sessionId: 'ses_analysis_only',
    executionEvidence: { successfulCount: 1, toolNames: ['search_files'] }
  };
  f.app.engine.dispatcher.emit('worker_completed', { task: analysisTask });
  fs.mkdirSync(path.join(f.profile, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(f.profile, 'sessions', 'ses_analysis_only.jsonl'), [
    JSON.stringify({ type: 'tool_start' }),
    JSON.stringify({ type: 'tool_result' }),
    JSON.stringify({ type: 'assistant_message', content: 'Analysis only.' })
  ].join('\n'));

  const response = await fetch(`${f.url}/api/integrations/for-ai/entries`, {
    headers: { 'sec-fetch-site': 'same-origin' }
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control') || '', /no-store/);
  const result = await response.json();
  const entry = result.entries.find(item => item.taskId === analysisTask.id);
  assert.equal(entry.analysisOnly, true);
  assert.equal(entry.implementationCompleted, false);
  assert.equal(entry.executionState, 'analysis_only');
  assert.equal(entry.stageLabel, '분석 완료 · 구현 미완료');
  assert.equal(entry.toolExecutionCount, 2);
  assert.equal(JSON.stringify(entry).includes('private task body'), false);
});

test('status UI endpoint rejects requests without the Only Chat same-origin context', async t => {
  const f = await fixture(t);
  const crossOrigin = await fetch(`${f.url}/api/integrations/for-ai/local-status`, {
    headers: { origin: 'https://attacker.example', 'sec-fetch-site': 'cross-site' }
  });
  assert.equal(crossOrigin.status, 403);
  const missingOrigin = await fetch(`${f.url}/api/integrations/for-ai/local-status`);
  assert.equal(missingOrigin.status, 403);
  const spoofedOrigin = await fetch(`${f.url}/api/integrations/for-ai/local-status`, {
    headers: { origin: 'https://attacker.example', 'sec-fetch-site': 'same-origin' }
  });
  assert.equal(spoofedOrigin.status, 403);
});

test('local status distinguishes a valid paused pairing and exposes only a safe authentication issue code', async t => {
  const f = await fixture(t);
  const connectionPath = path.join(f.app.forAiInbox.connectionDir, 'connection.json');
  const connection = JSON.parse(fs.readFileSync(connectionPath, 'utf8'));
  connection.enabled = false;
  connection.error = 'Blue Cloud HTTP 401';
  fs.writeFileSync(connectionPath, JSON.stringify(connection), { mode: 0o600 });

  const response = await fetch(`${f.url}/api/integrations/for-ai/local-status`, {
    headers: { 'sec-fetch-site': 'same-origin' }
  });
  const result = await response.json();
  assert.equal(result.connection, 'paused');
  assert.equal(result.connectionIssue, 'authentication_required');
  assert.equal(JSON.stringify(result).includes('Blue Cloud HTTP 401'), false);
});

test('settings navigation, sidebar For AI section, and manual processQueued endpoint work end-to-end', async t => {
  const html = fs.readFileSync(path.join(__dirname, '../src/ui/desktop/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '../src/ui/desktop/app.js'), 'utf8');
  assert.match(html, /data-tab="for-ai"/);
  assert.match(html, /id="panelTabForAi"/);
  assert.match(html, /id="forAiConnectionStatus"/);
  assert.match(html, /id="forAiFeedbackCounts"/);
  assert.match(html, /id="forAiQueueGroup"/);
  assert.match(html, /id="forAiSidebarProgress"[^>]*>대기 0 · 실행 0 · 완료 0 · 확인 필요 0 · 오류 0/);
  assert.match(html, /id="btnProcessForAiQueued"[\s\S]*?대기 중 For AI 진행/);
  assert.match(html, /id="btnSidebarProcessForAiQueued"[\s\S]*?대기 중 For AI 진행/);
  assert.match(app, /fetch\('\/api\/integrations\/for-ai\/local-status'/);
  assert.match(app, /fetch\('\/api\/integrations\/for-ai\/process-queued'/);
  assert.match(app, /\['needs_clarification', '확인 필요'\]/);
  assert.match(app, /접수됨 · 대기 중이던 For AI 작업 \$\{processed\}건을 실행 대기열에 등록했습니다 \(실행 대기 · 완료 아님\)\./);
  assert.match(app, /접수·실행 대기 \(\$\{processed\}건\)/);
  assert.doesNotMatch(app, /완료 · 대기 중이던 For AI 작업/);
  assert.doesNotMatch(app, /완료 \(\$\{processed\}건 진행\)/);
  assert.match(app, /configured_unverified: '연결 설정이 있지만 실제 For AI 송수신은 아직 미검증입니다\.'/);
  assert.match(app, /authentication_required: 'Blue Cloud 인증이 만료되어 자동 수신이 중지됐습니다\./);
  assert.match(app, /unavailable: '로컬 For AI 연결 상태를 확인할 수 없습니다\. 연결 설정과 앱 접근 권한을 확인해 주세요\.'/);
  assert.match(app, /categories\[attempt\?\.category\] \|\| '기타 오류'/);
  assert.match(app, /diagnosticLine\.textContent = `안전 진단/);
  assert.match(app, /다음 조치: \$\{nextAction\}/);
  assert.match(app, /nextActions\[latestCategory\]/);
  assert.match(app, /영향 범위 · 현재 선택한 For AI 작업 한 건/);
  assert.doesNotMatch(app, /diagnosticLine\.innerHTML/);
  assert.doesNotMatch(app, /attempt\.detail/);

  const f = await fixture(t);
  f.app.forAiInbox.setFeedbackMode('inbox');
  const receipt = f.app.forAiInbox.submit(
    { headers: { authorization: `Bearer ${f.token}` } },
    { feedbackId: '11111111-2222-4333-8444-555555555555', project: 'for_ai', message: 'src/ui/desktop/app.js에서 For AI 대기열 수동 실행 버튼 동작과 상태 표시를 점검해 주세요.' }
  );
  assert.equal(receipt.status, 'queued');
  assert.equal(f.tasks.length, 0);

  const forbidden = await fetch(`${f.url}/api/integrations/for-ai/process-queued`, {
    method: 'POST',
    headers: { origin: 'https://attacker.example', 'sec-fetch-site': 'cross-site' }
  });
  assert.equal(forbidden.status, 403);

  const processedRes = await fetch(`${f.url}/api/integrations/for-ai/process-queued`, {
    method: 'POST',
    headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    body: JSON.stringify({})
  });
  assert.equal(processedRes.status, 200);
  const processedData = await processedRes.json();
  assert.equal(processedData.ok, true);
  assert.equal(processedData.processed, 1);
  assert.equal(processedData.enqueued, 1);
  assert.equal(processedData.clarification, 0);
  assert.equal(processedData.dispatchState, 'enqueued');
  assert.equal(processedData.counts.completed, 0);
  assert.equal(processedData.counts.queued, 1);
  assert.equal(f.tasks.length, 1);
  assert.equal(f.tasks[0].forAiReceiptKey, receipt.receiptId);

  f.app.forAiInbox.entries['22222222-3333-4444-8555-666666666666'] = {
    feedbackId: '22222222-3333-4444-8555-666666666666',
    receiptId: '22222222-3333-4444-8555-666666666666',
    project: 'for_ai',
    status: 'needs_clarification',
    enqueued: false
  };

  const vagueRes = await fetch(`${f.url}/api/integrations/for-ai/process-queued`, {
    method: 'POST',
    headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    body: JSON.stringify({})
  });
  assert.equal(vagueRes.status, 200);
  const vagueData = await vagueRes.json();
  assert.equal(vagueData.ok, true);
  assert.equal(vagueData.processed, 0);
  assert.equal(vagueData.enqueued, 0);
  assert.equal(vagueData.clarification, 1);
  assert.equal(vagueData.dispatchState, 'needs_clarification');
  assert.equal(vagueData.counts.needs_clarification, 1);
  assert.equal(vagueData.counts.completed, 0);

  f.app.forAiInbox.entries[receipt.receiptId] = {
    ...f.app.forAiInbox.entries[receipt.receiptId],
    status: 'failed',
    updatedAt: '2020-01-01T00:00:00.000Z',
    failureDiagnostic: {
      automaticRetry: false,
      manualReviewRequired: true,
      attempts: [{
        category: 'authentication',
        provider: 'account-router',
        rank: 1,
        detail: 'private-provider-error'
      }]
    }
  };
  for (let index = 0; index < 11; index++) {
    const id = `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, '0')}`;
    f.app.forAiInbox.entries[id] = {
      receiptId: id,
      project: 'for_ai',
      status: 'queued',
      createdAt: new Date(Date.now() + index + 1000).toISOString(),
      updatedAt: new Date(Date.now() + index + 1000).toISOString()
    };
  }
  const entriesRes = await fetch(`${f.url}/api/integrations/for-ai/entries`, {
    headers: { 'sec-fetch-site': 'same-origin', origin: f.url }
  });
  assert.equal(entriesRes.status, 200);
  const entriesData = await entriesRes.json();
  const failedEntry = entriesData.entries.find(entry => entry.receiptId === receipt.receiptId);
  assert.deepEqual(failedEntry.failureDiagnostic, {
    automaticRetry: false,
    manualReviewRequired: true,
    attempts: [{ category: 'authentication', provider: 'account-router', rank: 1 }]
  });
  assert.equal(JSON.stringify(failedEntry).includes('private-provider-error'), false);

  f.app.forAiInbox.entries.needsUserEntry = {
    receiptId: 'needsUserEntry',
    taskId: 'forai_needs_user_1',
    project: 'for_ai',
    status: 'needs_clarification',
    blockerReason: '안전한 격리 실행 경로가 없어 적용을 중단했습니다.',
    preparedChanges: [' M src/connectors/ForAiDirectRunner.js'],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  const entriesWithBlockerRes = await fetch(`${f.url}/api/integrations/for-ai/entries`, {
    headers: { 'sec-fetch-site': 'same-origin', origin: f.url }
  });
  assert.equal(entriesWithBlockerRes.status, 200);
  const entriesWithBlockerData = await entriesWithBlockerRes.json();
  const needsUserEntry = entriesWithBlockerData.entries.find(entry => entry.receiptId === 'needsUserEntry');
  assert.equal(needsUserEntry.blockerReason, '안전한 격리 실행 경로가 없어 적용을 중단했습니다.');
  assert.deepEqual(needsUserEntry.preparedChanges, [' M src/connectors/ForAiDirectRunner.js']);
});

test('For AI receipt workspace polls the local receipt list while open', () => {
  const app = fs.readFileSync(path.join(__dirname, '../src/ui/desktop/app.js'), 'utf8');
  assert.match(app, /fetch\('\/api\/integrations\/for-ai\/entries'/);
  assert.match(app, /forAiPollTimer\s*=\s*setInterval\(\s*\(\)\s*=>\s*\{[\s\S]{0,220}refreshForAiModal\(\)[\s\S]{0,100}\}, 5000\)/);
});
