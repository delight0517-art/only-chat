'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createServer, resolveAgentCoordPath } = require('../src/connectors/OnlyChatWorkspaceMcpServer.js');
const { EXECUTOR_TOOL_GUIDANCE } = require('../src/core/ExecutorToolContract.js');
const { TaskRegistryStore } = require('../src/core/TaskRegistryStore.js');

test('Only Chat workspace MCP confines writes to active BigBrother task card paths and checkpoints hashes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-workspace-mcp-'));
  try {
    const workspaceDir = fs.realpathSync(root);
    const source = path.join(workspaceDir, 'sample.js');
    fs.writeFileSync(source, 'const value = 1;\nconsole.log(value);\n');
    fs.mkdirSync(path.join(root, 'tests'));
    fs.writeFileSync(path.join(root, 'tests/sample.test.js'), '');
    fs.mkdirSync(path.join(root, 'test'));
    fs.writeFileSync(path.join(root, 'test/sample_test.dart'), 'void main() {}\n');
    fs.writeFileSync(path.join(root, 'large.txt'), `${Array.from({ length: 202 }, () => 'x'.repeat(100)).join('\n')}\n`);
    const dataDir = path.join(root, 'data');
    let now = Date.now();
    const taskRegistryStore = new TaskRegistryStore({ dataDir, clock: () => now });
    await taskRegistryStore.createTask({
      taskKey: 'workspace-slice', title: 'Workspace slice', creatorChatId: 'manager-chat',
      repositoryPath: workspaceDir, baseSha: 'a'.repeat(40), paths: ['sample.js', 'large.txt', 'new.txt', 'test/sample_test.dart'],
      idempotencyKey: 'create-workspace-slice'
    });
    await taskRegistryStore.claimTask({ taskKey: 'workspace-slice', ownerChatId: 'manager-chat', idempotencyKey: 'claim-workspace-slice', leaseMs: 30_000 });
    const taskOwnershipContext = {
      origin: 'only-chat-internal', originHostId: taskRegistryStore.hostId, taskKey: 'workspace-slice',
      ownerChatId: 'manager-chat', repositoryPath: workspaceDir, allowedPaths: ['sample.js', 'large.txt', 'new.txt'],
      allowedTools: ['read_file', 'edit_file', 'write_file', 'exec_command']
    };
    const server = createServer({
      workspaceDir, sessionId: 'session_workspace_001', writeApproved: true, taskOwnershipContext, taskRegistryStore, dataDir,
      run: async (command, args, cwd) => ({ command, args, cwd, exitCode: 0, stdout: 'ok', stderr: '' })
    });

    assert.deepEqual(server.tools.map(tool => tool.name), ['workspace_file_read', 'workspace_file_edit', 'workspace_file_create', 'workspace_check']);
    const editSchema = server.tools.find(tool => tool.name === 'workspace_file_edit');
    assert.match(editSchema.description, /\{"path".*"target".*"replacement"/);
    assert.match(editSchema.inputSchema.properties.target.description, /copied verbatim.*Do not send a patch, diff/u);
    assert.match(editSchema.inputSchema.properties.replacement.description, /empty string deletes only that occurrence/u);
    await assert.rejects(server.invoke('workspace_file_edit', { path: 'sample.js', patch: '*** Begin Patch', replacement: 'changed' }),
      /expects exactly \{path,target,replacement\}.*do not pass patch or diff/u);
    assert.match(server.tools.find(tool => tool.name === 'workspace_file_read').description, /start_line.*end_line/);
    assert.match(server.tools.find(tool => tool.name === 'workspace_file_read').description, /max_bytes/);
    assert.match(server.tools.find(tool => tool.name === 'workspace_file_read').description, /8 KiB/);
    assert.match(server.tools.find(tool => tool.name === 'workspace_check').description, /"kind":"node-test".*"path"/);
    assert.match(server.tools.find(tool => tool.name === 'workspace_check').description, /"kind":"commit-slice".*"paths"/);
    assert.match(server.tools.find(tool => tool.name === 'workspace_check').description, /node --test tests\/file\.test\.js/);
    assert.match(server.tools.find(tool => tool.name === 'workspace_check').description, /agent-coord commit-slice --repo \. --paths/);
    assert.match(server.tools.find(tool => tool.name === 'workspace_check').description, /diff checks only the task card paths/);
    assert.match(EXECUTOR_TOOL_GUIDANCE, /"kind":"commit-slice".*"paths"/);
    assert.match(EXECUTOR_TOOL_GUIDANCE, /agent-coord commit-slice/);
    assert.equal((await server.invoke('workspace_file_read', { path: 'sample.js' })).content, 'const value = 1;\nconsole.log(value);\n');
    assert.deepEqual(await server.invoke('workspace_file_read', { path: 'sample.js', max_bytes: 10 }), {
      path: 'sample.js', startLine: 1, endLine: 3, totalLines: 3, content: 'const valu',
      truncated: true, totalBytes: Buffer.byteLength('const value = 1;\nconsole.log(value);\n'), maxBytes: 10
    });
    const defaultBoundedRead = await server.invoke('workspace_file_read', { path: 'large.txt' });
    assert.equal(defaultBoundedRead.startLine, 1);
    assert.equal(defaultBoundedRead.endLine, 100);
    assert.equal(defaultBoundedRead.totalLines, 203);
    assert.equal(Buffer.byteLength(defaultBoundedRead.content), 8 * 1024);
    assert.equal(defaultBoundedRead.truncated, true);
    await assert.rejects(server.invoke('workspace_file_read', { path: 'sample.js', max_bytes: 0 }), /max_bytes must be between/);
    assert.deepEqual(await server.invoke('workspace_file_edit', { path: 'sample.js', target: 'value = 1', replacement: 'value = 2' }), {
      path: 'sample.js', modified: true, bytes: Buffer.byteLength('const value = 2;\nconsole.log(value);\n')
    });
    const concurrent = await Promise.allSettled([
      server.invoke('workspace_file_edit', { path: 'sample.js', target: 'value = 2', replacement: 'value = 3' }),
      server.invoke('workspace_file_edit', { path: 'sample.js', target: 'value = 2', replacement: 'value = 4' })
    ]);
    assert.equal(concurrent.filter(item => item.status === 'fulfilled').length, 1, 'same-task writes are serialized around authorization and hash checkpoint');
    assert.match(fs.readFileSync(source, 'utf8'), /value = [34]/);
    await assert.rejects(server.invoke('workspace_file_edit', { path: 'sample.js', target: 'value', replacement: 'item' }), /exactly once/);
    const duplicateEdit = await server.handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: {
      name: 'workspace_file_edit', arguments: { path: 'sample.js', target: 'value', replacement: 'item' }
    } });
    assert.equal(duplicateEdit.result.isError, true);
    assert.equal(duplicateEdit.result.structuredContent.preWrite, true);
    assert.deepEqual(duplicateEdit.result.structuredContent.toolFailure,
      { type: 'EDIT_TARGET_VALIDATION', version: 1, reason: 'not_unique' });
    assert.match(duplicateEdit.result.structuredContent.error, /Target string must occur exactly once/);
    const beforeMissingTarget = fs.readFileSync(source, 'utf8');
    const missingTarget = await server.handle({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: {
      name: 'workspace_file_edit', arguments: { path: 'sample.js', target: 'absent-target', replacement: 'item' }
    } });
    assert.equal(missingTarget.result.isError, true);
    assert.equal(missingTarget.result.structuredContent.preWrite, true);
    assert.equal(missingTarget.result.structuredContent.toolFailure.reason, 'not_found');
    assert.equal(fs.readFileSync(source, 'utf8'), beforeMissingTarget);
    assert.deepEqual(await server.invoke('workspace_check', { kind: 'syntax', path: 'sample.js' }), {
      command: process.execPath, args: ['--check', source], cwd: workspaceDir, exitCode: 0, stdout: 'ok', stderr: ''
    });
    await assert.rejects(server.invoke('workspace_check', { kind: 'flutter-test', path: 'test/sample_test.dart' }), /exact_path_not_leased/);
    const checksOnly = createServer({ workspaceDir, sessionId: 'session_workspace_check', writeApproved: true,
      taskOwnershipContext: { ...taskOwnershipContext, allowedTools: ['bash'], allowedPaths: ['test/sample_test.dart'] },
      taskRegistryStore, run: async (command, args) => ({ command, args }) });
    assert.deepEqual(checksOnly.tools.map(tool => tool.name), ['workspace_check']);
    assert.deepEqual(await checksOnly.invoke('workspace_check', { kind: 'flutter-test', path: 'test/sample_test.dart' }), {
      command: 'flutter', args: ['test', path.join(workspaceDir, 'test/sample_test.dart')]
    });
    assert.deepEqual(await checksOnly.invoke('workspace_check', { kind: 'flutter-analyze', path: 'test/sample_test.dart' }), {
      command: 'flutter', args: ['analyze', path.join(workspaceDir, 'test/sample_test.dart')]
    });
    assert.deepEqual(await checksOnly.invoke('workspace_check', { kind: 'dart-analyze', path: 'test/sample_test.dart' }), {
      command: 'dart', args: ['analyze', path.join(workspaceDir, 'test/sample_test.dart')]
    });
    await assert.rejects(server.invoke('workspace_check', { kind: 'flutter-analyze', path: 'test/sample_test.dart' }), /exact_path_not_leased/);
    await assert.rejects(checksOnly.invoke('workspace_check', { kind: 'flutter-analyze', path: 'test/sample_test.dart', command: 'rm' }), /Unsupported workspace_check command/);
    assert.deepEqual((await checksOnly.invoke('workspace_check', { kind: 'diff' })).args,
      ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--check', '--', 'test/sample_test.dart']);
    assert.deepEqual(await server.invoke('workspace_file_create', { path: 'new.txt', content: 'new' }), { path: 'new.txt', created: true, bytes: 3 });
    const expectedAgentCoord = resolveAgentCoordPath();
    assert.deepEqual(await server.invoke('workspace_check', {
      command: 'agent-coord commit-slice --repo . --paths sample.js new.txt -m workspace-slice-commit'
    }), {
      command: expectedAgentCoord, args: ['commit-slice', '--repo', '.', '--paths', 'sample.js', 'new.txt', '-m', 'workspace-slice-commit'],
      cwd: workspaceDir, exitCode: 0, stdout: 'ok', stderr: ''
    });
    assert.deepEqual(await server.invoke('workspace_check', {
      kind: 'commit-slice', paths: ['sample.js', 'new.txt'], message: 'workspace-slice-commit'
    }), {
      command: expectedAgentCoord, args: ['commit-slice', '--repo', '.', '--paths', 'sample.js', 'new.txt', '-m', 'workspace-slice-commit'],
      cwd: workspaceDir, exitCode: 0, stdout: 'ok', stderr: ''
    });
    await assert.rejects(server.invoke('workspace_check', {
      command: 'agent-coord commit-slice --repo . --paths sample.js tests/sample.test.js -m workspace-slice-commit'
    }), /exact_path_not_leased/);
    await assert.rejects(server.invoke('workspace_check', {
      command: 'agent-coord commit-slice --repo . --paths sample.js missing.js -m workspace-slice-commit'
    }), /does not exist/);
    await assert.rejects(server.invoke('workspace_check', {
      command: 'agent-coord commit-slice --repo . --paths sample.js -m bad;rm'
    }), /Unsupported workspace_check command/);
    await assert.rejects(server.invoke('workspace_check', {
      command: 'agent-coord commit-slice --repo . --paths sample.js -m "two words"'
    }), /Unsupported workspace_check command/);
    await assert.rejects(server.invoke('workspace_check', {
      command: 'agent-coord commit-slice --repo /tmp --paths sample.js -m workspace-slice-commit'
    }), /Unsupported workspace_check command/);
    await assert.rejects(server.invoke('workspace_check', {
      command: 'agent-coord commit-slice --repo . --paths sample.js -m workspace-slice-commit',
      kind: 'commit-slice', paths: ['sample.js'], message: 'different-message'
    }), /conflicts with kind\/path/);
    await assert.rejects(server.invoke('workspace_file_create', { path: 'sample.js', content: 'overwrite' }), /EEXIST/);
    await assert.rejects(server.invoke('workspace_file_edit', { path: 'tests/sample.test.js', target: 'x', replacement: 'y' }), /exact_path_not_leased/);
    await assert.rejects(server.invoke('workspace_file_read', { path: '../outside' }), /cannot traverse/);
    await assert.rejects(server.invoke('workspace_file_read', { path: '.env.local' }), /Secret-like/);

    const listed = await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(listed.result.tools.length, 4);
    const called = await server.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'workspace_file_read', arguments: { path: 'sample.js' } } });
    assert.equal(called.result.structuredContent.content, fs.readFileSync(source, 'utf8'));

    const readOnly = createServer({ workspaceDir, sessionId: 'session_workspace_002', writeApproved: false });
    assert.deepEqual(readOnly.tools.map(tool => tool.name), ['workspace_file_read']);
    const checkCall = { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'workspace_check', arguments: { kind: 'node-test', path: 'tests/sample.test.js' } } };
    assert.match((await readOnly.handle(checkCall)).result.content[0].text, /requires a validated BigBrother task card/);
    assert.match((await server.handle(checkCall)).result.content[0].text, /exact_path_not_leased/);

    await taskRegistryStore.createTask({ taskKey: 'workspace-check-only', title: 'Read-only bounded check', creatorChatId: 'manager-chat',
      repositoryPath: workspaceDir, baseSha: 'b'.repeat(40), paths: ['tests/sample.test.js'], idempotencyKey: 'create-check-only' });
    await taskRegistryStore.claimTask({ taskKey: 'workspace-check-only', ownerChatId: 'manager-chat', idempotencyKey: 'claim-check-only', leaseMs: 30_000 });
    const checkOnly = createServer({ workspaceDir, sessionId: 'session_workspace_check_only', writeApproved: false,
      taskOwnershipContext: { origin: 'only-chat-internal', originHostId: taskRegistryStore.hostId, taskKey: 'workspace-check-only',
        ownerChatId: 'manager-chat', repositoryPath: workspaceDir, allowedPaths: ['tests/sample.test.js'], allowedTools: ['exec_command'] },
      taskRegistryStore, run: async (command, args, cwd) => ({ command, args, cwd, exitCode: 0, stdout: 'pass', stderr: '' }) });
    assert.deepEqual(checkOnly.tools.map(tool => tool.name), ['workspace_check'], 'an exec_command-only task exposes only its bounded check bridge');
    assert.deepEqual(await checkOnly.invoke('workspace_check', { kind: 'node-test', path: 'tests/sample.test.js' }), {
      command: process.execPath, args: ['--test', path.join(workspaceDir, 'tests/sample.test.js')], cwd: workspaceDir, exitCode: 0, stdout: 'pass', stderr: ''
    });
    assert.deepEqual(await checkOnly.invoke('workspace_check', { command: 'node --test tests/sample.test.js' }), {
      command: process.execPath, args: ['--test', path.join(workspaceDir, 'tests/sample.test.js')], cwd: workspaceDir, exitCode: 0, stdout: 'pass', stderr: ''
    }, 'the exec_command alias must normalize to the same bounded check');
    assert.deepEqual(await checkOnly.invoke('workspace_check', { command: 'node --test tests/sample.test.js', kind: 'node-test', path: 'tests/sample.test.js' }), {
      command: process.execPath, args: ['--test', path.join(workspaceDir, 'tests/sample.test.js')], cwd: workspaceDir, exitCode: 0, stdout: 'pass', stderr: ''
    }, 'a redundant structured form is accepted only when it exactly agrees with the fixed command');
    await assert.rejects(checkOnly.invoke('workspace_check', { command: 'node --test tests/sample.test.js', kind: 'node-test', path: 'sample.js' }), /conflicts with kind\/path/);
    await assert.rejects(checkOnly.invoke('workspace_check', { command: 'node --test tests/sample.test.js && touch /tmp/pwned' }), /Unsupported workspace_check command/);
    await assert.rejects(checkOnly.invoke('workspace_check', { command: 'node --check sample.js' }), /exact_path_not_leased/);
    await assert.rejects(checkOnly.invoke('workspace_file_edit', { path: 'sample.js', target: '1', replacement: '2' }), /edit_file.*apply_patch/);

    await assert.rejects(readOnly.invoke('workspace_file_edit', { path: 'sample.js', target: '2', replacement: '3' }), /validated BigBrother task card/);
    const mismatchedOwner = createServer({ workspaceDir, sessionId: 'session_workspace_003', writeApproved: true,
      taskOwnershipContext: { ...taskOwnershipContext, ownerChatId: 'other-chat' }, taskRegistryStore });
    await assert.rejects(mismatchedOwner.invoke('workspace_file_edit', { path: 'sample.js', target: '2', replacement: '3' }), /active_owner_lease_required/);
    assert.equal(taskRegistryStore.getTask('workspace-slice').ownership.events.some(event => event.action === 'denied_write' && event.chatId === 'other-chat'), true);
    assert.equal(taskRegistryStore.getTask('workspace-slice').ownership.events.some(event => event.action === 'authorized_write' && event.chatId === 'manager-chat'), true);

    const editOnly = createServer({ workspaceDir, sessionId: 'session_workspace_004', writeApproved: true,
      taskOwnershipContext: { ...taskOwnershipContext, allowedTools: ['edit_file'] }, taskRegistryStore });
    assert.deepEqual(editOnly.tools.map(tool => tool.name), ['workspace_file_edit']);
    const currentValue = /value = ([34])/.exec(fs.readFileSync(source, 'utf8'))[1];
    assert.equal((await editOnly.invoke('workspace_file_edit', {
      path: 'sample.js', target: `value = ${currentValue}`, replacement: 'value = 9'
    })).modified, true, 'edit_file-only task cards must expose a gated write bridge');
    await assert.rejects(editOnly.invoke('workspace_file_create', { path: 'new.txt', content: 'not allowed' }), /requires the 'write_file' capability/);
    await assert.rejects(server.invoke('workspace_check', { kind: 'flutter-test', path: 'tests/sample.test.js' }), /Check kind must match/);
    await assert.rejects(server.invoke('workspace_check', { kind: 'shell', path: 'sample.js' }), /Check kind must match/);
    fs.appendFileSync(path.join(workspaceDir, 'test/sample_test.dart'), '\n// outside change');
    await assert.rejects(checksOnly.invoke('workspace_check', { kind: 'flutter-test', path: 'test/sample_test.dart' }), /path_content_changed/);
    now += 31_000;
    await assert.rejects(server.invoke('workspace_check', { kind: 'syntax', path: 'sample.js' }), /active_owner_lease_required/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveAgentCoordPath deterministically locates executable across PATH, user bin directories, and platforms', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-agent-coord-bin-'));
  try {
    const workspaceDir = fs.realpathSync(root);
    const fakeHome = path.join(workspaceDir, 'home');
    const localBin = path.join(fakeHome, '.local', 'bin');
    const customBin = path.join(workspaceDir, 'custom-bin');
    const winBin = path.join(workspaceDir, 'win-bin');
    fs.mkdirSync(localBin, { recursive: true });
    fs.mkdirSync(customBin, { recursive: true });
    fs.mkdirSync(winBin, { recursive: true });

    const localCoord = path.join(localBin, 'agent-coord');
    fs.writeFileSync(localCoord, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.chmodSync(localCoord, 0o755);

    const customCoord = path.join(customBin, 'agent-coord');
    fs.writeFileSync(customCoord, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.chmodSync(customCoord, 0o755);

    const winCoord = path.join(winBin, 'agent-coord.cmd');
    fs.writeFileSync(winCoord, '@echo off\r\nexit /b 0\r\n');

    assert.equal(
      resolveAgentCoordPath({ env: { PATH: customBin }, homeDir: fakeHome, platform: 'darwin' }),
      customCoord,
      'PATH match takes precedence over fallback user directories'
    );
    assert.equal(
      resolveAgentCoordPath({ env: { PATH: '/nonexistent/bin' }, homeDir: fakeHome, platform: 'darwin' }),
      localCoord,
      'standard ~/.local/bin directory resolves when GUI/daemon PATH omits user bin'
    );
    const codexHome = path.join(workspaceDir, 'codex-home');
    const codexBin = path.join(codexHome, '.codex', 'bin');
    fs.mkdirSync(codexBin, { recursive: true });
    const codexCoord = path.join(codexBin, 'agent-coord');
    fs.writeFileSync(codexCoord, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.chmodSync(codexCoord, 0o755);
    assert.equal(
      resolveAgentCoordPath({ env: { PATH: '/nonexistent/bin' }, homeDir: codexHome, platform: 'darwin' }),
      codexCoord,
      'standard ~/.codex/bin directory resolves on POSIX (darwin) when PATH omits user bin'
    );
    assert.equal(
      resolveAgentCoordPath({ env: { ONLY_CHAT_AGENT_COORD_BIN: customCoord, PATH: '' }, homeDir: fakeHome, platform: 'darwin' }),
      customCoord,
      'explicit ONLY_CHAT_AGENT_COORD_BIN override resolves when validated executable'
    );
    assert.equal(
      resolveAgentCoordPath({ env: { ONLY_CHAT_AGENT_COORD_BIN: 'relative/agent-coord', PATH: customBin }, homeDir: fakeHome, platform: 'darwin' }),
      customCoord,
      'relative unverified override is ignored in favor of validated absolute executable'
    );
    assert.equal(
      resolveAgentCoordPath({ env: { Path: winBin }, homeDir: fakeHome, platform: 'win32' }),
      winCoord,
      'win32 resolves .cmd/.exe executable candidates from Path'
    );

    const sampleFile = path.join(workspaceDir, 'sample.js');
    fs.writeFileSync(sampleFile, 'const ok = true;\n');
    const dataDir = path.join(workspaceDir, 'data');
    const taskRegistryStore = new TaskRegistryStore({ dataDir });
    await taskRegistryStore.createTask({
      taskKey: 'coord-resolve-slice', title: 'Coord resolve slice', creatorChatId: 'manager-chat',
      repositoryPath: workspaceDir, baseSha: 'c'.repeat(40), paths: ['sample.js'],
      idempotencyKey: 'create-coord-resolve-slice'
    });
    await taskRegistryStore.claimTask({
      taskKey: 'coord-resolve-slice', ownerChatId: 'manager-chat',
      idempotencyKey: 'claim-coord-resolve-slice', leaseMs: 30_000
    });
    const server = createServer({
      workspaceDir, sessionId: 'session_coord_resolve_01', writeApproved: true,
      homeDir: fakeHome, env: { PATH: '/nonexistent/bin' }, platform: 'darwin',
      taskOwnershipContext: {
        origin: 'only-chat-internal', originHostId: taskRegistryStore.hostId, taskKey: 'coord-resolve-slice',
        ownerChatId: 'manager-chat', repositoryPath: workspaceDir, allowedPaths: ['sample.js'],
        allowedTools: ['exec_command']
      },
      taskRegistryStore,
      run: async (command, args, cwd) => ({ command, args, cwd, exitCode: 0, stdout: 'committed', stderr: '' })
    });
    const commitRes = await server.invoke('workspace_check', {
      command: 'agent-coord commit-slice --repo . --paths sample.js -m slice-ok'
    });
    assert.equal(commitRes.command, localCoord);
    assert.deepEqual(commitRes.args, ['commit-slice', '--repo', '.', '--paths', 'sample.js', '-m', 'slice-ok']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
