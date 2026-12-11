'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { ForAiDirectRunner, buildDirectPrompt, parseDirectFooter, parseChecklistItems } = require('../src/connectors/ForAiDirectRunner.js');
const { ForAiFeedbackInbox } = require('../src/connectors/ForAiFeedbackInbox.js');

function createFakeSpawn(handler) {
  return (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    Promise.resolve().then(() => handler(command, args, options, child));
    return child;
  };
}

function waitForEvent(emitter, eventName, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${eventName}`)), timeoutMs);
    emitter.once(eventName, payload => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

test('buildDirectPrompt and parseDirectFooter produce compact instructions and extract status/commit', () => {
  const prompt = buildDirectPrompt({
    projectName: 'Auto Pomodoro',
    projectRoot: '/tmp/pomodoro',
    feedbackText: 'Fix break timer transition',
    isJointWindows: true
  });
  assert.ok(prompt.length < 1500, 'direct prompt must stay compact');
  assert.match(prompt, /빌드·설치\/적용·실행 확인/);
  assert.match(prompt, /실제 앱 반영을 확인하기 전에는 요약·응답에 완료 표현을 쓰거나 완료/);
  assert.match(prompt, /사용자 세션 데이터 보호와 검증된 격리 실행 경로/);
  assert.match(prompt, /FOR_AI_RESULT: NEEDS_USER/);
  assert.match(prompt, /wake_lock_enabled/);
  assert.match(prompt, /agent-coord commit-slice/);
  assert.match(prompt, /\[Windows 반영 필요\]/);

  const parsed = parseDirectFooter('Done!\nFOR_AI_RESULT: PASS\nFOR_AI_COMMIT: a1b2c3d\nFOR_AI_SUMMARY: 브레이크 타이머 수정 완료', 0);
  assert.equal(parsed.status, 'PASS');
  assert.equal(parsed.commitSha, 'a1b2c3d');
  assert.equal(parsed.summary, '브레이크 타이머 수정 완료');

  const failed = parseDirectFooter('Oops\nFOR_AI_RESULT: FAIL\nFOR_AI_COMMIT: none\nFOR_AI_SUMMARY: 테스트 실패', 1);
  assert.equal(failed.status, 'FAIL');
  assert.equal(failed.commitSha, null);

  const missingFooter = parseDirectFooter('Edited file only', 0);
  assert.equal(missingFooter.status, 'FAIL');
  assert.match(missingFooter.summary, /FOR_AI_RESULT/);

  const unverifiedPass = parseDirectFooter('FOR_AI_RESULT: PASS\nFOR_AI_COMMIT: a1b2c3d\nFOR_AI_SUMMARY: 소스 수정 완료, 실제 앱 반영 미확인', 0);
  assert.equal(unverifiedPass.status, 'FAIL');
  assert.match(unverifiedPass.summary, /실제 앱 반영·검증 미완료/);

  const blockedPass = parseDirectFooter('FOR_AI_RESULT: PASS\nFOR_AI_COMMIT: none\nFOR_AI_SUMMARY: 코드 수정 후 설치 불가 상태', 0);
  assert.equal(blockedPass.status, 'NEEDS_USER');
  assert.match(blockedPass.summary, /실제 앱 반영·검증 미완료/);

  const sourceOnlyPass = parseDirectFooter('FOR_AI_RESULT: PASS\nFOR_AI_COMMIT: a1b2c3d\nFOR_AI_SUMMARY: 소스만 수정 완료', 0);
  assert.equal(sourceOnlyPass.status, 'FAIL');
  assert.match(sourceOnlyPass.summary, /실제 앱 반영·검증 미완료/);

  const skippedBuildPass = parseDirectFooter('FOR_AI_RESULT: PASS\nFOR_AI_COMMIT: a1b2c3d\nFOR_AI_SUMMARY: 빌드 생략 후 단위 테스트만 통과', 0);
  assert.equal(skippedBuildPass.status, 'FAIL');
  assert.match(skippedBuildPass.summary, /실제 앱 반영·검증 미완료/);

  const testOnlyPass = parseDirectFooter('FOR_AI_RESULT: PASS\nFOR_AI_COMMIT: a1b2c3d\nFOR_AI_SUMMARY: 단위 테스트만 통과', 0);
  assert.equal(testOnlyPass.status, 'FAIL');
  assert.match(testOnlyPass.summary, /실제 앱 반영·검증 미완료/);

  const beforeApplyPass = parseDirectFooter('FOR_AI_RESULT: PASS\nFOR_AI_COMMIT: a1b2c3d\nFOR_AI_SUMMARY: 설치 없이 완료 보고', 0);
  assert.equal(beforeApplyPass.status, 'FAIL');
  assert.match(beforeApplyPass.summary, /실제 앱 반영·검증 미완료/);

  const buildOnlyPass = parseDirectFooter('FOR_AI_RESULT: PASS\nFOR_AI_COMMIT: a1b2c3d\nFOR_AI_SUMMARY: 빌드만 완료', 0);
  assert.equal(buildOnlyPass.status, 'FAIL');
  assert.match(buildOnlyPass.summary, /실제 앱 반영·검증 미완료/);

  const pendingApplyPass = parseDirectFooter('FOR_AI_RESULT: PASS\nFOR_AI_COMMIT: a1b2c3d\nFOR_AI_SUMMARY: 소스 수정 및 설치 대기', 0);
  assert.equal(pendingApplyPass.status, 'FAIL');
  assert.match(pendingApplyPass.summary, /실제 앱 반영·검증 미완료/);

  const verifiedPass = parseDirectFooter('FOR_AI_RESULT: PASS\nFOR_AI_COMMIT: a1b2c3d\nFOR_AI_SUMMARY: 빌드·설치·실행 확인까지 완료', 0);
  assert.equal(verifiedPass.status, 'PASS');
  assert.equal(verifiedPass.summary, '빌드·설치·실행 확인까지 완료');
});

test('ForAiDirectRunner enforces per-project mutex and falls back to codex on agy quota error', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forai-direct-runner-'));
  try {
    const events = [];
    let releaseProjectA = null;
    let activeSameProject = 0;
    let maxSameProject = 0;

    const runner = new ForAiDirectRunner({
      dataDir: root,
      maxConcurrency: 3,
      agyPath: '/fake/agy',
      codexPath: '/fake/codex',
      execFileSync: () => '1111111\n',
      spawn: createFakeSpawn((cmd, args, opts, child) => {
        events.push({ cmd, cwd: opts.cwd, args });
        if (opts.cwd === '/repo/a' && cmd === '/fake/agy') {
          activeSameProject += 1;
          maxSameProject = Math.max(maxSameProject, activeSameProject);
          if (!releaseProjectA) {
            releaseProjectA = () => {
              activeSameProject -= 1;
              child.stdout.emit('data', 'FOR_AI_RESULT: PASS\nFOR_AI_COMMIT: abcdef1\nFOR_AI_SUMMARY: A1 done\n');
              child.emit('close', 0);
            };
          } else {
            activeSameProject -= 1;
            child.stdout.emit('data', 'FOR_AI_RESULT: PASS\nFOR_AI_COMMIT: abcdef2\nFOR_AI_SUMMARY: A2 done\n');
            child.emit('close', 0);
          }
          return;
        }
        if (opts.cwd === '/repo/b' && cmd === '/fake/agy') {
          child.stderr.emit('data', 'HTTP 429 quota exceeded');
          child.emit('close', 1);
          return;
        }
        if (opts.cwd === '/repo/b' && cmd === '/fake/codex') {
          child.stdout.emit('data', 'FOR_AI_RESULT: PASS\nFOR_AI_COMMIT: fedcba9\nFOR_AI_SUMMARY: B fallback done\n');
          child.emit('close', 0);
        }
      })
    });

    const bDone = waitForEvent(runner, 'direct_completed');
    runner.enqueue({ receiptKey: 'a1', taskId: 't_a1', project: 'for_ai', projectRoot: '/repo/a', message: 'Task A1' });
    runner.enqueue({ receiptKey: 'a2', taskId: 't_a2', project: 'for_ai', projectRoot: '/repo/a', message: 'Task A2' });
    runner.enqueue({ receiptKey: 'b1', taskId: 't_b1', project: 'detox', projectRoot: '/repo/b', message: 'Task B1' });

    const bResult = await bDone;
    assert.equal(bResult.receiptKey, 'b1');
    assert.equal(bResult.runner, 'codex-direct');
    assert.equal(bResult.commitSha, 'fedcba9');
    assert.equal(maxSameProject, 1, 'same project tasks must not overlap concurrently');

    const a2Done = new Promise(resolve => {
      const done = [];
      const listener = p => {
        done.push(p.receiptKey);
        if (done.includes('a1') && done.includes('a2')) {
          runner.off('direct_completed', listener);
          resolve(done);
        }
      };
      runner.on('direct_completed', listener);
    });
    releaseProjectA();
    const aKeys = await a2Done;
    assert.deepEqual(aKeys.sort(), ['a1', 'a2']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ForAiFeedbackInbox with directRunner bypasses GoalEngine/dispatcher and drains backlog', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forai-direct-inbox-'));
  try {
    const repo = path.join(root, 'repo-for-ai');
    const dataDir = path.join(root, 'data');
    const connDir = path.join(root, 'conn');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(connDir, { recursive: true, mode: 0o700 });
    const token = 'a'.repeat(64);
    fs.writeFileSync(path.join(connDir, 'connection.json'), JSON.stringify({
      paired: true,
      enabled: true,
      token,
      scopes: ['for_ai'],
      cloudIdentity: { username: 'rogan', cloudUserId: 'cu_test' }
    }), { mode: 0o600 });
    fs.writeFileSync(path.join(connDir, 'plugin.json'), JSON.stringify({
      token
    }), { mode: 0o600 });

    let legacyEnqueues = 0;
    const fakeDispatcher = Object.assign(new EventEmitter(), {
      enqueueTasks() { legacyEnqueues += 1; return []; },
      controlTask() { return { ok: true, status: 'paused' }; }
    });

    const directRunner = new ForAiDirectRunner({
      dataDir,
      agyPath: '/fake/agy',
      execFileSync: () => '2222222\n',
      spawn: createFakeSpawn((cmd, args, opts, child) => {
        child.stdout.emit('data', 'FOR_AI_RESULT: PASS\nFOR_AI_COMMIT: 9999999\nFOR_AI_SUMMARY: 직접 처리 완료\n');
        child.emit('close', 0);
      })
    });

    const inbox = new ForAiFeedbackInbox({
      dataDir,
      dispatcher: fakeDispatcher,
      connectionDir: connDir,
      projects: { for_ai: repo },
      directRunner
    });

    const completedPromise = waitForEvent(directRunner, 'direct_completed');
    const req = { headers: { authorization: `Bearer ${token}` } };
    const submitted = inbox.submit(req, {
      feedbackId: '11111111-2222-4333-8444-555555555555',
      project: 'for_ai',
      message: '- [ ] step 1\n- [ ] step 2\nFix editor sync cleanly'
    });
    assert.equal(submitted.directMode, true);
    assert.equal(legacyEnqueues, 0, 'legacy dispatcher must be bypassed when directRunner is active');

    await completedPromise;
    // Wait one tick for synchronous event listener persistence
    await new Promise(r => setTimeout(r, 10));
    const entry = inbox.entries[submitted.receiptId];
    assert.equal(entry.status, 'completed');
    assert.equal(entry.implementationCompleted, true);
    assert.equal(entry.directCommitSha, '9999999');

    // Seed a legacy blocked entry with payload + a duplicate digest entry
    const blockedId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const dupId = 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const crypto = require('node:crypto');
    const h = v => crypto.createHash('sha256').update(v).digest('hex');
    inbox.entries[h(blockedId)] = {
      feedbackId: blockedId,
      digest: h('for_ai\0Unique backlog task'),
      taskId: `forai_${h(blockedId).slice(0, 32)}`,
      project: 'for_ai',
      status: 'blocked',
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:01.000Z'
    };
    inbox._saveInboxPayload(h(blockedId), 'Unique backlog task');
    inbox.entries[h(dupId)] = {
      feedbackId: dupId,
      digest: h('for_ai\0Unique backlog task'),
      taskId: `forai_${h(dupId).slice(0, 32)}`,
      project: 'for_ai',
      status: 'blocked',
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:02.000Z'
    };
    inbox._saveInboxPayload(h(dupId), 'Unique backlog task');
    inbox._save();

    const drainDone = waitForEvent(directRunner, 'direct_completed');
    const drained = inbox.drainUnfinishedDirect({ limit: 5 });
    assert.equal(drained.dispatchedCount, 1);
    assert.equal(drained.skippedDuplicateCount, 1);
    await drainDone;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ForAiDirectRunner enforces safety boundary on invalid projectRoot and passes session protection env', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forai-direct-boundary-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  try {
    let spawned = 0;
    const runner = new ForAiDirectRunner({
      dataDir,
      verifyProjectRoot: true,
      agyPath: '/fake/agy',
      spawn: createFakeSpawn((_cmd, _args, _opts, child) => {
        spawned += 1;
        child.emit('close', 0);
      })
    });

    const missingDone = waitForEvent(runner, 'direct_needs_user');
    runner.enqueue({
      receiptKey: 'missing-root',
      taskId: 't_missing',
      project: 'only_chat',
      projectRoot: path.join(root, 'does-not-exist'),
      message: 'Fix app'
    });
    const missingPayload = await missingDone;
    assert.equal(spawned, 0, 'must not spawn when projectRoot is missing');
    assert.match(missingPayload.summary, /안전한 격리 실행 경로가 없어 적용을 중단했습니다/);

    const homeDone = waitForEvent(runner, 'direct_needs_user');
    runner.enqueue({
      receiptKey: 'home-root',
      taskId: 't_home',
      project: 'only_chat',
      projectRoot: os.homedir(),
      message: 'Fix app'
    });
    const homePayload = await homeDone;
    assert.equal(spawned, 0, 'must not spawn when projectRoot is home directory');
    assert.match(homePayload.summary, /허용되지 않은 작업공간 경로/);

    const dataDirDone = waitForEvent(runner, 'direct_needs_user');
    runner.enqueue({
      receiptKey: 'data-dir-root',
      taskId: 't_datadir',
      project: 'only_chat',
      projectRoot: dataDir,
      message: 'Fix app'
    });
    const dataDirPayload = await dataDirDone;
    assert.equal(spawned, 0, 'must not spawn when projectRoot equals dataDir');
    assert.match(dataDirPayload.summary, /사용자 세션 데이터 저장소/);

    const dataSubDir = path.join(dataDir, 'sessions');
    fs.mkdirSync(dataSubDir, { recursive: true });
    const dataSubDone = waitForEvent(runner, 'direct_needs_user');
    runner.enqueue({
      receiptKey: 'data-subdir-root',
      taskId: 't_datasubdir',
      project: 'only_chat',
      projectRoot: dataSubDir,
      message: 'Fix app'
    });
    const dataSubPayload = await dataSubDone;
    assert.equal(spawned, 0, 'must not spawn when projectRoot is inside dataDir');
    assert.match(dataSubPayload.summary, /사용자 세션 데이터 저장소/);

    const symlinkToDataDir = path.join(root, 'symlink-to-datadir');
    fs.symlinkSync(dataDir, symlinkToDataDir);
    const symlinkDone = waitForEvent(runner, 'direct_needs_user');
    runner.enqueue({
      receiptKey: 'symlink-data-dir',
      taskId: 't_symlink',
      project: 'only_chat',
      projectRoot: symlinkToDataDir,
      message: 'Fix app'
    });
    const symlinkPayload = await symlinkDone;
    assert.equal(spawned, 0, 'must not spawn when projectRoot symlink resolves to dataDir');
    assert.match(symlinkPayload.summary, /사용자 세션 데이터 저장소/);

    let observedEnv = null;
    const validRepo = path.join(root, 'valid-repo');
    fs.mkdirSync(validRepo, { recursive: true });
    const envRunner = new ForAiDirectRunner({
      dataDir,
      verifyProjectRoot: true,
      agyPath: '/fake/agy',
      execFileSync: () => '3333333\n',
      spawn: createFakeSpawn((_cmd, _args, opts, child) => {
        observedEnv = opts.env;
        child.stdout.emit('data', 'FOR_AI_RESULT: PASS\nFOR_AI_COMMIT: 3333333\nFOR_AI_SUMMARY: ok\n');
        child.emit('close', 0);
      })
    });
    const okDone = waitForEvent(envRunner, 'direct_completed');
    envRunner.enqueue({
      receiptKey: 'valid-root',
      taskId: 't_valid',
      project: 'only_chat',
      projectRoot: validRepo,
      message: 'Fix app'
    });
    await okDone;
    assert.equal(observedEnv?.ONLY_CHAT_SESSION_PROTECTED, '1');
    assert.equal(observedEnv?.ONLY_CHAT_ISOLATED_EXECUTION, '1');
    assert.ok(observedEnv?.ONLY_CHAT_ISOLATED_PROFILE, 'isolated profile dir must be passed');
    assert.ok(
      observedEnv.ONLY_CHAT_ISOLATED_PROFILE.startsWith(fs.realpathSync(os.tmpdir()))
      || observedEnv.ONLY_CHAT_ISOLATED_PROFILE.startsWith(path.resolve(os.tmpdir())),
      'isolated profile dir must reside in os.tmpdir()'
    );
    assert.equal(fs.existsSync(observedEnv.ONLY_CHAT_ISOLATED_PROFILE), false, 'temporary isolated profile dir must be cleaned up after exit');

    const myCodexDir = path.join(os.homedir(), '.my-codex');
    if (fs.existsSync(myCodexDir)) {
      const myCodexDone = waitForEvent(runner, 'direct_needs_user');
      runner.enqueue({
        receiptKey: 'my-codex-root',
        taskId: 't_my_codex',
        project: 'only_chat',
        projectRoot: myCodexDir,
        message: 'Fix app'
      });
      const myCodexPayload = await myCodexDone;
      assert.equal(spawned, 0, 'must not spawn when projectRoot is ~/.my-codex');
      assert.match(myCodexPayload.summary, /사용자 세션 데이터 저장소/);
    }

    const envDataDir = path.join(root, 'env-onlychat-data');
    fs.mkdirSync(envDataDir, { recursive: true });
    const prevEnvDataDir = process.env.ONLY_CHAT_DATA_DIR;
    process.env.ONLY_CHAT_DATA_DIR = envDataDir;
    try {
      const envBlockedDone = waitForEvent(runner, 'direct_needs_user');
      runner.enqueue({
        receiptKey: 'env-datadir-root',
        taskId: 't_env_datadir',
        project: 'only_chat',
        projectRoot: envDataDir,
        message: 'Fix app'
      });
      const envBlockedPayload = await envBlockedDone;
      assert.equal(spawned, 0, 'must not spawn when projectRoot matches ONLY_CHAT_DATA_DIR');
      assert.match(envBlockedPayload.summary, /사용자 세션 데이터 저장소/);

      let childEnvWithProtectedDataDir = null;
      const isolatedStripRunner = new ForAiDirectRunner({
        dataDir,
        verifyProjectRoot: true,
        agyPath: '/fake/agy',
        execFileSync: () => '4444444\n',
        spawn: createFakeSpawn((_cmd, _args, opts, child) => {
          childEnvWithProtectedDataDir = opts.env;
          child.stdout.emit('data', 'FOR_AI_RESULT: PASS\nFOR_AI_COMMIT: 4444444\nFOR_AI_SUMMARY: 빌드·설치·실행 확인 완료\n');
          child.emit('close', 0);
        })
      });
      const stripDone = waitForEvent(isolatedStripRunner, 'direct_completed');
      isolatedStripRunner.enqueue({
        receiptKey: 'strip-protected-env',
        taskId: 't_strip_env',
        project: 'only_chat',
        projectRoot: validRepo,
        message: 'Fix app'
      });
      await stripDone;
      assert.equal(childEnvWithProtectedDataDir?.ONLY_CHAT_DATA_DIR, undefined, 'protected ONLY_CHAT_DATA_DIR must be stripped from isolated child env');
    } finally {
      if (prevEnvDataDir === undefined) delete process.env.ONLY_CHAT_DATA_DIR;
      else process.env.ONLY_CHAT_DATA_DIR = prevEnvDataDir;
    }

    const envCodexHome = path.join(root, 'env-codex-home');
    fs.mkdirSync(envCodexHome, { recursive: true });
    const prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = envCodexHome;
    try {
      const codexBlockedDone = waitForEvent(runner, 'direct_needs_user');
      runner.enqueue({
        receiptKey: 'env-codexhome-root',
        taskId: 't_env_codexhome',
        project: 'only_chat',
        projectRoot: envCodexHome,
        message: 'Fix app'
      });
      const codexBlockedPayload = await codexBlockedDone;
      assert.equal(spawned, 0, 'must not spawn when projectRoot matches CODEX_HOME');
      assert.match(codexBlockedPayload.summary, /사용자 세션 데이터 저장소/);
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
    }

    const parentBlockedDone = waitForEvent(runner, 'direct_needs_user');
    runner.enqueue({
      receiptKey: 'parent-of-datadir',
      taskId: 't_parent_datadir',
      project: 'only_chat',
      projectRoot: root,
      message: 'Fix app'
    });
    const parentBlockedPayload = await parentBlockedDone;
    assert.equal(spawned, 0, 'must not spawn when projectRoot is an ancestor of dataDir');
    assert.match(parentBlockedPayload.blockerReason, /사용자 세션 데이터 저장소/);
    assert.deepEqual(parentBlockedPayload.preparedChanges, []);

    const prevSessionDir = process.env.ONLY_CHAT_SESSION_DIR;
    const prevStateDir = process.env.ONLY_CHAT_STATE_DIR;
    const prevIsolatedProfile = process.env.ONLY_CHAT_ISOLATED_PROFILE;
    process.env.ONLY_CHAT_SESSION_DIR = dataDir;
    process.env.ONLY_CHAT_STATE_DIR = dataDir;
    process.env.ONLY_CHAT_ISOLATED_PROFILE = path.join(os.homedir(), 'unsafe-profile');
    try {
      let childEnvChecked = null;
      const cleanEnvRunner = new ForAiDirectRunner({
        dataDir,
        verifyProjectRoot: true,
        agyPath: '/fake/agy',
        execFileSync: () => '5555555\n',
        spawn: createFakeSpawn((_cmd, _args, opts, child) => {
          childEnvChecked = opts.env;
          child.stdout.emit('data', 'FOR_AI_RESULT: PASS\nFOR_AI_COMMIT: 5555555\nFOR_AI_SUMMARY: 빌드·설치·실행 확인 완료\n');
          child.emit('close', 0);
        })
      });
      const cleanEnvDone = waitForEvent(cleanEnvRunner, 'direct_completed');
      cleanEnvRunner.enqueue({
        receiptKey: 'strip-session-state-env',
        taskId: 't_strip_session_state',
        project: 'only_chat',
        projectRoot: validRepo,
        message: 'Fix app'
      });
      await cleanEnvDone;
      assert.equal(childEnvChecked?.ONLY_CHAT_SESSION_DIR, undefined, 'protected ONLY_CHAT_SESSION_DIR must be stripped');
      assert.equal(childEnvChecked?.ONLY_CHAT_STATE_DIR, undefined, 'protected ONLY_CHAT_STATE_DIR must be stripped');
      assert.ok(
        childEnvChecked?.ONLY_CHAT_ISOLATED_PROFILE?.startsWith(fs.realpathSync(os.tmpdir()))
        || childEnvChecked?.ONLY_CHAT_ISOLATED_PROFILE?.startsWith(path.resolve(os.tmpdir())),
        'unsafe ONLY_CHAT_ISOLATED_PROFILE outside os.tmpdir() must be replaced with temp profile'
      );
    } finally {
      if (prevSessionDir === undefined) delete process.env.ONLY_CHAT_SESSION_DIR;
      else process.env.ONLY_CHAT_SESSION_DIR = prevSessionDir;
      if (prevStateDir === undefined) delete process.env.ONLY_CHAT_STATE_DIR;
      else process.env.ONLY_CHAT_STATE_DIR = prevStateDir;
      if (prevIsolatedProfile === undefined) delete process.env.ONLY_CHAT_ISOLATED_PROFILE;
      else process.env.ONLY_CHAT_ISOLATED_PROFILE = prevIsolatedProfile;
    }

    let failedIsolatedSpawnCount = 0;
    const failClosedRunner = new ForAiDirectRunner({
      dataDir,
      verifyProjectRoot: true,
      agyPath: '/fake/agy',
      execFileSync: (_cmd, args) => (Array.isArray(args) && args.includes('--porcelain')
        ? ' M src/connectors/ForAiDirectRunner.js\n'
        : '6666666\n'),
      spawn: createFakeSpawn(() => { failedIsolatedSpawnCount += 1; })
    });
    failClosedRunner._prepareIsolatedEnv = () => ({ env: {}, createdProfileDir: null, isolatedReady: false });
    const failClosedDone = waitForEvent(failClosedRunner, 'direct_needs_user');
    failClosedRunner.enqueue({
      receiptKey: 'isolated-profile-unavailable',
      taskId: 't_no_isolated',
      project: 'only_chat',
      projectRoot: validRepo,
      message: 'Fix app'
    });
    const failClosedPayload = await failClosedDone;
    assert.equal(failedIsolatedSpawnCount, 0, 'must not spawn when isolated profile cannot be verified');
    assert.match(failClosedPayload.blockerReason, /검증된 임시 격리 프로필을 생성할 수 없습니다/);
    assert.deepEqual(failClosedPayload.preparedChanges, [' M src/connectors/ForAiDirectRunner.js']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('parseChecklistItems strips previous DONE, FAILED, and NEEDS_USER annotations on retry', () => {
  const items = parseChecklistItems([
    '- [x] Completed item <!-- DONE: abc1234 -->',
    '- [ ] Retry failed item <!-- FAILED: build error -->',
    '- [ ] Retry needs user item <!-- NEEDS_USER: cert required -->'
  ].join('\n'));
  assert.equal(items.length, 2);
  assert.equal(items[0].text, 'Retry failed item');
  assert.equal(items[1].text, 'Retry needs user item');
});

test('ForAiDirectRunner rejects temp ONLY_CHAT_ISOLATED_PROFILE overlapping protected dataDir and preserves partial checklist blocker details', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forai-overlap-guard-'));
  const dataDir = path.join(root, 'session-data');
  const validRepo = path.join(root, 'repo');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(validRepo, { recursive: true });

  const prevIsolatedProfile = process.env.ONLY_CHAT_ISOLATED_PROFILE;
  process.env.ONLY_CHAT_ISOLATED_PROFILE = dataDir;
  try {
    let seenProfile = null;
    let sliceCount = 0;
    const runner = new ForAiDirectRunner({
      dataDir,
      verifyProjectRoot: true,
      agyPath: '/fake/agy',
      execFileSync: (_cmd, args) => (Array.isArray(args) && args.includes('--porcelain')
        ? ' M src/connectors/ForAiDirectRunner.js\n'
        : '7777777\n'),
      spawn: createFakeSpawn((_cmd, _args, opts, child) => {
        sliceCount += 1;
        seenProfile = opts.env.ONLY_CHAT_ISOLATED_PROFILE;
        if (sliceCount === 1) {
          child.stdout.emit('data', 'FOR_AI_RESULT: PASS\nFOR_AI_COMMIT: 7777777\nFOR_AI_SUMMARY: 1번 항목 빌드·실행 검증 완료\n');
        } else {
          child.stdout.emit('data', 'FOR_AI_RESULT: NEEDS_USER\nFOR_AI_COMMIT: none\nFOR_AI_SUMMARY: 안전한 적용 경로 없음: 서명 필요\n');
        }
        child.emit('close', 0);
      })
    });
    const done = waitForEvent(runner, 'direct_completed');
    runner.enqueue({
      receiptKey: 'overlap-and-partial-needs-user',
      taskId: 't_overlap_partial',
      project: 'only_chat',
      projectRoot: validRepo,
      message: '- [ ] 항목 1\n- [ ] 항목 2'
    });
    const payload = await done;
    assert.ok(seenProfile && seenProfile !== dataDir, 'isolated profile must not reuse protected dataDir inside tmpdir');
    assert.equal(payload.passedCount, 1);
    assert.equal(payload.needsUserCount, 1);
    assert.match(payload.blockerReason, /#2: 안전한 적용 경로 없음: 서명 필요/);
    assert.deepEqual(payload.preparedChanges, [' M src/connectors/ForAiDirectRunner.js']);
  } finally {
    if (prevIsolatedProfile === undefined) delete process.env.ONLY_CHAT_ISOLATED_PROFILE;
    else process.env.ONLY_CHAT_ISOLATED_PROFILE = prevIsolatedProfile;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ForAiDirectRunner strips parent/overlapping session env vars and replaces non-directory isolated profile file', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forai-env-guard-'));
  const dataDir = path.join(root, 'nested', 'session-data');
  const validRepo = path.join(root, 'repo');
  const profileFile = path.join(root, 'not-a-dir');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(validRepo, { recursive: true });
  fs.writeFileSync(profileFile, 'file-not-dir');

  const prevProfile = process.env.ONLY_CHAT_ISOLATED_PROFILE;
  const prevProfileDir = process.env.ONLY_CHAT_PROFILE_DIR;
  const prevSessionDir = process.env.ONLY_CHAT_SESSION_DIR;
  process.env.ONLY_CHAT_ISOLATED_PROFILE = profileFile;
  process.env.ONLY_CHAT_PROFILE_DIR = path.join(root, 'nested');
  process.env.ONLY_CHAT_SESSION_DIR = dataDir;

  try {
    let capturedEnv = null;
    const runner = new ForAiDirectRunner({
      dataDir,
      verifyProjectRoot: true,
      agyPath: '/fake/agy',
      spawn: createFakeSpawn((_cmd, _args, opts, child) => {
        capturedEnv = opts.env;
        child.stdout.emit('data', 'FOR_AI_RESULT: PASS\nFOR_AI_COMMIT: abc1234\nFOR_AI_SUMMARY: 빌드 및 실행 검증 완료\n');
        child.emit('close', 0);
      })
    });
    const done = waitForEvent(runner, 'direct_completed');
    runner.enqueue({
      receiptKey: 'env-guard-check',
      taskId: 't_env_guard',
      project: 'only_chat',
      projectRoot: validRepo,
      message: 'verify isolated env'
    });
    await done;
    assert.equal(capturedEnv.ONLY_CHAT_SESSION_PROTECTED, '1');
    assert.equal(capturedEnv.ONLY_CHAT_ISOLATED_EXECUTION, '1');
    assert.equal(capturedEnv.ONLY_CHAT_PROFILE_DIR, undefined);
    assert.equal(capturedEnv.ONLY_CHAT_SESSION_DIR, undefined);
    assert.ok(capturedEnv.ONLY_CHAT_ISOLATED_PROFILE && capturedEnv.ONLY_CHAT_ISOLATED_PROFILE !== profileFile);
  } finally {
    if (prevProfile === undefined) delete process.env.ONLY_CHAT_ISOLATED_PROFILE;
    else process.env.ONLY_CHAT_ISOLATED_PROFILE = prevProfile;
    if (prevProfileDir === undefined) delete process.env.ONLY_CHAT_PROFILE_DIR;
    else process.env.ONLY_CHAT_PROFILE_DIR = prevProfileDir;
    if (prevSessionDir === undefined) delete process.env.ONLY_CHAT_SESSION_DIR;
    else process.env.ONLY_CHAT_SESSION_DIR = prevSessionDir;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ForAiDirectRunner downgrades PASS with missing safe apply path to NEEDS_USER and strips non-temp session env vars', async () => {
  const downgraded = parseDirectFooter(
    'FOR_AI_RESULT: PASS\nFOR_AI_COMMIT: none\nFOR_AI_SUMMARY: 안전한 적용 경로가 없어 대기 필요\n',
    0
  );
  assert.equal(downgraded.status, 'NEEDS_USER');
  assert.match(downgraded.summary, /실제 앱 반영·검증 미완료/);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forai-nontemp-env-'));
  const dataDir = path.join(root, 'data');
  const validRepo = path.join(root, 'repo');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(validRepo, { recursive: true });

  const prevSessionDir = process.env.ONLY_CHAT_SESSION_DIR;
  const prevStateDir = process.env.ONLY_CHAT_STATE_DIR;
  process.env.ONLY_CHAT_SESSION_DIR = path.join(os.homedir(), 'custom-session-dir');
  process.env.ONLY_CHAT_STATE_DIR = path.join(os.homedir(), 'custom-state-dir');

  try {
    let capturedEnv = null;
    const runner = new ForAiDirectRunner({
      dataDir,
      verifyProjectRoot: true,
      agyPath: '/fake/agy',
      spawn: createFakeSpawn((_cmd, _args, opts, child) => {
        capturedEnv = opts.env;
        child.stdout.emit('data', 'FOR_AI_RESULT: PASS\nFOR_AI_COMMIT: def5678\nFOR_AI_SUMMARY: 빌드 및 실행 검증 완료\n');
        child.emit('close', 0);
      })
    });
    const done = waitForEvent(runner, 'direct_completed');
    runner.enqueue({
      receiptKey: 'non-temp-env-strip',
      taskId: 't_nontemp_env',
      project: 'only_chat',
      projectRoot: validRepo,
      message: 'verify non-temp env strip'
    });
    await done;
    assert.equal(capturedEnv.ONLY_CHAT_SESSION_DIR, undefined);
    assert.equal(capturedEnv.ONLY_CHAT_STATE_DIR, undefined);
    assert.equal(capturedEnv.ONLY_CHAT_SESSION_PROTECTED, '1');
    assert.equal(capturedEnv.ONLY_CHAT_ISOLATED_EXECUTION, '1');
  } finally {
    if (prevSessionDir === undefined) delete process.env.ONLY_CHAT_SESSION_DIR;
    else process.env.ONLY_CHAT_SESSION_DIR = prevSessionDir;
    if (prevStateDir === undefined) delete process.env.ONLY_CHAT_STATE_DIR;
    else process.env.ONLY_CHAT_STATE_DIR = prevStateDir;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ForAiDirectRunner blocks read-only workspace upfront and reports EACCES/EPERM/EROFS as NEEDS_USER with preparedChanges', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forai-ro-boundary-'));
  const dataDir = path.join(root, 'data');
  const readOnlyRepo = path.join(root, 'readonly-repo');
  const writableRepo = path.join(root, 'writable-repo');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(readOnlyRepo, { recursive: true });
  fs.mkdirSync(writableRepo, { recursive: true });
  fs.chmodSync(readOnlyRepo, 0o555);

  const prevHomeEnv = process.env.ONLY_CHAT_HOME;
  const prevUserDataEnv = process.env.ONLY_CHAT_USER_DATA_DIR;
  const prevAppDataEnv = process.env.ONLY_CHAT_APP_DATA_DIR;
  process.env.ONLY_CHAT_HOME = path.join(os.homedir(), '.only-chat');
  process.env.ONLY_CHAT_USER_DATA_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'Only Chat');
  process.env.ONLY_CHAT_APP_DATA_DIR = path.join(os.homedir(), 'custom-app-data');

  try {
    let spawnCount = 0;
    const roRunner = new ForAiDirectRunner({
      dataDir,
      verifyProjectRoot: true,
      agyPath: '/fake/agy',
      execFileSync: (_cmd, args) => (args.includes('status') ? ' M src/connectors/ForAiDirectRunner.js\n' : 'abc1234\n'),
      spawn: createFakeSpawn((_cmd, _args, _opts, child) => {
        spawnCount += 1;
        child.emit('close', 0);
      })
    });
    const roBlocked = waitForEvent(roRunner, 'direct_needs_user');
    roRunner.enqueue({
      receiptKey: 'ro-workspace-block',
      taskId: 't_ro_block',
      project: 'only_chat',
      projectRoot: readOnlyRepo,
      message: 'edit readonly repo'
    });
    const roEvent = await roBlocked;
    assert.equal(spawnCount, 0, 'must not spawn when projectRoot is read-only');
    assert.match(roEvent.blockerReason, /안전한 격리 실행 경로가 없어 적용을 중단했습니다/);
    assert.deepEqual(roEvent.preparedChanges, [' M src/connectors/ForAiDirectRunner.js']);

    let capturedEnv = null;
    const eaccesRunner = new ForAiDirectRunner({
      dataDir,
      verifyProjectRoot: true,
      agyPath: '/fake/agy',
      execFileSync: (_cmd, args) => (args.includes('status') ? ' M package.json\n' : 'def5678\n'),
      spawn: createFakeSpawn((_cmd, _args, opts, child) => {
        capturedEnv = opts.env;
        const err = new Error('permission denied');
        err.code = 'EACCES';
        child.emit('error', err);
      })
    });
    const permBlocked = waitForEvent(eaccesRunner, 'direct_needs_user');
    eaccesRunner.enqueue({
      receiptKey: 'eacces-boundary-block',
      taskId: 't_eacces_block',
      project: 'only_chat',
      projectRoot: writableRepo,
      message: 'trigger EACCES'
    });
    const permEvent = await permBlocked;
    assert.equal(capturedEnv.ONLY_CHAT_HOME, undefined);
    assert.equal(capturedEnv.ONLY_CHAT_USER_DATA_DIR, undefined);
    assert.equal(capturedEnv.ONLY_CHAT_APP_DATA_DIR, undefined);
    assert.match(permEvent.blockerReason, /실행 권한 또는 읽기 전용 경계 차단 \(EACCES\)/);
    assert.deepEqual(permEvent.preparedChanges, [' M package.json']);
  } finally {
    fs.chmodSync(readOnlyRepo, 0o755);
    if (prevHomeEnv === undefined) delete process.env.ONLY_CHAT_HOME;
    else process.env.ONLY_CHAT_HOME = prevHomeEnv;
    if (prevUserDataEnv === undefined) delete process.env.ONLY_CHAT_USER_DATA_DIR;
    else process.env.ONLY_CHAT_USER_DATA_DIR = prevUserDataEnv;
    if (prevAppDataEnv === undefined) delete process.env.ONLY_CHAT_APP_DATA_DIR;
    else process.env.ONLY_CHAT_APP_DATA_DIR = prevAppDataEnv;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ForAiFeedbackInbox, ParallelDispatcher, and CodexGoalEngine block unverified end-to-end completion claims', async () => {
  const { EventEmitter } = require('node:events');
  const { ParallelDispatcher } = require('../src/core/ParallelDispatcher');
  const { CodexGoalEngine } = require('../src/connectors/CodexGoalEngine');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forai-e2e-verify-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  try {
    // 1. ForAiFeedbackInbox._setTaskStatus blocks unverified completion
    const fakeDispatcher = new EventEmitter();
    fakeDispatcher.enqueueTasks = () => {};
    const inbox = new ForAiFeedbackInbox({ dataDir, dispatcher: fakeDispatcher });
    inbox.entries.r1 = { receiptId: 'r1', taskId: 't1', project: 'only_chat', status: 'running', createdAt: new Date().toISOString() };
    inbox._setTaskStatus({ forAiReceiptKey: 'r1', result: '소스 수정만 완료했고 빌드 미확인 상태입니다.' }, 'completed');
    assert.equal(inbox.entries.r1.status, 'blocked');
    assert.match(inbox.entries.r1.failureReason, /실제 앱 반영·검증 미완료/);

    // 2. ParallelDispatcher blocks forAiProject non-read-only task with unverified completion result
    const blockedEvents = [];
    const dispatcher = new ParallelDispatcher({
      autoStart: false,
      getTotalMemory: () => 32 * 1024 * 1024 * 1024,
      getFreeMemory: () => 16 * 1024 * 1024 * 1024,
      readAvailablePercent: () => 50,
      executeTask: async () => ({
        status: 'completed',
        sessionId: 'sess-e2e-1',
        result: '구현만 완료, 실제 앱 반영 미확인',
        executionEvidence: {
          attemptedCount: 1,
          successfulCount: 1,
          failedCount: 0,
          allowedToolViolationCount: 0,
          approvalBlockedCount: 0,
          disallowedToolNames: [],
          toolNames: ['edit_file'],
          accountId: 'acc-1',
          provider: 'codex',
          model: 'gpt',
          tierId: 't1'
        }
      })
    });
    dispatcher.on('worker_blocked', ev => blockedEvents.push(ev));
    dispatcher.enqueueTasks([{
      id: 'pd-e2e-1',
      title: 'E2E check',
      prompt: 'fix app',
      forAiProject: 'only_chat',
      allowedTools: ['read_file', 'edit_file', 'exec_command'],
      requireToolExecution: true
    }]);
    await dispatcher.tick();
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(blockedEvents.length, 1);
    assert.match(blockedEvents[0].reason, /실제 앱 반영·검증.*미완료/);

    // 3. CodexGoalEngine._handleWorkerCompletion rejects mutating step with unverified completion
    const goalEngine = new CodexGoalEngine({
      dataDir,
      dispatcher: fakeDispatcher,
      notifier: { sendNotification: async () => {} }
    });
    goalEngine.goals.g1 = {
      id: 'g1',
      project: 'only_chat',
      status: 'active',
      totalSteps: 1,
      steps: [{ stepIndex: 1, title: 'Fix', status: 'running', isCompleted: false }]
    };
    goalEngine._handleWorkerCompletion({
      task: { id: 'gt1', goalId: 'g1', stepIndex: 1, allowedTools: ['read_file', 'edit_file', 'exec_command'] },
      result: { result: '빌드 없이 완료 보고' }
    });
    assert.equal(goalEngine.goals.g1.steps[0].isCompleted, false);
    assert.notEqual(goalEngine.goals.g1.steps[0].status, 'completed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Only Chat execution pipeline enforces session protection, isolated boundary guard, and reports preparedChanges on block', async () => {
  const { EventEmitter } = require('node:events');
  const { execFileSync } = require('node:child_process');
  const { ParallelDispatcher } = require('../src/core/ParallelDispatcher');
  const { CodexGoalEngine } = require('../src/connectors/CodexGoalEngine');
  const { validateExecutionBoundary, prepareIsolatedEnv } = require('../src/core/ExecutionSafetyGuard');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forai-safety-pipeline-'));
  const dataDir = path.join(root, 'data');
  const connectionDir = path.join(root, 'connector');
  const protectedRepo = path.join(dataDir, 'nested-repo');
  const readOnlyRepo = path.join(root, 'readonly-repo');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(connectionDir, { recursive: true });
  fs.mkdirSync(protectedRepo, { recursive: true });
  fs.mkdirSync(readOnlyRepo, { recursive: true });

  const token = 'b'.repeat(64);
  fs.writeFileSync(path.join(connectionDir, 'connection.json'), JSON.stringify({
    paired: true,
    enabled: true,
    token,
    scopes: ['only_chat'],
    cloudIdentity: { username: 'rogan', cloudUserId: 'cu_safe_test' }
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(connectionDir, 'plugin.json'), JSON.stringify({ token }), { mode: 0o600 });

  execFileSync('git', ['-C', readOnlyRepo, 'init'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(readOnlyRepo, 'draft.txt'), 'prepared change\n');

  try {
    // 1. ExecutionSafetyGuard strips protected env and validates boundary
    const isolated = prepareIsolatedEnv({
      baseEnv: { ...process.env, ONLY_CHAT_DATA_DIR: dataDir, ONLY_CHAT_HOME: '/tmp/not-isolated-ok' },
      protectedDirs: [dataDir]
    });
    assert.equal(isolated.isolatedReady, true);
    assert.equal(isolated.env.ONLY_CHAT_SESSION_PROTECTED, '1');
    assert.equal(isolated.env.ONLY_CHAT_ISOLATED_EXECUTION, '1');
    assert.equal(isolated.env.ONLY_CHAT_DATA_DIR, undefined);
    if (isolated.createdProfileDir) fs.rmSync(isolated.createdProfileDir, { recursive: true, force: true });

    const boundaryErr = validateExecutionBoundary(protectedRepo, { protectedDirs: [dataDir], checkTempRoot: false });
    assert.equal(boundaryErr.ok, false);
    assert.match(boundaryErr.reason, /사용자 세션 데이터 저장소/);

    // 2. ParallelDispatcher blocks forAiProject task targeting protected session dir or read-only repo with preparedChanges
    fs.chmodSync(readOnlyRepo, 0o555);
    const blockedEvents = [];
    const dispatcher = new ParallelDispatcher({
      autoStart: false,
      protectedDirs: [dataDir],
      getTotalMemory: () => 32 * 1024 * 1024 * 1024,
      getFreeMemory: () => 16 * 1024 * 1024 * 1024,
      readAvailablePercent: () => 50,
      executeTask: async () => {
        throw new Error('executeTask should not run on unsafe workspace');
      }
    });
    dispatcher.on('worker_blocked', ev => blockedEvents.push(ev));
    dispatcher.enqueueTasks([{
      id: 'pd-safe-1',
      title: 'Protected workspace check',
      prompt: 'fix app',
      forAiProject: 'only_chat',
      workspaceDir: readOnlyRepo,
      allowedTools: ['read_file', 'edit_file', 'exec_command']
    }]);
    await dispatcher.tick();
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(blockedEvents.length, 1);
    assert.equal(blockedEvents[0].task.safetyBoundaryBlocked, true);
    assert.match(blockedEvents[0].reason, /안전한 격리 실행 경로가 없어 적용을 중단했습니다/);
    assert.ok(blockedEvents[0].preparedChanges.some(line => line.includes('draft.txt')));

    // 3. ForAiFeedbackInbox blocks unsafe non-direct workspace upfront and preserves preparedChanges
    const fakeDispatcher = new EventEmitter();
    fakeDispatcher.enqueueTasks = () => {
      throw new Error('dispatcher should not be called for blocked workspace');
    };
    const inbox = new ForAiFeedbackInbox({
      dataDir,
      connectionDir,
      dispatcher: fakeDispatcher,
      projects: { only_chat: readOnlyRepo }
    });
    const receipt = inbox.submit({
      headers: { authorization: `Bearer ${token}` }
    }, {
      feedbackId: require('node:crypto').randomUUID(),
      project: 'only_chat',
      message: 'only_chat 실행 파이프라인 안전 경계 가드 테스트'
    });
    assert.equal(receipt.status, 'needs_clarification');
    assert.equal(receipt.enqueued, false);
    assert.match(receipt.blockerReason, /안전한 격리 실행 경로가 없어/);
    assert.ok(receipt.preparedChanges.some(line => line.includes('draft.txt')));

    // 4. CodexGoalEngine preserves lastBlockerReason and lastPreparedChanges on safety boundary block
    const goalEngine = new CodexGoalEngine({
      dataDir,
      dispatcher: fakeDispatcher,
      notifier: { sendNotification: async () => {} }
    });
    goalEngine.goals.gSafe = {
      id: 'gSafe',
      goalId: 'gSafe',
      project: 'only_chat',
      status: 'active',
      totalSteps: 1,
      steps: [{ stepIndex: 1, title: 'Apply', status: 'running', isCompleted: false }]
    };
    goalEngine._handleWorkerCompletion({
      task: {
        id: 'gt-safe-1',
        goalId: 'gSafe',
        stepIndex: 1,
        workspaceDir: readOnlyRepo,
        allowedTools: ['read_file', 'edit_file', 'exec_command']
      },
      result: { result: '안전한 적용 경로가 없어 적용을 중단했습니다.' }
    });
    assert.equal(goalEngine.goals.gSafe.status, 'blocked');
    assert.match(goalEngine.goals.gSafe.lastBlockerReason, /안전한 적용 경로 또는 격리 실행 경로가 없어/);
    assert.ok(goalEngine.goals.gSafe.lastPreparedChanges.some(line => line.includes('draft.txt')));
  } finally {
    fs.chmodSync(readOnlyRepo, 0o755);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('AntigravityCliAdapter and ToolRegistry protect user session env and enforce safety boundary on execution', async () => {
  const { PassThrough } = require('node:stream');
  const { execFileSync } = require('node:child_process');
  const { AntigravityCliAdapter } = require('../src/providers/AntigravityCliAdapter');
  const { ToolRegistry } = require('../src/tools/ToolRegistry');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-adapter-tools-'));
  const dataDir = path.join(root, 'session-data');
  const safeRepo = path.join(root, 'safe-repo');
  const protectedRepo = path.join(dataDir, 'nested-repo');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(safeRepo, { recursive: true, mode: 0o755 });
  fs.mkdirSync(protectedRepo, { recursive: true, mode: 0o755 });
  execFileSync('git', ['init'], { cwd: protectedRepo });
  fs.writeFileSync(path.join(protectedRepo, 'draft.txt'), 'uncommitted\n');

  const prevDataDir = process.env.ONLY_CHAT_DATA_DIR;
  const prevProfile = process.env.ONLY_CHAT_ISOLATED_PROFILE;
  process.env.ONLY_CHAT_DATA_DIR = dataDir;
  process.env.ONLY_CHAT_ISOLATED_PROFILE = path.join(os.homedir(), 'unsafe-profile-leak');

  try {
    let capturedAdapterEnv = null;
    const adapter = new AntigravityCliAdapter({
      dataDir,
      command: '/bin/echo',
      spawn: (_cmd, _args, opts) => {
        capturedAdapterEnv = opts.env;
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {};
        process.nextTick(() => {
          child.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'ok' } }) + '\n');
          child.stdout.end();
          setImmediate(() => child.emit('close', 0));
        });
        return child;
      }
    });
    await adapter._run(['--print', 'hi'], safeRepo, {});
    assert.equal(capturedAdapterEnv?.ONLY_CHAT_SESSION_PROTECTED, '1');
    assert.equal(capturedAdapterEnv?.ONLY_CHAT_ISOLATED_EXECUTION, '1');
    assert.equal(capturedAdapterEnv?.ONLY_CHAT_DATA_DIR, undefined);
    assert.ok(capturedAdapterEnv?.ONLY_CHAT_ISOLATED_PROFILE);
    assert.notEqual(capturedAdapterEnv.ONLY_CHAT_ISOLATED_PROFILE, process.env.ONLY_CHAT_ISOLATED_PROFILE);
    assert.equal(fs.existsSync(capturedAdapterEnv.ONLY_CHAT_ISOLATED_PROFILE), false);

    const tools = new ToolRegistry({ workspaceDir: safeRepo, approvalPolicy: 'never', browserEnabled: false });
    await assert.rejects(
      () => tools.execCommand('echo should-not-run', null, {
        cwd: protectedRepo,
        protectSessionData: true,
        dataDir
      }),
      err => {
        assert.equal(err.safetyBoundaryBlocked, true);
        assert.match(err.message, /사용자 세션 데이터 저장소/);
        assert.ok(Array.isArray(err.preparedChanges) && err.preparedChanges.some(line => line.includes('draft.txt')));
        return true;
      }
    );

    const res = await tools.execCommand(
      'node -e "process.stdout.write(JSON.stringify({d:process.env.ONLY_CHAT_DATA_DIR||null,p:process.env.ONLY_CHAT_SESSION_PROTECTED,i:process.env.ONLY_CHAT_ISOLATED_PROFILE}))"',
      null,
      { cwd: safeRepo, protectSessionData: true, dataDir }
    );
    assert.equal(res.exitCode, 0);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.d, null);
    assert.equal(parsed.p, '1');
    assert.ok(parsed.i && fs.existsSync(parsed.i) === false);
  } finally {
    if (prevDataDir === undefined) delete process.env.ONLY_CHAT_DATA_DIR;
    else process.env.ONLY_CHAT_DATA_DIR = prevDataDir;
    if (prevProfile === undefined) delete process.env.ONLY_CHAT_ISOLATED_PROFILE;
    else process.env.ONLY_CHAT_ISOLATED_PROFILE = prevProfile;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
