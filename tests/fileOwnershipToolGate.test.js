'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { AgentEngine, allowedProfileToolsFor } = require('../src/core/AgentEngine.js');
const { ToolRegistry } = require('../src/tools/ToolRegistry.js');

test('file edit and write profiles expose ownership inspection without widening mutations', () => {
  assert.deepEqual(allowedProfileToolsFor('file-edit'), ['read_file', 'edit_file', 'workspace_path_ownership']);
  assert.deepEqual(allowedProfileToolsFor('file-write'), ['read_file', 'write_file', 'workspace_path_ownership']);
  assert.deepEqual(allowedProfileToolsFor('file-read'), ['read_file']);
  assert.deepEqual(allowedProfileToolsFor('file-search'), ['search_files', 'read_file']);
});

async function withWorkspace(run) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-file-owner-'));
  try { await run(workspace); }
  finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    assert.equal(fs.existsSync(workspace), false, 'temporary workspace must be removed');
  }
}

function createEngine(workspace, calls) {
  const store = {
    hostId: 'f86ce49e-c2b6-4aa0-a691-d2c66bd42b87',
    async authorizeFileMutation(input) {
      calls.authorize.push(input);
      const allowed = input.allowedPaths.some(scope => {
        const relative = path.relative(workspace, input.filePaths[0]).split(path.sep).join('/');
        return scope === relative || relative.startsWith(`${scope}/`);
      });
      return allowed ? { authorized: true, snapshots: [{ path: 'src', expected: { exists: true, kind: 'tree', sha256: 'a'.repeat(64), fileCount: 1, byteCount: 1 } }] }
        : { authorized: false, reason: 'exact_path_not_leased' };
    },
    async recordFileMutation(input) {
      calls.record.push(input);
      return { updated: true };
    }
  };
  const registry = new ToolRegistry({
    workspaceDir: workspace, sandboxRoot: workspace, browserEnabled: false, providerConnectionsEnabled: false,
    taskRegistryStore: store,
    commandRunner: async (command, _onChunk, options) => {
      calls.command.push({ command, options });
      return { exitCode: 0, stdout: '', stderr: '' };
    }
  });
  const engine = Object.create(AgentEngine.prototype);
  engine.requireTaskOwnership = true;
  engine.workspaceDir = workspace;
  engine.tools = registry;
  engine.ownership = { acquireLocks: () => ({ acquired: true }), releaseLocks: () => {} };
  engine.currentSession = { sessionId: 'ses_0123456789abcdef' };
  return engine;
}

test('executor file mutations require a verified task lease at the ToolRegistry boundary', async () => {
  await withWorkspace(async workspace => {
    const calls = { authorize: [], record: [], command: [] };
    const engine = createEngine(workspace, calls);
    const context = {
      origin: 'only-chat-internal', originHostId: engine.tools.taskRegistryStore.hostId,
      taskKey: 'file-slice', ownerChatId: 'manager-session', repositoryPath: workspace,
      allowedPaths: ['src/allowed.js']
    };
    const pathInScope = path.join(workspace, 'src/allowed.js');

    await assert.rejects(engine._executeToolCall({ name: 'write_file', args: { path: pathInScope, content: 'no lease' } }, null), /소유권 lease/i);
    await engine._executeToolCall({ name: 'write_file', args: { path: pathInScope, content: 'owned' } }, null, context);
    assert.equal(fs.readFileSync(pathInScope, 'utf8'), 'owned');
    assert.equal(calls.authorize.length, 1);
    assert.equal(calls.record.length, 1);

    await assert.rejects(engine._executeToolCall({ name: 'write_file', args: { path: path.join(workspace, 'src/outside.js'), content: 'blocked' } }, null, context), /exact_path_not_leased/);
    assert.equal(fs.existsSync(path.join(workspace, 'src/outside.js')), false);
  });
});

test('BigBrother read_file enforces exact task paths and explicitly scoped directories', async () => {
  await withWorkspace(async workspace => {
    const calls = { authorize: [], record: [], command: [] };
    const engine = createEngine(workspace, calls);
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'src/allowed.js'), 'allowed source');
    fs.writeFileSync(path.join(workspace, 'src/outside.js'), 'out of scope');
    fs.mkdirSync(path.join(workspace, 'docs/nested'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'docs/nested/readme.md'), 'scoped directory read');
    const fileContext = {
      origin: 'only-chat-internal', originHostId: engine.tools.taskRegistryStore.hostId,
      taskKey: 'read-file-scope', ownerChatId: 'manager-session', repositoryPath: workspace,
      allowedPaths: ['src/allowed.js']
    };

    assert.equal(await engine._executeToolCall({ name: 'read_file', args: { path: 'src/allowed.js' } }, null, fileContext), 'allowed source');
    await assert.rejects(engine._executeToolCall({ name: 'read_file', args: { path: 'src/outside.js' } }, null, fileContext), /restricted to the exact task paths/);
    await assert.rejects(engine._executeToolCall({ name: 'read_file', args: { path: '../outside.txt' } }, null, fileContext), /restricted to the exact task paths/);

    const directoryContext = { ...fileContext, allowedPaths: ['docs'] };
    assert.equal(await engine._executeToolCall({ name: 'read_file', args: { path: 'docs/nested/readme.md' } }, null, directoryContext), 'scoped directory read');
    assert.deepEqual(calls.command, [], 'read scope checks do not route through shell');
  });
});

