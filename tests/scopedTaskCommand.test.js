'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgentEngine } = require('../src/core/AgentEngine.js');
const { validateScopedTaskCommand, validateScopedTaskCommandDetails } = require('../src/core/ScopedTaskCommand.js');
const { TaskRegistryStore } = require('../src/core/TaskRegistryStore.js');

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-task-command-'));
  try {
    const canonicalRoot = fs.realpathSync(root);
    const testFile = path.join(root, 'tests', 'sample.test.js');
    fs.mkdirSync(path.dirname(testFile), { recursive: true });
    fs.writeFileSync(testFile, "require('node:assert/strict').equal(1, 1);\n");
    const sourceFile = path.join(root, 'src', 'sample.js');
    fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
    fs.writeFileSync(sourceFile, 'module.exports = true;\n');
    const flutterTestFile = path.join(root, 'test', 'pomodoro_wake_lock_sync_test.dart');
    fs.mkdirSync(path.dirname(flutterTestFile), { recursive: true });
    fs.writeFileSync(flutterTestFile, 'void main() {}\n');
    const scope = {
      origin: 'only-chat-internal',
      repositoryPath: root,
      allowedPaths: ['src/sample.js', 'tests/sample.test.js', 'test/pomodoro_wake_lock_sync_test.dart']
    };

    assert.equal(validateScopedTaskCommand({
      command: 'node --test tests/sample.test.js', workspaceDir: root, taskOwnershipContext: scope
    }), canonicalRoot);
    assert.equal(validateScopedTaskCommand({
      command: 'flutter test test/pomodoro_wake_lock_sync_test.dart', workspaceDir: root, taskOwnershipContext: scope
    }), canonicalRoot);
    assert.equal(validateScopedTaskCommand({
      command: 'node --check tests/sample.test.js', cwd: root, workspaceDir: root, taskOwnershipContext: scope
    }), canonicalRoot);
    assert.equal(validateScopedTaskCommand({
      command: 'git diff --check -- src/sample.js tests/sample.test.js', workspaceDir: root, taskOwnershipContext: scope
    }), canonicalRoot);
    assert.equal(validateScopedTaskCommand({
      command: 'git diff -- src/sample.js tests/sample.test.js', workspaceDir: root, taskOwnershipContext: scope
    }), canonicalRoot);
    assert.equal(validateScopedTaskCommand({
      command: 'git status --short --untracked-files=all -- src/sample.js tests/sample.test.js', workspaceDir: root, taskOwnershipContext: scope
    }), canonicalRoot);
    assert.equal(validateScopedTaskCommand({
      command: 'agent-coord commit-slice --repo . --paths src/sample.js tests/sample.test.js -m Scoped-commit', workspaceDir: root, taskOwnershipContext: scope
    }), canonicalRoot);
    assert.deepEqual(validateScopedTaskCommandDetails({
      command: 'agent-coord commit-slice --repo . --paths src/sample.js tests/sample.test.js -m Scoped-commit',
      workspaceDir: root, taskOwnershipContext: scope
    }), { cwd: canonicalRoot, commitPaths: ['src/sample.js', 'tests/sample.test.js'], testPaths: [] });

    for (const command of [
      'node -e process.exit(0)',
      'node --test tests/sample.test.js; touch /tmp/unsafe',
      'node --test ../outside.test.js',
      'node --test tests/other.test.js',
      'flutter test test/other_test.dart',
      'flutter test test/pomodoro_wake_lock_sync_test.dart --coverage',
      'flutter test ../outside_test.dart',
      'git status --short',
      'git diff --check -- src/sample.js | cat',
      'git diff -- src/sample.js tests/other.test.js',
      'agent-coord commit-slice --repo . --paths src/sample.js tests/other.test.js -m Unsafe',
      'agent-coord commit-slice --repo . --paths src/sample.js -m two words',
      'agent-coord commit --repo . --paths src/sample.js -m Unsafe',
      'agent-coord commit-slice --repo . --paths src/sample.js -m Unsafe --force'
    ]) {
      assert.throws(() => validateScopedTaskCommand({ command, workspaceDir: root, taskOwnershipContext: scope }), undefined, command);
    }
    assert.throws(() => validateScopedTaskCommand({
      command: 'node --test tests/sample.test.js', cwd: os.tmpdir(), workspaceDir: root, taskOwnershipContext: scope
    }));
    assert.throws(() => validateScopedTaskCommand({
      command: 'node --test tests/sample.test.js', workspaceDir: root
    }), /셸의 변경 경로를 검증할 수 없어 셸 명령을 차단/);
    assert.throws(() => validateScopedTaskCommand({
      command: 'printf unexpected', workspaceDir: root
    }), /셸의 변경 경로를 검증할 수 없어 셸 명령을 차단/, 'missing task ownership must fail before parsing a shell command');

    let invoked = null;
    const engine = Object.create(AgentEngine.prototype);
    engine.requireTaskOwnership = true;
    engine.workspaceDir = root;
    engine.currentSession = { sessionId: 'task-session' };
    let taskLockKey = null;
    let commitCount = 0;
    let now = Date.now();
    const taskStore = new TaskRegistryStore({ dataDir: path.join(root, 'task-data'), clock: () => now });
    await taskStore.createTask({
      taskKey: 'scoped-commit', title: 'Scoped commit', creatorChatId: 'manager-chat', repositoryPath: root,
      baseSha: 'a'.repeat(40), paths: ['src/sample.js', 'tests/sample.test.js'], idempotencyKey: 'create-scoped-commit'
    });
    const claim = await taskStore.claimTask({
      taskKey: 'scoped-commit', ownerChatId: 'valid-owner', idempotencyKey: 'claim-scoped-commit', leaseMs: 30_000
    });
    assert.equal(claim.accepted, true);
    const withFileMutationLock = taskStore.withFileMutationLock.bind(taskStore);
    taskStore.withFileMutationLock = async (taskKey, operation) => {
      taskLockKey = taskKey;
      return withFileMutationLock(taskKey, operation);
    };
    engine.tools = {
      approvalPolicy: 'on-request',
      taskRegistryStore: taskStore,
      resolvePath: filePath => path.resolve(root, filePath),
      execCommand: async (command, _onOutput, options) => {
        if (command.startsWith('agent-coord commit-slice')) commitCount++;
        invoked = { command, cwd: options.cwd };
        return { exitCode: 0, stdout: '1 test passed' };
      }
    };
    const commitContext = { ...scope, originHostId: taskStore.hostId, taskKey: 'scoped-commit', ownerChatId: 'valid-owner', allowedTools: ['exec_command'] };
    const runTest = { name: 'bash', args: { command: 'node --test tests/sample.test.js' } };
    await assert.rejects(engine._executeToolCall(runTest, null, scope), /task owner and test capability/);
    const result = await engine._executeToolCall(runTest, null, commitContext);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(invoked, { command: 'node --test tests/sample.test.js', cwd: canonicalRoot });

    const commitCommand = 'agent-coord commit-slice --repo . --paths src/sample.js tests/sample.test.js -m Scoped-commit';
    const commitResult = await engine._executeToolCall({ name: 'exec_command', args: { command: commitCommand } }, null, commitContext);
    assert.equal(commitResult.exitCode, 0);
    assert.equal(commitCount, 1);
    assert.equal(taskLockKey, 'scoped-commit');
    fs.appendFileSync(testFile, '\n// changed outside the task');
    await assert.rejects(engine._executeToolCall(runTest, null, commitContext), /test execution: path_content_changed/);
    now += 31_000;
    await assert.rejects(engine._executeToolCall(runTest, null, commitContext), /test execution: active_owner_lease_required/);
    await assert.rejects(engine._executeToolCall({ name: 'exec_command', args: { command: commitCommand } }, null, commitContext),
      /BigBrother task lease denied commit-slice: active_owner_lease_required/);
    assert.equal(commitCount, 1, 'a commit without the current task owner lease must never reach the shell bridge');
    assert.equal(taskStore.getTask('scoped-commit').ownership.events.at(-1).reason, 'active_owner_lease_required');

    await assert.rejects(engine._executeToolCall({
      name: 'bash', args: { command: 'node --test ../outside.test.js' }
    }, null, scope));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  assert.equal(fs.existsSync(root), false, 'temporary test repository is removed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
