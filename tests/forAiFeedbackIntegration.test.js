'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { ForAiFeedbackInbox, safeProjectRoot } = require('../src/connectors/ForAiFeedbackInbox.js');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-for-ai-inbox-'));
process.on('exit', () => fs.rmSync(temp, { recursive: true, force: true }));

function setup(name = 'one', options = {}) {
  const root = path.join(temp, name);
  const connector = path.join(root, 'connector');
  const data = path.join(root, 'data');
  const project = path.join(root, 'project');
  const projects = { for_ai: project };
  if (options.detox) {
    const detoxProject = path.join(root, 'project-detox');
    fs.mkdirSync(detoxProject, { recursive: true, mode: 0o700 });
    projects.detox = detoxProject;
  }
  if (options.pomodoro) {
    const pomodoroProject = path.join(root, 'project-pomodoro');
    fs.mkdirSync(pomodoroProject, { recursive: true, mode: 0o700 });
    projects.pomodoro = pomodoroProject;
  }
  fs.mkdirSync(connector, { recursive: true, mode: 0o700 });
  fs.mkdirSync(project, { recursive: true, mode: 0o700 });
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(connector, 'connection.json'), JSON.stringify({ paired: true, enabled: true, token, scopes: ['for_ai', 'detox', 'pomodoro'], cloudIdentity: { username: 'owner', cloudUserId: 'verified' } }), { mode: 0o600 });
  fs.writeFileSync(path.join(connector, 'plugin.json'), JSON.stringify({ token }), { mode: 0o600 });
  const dispatcher = new EventEmitter(); dispatcher.enqueueTasks = (tasks, context = {}) => { dispatcher.last = tasks; dispatcher.lastContext = context; return tasks; };
  const inbox = new ForAiFeedbackInbox({ dataDir: data, dispatcher, connectionDir: connector, projects });
  return { inbox, dispatcher, token, data, project, connector };
}

function request(token, origin) {
  return { headers: { authorization: `Bearer ${token}`, ...(origin ? { origin } : {}) } };
}

const payload = (feedbackId, message = 'Fix this bug') => ({ feedbackId, project: 'for_ai', message });

test('For AI task controls are paired, project scoped, and expose only the stable task receipt', () => {
  const { inbox, dispatcher, token } = setup('pause-resume');
  const feedbackId = '9ca6b7a2-63b0-4aa1-9f3e-87a1c87ff630';
  inbox.submit(request(token), payload(feedbackId, '[긴급] Fix this bug'));
  const entry = Object.values(inbox.entries)[0];
  assert.equal(entry.enqueued, true);
  assert.equal(dispatcher.last[0].priority, 100);
  dispatcher.controlTask = (taskId, action) => ({ ok: taskId === entry.taskId, status: action === 'pause' ? 'paused' : 'queued' });

  assert.deepEqual(inbox.listForAiTasks(request(token)).map(task => task.feedbackId), [feedbackId]);
  assert.throws(() => inbox.controlTask(request('0'.repeat(64)), feedbackId, 'pause'), /for_ai_not_authorized/);
  assert.deepEqual(inbox.controlTask(request(token), feedbackId, 'pause'), {
    feedbackId, taskId: entry.taskId, ok: true, status: 'paused'
  });
});

test('paused For AI task resumes the same saved session after Only Chat restarts', () => {
  const { inbox, dispatcher, token, data, project, connector } = setup('pause-resume-restart');
  const feedbackId = 'c82a1524-bf8f-4cbf-b33d-74b5628a84bc';
  const accepted = inbox.submit(request(token), { ...payload(feedbackId, '[긴급] Fix this bug'), accountRouterModelSelection: 'claude-opus-5-5-high' });
  const entry = inbox.entries[accepted.receiptId];
  const sessionId = 'forai-saved-session';

  dispatcher.emit('worker_paused', {
    queued: false,
    task: { id: entry.taskId, forAiReceiptKey: accepted.receiptId, sessionId }
  });

  const restartedDispatcher = new EventEmitter();
  restartedDispatcher.controlTask = () => ({ ok: false, reason: 'not_found' });
  restartedDispatcher.enqueueTasks = (tasks, context = {}) => {
    restartedDispatcher.last = tasks;
    restartedDispatcher.lastContext = context;
    return tasks;
  };
  const restartedInbox = new ForAiFeedbackInbox({
    dataDir: data,
    dispatcher: restartedDispatcher,
    connectionDir: connector,
    projects: { for_ai: project }
  });

  assert.equal(restartedInbox.entries[accepted.receiptId].status, 'paused');
  const result = restartedInbox.controlTask(request(token), feedbackId, 'resume');
  assert.equal(result.resumedFromSavedSession, true);
  assert.equal(result.status, 'queued');
  assert.equal(restartedDispatcher.last.length, 1);
  assert.equal(restartedDispatcher.last[0].id, entry.taskId);
  assert.equal(restartedDispatcher.last[0].resumeSessionId, sessionId);
  assert.equal(restartedDispatcher.last[0].priority, 100);
  assert.equal(restartedDispatcher.lastContext.accountRouterModelSelection, 'claude-opus-5-5-high');
});

test('authenticated enabled For AI feedback is queued once in its fixed project and body is not copied to the receipt store', () => {
  const { inbox, dispatcher, token, data, project } = setup();
  const id = '4e6820c4-4a63-4af2-b78d-96805039f7a1';
  const first = inbox.submit(request(token), payload(id));
  assert.equal(first.status, 'queued');
  assert.equal(inbox.status(request(token), id).outcomeCode, 'awaiting_execution');
  assert.equal(first.duplicate, false);
  assert.equal(dispatcher.last[0].forAiProject, 'for_ai');
  assert.deepEqual(dispatcher.last[0].allowedTools, ['read_file', 'list_files', 'search_files']);
  assert.equal(dispatcher.last[0].workspaceDir, undefined);
  assert.equal(inbox.isTaskAuthorized(dispatcher.last[0]), true);
  assert.equal(safeProjectRoot('for_ai', { for_ai: project }), fs.realpathSync(project));
  assert.equal(fs.readFileSync(path.join(data, 'for-ai-feedback-inbox.json'), 'utf8').includes('Fix this bug'), false);
  const duplicate = inbox.submit(request(token), payload(id));
  assert.equal(duplicate.duplicate, true);
  assert.equal(dispatcher.last.length, 1);
  assert.throws(() => inbox.submit(request(token), payload(id, 'different content')), error => error.statusCode === 409);
});