test('executor apply_patch checks every parsed target and executor shell commands are blocked', async () => {
  await withWorkspace(async workspace => {
    const calls = { authorize: [], record: [], command: [] };
    const engine = createEngine(workspace, calls);
    const context = {
      origin: 'only-chat-internal', originHostId: engine.tools.taskRegistryStore.hostId,
      taskKey: 'file-slice', ownerChatId: 'manager-session', repositoryPath: workspace,
      allowedPaths: ['src/allowed.js']
    };
    const patch = [
      'diff --git a/src/outside.js b/src/outside.js',
      'index 1111111..2222222 100644',
      '--- a/src/outside.js',
      '+++ b/src/outside.js',
      '@@ -1 +1 @@',
      '-old',
      '+new',
      ''
    ].join('\n');
    await assert.rejects(engine._executeToolCall({ name: 'apply_patch', args: { patch } }, null, context), /exact_path_not_leased/);
    assert.equal(calls.command.length, 0, 'out-of-scope patches must not reach git apply');
    await assert.rejects(engine._executeToolCall({ name: 'exec_command', args: { command: 'touch src/allowed.js' } }, null, context), /작업 소유권 셸/);
    assert.equal(calls.command.length, 0, 'shell commands must not bypass the exact file gate');
  });
});

test('root conversation engines fail closed on file writes and shell commands by default', async () => {
  await withWorkspace(async workspace => {
    const dataDir = path.join(workspace, 'isolated-profile');
    const engine = new AgentEngine({ isolated: true, dataDir, workspaceDir: path.join(dataDir, 'workspace') });
    const target = path.join(engine.workspaceDir, 'blocked.js');

    assert.equal(engine.requireTaskOwnership, true);
    await assert.rejects(engine._executeToolCall({ name: 'write_file', args: { path: target, content: 'must not persist' } }, null), /검증된 Only Chat 작업 소유권 lease/i);
    await assert.rejects(engine._executeToolCall({ name: 'exec_command', args: { command: 'touch blocked.js' } }, null), /셸의 변경 경로를 검증할 수 없어/);
    assert.equal(fs.existsSync(target), false);
  });
});

test('provider CLI cannot bypass BigBrother with broad workspace-write approval', async () => {
  const engine = Object.create(AgentEngine.prototype);
  let approvalRequests = 0;
  engine.requireTaskOwnership = true;
  engine._requestToolApproval = async () => { approvalRequests++; return true; };

  await assert.rejects(engine._requestProviderWorkspaceWriteApproval({ directory: '/repo', reason: 'edit files' }, { fullAccess: true }), /BigBrother requires exact task-card paths/);
  assert.equal(approvalRequests, 0, 'broad CLI approval must not replace exact task-card ownership');
});

test('AgentEngine passes BigBrother write denial to provider adapters', async () => {
  const engine = Object.create(AgentEngine.prototype);
  let providerContext;
  engine.isolated = true;
  engine.requireTaskOwnership = true;
  engine.workspaceDir = '/workspace';
  engine.currentSession = { sessionId: 'session-bigbrother' };
  engine.providerAdapter = async (_tier, _history, _hooks, context) => { providerContext = context; return { content: 'read-only', toolCalls: [] }; };

  const taskOwnershipContext = { origin: 'only-chat-internal', originHostId: 'host-test', taskKey: 'task-test',
    ownerChatId: 'manager-chat', repositoryPath: '/workspace', allowedPaths: ['src/owned.js'] };
  const result = await engine._callProviderWithFallback({ id: 'codex', provider: 'codex' }, [{ role: 'user', content: 'inspect' }], {}, {
    reasoningEffort: 'low', approvalPolicy: 'never', fullAccess: false, taskOwnershipContext
  });
  assert.equal(result.content, 'read-only');
  assert.equal(providerContext.allowWorkspaceWrite, false);
  assert.deepEqual(providerContext.taskOwnershipContext, taskOwnershipContext,
    'the task card reaches the exact-path MCP gate without enabling native CLI writes');
});
