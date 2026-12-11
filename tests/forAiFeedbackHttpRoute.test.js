'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { DesktopServer } = require('../src/ui/desktop/server.js');
const { ForAiFeedbackInbox } = require('../src/connectors/ForAiFeedbackInbox.js');

async function createFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-for-ai-http-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const connector = path.join(root, 'connector');
  const project = path.join(root, 'project');
  fs.mkdirSync(connector, { recursive: true, mode: 0o700 });
  fs.mkdirSync(project, { recursive: true, mode: 0o700 });

  const token = crypto.randomBytes(32).toString('hex');
  const connection = {
    paired: true,
    enabled: true,
    token,
    scopes: ['for_ai'],
    cloudIdentity: { username: 'test-owner', cloudUserId: 'test-user' }
  };
  fs.writeFileSync(path.join(connector, 'connection.json'), JSON.stringify(connection), { mode: 0o600 });
  fs.writeFileSync(path.join(connector, 'plugin.json'), JSON.stringify({ token }), { mode: 0o600 });

  const app = new DesktopServer({
    port: 0,
    isolated: true,
    dataDir: profile,
    workspaceDir: path.join(profile, 'workspace'),
    enableQuotaRefresh: false,
    enableSchedules: false
  });
  t.after(() => app.stop());

  const enqueued = [];
  const enqueuedContexts = [];
  app.engine.dispatcher.enqueueTasks = (tasks, context = {}) => {
    enqueued.push(...tasks);
    enqueuedContexts.push(context);
    return tasks;
  };
  app.forAiInbox = new ForAiFeedbackInbox({
    dataDir: app.dataDir,
    dispatcher: app.engine.dispatcher,
    connectionDir: connector,
    projects: { for_ai: project }
  });

  const { url } = await app.start();
  return { app, url, token, enqueued, enqueuedContexts, dataDir: app.dataDir, connector, project };
}

function feedback(feedbackId, message = 'Route integration check') {
  return { feedbackId, project: 'for_ai', message };
}

function headers(token, extra = {}) {
  return { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...extra };
}

test('For AI HTTP submit returns a durable receipt, deduplicates retries, and exposes authorized status', async t => {
  const fixture = await createFixture(t);
  const id = '49d51e8b-cf6e-4a89-bac7-744411c7c3ec';
  const message = 'Private test phrase that must not be stored in the receipt';

  const first = await fetch(`${fixture.url}/api/integrations/for-ai/feedback`, {
    method: 'POST', headers: headers(fixture.token), body: JSON.stringify(feedback(id, message))
  });
  const receipt = await first.json();
  assert.equal(first.status, 202);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.duplicate, false);
  assert.equal(receipt.status, 'queued');
  assert.equal(fixture.enqueued.length, 1);
  assert.equal(fixture.enqueuedContexts[0].accountRouterModelSelection, undefined);
  assert.equal(receipt.message, undefined);

  const duplicate = await fetch(`${fixture.url}/api/integrations/for-ai/feedback`, {
    method: 'POST', headers: headers(fixture.token), body: JSON.stringify(feedback(id, message))
  });
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json()).duplicate, true);
  assert.equal(fixture.enqueued.length, 1);

  const conflict = await fetch(`${fixture.url}/api/integrations/for-ai/feedback`, {
    method: 'POST', headers: headers(fixture.token), body: JSON.stringify(feedback(id, 'Different payload'))
  });
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { ok: false, error: 'id_conflict' });

  // Verify authorized status endpoint without exposing raw message
  const statusResponse = await fetch(`${fixture.url}/api/integrations/for-ai/feedback/${id}`, {
    headers: { authorization: `Bearer ${fixture.token}` }
  });
  assert.equal(statusResponse.status, 200);
  const status = await statusResponse.json();
  assert.equal(status.status, 'queued');
  assert.equal(status.receiptId, receipt.receiptId);
  assert.equal(status.message, undefined);

  fixture.app.engine.dispatcher.emit('worker_failed', {
    task: { ...fixture.enqueued[0] },
    error: new Error('All eligible provider tiers failed. Provider attempts: [{"category":"provider_failure","provider":"account-router","model":"private-model","rank":1,"private":"must not leak"}]')
  });
  const failedResponse = await fetch(`${fixture.url}/api/integrations/for-ai/feedback/${id}`, {
    headers: { authorization: `Bearer ${fixture.token}` }
  });
  const failedStatus = await failedResponse.json();
  assert.deepEqual(failedStatus.failureDiagnostic, {
    automaticRetry: false,
    manualReviewRequired: true,
    attempts: [{ category: 'provider_failure', provider: 'account-router', rank: 1 }]
  });
  assert.equal(JSON.stringify(failedStatus).includes('private-model'), false);
  assert.equal(JSON.stringify(failedStatus).includes('must not leak'), false);

  const stored = fs.readFileSync(path.join(fixture.dataDir, 'for-ai-feedback-inbox.json'), 'utf8');
  assert.equal(stored.includes(message), false);
  const errorLog = fs.readFileSync(path.join(fixture.dataDir, 'for-ai-errors.json'), 'utf8');
  assert.equal(errorLog.includes(message), false);
});

test('For AI batch ingest forwards the explicit Account Router model to Only Chat dispatch', async t => {
  const fixture = await createFixture(t);
  const response = await fetch(`${fixture.url}/api/forai-feedback/ingest`, {
    method: 'POST',
    headers: headers(fixture.token),
    body: JSON.stringify({
      source: 'forai-macos',
      items: [{
        id: 'forai-note-1', noteId: 'note-1', appId: 'for_ai', title: 'Router route',
        text: 'Route this request', accountRouterModelSelection: 'gpt-6-luna'
      }]
    })
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).added, 1);
  assert.equal(fixture.enqueuedContexts[0].accountRouterModelSelection, 'gpt-6-luna');
});

test('For AI HTTP routes reject unpaired requests, foreign origins, malformed input, and oversized bodies', async t => {
  const fixture = await createFixture(t);
  const id = 'e27ac24a-0fb3-427d-91e4-5c404201c888';

  const unauthorized = await fetch(`${fixture.url}/api/integrations/for-ai/feedback`, {
    method: 'POST', headers: headers('0'.repeat(64)), body: JSON.stringify(feedback(id))
  });
  assert.equal(unauthorized.status, 401);
  assert.deepEqual(await unauthorized.json(), { ok: false, error: 'unauthorized' });

  const foreignOrigin = await fetch(`${fixture.url}/api/integrations/for-ai/feedback`, {
    method: 'POST', headers: headers(fixture.token, { origin: 'https://untrusted.example' }), body: JSON.stringify(feedback(id))
  });
  assert.equal(foreignOrigin.status, 403);
  assert.deepEqual(await foreignOrigin.json(), { error: 'Only Chat 로컬 요청만 허용됩니다.' });

  const invalid = await fetch(`${fixture.url}/api/integrations/for-ai/feedback`, {
    method: 'POST', headers: headers(fixture.token), body: JSON.stringify({ ...feedback(id), project: 'detox' })
  });
  assert.equal(invalid.status, 403);
  assert.deepEqual(await invalid.json(), { ok: false, error: 'forbidden' });

  const oversized = await fetch(`${fixture.url}/api/integrations/for-ai/feedback`, {
    method: 'POST', headers: headers(fixture.token), body: JSON.stringify(feedback(id, 'x'.repeat(65 * 1024)))
  });
  assert.equal(oversized.status, 413);
  assert.deepEqual(await oversized.json(), { error: 'payload_too_large' });
  assert.equal(fixture.enqueued.length, 0);
});