test('explicit Account Router model selection survives direct intake and goal steps; malformed selections are rejected', () => {
  const { inbox, dispatcher, token } = setup('luna-route');
  const directId = 'e7136a82-9e65-4cb7-97eb-d21b951d1e44';
  inbox.submit(request(token), { ...payload(directId), accountRouterModelSelection: 'gemini-4-neon-medium' });
  assert.equal(dispatcher.lastContext.accountRouterModelSelection, 'gemini-4-neon-medium');

  const goalId = '3cb63e75-613a-43b7-8f82-f805da8f5712';
  inbox.submit(request(token), {
    ...payload(goalId, '- [ ] Inspect source\\n- [ ] Apply fix'),
    accountRouterModelSelection: 'claude-opus-5-5-high'
  });
  assert.equal(dispatcher.lastContext.accountRouterModelSelection, 'claude-opus-5-5-high');
  assert.equal(dispatcher.last[0].goalId, `forai_${crypto.createHash('sha256').update(goalId).digest('hex').slice(0, 32)}`);

  assert.throws(
    () => inbox.submit(request(token), { ...payload('758cb12a-560f-42d8-90aa-936f78e62191'), accountRouterModelSelection: 'not a model!' }),
    error => error.statusCode === 400
  );
});

test('For AI duplicate feedback cannot silently change its task model', () => {
  const { inbox, token } = setup('model-conflict');
  const id = '758cb12a-560f-42d8-90aa-936f78e62191';
  inbox.submit(request(token), { ...payload(id), accountRouterModelSelection: 'gemini-4-neon-medium' });
  assert.throws(
    () => inbox.submit(request(token), { ...payload(id), accountRouterModelSelection: 'claude-opus-5-5-high' }),
    error => error.statusCode === 409 && error.message === 'id_conflict'
  );
});

test('feedback with completed work in journal is still queued when submitted under new feedbackId and duplicate on resubmit', () => {
  const { inbox, dispatcher, token } = setup();
  const project = 'for_ai';
  const message = 'Journal completed task';

  inbox.journal.recordCompletion(project, message, { result: 'success' });
  assert.equal(inbox.journal.isCompleted(project, message), true);

  const newFeedbackId = '550e8400-e29b-41d4-a716-446655440000';
  const first = inbox.submit(request(token), { feedbackId: newFeedbackId, project, message });
  assert.equal(first.status, 'queued');
  assert.equal(first.duplicate, false);
  assert.equal(dispatcher.last.length, 1);

  const resubmitted = inbox.submit(request(token), { feedbackId: newFeedbackId, project, message });
  assert.equal(resubmitted.duplicate, true);
  assert.equal(resubmitted.status, 'queued');
  assert.equal(resubmitted.receiptId, first.receiptId);
  assert.equal(dispatcher.last.length, 1);

  assert.throws(
    () => inbox.submit(request(token), { feedbackId: newFeedbackId, project, message: 'altered message' }),
    error => error.statusCode === 409
  );
});

