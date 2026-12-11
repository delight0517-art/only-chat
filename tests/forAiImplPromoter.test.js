'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const PROMOTER_BIN = '/Users/test-user/appDev/note_app_memo/22appmemosquare/tools/for-ai-bridge/bin/for_ai_impl_promoter';

test('Rust for_ai_impl_promoter extracts verified target paths and rejects forbidden/missing files', () => {
  assert.equal(fs.existsSync(PROMOTER_BIN), true, 'compiled Rust binary must exist');
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'forai-impl-promoter-'));
  try {
    fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmpRepo, 'node_modules/evil'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'src/main.swift'), '// swift\n');
    fs.writeFileSync(path.join(tmpRepo, 'node_modules/evil/index.js'), '// ignored\n');

    const sessionText = `Inspected src/main.swift:22, ignored node_modules/evil/index.js and src/missing.swift.`;
    const out = execFileSync(PROMOTER_BIN, [
      '--project', 'focus_fence',
      '--repo-root', tmpRepo,
      '--max-paths', '5'
    ], { input: sessionText, encoding: 'utf8' });

    const plan = JSON.parse(out);
    assert.equal(plan.eligible, true);
    assert.deepEqual(plan.allowedPaths, ['src/main.swift']);
    assert.equal(plan.rejectedPaths.includes('node_modules/evil/index.js'), true);

    const emptyOut = execFileSync(PROMOTER_BIN, [
      '--project', 'focus_fence',
      '--repo-root', tmpRepo
    ], { input: 'No valid paths in src/missing_only.js', encoding: 'utf8' });
    const emptyPlan = JSON.parse(emptyOut);
    assert.equal(emptyPlan.eligible, false);
    assert.equal(emptyPlan.reason, 'no_verified_target_paths');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('auto-mode feedback preserves its original request and retries promotion after a legacy missing-payload skip', async () => {
  const { DesktopServer } = require('../src/ui/desktop/server');
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'forai-srv-data-'));
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'forai-srv-repo-'));
  let server = null;
  try {
    fs.mkdirSync(path.join(tmpRepo, 'Features/Feedback'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'Features/Feedback/FeedbackService.swift'), '// swift\n');
    execFileSync('git', ['init'], { cwd: tmpRepo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRepo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpRepo });
    execFileSync('git', ['add', '.'], { cwd: tmpRepo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo });

    fs.writeFileSync(path.join(tmpData, 'for-ai-projects.json'), JSON.stringify({ risesync: tmpRepo }), { mode: 0o600 });
    const testToken = 'a'.repeat(64);
    fs.writeFileSync(path.join(tmpData, 'for-ai-connector.json'), JSON.stringify({
      paired: true,
      enabled: true,
      mode: 'auto',
      scopes: ['risesync'],
      cloudIdentity: { cloudUserId: 'u_test' },
      token: testToken
    }), { mode: 0o600 });

    server = new DesktopServer({ port: 0, dataDir: tmpData, isolated: false, enableSchedules: false });
    const enqueued = [];
    server.engine.dispatcher.enqueueTasks = (tasks, opts) => {
      enqueued.push({ tasks, opts });
      return tasks;
    };
    server.engine._startManagerLeaseRenewal = () => {};
    server.forAiInbox.gptNotifier.sendAutoStartNotice = async () => ({});

    const sid = 'ses_test_promo_01';
    fs.mkdirSync(path.join(tmpData, 'sessions'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpData, 'sessions', `${sid}.jsonl`),
      `${JSON.stringify({ message: 'Found deprecation in `FeedbackService.swift`: fix authorizationStatus.' })}\n`
    );

    const feedbackId = 'abcdef12-3456-7890-abcd-ef1234567890';
    const originalRequest = 'FeedbackService.swift의 authorizationStatus 처리를 수정하고 회귀 테스트를 추가하세요.';
    const submitted = server.forAiInbox.submit(
      { headers: { authorization: `Bearer ${testToken}` } },
      { feedbackId, project: 'risesync', message: originalRequest }
    );
    assert.equal(submitted.duplicate, false);
    const receiptId = submitted.receiptId;
    const entry = server.forAiInbox.entries[receiptId];
    assert.equal(server.forAiInbox._readInboxPayload(receiptId), originalRequest);
    assert.match(enqueued[0].tasks[0].prompt, /authorizationStatus 처리를 수정하고 회귀 테스트를 추가하세요/u);

    // Model the previous release: the first promoter skipped this analysis-only entry
    // after its payload had already been deleted.
    fs.unlinkSync(path.join(tmpData, 'for-ai-inbox-payloads', `${receiptId}.json`));
    Object.assign(entry, {
      status: 'completed',
      analysisOnly: true,
      implementationCompleted: false,
      sessionId: sid,
      promoterVersion: 2,
      promotionStatus: 'skipped',
      promotionReason: 'original_request_missing',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    server.forAiInbox._save();

    const stillMissingCount = await server._sweepPromotableForAiExplorations({ maxPromote: 3 });
    assert.equal(stillMissingCount, 0);
    const duplicate = server.forAiInbox.submit(
      { headers: { authorization: `Bearer ${testToken}` } },
      { feedbackId, project: 'risesync', message: originalRequest }
    );
    assert.equal(duplicate.duplicate, true);
    assert.equal(server.forAiInbox._readInboxPayload(receiptId), originalRequest);

    const promotedCount = await server._sweepPromotableForAiExplorations({ maxPromote: 3 });
    assert.equal(promotedCount, 1);

    const promotedEntry = server.forAiInbox.entries[receiptId];
    assert.equal(promotedEntry.promotionStatus, 'promoted');
    assert.equal(promotedEntry.status, 'running');
    assert.deepEqual(promotedEntry.implementationTask.allowedPaths, ['Features/Feedback/FeedbackService.swift']);
    assert.equal(enqueued.length, 2);
    assert.deepEqual(enqueued[1].tasks[0].files, ['Features/Feedback/FeedbackService.swift']);
    assert.match(enqueued[1].tasks[0].prompt, /authorizationStatus 처리를 수정하고 회귀 테스트를 추가하세요/u);
    assert.equal('targetFiles' in enqueued[1].tasks[0], false);
    const taskRecord = server.taskRegistryStore.getTask(promotedEntry.implementationTask.taskKey);
    assert.equal(Boolean(taskRecord), true);
    assert.equal(taskRecord.status, 'claimed');
  } finally {
    server?.stop?.();
    fs.rmSync(tmpData, { recursive: true, force: true });
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});