test('uses Only Chat dataDir for its private paired connection snapshot', () => {
  const root = path.join(temp, 'local-connection-snapshot');
  const dataDir = path.join(root, 'data');
  const project = path.join(root, 'project');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(project, { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(32).toString('hex');
  const connectionFile = path.join(dataDir, 'for-ai-connector.json');
  fs.writeFileSync(connectionFile, JSON.stringify({
    paired: true,
    enabled: true,
    token,
    scopes: ['for_ai'],
    cloudIdentity: { username: 'owner', cloudUserId: 'verified' }
  }), { mode: 0o600 });
  const dispatcher = new EventEmitter();
  dispatcher.enqueueTasks = tasks => { dispatcher.last = tasks; return tasks; };
  const inbox = new ForAiFeedbackInbox({ dataDir, dispatcher, projects: { for_ai: project } });

  assert.equal(inbox.localStatusSummary().connection, 'configured_unverified');
  assert.equal(inbox._authorize(request(token), 'for_ai').cloudIdentity.username, 'owner');
  assert.equal(inbox.isTaskAuthorized({ forAiProject: 'for_ai' }), true);
  assert.equal(fs.statSync(connectionFile).mode & 0o777, 0o600);

  fs.writeFileSync(connectionFile, JSON.stringify({
    paired: true,
    enabled: false,
    token,
    scopes: ['for_ai'],
    cloudIdentity: { username: 'owner', cloudUserId: 'verified' }
  }), { mode: 0o600 });
  assert.equal(inbox.localStatusSummary().connection, 'paused');
  assert.throws(() => inbox._authorize(request(token), 'for_ai'), /for_ai_not_authorized/);
});

test('pairing, enablement, exact project scope and origin are required', () => {
  const { inbox, dispatcher, token, data, connector } = setup('auth');
  const id = 'f559e85c-4a2c-4d3a-8a7d-3d4072200494';
  assert.throws(() => inbox.submit(request('0'.repeat(64)), payload(id)), error => error.statusCode === 401);
  assert.throws(() => inbox.submit(request(token, 'https://attacker.example'), payload(id)), error => error.statusCode === 401);
  const configPath = path.join(connector, 'connection.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  config.scopes = ['for_ai'];
  fs.writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  assert.throws(() => inbox.submit(request(token), { ...payload(id), project: 'detox' }), error => error.statusCode === 403);
  config.enabled = false;
  fs.writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  assert.equal(inbox.isTaskAuthorized({ forAiProject: 'for_ai' }), false);
  assert.throws(() => inbox.submit(request(token), payload(id)), error => error.statusCode === 401);
  assert.equal(dispatcher.last, undefined);
});

test('canonical project map beside Only Chat dataDir overrides the default AIEB checkout', () => {
  const { inbox, token, data, connector } = setup('aieb-project-map');
  const configuredAieb = path.join(data, 'canonical-aieb');
  fs.mkdirSync(configuredAieb, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(data, 'for-ai-projects.json'), JSON.stringify({ aieb: configuredAieb }), { mode: 0o600 });

  const connectionPath = path.join(connector, 'connection.json');
  const connection = JSON.parse(fs.readFileSync(connectionPath, 'utf8'));
  connection.scopes.push('aieb');
  fs.writeFileSync(connectionPath, JSON.stringify(connection), { mode: 0o600 });

  const projectMap = inbox._resolveProjectMap();
  assert.equal(projectMap.aieb, configuredAieb);
  assert.equal(safeProjectRoot('aieb', projectMap), fs.realpathSync(configuredAieb));
  assert.equal(inbox._authorize(request(token), 'aieb').cloudIdentity.cloudUserId, 'verified');
});

test('only one of the fixed absolute project roots can be selected', () => {
  const link = path.join(temp, 'for-ai-project-link');
  try { fs.symlinkSync(temp, link); } catch (_) {}
  if (fs.existsSync(link)) assert.throws(() => safeProjectRoot('link', { link }));
});

test('worker events persist status and interrupted work is never silently retried after restart', () => {
  const { inbox, dispatcher, token, data, project, connector } = setup('restart');
  const id = 'dcf0640a-3530-46b4-9822-4b04d8a5a99c';
  const receipt = inbox.submit(request(token), payload(id));
  const key = receipt.receiptId;
  dispatcher.emit('worker_started', { task: dispatcher.last[0] });
  assert.equal(inbox.status(request(token), id).status, 'running');
  assert.equal(inbox.status(request(token), id).outcomeCode, 'processing');
  dispatcher.emit('worker_completed', { task: { ...dispatcher.last[0], sessionId: 'ses_forai_result' } });
  assert.equal(inbox.status(request(token), id).sessionId, 'ses_forai_result');
  assert.equal(inbox.status(request(token), id).status, 'completed');
  assert.equal(inbox.status(request(token), id).outcomeCode, 'result_available_in_only_chat_session');
  const nextDispatcher = new EventEmitter(); nextDispatcher.enqueueTasks = () => { throw new Error('must not retry'); };
  const next = new ForAiFeedbackInbox({ dataDir: data, dispatcher: nextDispatcher, connectionDir: connector, projects: { for_ai: project } });
  assert.equal(next.entries[key].status, 'completed');
  assert.equal(next.status(request(token), id).outcomeCode, 'result_available_in_only_chat_session');
  assert.equal(next.status(request(token), id).sessionId, 'ses_forai_result');
  assert.equal(next.submit(request(token), payload(id)).duplicate, true);
  assert.equal(next.entries[key].status, 'completed');
});

test('blocked, failed, and interrupted receipts expose safe next-step codes without raw task reasons', () => {
  const { inbox, dispatcher, token, data, project, connector } = setup('outcomes');
  const blockedId = '34e8e165-58c1-46c4-a54a-e8cc7d0ab01a';
  const blockedTask = inbox.submit(request(token), payload(blockedId));
  dispatcher.emit('worker_blocked', { task: { ...dispatcher.last[0], blockReason: 'private path /Users/example/secret requires approval' } });
  assert.equal(inbox.status(request(token), blockedId).outcomeCode, 'blocked_requires_owner_review');
  assert.equal(JSON.stringify(inbox.status(request(token), blockedId)).includes('/Users/example/secret'), false);

  const failedId = '7a133ca7-ae36-4a69-bdb4-55bd17bb4bc8';
  inbox.submit(request(token), payload(failedId));
  dispatcher.emit('worker_failed', { task: { ...dispatcher.last[0], error: 'provider token private detail' } });
  const failedStatus = inbox.status(request(token), failedId);
  assert.equal(failedStatus.outcomeCode, 'failed_requires_review');
  assert.equal(JSON.stringify(failedStatus).includes('provider token'), false);

  const diagnosticId = '83a410df-c275-4fd6-8a7e-304c34508aaf';
  inbox.submit(request(token), payload(diagnosticId));
  dispatcher.emit('worker_failed', { task: { ...dispatcher.last[0] }, error: new Error('All eligible provider tiers failed. Provider attempts: [{"category":"provider_failure","provider":"account-router","model":"auto","rank":1,"code":"provider_error","private":"must not leak"}]') });
  const diagnostic = inbox.status(request(token), diagnosticId);
  assert.deepEqual(diagnostic.failureDiagnostic, {
    automaticRetry: false,
    manualReviewRequired: true,
    attempts: [{ category: 'provider_failure', provider: 'account-router', rank: 1 }]
  });
  assert.equal(JSON.stringify(diagnostic).includes('must not leak'), false);
  const reloadedInbox = new ForAiFeedbackInbox({
    dataDir: data,
    dispatcher: new EventEmitter(),
    connectionDir: connector,
    projects: { for_ai: project }
  });
  assert.deepEqual(reloadedInbox.status(request(token), diagnosticId).failureDiagnostic, diagnostic.failureDiagnostic);

  const interruptedId = '73ac28d4-b32f-4516-bef7-077cbef6f246';
  inbox.submit(request(token), payload(interruptedId));
  const restarted = new EventEmitter(); restarted.enqueueTasks = () => { throw new Error('must not retry'); };
  const resumed = new ForAiFeedbackInbox({
    dataDir: inbox.file.replace(/\/for-ai-feedback-inbox\.json$/, ''),
    dispatcher: restarted,
    connectionDir: inbox.connectionDir,
    projects: { for_ai: path.join(path.dirname(inbox.connectionDir), 'project') }
  });
  assert.equal(resumed.status(request(token), interruptedId).outcomeCode, 'interrupted_not_retried_after_restart');
});

test('feedback mode is a shared setting limited to auto/inbox and survives a new inbox instance', () => {
  const { inbox, data, connector } = setup('mode');
  assert.equal(inbox.getFeedbackMode(), 'auto');
  assert.equal(inbox.setFeedbackMode('inbox'), 'inbox');
  assert.equal((fs.statSync(path.join(data, 'for-ai-feedback-mode.json'))).mode & 0o077, 0);
  /* CUT */ /*
*/
// LINE
  assert.throws(() => inbox.setFeedbackMode('everything'), /invalid_request/);
  const again = new ForAiFeedbackInbox({ dataDir: data, dispatcher: inbox.dispatcher, connectionDir: connector, projects: {} });
  assert.equal(again.getFeedbackMode(), 'inbox');
  assert.equal(again.localStatusSummary().feedbackMode, 'inbox');
});

test('inbox mode retains accepted feedback without enqueuing and processQueued enqueues item once', () => {
  const { inbox, dispatcher, token, data } = setup('inbox-mode-test');
  inbox.setFeedbackMode('inbox');
  const id = '11111111-2222-3333-4444-555555555555';
  dispatcher.last = undefined;
  const res = inbox.submit(request(token), payload(id, '[긴급] Inbox mode test feedback'));
  assert.equal(res.status, 'queued');
  assert.equal(res.duplicate, false);
  assert.equal(dispatcher.last, undefined);
  assert.equal(inbox.status(request(token), id).outcomeCode, 'awaiting_execution');
  assert.equal(fs.readFileSync(path.join(data, 'for-ai-feedback-inbox.json'), 'utf8').includes('Inbox mode test feedback'), false);

  const processed = inbox.processQueued(res.receiptId);
  assert.equal(processed.enqueued, true);
  assert.equal(dispatcher.last.length, 1);
  assert.equal(dispatcher.last[0].id, res.taskId);
  assert.equal(dispatcher.last[0].forAiReceiptKey, res.receiptId);
  assert.equal(dispatcher.last[0].priority, 100);

  const processedAgain = inbox.processQueued(res.receiptId);
  assert.equal(processedAgain.enqueued, true);
  assert.equal(dispatcher.last.length, 1);
});

test('status summary counts in-progress receipts as active', () => {
  const { inbox } = setup('in-progress-status');
  const now = new Date().toISOString();
  inbox.entries['11111111-2222-3333-4444-555555555555'] = {
    feedbackId: '11111111-2222-3333-4444-555555555555',
    taskId: 'forai_11111111111111111111111111111111',
    project: 'for_ai',
    status: 'in_progress',
    outcomeCode: 'awaiting_execution',
    createdAt: now,
    updatedAt: now
  };

  const summary = inbox.localStatusSummary();
  assert.equal(summary.counts.in_progress, 1);
  assert.equal(summary.recentEntries[0].status, 'in_progress');
});

test('inbox mode persists the original payload through dispatch so auto promotion can use it', () => {
  const { inbox, dispatcher, token, data, connector, project } = setup('inbox-durable-test');
  inbox.setFeedbackMode('inbox');
  const id = '22222222-3333-4444-5555-666666666666';
  const secretMessage = 'Synthetic test secret payload for durable dispatch 12345';
  const res = inbox.submit(request(token), payload(id, secretMessage));
  assert.equal(res.status, 'queued');
  assert.equal(res.duplicate, false);

  // Status and receipt store must never contain the raw payload message
  const statusRes = inbox.status(request(token), id);
  assert.equal(statusRes.outcomeCode, 'awaiting_execution');
  assert.equal(JSON.stringify(res).includes(secretMessage), false);
  assert.equal(JSON.stringify(statusRes).includes(secretMessage), false);
  const inboxStore = fs.readFileSync(path.join(data, 'for-ai-feedback-inbox.json'), 'utf8');
  assert.equal(inboxStore.includes(secretMessage), false);

  // Check payload file permissions (0600)
  const payloadPath = path.join(data, 'for-ai-inbox-payloads', `${res.receiptId}.json`);
  assert.equal(fs.existsSync(payloadPath), true);
  const stat = fs.statSync(payloadPath);
  assert.equal(stat.mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(payloadPath, 'utf8').includes(secretMessage), true);

  // Restart inbox instance with fresh dispatcher: verify durability across restart
  const newDispatcher = new EventEmitter();
  newDispatcher.enqueueTasks = tasks => { newDispatcher.last = tasks; return tasks; };
  const restartedInbox = new ForAiFeedbackInbox({
    dataDir: data,
    dispatcher: newDispatcher,
    connectionDir: connector,
    projects: { for_ai: project }
  });

  // Verify status remains queued and awaiting_execution after restart
  const statusAfterRestart = restartedInbox.status(request(token), id);
  assert.equal(statusAfterRestart.status, 'queued');
  assert.equal(statusAfterRestart.outcomeCode, 'awaiting_execution');

  // Idempotent duplicate submit after restart returns duplicate: true without overwriting or enqueuing
  const dupRes = restartedInbox.submit(request(token), payload(id, secretMessage));
  assert.equal(dupRes.duplicate, true);
  assert.equal(newDispatcher.last, undefined);

  // Conflicting message for the same feedbackId throws 409
  assert.throws(() => restartedInbox.submit(request(token), payload(id, 'conflicting fake message')), error => error.statusCode === 409);

  // Process queued from the restarted instance
  const processed = restartedInbox.processQueued(res.receiptId);
  assert.equal(processed.enqueued, true);
  assert.equal(newDispatcher.last.length, 1);
  assert.equal(newDispatcher.last[0].id, res.taskId);
  assert.equal(newDispatcher.last[0].prompt.includes(secretMessage), true);

  // Keep the private payload until the exploration/promotion lifecycle is terminal.
  assert.equal(fs.existsSync(payloadPath), true);
  assert.equal(restartedInbox._readInboxPayload(res.receiptId), secretMessage);

  // Idempotent reprocessing: processQueued again returns already enqueued without dispatching again
  const reprocessed = restartedInbox.processQueued(res.receiptId);
  assert.equal(reprocessed.enqueued, true);
  assert.equal(newDispatcher.last.length, 1);
});

test('processQueued fails closed on missing, corrupted, or invalid payload envelope and recovers on identical resubmit', () => {
  const { inbox, dispatcher, token, data, project, connector } = setup('fail-closed-test');
  inbox.setFeedbackMode('inbox');
  const id = '33333333-4444-5555-6666-777777777777';
  const secretMessage = 'Synthetic test message for fail closed check';
  const res = inbox.submit(request(token), payload(id, secretMessage));
  assert.equal(res.status, 'queued');
  assert.equal(res.duplicate, false);

  const payloadPath = path.join(data, 'for-ai-inbox-payloads', `${res.receiptId}.json`);
  assert.equal(fs.existsSync(payloadPath), true);

  // 1. Missing payload file test
  fs.unlinkSync(payloadPath);
  dispatcher.last = undefined;
  assert.throws(() => inbox.processQueued(res.receiptId), error => {
    return error.message === 'payload_unavailable' && error.statusCode === 422;
  });
  // Dispatcher must NOT be called, entry must remain queued and not enqueued
  assert.equal(dispatcher.last, undefined);
  const statusAfterMissing = inbox.status(request(token), id);
  assert.equal(statusAfterMissing.status, 'queued');
  assert.equal(statusAfterMissing.outcomeCode, 'awaiting_execution');
  assert.equal(inbox.entries[res.receiptId].enqueued, undefined);
  assert.equal(inbox.entries[res.receiptId].inboxQueued, true);

  // 2. Corrupted payload file test (invalid JSON)
  fs.writeFileSync(payloadPath, '{ corrupt json', { mode: 0o600 });
  assert.throws(() => inbox.processQueued(res.receiptId), error => {
    return error.message === 'payload_unavailable' && error.statusCode === 422;
  });
  assert.equal(dispatcher.last, undefined);
  assert.equal(inbox.entries[res.receiptId].enqueued, undefined);

  // 3. Invalid payload envelope: mismatched receiptId
  fs.writeFileSync(payloadPath, JSON.stringify({ version: 1, receiptId: 'wrong-receipt-id', message: secretMessage }), { mode: 0o600 });
  assert.throws(() => inbox.processQueued(res.receiptId), error => {
    return error.message === 'payload_unavailable' && error.statusCode === 422;
  });
  assert.equal(dispatcher.last, undefined);

  // 4. Invalid payload envelope: wrong version
  fs.writeFileSync(payloadPath, JSON.stringify({ version: 2, receiptId: res.receiptId, message: secretMessage }), { mode: 0o600 });
  assert.throws(() => inbox.processQueued(res.receiptId), error => {
    return error.message === 'payload_unavailable' && error.statusCode === 422;
  });
  assert.equal(dispatcher.last, undefined);

  // 5. Insecure permissions (e.g. world-readable 0o666)
  fs.writeFileSync(payloadPath, JSON.stringify({ version: 1, receiptId: res.receiptId, message: secretMessage }), { mode: 0o666 });
  fs.chmodSync(payloadPath, 0o666);
  assert.throws(() => inbox.processQueued(res.receiptId), error => {
    return error.message === 'payload_unavailable' && error.statusCode === 422;
  });
  assert.equal(dispatcher.last, undefined);

  // 6. Conflicting message resubmit for the same feedbackId throws 409 and does NOT overwrite
  assert.throws(() => inbox.submit(request(token), payload(id, 'different conflicting fake content')), error => error.statusCode === 409);
  assert.equal(dispatcher.last, undefined);

  // 7. Identical resubmit recovers the payload file atomically and returns duplicate: true
  // Even if payload file was corrupted/missing, identical resubmit restores it safely
  fs.unlinkSync(payloadPath);
  const recoveryRes = inbox.submit(request(token), payload(id, secretMessage));
  assert.equal(recoveryRes.duplicate, true);
  assert.equal(recoveryRes.status, 'queued');
  assert.equal(fs.existsSync(payloadPath), true);
  const recoveredStat = fs.statSync(payloadPath);
  assert.equal(recoveredStat.mode & 0o777, 0o600);
  assert.equal(dispatcher.last, undefined);

  // 8. Subsequent dispatch succeeds cleanly
  const processed = inbox.processQueued(res.receiptId);
  assert.equal(processed.enqueued, true);
  assert.equal(dispatcher.last.length, 1);
  assert.equal(dispatcher.last[0].id, res.taskId);
  assert.equal(dispatcher.last[0].prompt.includes(secretMessage), true);
  assert.equal(fs.existsSync(payloadPath), true);

  // 9. Status and receipt store remain masked without PII
  const finalStatus = inbox.status(request(token), id);
  assert.equal(JSON.stringify(finalStatus).includes(secretMessage), false);
  const inboxStore = fs.readFileSync(path.join(data, 'for-ai-feedback-inbox.json'), 'utf8');
  assert.equal(inboxStore.includes(secretMessage), false);
});

test('auto mode persists the original request privately and duplicate submission keeps it recoverable', () => {
  const { inbox, dispatcher, token, data } = setup('auto-duplicate-request-payload');
  assert.equal(inbox.getFeedbackMode(), 'auto');
  const id = '11111111-2222-3333-4444-555555555555';
  const secretMessage = 'Secret message for auto mode duplication test';
  const first = inbox.submit(request(token), payload(id, secretMessage));
  assert.equal(first.status, 'queued');
  assert.equal(first.duplicate, false);

  const payloadPath = path.join(data, 'for-ai-inbox-payloads', `${first.receiptId}.json`);
  assert.equal(fs.existsSync(payloadPath), true);
  assert.equal(inbox._readInboxPayload(first.receiptId), secretMessage);
  assert.equal(fs.statSync(payloadPath).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(path.join(data, 'for-ai-feedback-inbox.json'), 'utf8').includes(secretMessage), false);

  // Duplicate identical resubmit in auto mode
  const duplicate = inbox.submit(request(token), payload(id, secretMessage));
  assert.equal(duplicate.duplicate, true);
  assert.equal(fs.existsSync(payloadPath), true);

  // Digest mismatch throws 409 and does not create payload file
  assert.throws(() => inbox.submit(request(token), payload(id, 'differing content')), error => error.statusCode === 409);
  assert.equal(fs.existsSync(payloadPath), true);
});

test('inbox payload survives enqueue and is removed only after an implementation result', () => {
  const { inbox, dispatcher, token, data } = setup('enqueued-payload-lifecycle');
  inbox.setFeedbackMode('inbox');
  const id1 = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const msg1 = 'Message for already enqueued inbox item';
  const res1 = inbox.submit(request(token), payload(id1, msg1));
  assert.equal(res1.status, 'queued');

  const payloadPath1 = path.join(data, 'for-ai-inbox-payloads', `${res1.receiptId}.json`);
  assert.equal(fs.existsSync(payloadPath1), true);

  // Process item to enqueued state while retaining the source for post-exploration promotion.
  const processed = inbox.processQueued(res1.receiptId);
  assert.equal(processed.enqueued, true);
  assert.equal(fs.existsSync(payloadPath1), true);
  assert.equal(inbox.entries[res1.receiptId].enqueued, true);
  assert.equal(inbox.entries[res1.receiptId].inboxQueued, undefined);

  // Duplicate resubmit of an in-flight item preserves the original payload.
  const dup1 = inbox.submit(request(token), payload(id1, msg1));
  assert.equal(dup1.duplicate, true);
  assert.equal(fs.existsSync(payloadPath1), true);

  dispatcher.emit('worker_completed', {
    task: { id: res1.taskId, forAiReceiptKey: res1.receiptId,
      executionEvidence: { successfulCount: 1, toolNames: ['read_file'] } }
  });
  assert.equal(inbox.entries[res1.receiptId].analysisOnly, true);
  assert.equal(fs.existsSync(payloadPath1), true);

  dispatcher.emit('worker_completed', {
    task: { id: res1.taskId, forAiReceiptKey: res1.receiptId,
      executionEvidence: { successfulCount: 2, toolNames: ['edit_file', 'exec_command'] } }
  });
  assert.equal(inbox.entries[res1.receiptId].implementationCompleted, true);
  assert.equal(fs.existsSync(payloadPath1), false);

  const dupCompleted = inbox.submit(request(token), payload(id1, msg1));
  assert.equal(dupCompleted.duplicate, true);
  assert.equal(dupCompleted.status, 'completed');
  assert.equal(fs.existsSync(payloadPath1), false);
});

test('duplicate submission restores the original request for a legacy skipped analysis-only receipt', () => {
  const { inbox, dispatcher, token, data } = setup('legacy-promoter-request-recovery');
  const id = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
  const message = 'Fix the requested For AI issue and add a regression test';
  const submitted = inbox.submit(request(token), payload(id, message));
  const entry = inbox.entries[submitted.receiptId];
  const payloadPath = path.join(data, 'for-ai-inbox-payloads', `${submitted.receiptId}.json`);

  fs.unlinkSync(payloadPath); // Represents an older auto-mode receipt created before request persistence.
  entry.status = 'completed';
  entry.analysisOnly = true;
  entry.implementationCompleted = false;
  entry.promoterVersion = 2;
  entry.promotionStatus = 'skipped';
  entry.promotionReason = 'original_request_missing';
  inbox._save();

  const duplicate = inbox.submit(request(token), payload(id, message));
  assert.equal(duplicate.duplicate, true);
  assert.equal(fs.existsSync(payloadPath), true);
  assert.equal(inbox._readInboxPayload(submitted.receiptId), message);
  assert.equal(dispatcher.last.length, 1); // Repairing the receipt does not duplicate the active task.
});

test('pending inbox duplicate resubmission recovers missing payload file', () => {
  const { inbox, token, data } = setup('pending-payload-recovery');
  inbox.setFeedbackMode('inbox');
  const id = '77777777-8888-9999-aaaa-bbbbbbbbbbbb';
  const msg = 'Pending payload recovery message';
  const res = inbox.submit(request(token), payload(id, msg));
  assert.equal(res.status, 'queued');

  const payloadPath = path.join(data, 'for-ai-inbox-payloads', `${res.receiptId}.json`);
  assert.equal(fs.existsSync(payloadPath), true);

  // Simulate missing payload file while entry is still pending in inbox
  fs.unlinkSync(payloadPath);
  assert.equal(fs.existsSync(payloadPath), false);

  // Identical resubmit recovers the payload file
  const dup = inbox.submit(request(token), payload(id, msg));
  assert.equal(dup.duplicate, true);
  assert.equal(dup.status, 'queued');
  assert.equal(fs.existsSync(payloadPath), true);
  assert.equal(inbox._readInboxPayload(res.receiptId), msg);
});

test('explicitly authorized implementation task is created with scoped project root, exact paths, and verified completion safeguards', () => {
  /* MARKER_14 */
  const { inbox, dispatcher, token, data, project } = setup('impl-task-safeguards', { detox: true, pomodoro: true });
  const id = '88888888-9999-aaaa-bbbb-cccccccccccc';
  const res = inbox.submit(request(token), { ...payload(id, '[P0] Implement requested bugfix'), accountRouterModelSelection: 'gpt-6-luna' });
  assert.equal(res.status, 'queued');

  // Ordinary triage remains read-only
  assert.deepEqual(inbox.dispatcher.last[0].allowedTools, ['read_file', 'list_files', 'search_files']);

  // Disallow outside paths or empty paths
  assert.throws(() => inbox.createImplementationTask({ receiptId: res.receiptId, allowedPaths: [] }), error => error.statusCode === 400);
  assert.throws(() => inbox.createImplementationTask({ receiptId: res.receiptId, allowedPaths: ['../outside.js'] }), error => error.statusCode === 400);
  assert.throws(() => inbox.createImplementationTask({ receiptId: res.receiptId, allowedPaths: ['/etc/passwd'] }), error => error.statusCode === 400);

  // Explicitly scoped implementation task creation
  const implTask = inbox.createImplementationTask({
    receiptId: res.receiptId,
    allowedPaths: ['src/core/feature.js', 'tests/feature.test.js']
  });

  assert.equal(implTask.id.startsWith('impl_'), true);
  assert.equal(implTask.forAiProject, 'for_ai');
  assert.equal(implTask.workspaceDir, fs.realpathSync(project));
  assert.deepEqual(implTask.allowedPaths, ['src/core/feature.js', 'tests/feature.test.js']);
  assert.deepEqual(implTask.allowedTools, ['read_file', 'list_files', 'search_files', 'edit_file', 'exec_command']);
  assert.equal(implTask.priority, 100);
  assert.equal(dispatcher.lastContext.accountRouterModelSelection, 'gpt-6-luna');

  // Completion requires valid lease/ownership check and test evidence
  assert.throws(() => inbox.reportImplementationComplete({ receiptId: res.receiptId }), error => error.statusCode === 412);
  assert.throws(() => inbox.reportImplementationComplete({
    receiptId: res.receiptId,
    leaseEvidence: { kind: 'edit-path lease conflict check only', status: 'conflict' }
  }), error => error.statusCode === 412);
  assert.throws(() => inbox.reportImplementationComplete({
    receiptId: res.receiptId,
    leaseEvidence: { kind: 'edit-path lease conflict check only', status: 'no-agent-coord-conflict' },
    testEvidence: { exitCode: 1, stdout: 'tests failed' }
  }), error => error.statusCode === 412);

  // Missing taskRegistryState is rejected and recorded as unverified
  const goodLease = { kind: 'edit-path lease conflict check only', status: 'no-agent-coord-conflict' };
  const goodTest = { exitCode: 0, stdout: 'pass 1' };
  assert.throws(() => inbox.reportImplementationComplete({ receiptId: res.receiptId, leaseEvidence: goodLease, testEvidence: goodTest }), error => error.statusCode === 412);
  assert.equal(inbox.entries[res.receiptId].implementationEvidence.state, 'unverified');
  assert.notEqual(inbox.entries[res.receiptId].status, 'completed');
  // Forged evidence: registry state claims completion but dispatcher has no matching record
  const ownedPaths = ['src/core/feature.js', 'tests/feature.test.js'];
  const claimed = { taskId: implTask.id, status: 'completed', changedPaths: ownedPaths };
  assert.throws(() => inbox.reportImplementationComplete({ receiptId: res.receiptId, leaseEvidence: goodLease, testEvidence: goodTest, taskRegistryState: claimed }), error => error.statusCode === 412);
  const registryRecord = { taskId: implTask.id, status: 'completed', changedPaths: ownedPaths, leaseEvidence: goodLease, testEvidence: { exitCode: 0, passed: true, stdout: 'pass 1' } };
  dispatcher.getTaskRecord = () => ({ ...registryRecord, testEvidence: { exitCode: 1, passed: false, stdout: 'fail 1' } });
  assert.throws(() => inbox.reportImplementationComplete({ receiptId: res.receiptId, leaseEvidence: goodLease, testEvidence: goodTest, taskRegistryState: claimed }), error => error.statusCode === 412);
  dispatcher.getTaskRecord = () => ({ ...registryRecord, changedPaths: ['src/other.js'] });
  assert.throws(() => inbox.reportImplementationComplete({ receiptId: res.receiptId, leaseEvidence: goodLease, testEvidence: goodTest, taskRegistryState: claimed }), error => error.statusCode === 412);
  dispatcher.getTaskRecord = () => registryRecord;
  assert.equal(inbox.entries[res.receiptId].status, 'queued');

  // Successfully complete only when evidence matches the registry record
  const completion = inbox.reportImplementationComplete({
    receiptId: res.receiptId,
    leaseEvidence: goodLease,
    testEvidence: goodTest,
    taskRegistryState: claimed
  });
  assert.equal(completion.status, 'completed');
  assert.equal(completion.outcomeCode, 'result_available_in_only_chat_session');
  assert.equal(inbox.entries[res.receiptId].status, 'completed');
  assert.equal(inbox.entries[res.receiptId].implementationEvidence.verifiedTest, true);
  assert.equal(inbox.entries[res.receiptId].implementationEvidence.leaseChecked, true);

  // Verification 1: ParallelDispatcher enqueue contract compliance (files, forAiProject, repositoryPath)
  assert.equal(dispatcher.last[0].id, implTask.id);
  assert.equal(dispatcher.last[0].forAiProject, 'for_ai');
  assert.equal(dispatcher.last[0].repositoryPath, fs.realpathSync(project));
  assert.deepEqual(dispatcher.last[0].files, ['src/core/feature.js', 'tests/feature.test.js']);

  // Verification 2: taskRegistryState and unverified test evidence checks
  assert.throws(() => inbox.reportImplementationComplete({
    receiptId: res.receiptId,
    leaseEvidence: { kind: 'edit-path lease conflict check only', status: 'no-agent-coord-conflict' },
    testEvidence: { exitCode: 0, stdout: 'pass 1' },
    taskRegistryState: { status: 'failed', taskId: implTask.id }
  }), error => error.statusCode === 412);

  assert.throws(() => inbox.reportImplementationComplete({
    receiptId: res.receiptId,
    leaseEvidence: { kind: 'edit-path lease conflict check only', status: 'no-agent-coord-conflict' },
    testEvidence: { exitCode: 0, stdout: 'random log without verification markers' }
  }), error => error.statusCode === 412);

  // Verification 3: Windows handoff - drive file exists without receiver ACK cannot complete
  assert.throws(() => inbox.reportImplementationComplete({
    receiptId: res.receiptId,
    leaseEvidence: { kind: 'edit-path lease conflict check only', status: 'no-agent-coord-conflict' },
    testEvidence: { exitCode: 0, stdout: 'pass 1' },
    handoffReceipt: { driveFileExists: true, receiverAck: false }
  }), error => error.statusCode === 412);

  // Verification 4: Manual run trigger & already processed duplicate check
  inbox.setFeedbackMode('inbox');
  const manualId = '77777777-8888-9999-aaaa-bbbbccccdddd';
  const inboxRes = inbox.submit(request(token), payload(manualId, 'Queue inbox bug'));
  assert.equal(inboxRes.status, 'queued');
  assert.equal(inbox.entries[inboxRes.receiptId].inboxQueued, true);

  const manualRun = inbox.executeManualPending({ promptText: 'For AI에 쌓인 것 진행해' });
  assert.equal(manualRun.status, 'success');
  assert.equal(manualRun.manualTrigger, true);
  assert.equal(manualRun.provider, 'antigravity-flash-med');
  assert.equal(manualRun.dispatchedCount, 1);
  assert.equal(inbox.entries[inboxRes.receiptId].enqueued, true);

  // Verification 5: Repeated feedback ID returns already stored receipt; fresh detox and pomodoro (RiseSync text) are queued
  const repeatedRes = inbox.submit(request(token), payload(manualId, 'Queue inbox bug'));
  assert.equal(repeatedRes.status, 'queued');
  assert.equal(repeatedRes.duplicate, true);
  assert.equal(repeatedRes.receiptId, inboxRes.receiptId);

  const detoxId = '901890e0-1111-2222-3333-444455556666';
  const detoxRes = inbox.submit(request(token), { feedbackId: detoxId, project: 'detox', message: 'Prior task' });
  assert.equal(detoxRes.status, 'queued');
  assert.equal(detoxRes.duplicate, false);
  assert.equal(detoxRes.alreadyCompleted, undefined);

  const pomodoroId = '12345678-0000-0000-0000-000000000000';
  const pomodoroRes = inbox.submit(request(token), { feedbackId: pomodoroId, project: 'pomodoro', message: 'Fix RiseSync sync issue' });
  assert.equal(pomodoroRes.status, 'queued');
  assert.equal(pomodoroRes.duplicate, false);
  assert.equal(pomodoroRes.alreadyCompleted, undefined);

  const manualRun2 = inbox.executeManualPending({ promptText: '진행해' });
  assert.equal(manualRun2.status, 'success');
  assert.equal(manualRun2.dispatchedCount, 2);
  assert.equal(Boolean(inbox), true);
});

test('worker completion does not mark an implementation receipt done before implementation evidence is accepted', () => {
  const { inbox, dispatcher, token } = setup('completion-review-gate');
  const accepted = inbox.submit(request(token), payload('f2bc46d3-13e3-47cf-9dca-22d8c28218c1', 'Implement and test this fix'));
  const entry = inbox.entries[accepted.receiptId];
  const task = inbox.createImplementationTask({ receiptId: accepted.receiptId, allowedPaths: ['src/fix.js'] });

  dispatcher.emit('worker_completed', { task: {
    ...task,
    title: 'For AI implementation',
    executionEvidence: { toolNames: ['edit_file', 'exec_command'], successfulCount: 2 }
  } });

  assert.equal(entry.status, 'running');
  assert.equal(entry.outcomeCode, 'implementation_review_pending');
  assert.equal(entry.implementationCompleted, false);
  assert.equal(entry.implementationReviewPending, true);
  assert.equal(fs.existsSync(inbox._payloadFile(accepted.receiptId)), true);
});

test('ForAiFeedbackInbox enforces end-to-end verification and session protection across submit, queued, and implementation prompts', () => {
  const { inbox, dispatcher, token } = setup('e2e-policy-prompts');
  const accepted = inbox.submit(request(token), payload('e2e00001-13e3-47cf-9dca-22d8c28218c1', 'Fix app end to end'));
  const submitPrompt = dispatcher.last[0].prompt;
  assert.match(submitPrompt, /빌드·설치\/적용·실행 확인까지 일괄 진행/);
  assert.match(submitPrompt, /Mac 소스 구현·단위 테스트·빌드·설치\/적용·실행 확인까지 완료되면 Mac 범위 완료/);
  assert.match(submitPrompt, /실제 앱 반영을 확인하기 전에는 완료라고 표현하지 마세요/);
  assert.match(submitPrompt, /사용자 세션 데이터 보호와 검증된 격리 실행 경로를 우선 적용/);

  const implTask = inbox.createImplementationTask({ receiptId: accepted.receiptId, allowedPaths: ['src/fix.js'] });
  assert.match(implTask.prompt, /빌드·설치\/적용·실행 확인까지 일괄 진행/);
  assert.match(implTask.prompt, /사용자 세션 데이터 보호와 검증된 격리 실행 경로를 우선 적용/);

  inbox.setFeedbackMode('inbox');
  const queued = inbox.submit(request(token), payload('e2e00002-13e3-47cf-9dca-22d8c28218c1', 'Queued fix'));
  inbox.executeManualPending({ feedbackId: queued.receiptId, promptText: 'For AI에 쌓인 것 진행해' });
  const queuedPrompt = dispatcher.last[0].prompt;
  assert.match(queuedPrompt, /빌드·설치\/적용·실행 확인까지 일괄 진행/);
  assert.match(queuedPrompt, /사용자 세션 데이터 보호와 검증된 격리 실행 경로를 우선 적용/);
});
