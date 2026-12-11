'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const { CodexCliAdapter } = require('../src/providers/CodexCliAdapter.js');
const { assignedDisplay } = require('../src/connectors/OnlyChatAgentDisplayInfoMcpServer.js');
const { providerFailureCategory } = require('../src/core/AgentEngine.js');
const { createToolSummary } = require('../bin/codex.js');

test('Codex quota reader uses the matching profile and reports the tightest usage window', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-codex-quota-'));
  try {
    const profile = path.join(root, 'codex-profiles', 'primary');
    createProfile(profile, 'primary@example.com');
    const methods = [];
    const adapter = new CodexCliAdapter({ dataDir: root, spawn: (_command, args, options) => {
      assert.deepEqual(args, ['app-server', '--listen', 'stdio://']);
      assert.equal(options.env.CODEX_HOME, profile);
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.kill = () => {};
      child.stdin.on('data', bytes => {
        const { id, method } = JSON.parse(bytes);
        methods.push(method);
        if (id === 1) queueMicrotask(() => child.stdout.write(JSON.stringify({ id, result: {} }) + '\n'));
        if (id === 2) queueMicrotask(() => child.stdout.write(JSON.stringify({ id, result: { rateLimitsByLimitId: { codex: {
          primary: { usedPercent: 91, resetsAt: 1795008807 }, secondary: { usedPercent: 30, resetsAt: 1795000000 }
        } } } }) + '\n'));
      });
      return child;
    } });
    assert.equal(await adapter.readQuota({ id: 'primary', email: 'other@example.com' }), null);
    assert.deepEqual(await adapter.readQuota({ id: 'primary', email: 'primary@example.com' }), {
      remainingPercent: 9, nextResetAt: new Date(1795008807 * 1000).toISOString()
    });
    assert.deepEqual(methods, ['initialize', 'initialized', 'account/rateLimits/read']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI summary counts tools and marks command failure as task failure', () => {
  const summary = createToolSummary();
  const originalLog = console.log;
  console.log = () => {};
  try {
    summary.onToolStart({ id: 'failed-command', name: 'exec_command' });
    summary.onToolEnd({ call: { id: 'failed-command', name: 'exec_command' }, result: { exitCode: 1 } });
    summary.onToolStart({ id: 'successful-read', name: 'read_file' });
    summary.onToolEnd({ call: { id: 'successful-read', name: 'read_file' }, result: { ok: true } });
    assert.deepEqual(summary.counts(), { total: 2, failed: 1, successful: 1 });
  } finally {
    console.log = originalLog;
  }
});

function makeToken(email) {
  return `header.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.signature`;
}

function createProfile(profilePath, email) {
  fs.mkdirSync(profilePath, { recursive: true });
  fs.writeFileSync(path.join(profilePath, 'auth.json'), JSON.stringify({ tokens: { id_token: makeToken(email) } }));
}

test('Codex runs coding tools inside the selected workspace and reports tool events', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-codex-adapter-test-'));
  try {
    const dataDir = path.join(root, 'data');
    const workspaceDir = path.join(root, 'workspace');
    const profileDir = path.join(dataDir, 'codex-profiles', 'codex-primary');
    fs.mkdirSync(workspaceDir, { recursive: true });
    createProfile(profileDir, 'primary@example.com');

    let spawnArgs;
    let spawnEnv;
    let agentPrompt = '';
    let workspaceApproval;
    const fakeSpawn = (_command, args, options) => {
      spawnArgs = args;
      spawnEnv = options.env;
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdin.on('data', chunk => { agentPrompt += chunk.toString('utf8'); });
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      const outputPath = args[args.indexOf('--output-last-message') + 1];
      const events = [
        { type: 'item.started', item: { id: 'cmd-1', type: 'command_execution', command: "printf 'OK'" } },
        { type: 'item.completed', item: { id: 'cmd-1', type: 'command_execution', command: "printf 'OK'", exit_code: 0, stdout: 'OK', stderr: '' } },
        { type: 'item.started', item: { id: 'cmd-2', type: 'command_execution', command: "printf 'FLUTTER'" } },
        { type: 'item.completed', item: { id: 'cmd-2', type: 'command_execution', command: "printf 'FLUTTER'", exit_code: 0, aggregated_output: 'FLUTTER' } },
        { type: 'item.completed', item: { id: 'edit-1', type: 'file_change', changes: [{ path: path.join(workspaceDir, 'result.txt'), kind: { type: 'add' } }] } }
      ];
      child.stdin.resume();
      child.stdout.end(events.map(event => JSON.stringify(event)).join('\n') + '\n', () => {
        fs.writeFileSync(outputPath, '작업 완료');
        child.emit('close', 0);
      });
      return child;
    };

    const adapter = new CodexCliAdapter({ dataDir, defaultCodexHome: path.join(root, 'empty-home'), command: '/fake/codex', spawn: fakeSpawn });
    const toolStarts = [];
    const toolEnds = [];
    const toolOutput = [];
    const messages = [];
    const executorInstructions = 'Codex CLI tool policy: use exec_command; do not request Only Chat-only tools.';
    const response = await adapter.call(
      { id: 'codex-primary', model: 'gpt-6-luna', email: 'primary@example.com' },
      [{ role: 'system', content: executorInstructions }, { role: 'user', content: '이 폴더의 파일을 수정해줘.' }],
      {
        onToolStart: call => toolStarts.push(call),
        onToolEnd: result => toolEnds.push(result),
        onToolOutput: output => toolOutput.push(output.text),
        onMessageDelta: text => messages.push(text)
      },
      {
        workspaceDir, reasoningEffort: 'low', approvalPolicy: 'on-request',
        requestWorkspaceWriteApproval: async request => { workspaceApproval = request; return true; }
      }
    );

    assert.equal(response.content, '작업 완료');
    assert.deepEqual(response.toolCalls, []);
    assert.equal(spawnArgs[spawnArgs.indexOf('--sandbox') + 1], 'workspace-write');
    assert.ok(spawnArgs.includes('approval_policy="never"'), 'the non-interactive child cannot independently approve sandbox escalations');
    assert.equal(workspaceApproval.directory, workspaceDir);
    assert.match(workspaceApproval.reason, /Codex CLI는 이 요청 중 셸 명령을 실행하고 작업공간 파일을 수정할 수 있습니다/);
    if (process.platform === 'darwin') assert.match(workspaceApproval.reason, /35Closer 도구.*별도 승인이 필요합니다/);
    const trustedInstructions = spawnArgs.find(arg => String(arg).startsWith('developer_instructions='));
    assert.ok(trustedInstructions, 'the child receives trusted developer instructions');
    assert.ok(trustedInstructions.includes(executorInstructions));
    if (process.platform === 'darwin') {
      assert.match(trustedInstructions, /Mac 전원 안전 규칙/);
      assert.match(trustedInstructions, /직접 실행하지 마세요/);
      assert.ok(spawnArgs.includes('mcp_servers.onlychat_35closer.enabled=true'));
      assert.ok(spawnArgs.includes(`mcp_servers.onlychat_35closer.args=${JSON.stringify([path.join(__dirname, '../src/connectors/OnlyChat35CloserMcpServer.js')])}`));
      assert.equal(spawnEnv.ONLY_CHAT_35CLOSER_CLI, path.join(os.homedir(), 'appDev/devtool/35Closer_App/scripts/35closerctl'));
      assert.doesNotMatch(agentPrompt, /Mac 전원 안전 규칙/);
    }
    assert.equal(spawnArgs[spawnArgs.indexOf('--cd') + 1], workspaceDir);
    assert.equal(spawnArgs.some(arg => String(arg).includes('onlychat_mac_screen')), false);
    assert.equal(spawnEnv.CODEX_HOME, profileDir);
    assert.match(agentPrompt, /대상 경로가 분명하지 않으면 먼저 경로를 물어보세요/);
    assert.match(agentPrompt, /도구 실행의 성공 결과가 확인된 경우에만 변경을 완료했다고 말하고/);
    assert.match(agentPrompt, /쉬운 한국어로 간단히 쓰고/);
    assert.doesNotMatch(agentPrompt, /SYSTEM\n/);
    assert.match(agentPrompt, /USER\n이 폴더의 파일을 수정해줘/);
    assert.equal(toolStarts.length, 3);
    assert.equal(toolStarts[0].name, 'exec_command');
    assert.equal(toolStarts[1].name, 'exec_command');
    assert.equal(toolStarts[2].name, 'file_change');
    assert.equal(toolEnds.length, 3);
    assert.deepEqual(toolOutput, ['OK', 'FLUTTER']);
    assert.deepEqual(messages, ['작업 완료']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Codex on-request policy fails closed without explicit workspace approval', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-codex-workspace-approval-'));
  try {
    const dataDir = path.join(root, 'data');
    const workspaceDir = path.join(root, 'workspace');
    fs.mkdirSync(workspaceDir, { recursive: true });
    createProfile(path.join(dataDir, 'codex-profiles', 'codex-primary'), 'primary@example.com');
    let spawnCount = 0;
    const adapter = new CodexCliAdapter({
      dataDir, defaultCodexHome: path.join(root, 'empty-home'), command: '/fake/codex',
      spawn: () => { spawnCount++; throw new Error('must not spawn'); }
    });
    const tier = { id: 'codex-primary', model: 'gpt-6-luna', email: 'primary@example.com' };
    const history = [{ role: 'user', content: '파일을 수정해줘.' }];
    await assert.rejects(adapter.call(tier, history, {}, { workspaceDir, reasoningEffort: 'low' }), error => error.category === 'approval_required');
    await assert.rejects(adapter.call(tier, history, {}, {
      workspaceDir, reasoningEffort: 'low', approvalPolicy: 'on-request',
      requestWorkspaceWriteApproval: async request => {
        assert.equal(request.directory, workspaceDir);
        return false;
      }
    }), error => error.category === 'approval_denied');
    assert.equal(spawnCount, 0, 'the Codex CLI must not start before write-scope approval');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Codex read-only policy removes write, screen, and power-request capabilities', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-codex-read-only-'));
  try {
    const dataDir = path.join(root, 'data');
    const workspaceDir = path.join(root, 'workspace');
    fs.mkdirSync(workspaceDir, { recursive: true });
    createProfile(path.join(dataDir, 'codex-profiles', 'codex-primary'), 'primary@example.com');
    let spawnArgs;
    let spawnEnv;
    const adapter = new CodexCliAdapter({
      dataDir, defaultCodexHome: path.join(root, 'empty-home'), command: '/fake/codex',
      spawn: (_command, args, options) => {
        spawnArgs = args;
        spawnEnv = options.env;
        const child = new EventEmitter();
        child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
        const outputPath = args[args.indexOf('--output-last-message') + 1];
        setImmediate(() => { fs.writeFileSync(outputPath, '읽기 완료'); child.emit('close', 0); });
        return child;
      }
    });
    adapter.macScreenBridge = () => ({ enabled: true, port: 8899, token: 'test-token' });
    const response = await adapter.call(
      { id: 'codex-primary', model: 'gpt-6-luna', email: 'primary@example.com' },
      [{ role: 'user', content: '파일을 읽어줘.' }], {},
      { workspaceDir, reasoningEffort: 'low', approvalPolicy: 'read-only', requestWorkspaceWriteApproval: () => assert.fail('read-only does not request write approval') }
    );
    assert.equal(response.content, '읽기 완료');
    assert.equal(spawnArgs[spawnArgs.indexOf('--sandbox') + 1], 'read-only');
    assert.ok(spawnArgs.includes('approval_policy="never"'));
    assert.ok(spawnArgs.includes('mcp_servers.onlychat_google.enabled=true'), 'read-only Google tools remain available');
    assert.ok(!spawnArgs.some(arg => String(arg).includes('onlychat_35closer')));
    assert.ok(!spawnArgs.some(arg => String(arg).includes('onlychat_mac_screen')));
    assert.equal(spawnEnv.ONLY_CHAT_MAC_SCREEN_PORT, '');
    assert.equal(spawnEnv.ONLY_CHAT_MAC_SCREEN_TOKEN, '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Codex can prepare a BigBrother plan with no execution tools', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-codex-plan-'));
  try {
    const dataDir = path.join(root, 'data');
    createProfile(path.join(dataDir, 'codex-profiles', 'codex-primary'), 'primary@example.com');
    const adapter = new CodexCliAdapter({ dataDir, spawn: (_command, args) => {
      assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
      assert.ok(args.includes('shell_tool') && args.includes('unified_exec'));
      assert.ok(!args.some(arg => arg.startsWith('mcp_servers.')));
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
      child.stdin.on('data', bytes => {
        assert.match(String(bytes), /Create a plan/);
        assert.doesNotMatch(String(bytes), /명령을 실행하세요/);
      });
      const outputPath = args[args.indexOf('--output-last-message') + 1];
      setImmediate(() => { fs.writeFileSync(outputPath, '{"type":"executor_plan"}'); child.emit('close', 0); });
      return child;
    } });
    const reply = await adapter.call({ id: 'codex-primary', model: 'gpt-6-luna', email: 'primary@example.com' },
      [{ role: 'system', content: 'Return a plan only.' }, { role: 'user', content: 'Create a plan' }], {},
      { workspaceDir: root, sessionId: 'ses_plan_1234', reasoningEffort: 'low', allowedTools: [], toolProfile: 'no-tools',
        fullAccess: true, requestWorkspaceWriteApproval: () => assert.fail('planning must not ask for write approval') });
    assert.equal(JSON.parse(reply.content).type, 'executor_plan');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Codex file-read profile exposes only the workspace reader and forwards its evidence', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-codex-file-read-'));
  try {
    const dataDir = path.join(root, 'data');
    createProfile(path.join(dataDir, 'codex-profiles', 'codex-primary'), 'primary@example.com');
    const evidence = [];
    const adapter = new CodexCliAdapter({
      dataDir, defaultCodexHome: path.join(root, 'empty-home'), command: '/fake/codex',
      spawn: (_command, args, { env }) => {
        assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
        assert.ok(args.includes('mcp_servers.onlychat_workspace.enabled_tools=["workspace_file_read"]'));
        assert.ok(args.includes('mcp_servers.onlychat_workspace.required=true'));
        const forwardedEnv = args.find(arg => arg.startsWith('mcp_servers.onlychat_workspace.env_vars='));
        assert.ok(JSON.parse(forwardedEnv.split('=')[1]).includes('ONLY_CHAT_SESSION_ID'));
        assert.ok(!args.some(arg => arg.startsWith('mcp_servers.') && !arg.startsWith('mcp_servers.onlychat_workspace.')));
        assert.equal(env.ONLY_CHAT_WRITE_APPROVED, '0');
        const child = new EventEmitter();
        child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
        const outputPath = args[args.indexOf('--output-last-message') + 1];
        setImmediate(() => {
          const item = { id: 'read-1', type: 'mcp_tool_call', server: 'onlychat_workspace', tool: 'workspace_file_read', arguments: { path: 'src/example.js' } };
          child.stdout.write(JSON.stringify({ type: 'item.started', item }) + '\n');
          child.stdout.write(JSON.stringify({ type: 'item.completed', item: { ...item, status: 'completed', result: { content: [{ type: 'text', text: JSON.stringify({ path: 'src/example.js', content: 'const source = true;' }) }] } } }) + '\n');
          fs.writeFileSync(outputPath, 'const source = true;');
          child.emit('close', 0);
        });
        return child;
      }
    });
    await adapter.call({ id: 'codex-primary', model: 'gpt-6-luna', email: 'primary@example.com' },
      [{ role: 'user', content: 'Read src/example.js' }], { onToolEnd: event => evidence.push(event) },
      { workspaceDir: root, sessionId: 'ses_read_profile', reasoningEffort: 'low', toolProfile: 'file-read',
        approvalPolicy: 'never', fullAccess: true, requestWorkspaceWriteApproval: () => assert.fail('file-read must not ask for write access') });
    assert.deepEqual(evidence, [{ call: { id: 'read-1', name: 'read_file', args: { path: 'src/example.js' } }, result: { path: 'src/example.js', content: 'const source = true;' } }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Codex exposes Only Chat Mac screen tools only when the local opt-in is enabled', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-codex-mac-screen-test-'));
  try {
    const dataDir = path.join(root, 'data');
    const workspaceDir = path.join(root, 'workspace');
    const profileDir = path.join(dataDir, 'codex-profiles', 'codex-primary');
    fs.mkdirSync(workspaceDir, { recursive: true });
    createProfile(profileDir, 'primary@example.com');
    let spawnArgs;
    let spawnEnv;
    const fakeSpawn = (_command, args, options) => {
      spawnArgs = args;
      spawnEnv = options.env;
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
      const outputPath = args[args.indexOf('--output-last-message') + 1];
      child.stdout.end('', () => { fs.writeFileSync(outputPath, '완료'); child.emit('close', 0); });
      return child;
    };
    const adapter = new CodexCliAdapter({ dataDir, defaultCodexHome: path.join(root, 'empty-home'), command: '/fake/codex', spawn: fakeSpawn });
    adapter.macScreenBridge = () => ({ enabled: true, port: 8899, token: 'ephemeral-test-token' });
    let approvalReason = '';
    await adapter.call({ id: 'codex-primary', model: 'gpt-6-luna', email: 'primary@example.com' },
      [{ role: 'user', content: '현재 화면을 확인해줘.' }], {}, {
        workspaceDir, reasoningEffort: 'low', approvalPolicy: 'on-request',
        requestWorkspaceWriteApproval: async request => { approvalReason = request.reason; return true; }
      });
    assert.ok(spawnArgs.includes('mcp_servers.onlychat_mac_screen.enabled=true'));
    assert.ok(spawnArgs.some(arg => String(arg).includes('MacScreenControlMcpServer.js')));
    assert.equal(spawnEnv.ONLY_CHAT_MAC_SCREEN_PORT, '8899');
    assert.equal(spawnEnv.ONLY_CHAT_MAC_SCREEN_TOKEN, 'ephemeral-test-token');
    assert.match(approvalReason, /사용자가 켠 Mac 화면 제어로 화면을 읽거나 조작/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Codex routes only the assigned Only Chat session to its private Cua Driver socket', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-'));
  let socketServer;
  try {
    const dataDir = path.join(root, 'd');
    const workspaceDir = path.join(root, 'w');
    const socketDir = path.join(dataDir, 'agent-workspaces');
    const socketPath = path.join(socketDir, 'a.sock');
    const cuaDriverPath = path.join(root, 'cua-driver');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 });
    createProfile(path.join(dataDir, 'codex-profiles', 'codex-primary'), 'primary@example.com');
    fs.writeFileSync(cuaDriverPath, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    fs.chmodSync(cuaDriverPath, 0o700);
    await new Promise((resolve, reject) => {
      socketServer = net.createServer();
      socketServer.once('error', reject);
      socketServer.listen(socketPath, resolve);
    });
    const assignmentPath = path.join(dataDir, 'agent-workspaces.json');
    fs.writeFileSync(assignmentPath, JSON.stringify({
      mcpServers: {},
      onlyChatSessionAssignments: { version: 1, default: {
          agentID: 'only-chat', socketPath, displayInfoServer: 'agent-display-101',
          virtualDisplay: { displayID: 101, frame: { x: -1280, y: 0, width: 1280, height: 800 } }
        }, sessions: { 'session-1': {
          agentID: 'only-chat', socketPath, displayInfoServer: 'agent-display-101',
          virtualDisplay: { displayID: 101, frame: { x: -1280, y: 0, width: 1280, height: 800 } }
        } }
      }
    }), { mode: 0o600 });
    let spawnArgs;
    const fakeSpawn = (_command, args) => {
      spawnArgs = args;
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
      const outputPath = args[args.indexOf('--output-last-message') + 1];
      child.stdout.end('', () => { fs.writeFileSync(outputPath, '완료'); child.emit('close', 0); });
      return child;
    };
    const adapter = new CodexCliAdapter({ dataDir, defaultCodexHome: path.join(root, 'empty-home'), command: '/fake/codex', spawn: fakeSpawn });
    adapter.cuaDriverPath = cuaDriverPath;
    const tier = { id: 'codex-primary', model: 'gpt-6-luna', email: 'primary@example.com' };
    let approvalReason = '';
    const common = {
      workspaceDir, reasoningEffort: 'low', approvalPolicy: 'on-request',
      requestWorkspaceWriteApproval: async request => { approvalReason = request.reason; return true; }
    };
    await adapter.call(tier, [{ role: 'user', content: '작업을 해줘.' }], {}, { ...common, sessionId: 'session-1' });
    assert.ok(spawnArgs.includes('mcp_servers.onlychat_agent_workspace.enabled=true'));
    assert.ok(spawnArgs.includes(`mcp_servers.onlychat_agent_workspace.args=${JSON.stringify(['mcp', '--socket', socketPath])}`));
    assert.ok(spawnArgs.includes('mcp_servers.onlychat_assigned_display.enabled=true'));
    const displayArgsConfig = spawnArgs.find(arg => String(arg).startsWith('mcp_servers.onlychat_assigned_display.args='));
    const displayArgs = JSON.parse(displayArgsConfig.slice(displayArgsConfig.indexOf('=') + 1));
    assert.deepEqual(displayArgs.slice(1, 5), ['--agent-id', 'only-chat', '--display-id', '101']);
    assert.equal(displayArgs[5], '--cua-session');
    assert.match(displayArgs[6], /^only-chat:[a-f0-9]{24}$/);
    assert.deepEqual(displayArgs.slice(7), ['--x', '-1280', '--y', '0', '--width', '1280', '--height', '800']);
    assert.match(approvalReason, /이 Only Chat 대화에 배정된 워크스테이션/);
    await adapter.call(tier, [{ role: 'user', content: '도구를 사용하지 말고 답해줘.' }], {}, { ...common, sessionId: 'session-1', toolProfile: 'no-tools' });
    assert.ok(!spawnArgs.some(arg => String(arg).includes('onlychat_agent_workspace')), 'explicit no-tools mode cannot attach the desktop bridge');
    assert.ok(!spawnArgs.some(arg => String(arg).includes('onlychat_assigned_display')), 'explicit no-tools mode cannot attach display context');
    await adapter.call(tier, [{ role: 'user', content: '작업을 해줘.' }], {}, { ...common, sessionId: 'session-2' });
    assert.ok(spawnArgs.includes('mcp_servers.onlychat_agent_workspace.enabled=true'), 'default Only Chat route applies to other conversations');
    assert.ok(spawnArgs.includes('mcp_servers.onlychat_assigned_display.enabled=true'));
    const secondDisplayArgsConfig = spawnArgs.find(arg => String(arg).startsWith('mcp_servers.onlychat_assigned_display.args='));
    const secondDisplayArgs = JSON.parse(secondDisplayArgsConfig.slice(secondDisplayArgsConfig.indexOf('=') + 1));
    assert.match(secondDisplayArgs[6], /^only-chat:[a-f0-9]{24}$/);
    assert.notEqual(secondDisplayArgs[6], displayArgs[6], 'conversations receive distinct cursor session labels');
    fs.writeFileSync(assignmentPath, JSON.stringify({ version: 1, sessions: { 'session-1': { socketPath } } }), { mode: 0o600 });
    await adapter.call(tier, [{ role: 'user', content: '작업을 해줘.' }], {}, { ...common, sessionId: 'session-1' });
    assert.ok(spawnArgs.includes('mcp_servers.onlychat_agent_workspace.enabled=true'), 'legacy CUA-only assignment remains supported');
    assert.ok(!spawnArgs.some(arg => String(arg).includes('onlychat_assigned_display')), 'legacy assignment does not invent a virtual display');
    fs.chmodSync(assignmentPath, 0o644);
    await adapter.call(tier, [{ role: 'user', content: '작업을 해줘.' }], {}, { ...common, sessionId: 'session-1' });
    assert.ok(!spawnArgs.some(arg => String(arg).includes('onlychat_agent_workspace')), 'shared or group-readable route configuration fails closed');
    assert.ok(!spawnArgs.some(arg => String(arg).includes('onlychat_assigned_display')), 'shared or group-readable config cannot attach display context');
  } finally {
    if (socketServer) await new Promise(resolve => socketServer.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('assigned display context validates its CUA session and reports advisory bounds', () => {
  const display = assignedDisplay(['--agent-id', 'only-chat', '--display-id', '101', '--cua-session', 'only-chat:session-1', '--x', '-1280', '--y', '0', '--width', '1280', '--height', '800']);
  assert.equal(display.displayID, 101);
  assert.equal(display.cuaSession, 'only-chat:session-1');
  assert.equal(display.frameEnforced, false);
  assert.throws(() => assignedDisplay(['--agent-id', 'only-chat', '--display-id', '0', '--cua-session', 'only-chat:session-1', '--x', '0', '--y', '0', '--width', '1280', '--height', '800']));
});

test('Codex Full Access requires explicit approval and fails closed otherwise', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-codex-full-access-'));
  try {
    const dataDir = path.join(root, 'data');
    const workspaceDir = path.join(root, 'workspace');
    fs.mkdirSync(workspaceDir, { recursive: true });
    createProfile(path.join(dataDir, 'codex-profiles', 'codex-primary'), 'primary@example.com');
    const tier = { id: 'codex-primary', model: 'gpt-6-luna', email: 'primary@example.com' };
    const history = [{ role: 'user', content: '파일을 수정해줘.' }];
    const options = { workspaceDir, reasoningEffort: 'low', fullAccess: true, approvalPolicy: 'on-request' };
    let spawnCount = 0;
    let spawnArgs;
    const fakeSpawn = (_command, args) => {
      spawnCount++;
      spawnArgs = args;
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
      const outputPath = args[args.indexOf('--output-last-message') + 1];
      setImmediate(() => { fs.writeFileSync(outputPath, '완료'); child.emit('close', 0); });
      return child;
    };
    const adapter = new CodexCliAdapter({ dataDir, defaultCodexHome: path.join(root, 'empty-home'), command: '/fake/codex', spawn: fakeSpawn });
    let authorized = false;
    await adapter.call(tier, history, {}, {
      ...options,
      requestWorkspaceWriteApproval: async request => {
        assert.match(request.reason, /작업공간 밖|시스템 경로|시스템.*경로/,
          'Full Access approval must explicitly warn about outside-workspace and system-path access');
        authorized = true;
        return true;
      }
    });
    assert.equal(authorized, true, 'authorization must be granted before spawn');
    assert.equal(spawnCount, 1);
    assert.ok(spawnArgs.includes('--sandbox'));
    assert.equal(spawnArgs[spawnArgs.indexOf('--sandbox') + 1], 'danger-full-access');

    spawnCount = 0;
    await assert.rejects(adapter.call(tier, history, {}, {
      ...options, requestWorkspaceWriteApproval: async () => false
    }), error => error.category === 'approval_denied');
    assert.equal(spawnCount, 0, 'denial must prevent spawning');

    await assert.rejects(adapter.call(tier, history, {}, options), error => error.category === 'approval_required');
    assert.equal(spawnCount, 0, 'missing approval callback must prevent spawning');

    await assert.rejects(adapter.call(tier, history, {}, {
      ...options, approvalPolicy: 'read-only', requestWorkspaceWriteApproval: async () => true
    }), error => error.message === '읽기 전용 승인 정책에서는 Full access를 사용할 수 없습니다.');
    assert.equal(spawnCount, 0, 'read-only policy must reject Full Access without spawning');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Codex routes an Only Chat session to its pinned-SSH guest Cua Driver', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-remote-cua-'));
  try {
    const dataDir = path.join(root, 'd');
    const workspaceDir = path.join(root, 'w');
    const keyPath = path.join(root, '.ssh', 'ai-vdm', 'only-chat_ed25519');
    const knownHostsPath = path.join(root, '.ssh', 'ai-vdm', 'only-chat_known_hosts');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
    createProfile(path.join(dataDir, 'codex-profiles', 'codex-primary'), 'primary@example.com');
    fs.writeFileSync(keyPath, 'private test key', { mode: 0o600 });
    fs.writeFileSync(knownHostsPath, 'guest.example ssh-ed25519 test-host-key\n', { mode: 0o600 });
    const assignmentPath = path.join(dataDir, 'agent-workspaces.json');
    const route = {
      agentID: 'only-chat', transport: 'ssh',
      ssh: {
        host: 'guest.example', port: 2222, user: 'lume', identityFile: keyPath,
        knownHostsFile: knownHostsPath, driverPath: '/Users/lume/.local/bin/cua-driver'
      }
    };
    fs.writeFileSync(assignmentPath, JSON.stringify({
      onlyChatSessionAssignments: { version: 1, default: route, sessions: { 'session-remote': route } }
    }), { mode: 0o600 });
    let spawnArgs;
    const fakeSpawn = (_command, args) => {
      spawnArgs = args;
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
      const outputPath = args[args.indexOf('--output-last-message') + 1];
      child.stdout.end('', () => { fs.writeFileSync(outputPath, '완료'); child.emit('close', 0); });
      return child;
    };
    const adapter = new CodexCliAdapter({ dataDir, defaultCodexHome: path.join(root, 'empty-home'), command: '/fake/codex', spawn: fakeSpawn });
    const tier = { id: 'codex-primary', model: 'gpt-6-luna', email: 'primary@example.com' };
    let approvalReason = '';
    const common = {
      workspaceDir, reasoningEffort: 'low', approvalPolicy: 'on-request', sessionId: 'session-remote',
      requestWorkspaceWriteApproval: async request => { approvalReason = request.reason; return true; }
    };
    await adapter.call(tier, [{ role: 'user', content: '작업을 해줘.' }], {}, common);
    assert.ok(spawnArgs.includes('mcp_servers.onlychat_agent_workspace.enabled=true'));
    assert.ok(spawnArgs.includes('mcp_servers.onlychat_agent_workspace.command="/usr/bin/ssh"'));
    const routeConfig = spawnArgs.find(arg => String(arg).startsWith('mcp_servers.onlychat_agent_workspace.args='));
    assert.ok(routeConfig);
    assert.deepEqual(JSON.parse(routeConfig.slice(routeConfig.indexOf('=') + 1)), [
      '-T', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', `UserKnownHostsFile=${knownHostsPath}`, '-i', keyPath, '-p', '2222', 'lume@guest.example',
      '/Users/lume/.local/bin/cua-driver', 'mcp'
    ]);
    assert.match(approvalReason, /배정된 워크스테이션/);

    fs.chmodSync(keyPath, 0o644);
    await adapter.call(tier, [{ role: 'user', content: '작업을 해줘.' }], {}, {
      ...common, requestWorkspaceWriteApproval: async () => true
    });
    assert.ok(!spawnArgs.some(arg => String(arg).includes('onlychat_agent_workspace')),
      'an SSH key readable by other users must not be forwarded to Codex CLI');
    fs.chmodSync(keyPath, 0o600);
    route.ssh.port = 0;
    fs.writeFileSync(assignmentPath, JSON.stringify({
      onlyChatSessionAssignments: { version: 1, default: route }
    }), { mode: 0o600 });
    await adapter.call(tier, [{ role: 'user', content: '작업을 해줘.' }], {}, {
      ...common, requestWorkspaceWriteApproval: async () => true
    });
    assert.ok(!spawnArgs.some(arg => String(arg).includes('onlychat_agent_workspace')),
      'an out-of-range SSH port must not create a remote route');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Codex account profiles are not reused across email identities', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-codex-profile-test-'));
  try {
    const dataDir = path.join(root, 'data');
    createProfile(path.join(dataDir, 'codex-profiles', 'codex-primary'), 'primary@example.com');
    const adapter = new CodexCliAdapter({ dataDir, defaultCodexHome: path.join(root, 'empty-home'), command: '/fake/codex', spawn: () => { throw new Error('must not spawn'); } });
    assert.equal(adapter.getReadiness({ id: 'codex-secondary', email: 'secondary@example.com' }).connected, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Codex CLI permission failures are surfaced as recoverable sandbox errors', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-codex-permission-test-'));
  try {
    const dataDir = path.join(root, 'data');
    const workspaceDir = path.join(root, 'workspace');
    const profileDir = path.join(dataDir, 'codex-profiles', 'codex-primary');
    fs.mkdirSync(workspaceDir, { recursive: true });
    createProfile(profileDir, 'primary@example.com');
    const fakeSpawn = () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
      setImmediate(() => {
        child.stderr.write('flutter/bin/cache/lockfile: Operation not permitted (EPERM)');
        child.emit('close', 1);
      });
      return child;
    };
    const adapter = new CodexCliAdapter({ dataDir, defaultCodexHome: path.join(root, 'empty-home'), command: '/fake/codex', spawn: fakeSpawn });
    let failure;
    try {
      await adapter.call({ id: 'codex-primary', model: 'gpt-6-luna', email: 'primary@example.com' },
        [{ role: 'user', content: 'Flutter 테스트를 실행해줘.' }], {}, { workspaceDir, reasoningEffort: 'low', approvalPolicy: 'never' });
    } catch (error) { failure = error; }
    assert.match(failure?.message || '', /파일 접근을 권한 또는 작업공간 샌드박스에서 차단/);
    assert.equal(providerFailureCategory(failure), 'sandbox_permission_blocked');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Flutter loopback test-server denial is distinguished from a source test failure', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-codex-loopback-test-'));
  try {
    const dataDir = path.join(root, 'data');
    const workspaceDir = path.join(root, 'workspace');
    const profileDir = path.join(dataDir, 'codex-profiles', 'codex-primary');
    fs.mkdirSync(workspaceDir, { recursive: true });
    createProfile(profileDir, 'primary@example.com');
    const fakeSpawn = () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
      setImmediate(() => {
        child.stdout.end(`${JSON.stringify({
          type: 'item.completed',
          item: {
            id: 'flutter-test',
            type: 'command_execution',
            command: 'flutter test --no-pub test/feedback_app_version_payload_test.dart',
            exit_code: 1,
            aggregated_output: 'Failed to create server socket (OS Error: Operation not permitted, errno = 1), address = 127.0.0.1, port = 0'
          }
        })}\n`, () => child.emit('close', 1));
      });
      return child;
    };
    const adapter = new CodexCliAdapter({ dataDir, defaultCodexHome: path.join(root, 'empty-home'), command: '/fake/codex', spawn: fakeSpawn });
    let failure;
    try {
      await adapter.call({ id: 'codex-primary', model: 'gpt-6-luna', email: 'primary@example.com' },
        [{ role: 'user', content: 'Flutter 테스트를 실행해줘.' }], {}, { workspaceDir, reasoningEffort: 'low', approvalPolicy: 'never' });
    } catch (error) { failure = error; }
    assert.match(failure?.message || '', /테스트용 로컬 서버\(127\.0\.0\.1\) 열기를 차단/);
    assert.match(failure?.message || '', /테스트 코드 오류가 아니라 실행 환경 제한/);
    assert.equal(providerFailureCategory(failure), 'sandbox_permission_blocked');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Flutter CLI cache is added to the sandbox only after exact-path approval', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-codex-flutter-approval-'));
  const originalPath = process.env.PATH;
  try {
    const dataDir = path.join(root, 'data');
    const workspaceDir = path.join(root, 'workspace');
    const profileDir = path.join(dataDir, 'codex-profiles', 'codex-primary');
    const sdkBin = path.join(root, 'flutter-sdk', 'bin');
    const cacheDir = path.join(sdkBin, 'cache');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, 'pubspec.yaml'), 'name: fixture\n');
    fs.writeFileSync(path.join(sdkBin, 'flutter'), '#!/bin/sh\n');
    fs.chmodSync(path.join(sdkBin, 'flutter'), 0o755);
    createProfile(profileDir, 'primary@example.com');
    process.env.PATH = `${sdkBin}${path.delimiter}${originalPath || ''}`;

    let spawnArgs;
    const fakeSpawn = (_command, args) => {
      spawnArgs = args;
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
      const outputPath = args[args.indexOf('--output-last-message') + 1];
      setImmediate(() => { fs.writeFileSync(outputPath, '테스트 완료'); child.emit('close', 0); });
      return child;
    };
    const adapter = new CodexCliAdapter({ dataDir, defaultCodexHome: path.join(root, 'empty-home'), command: '/fake/codex', spawn: fakeSpawn });
    let approvalRequest;
    const response = await adapter.call(
      { id: 'codex-primary', model: 'gpt-6-luna', email: 'primary@example.com' },
      [{ role: 'user', content: 'Run flutter test test/example_test.dart' }], {},
      { workspaceDir, reasoningEffort: 'low', approvalPolicy: 'never', requestWorkspaceWriteApproval: async request => { approvalRequest = request; return true; } }
    );

    assert.equal(response.content, '테스트 완료');
    assert.deepEqual(approvalRequest, {
      directory: await fs.promises.realpath(cacheDir),
      reason: 'Flutter 테스트·빌드는 SDK 캐시에 잠금 및 도구 파일을 쓸 수 있습니다.'
    });
    assert.deepEqual(spawnArgs.slice(spawnArgs.indexOf('--add-dir'), spawnArgs.indexOf('--add-dir') + 2), ['--add-dir', await fs.promises.realpath(cacheDir)]);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Flutter cache write scope is never added when approval is rejected or policy is read-only', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-codex-flutter-reject-'));
  const originalPath = process.env.PATH;
  try {
    const dataDir = path.join(root, 'data');
    const workspaceDir = path.join(root, 'workspace');
    const profileDir = path.join(dataDir, 'codex-profiles', 'codex-primary');
    const sdkBin = path.join(root, 'flutter-sdk', 'bin');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(path.join(sdkBin, 'cache'), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, 'pubspec.yaml'), 'name: fixture\n');
    fs.writeFileSync(path.join(sdkBin, 'flutter'), '#!/bin/sh\n');
    fs.chmodSync(path.join(sdkBin, 'flutter'), 0o755);
    createProfile(profileDir, 'primary@example.com');
    process.env.PATH = `${sdkBin}${path.delimiter}${originalPath || ''}`;
    let spawnCount = 0;
    const adapter = new CodexCliAdapter({ dataDir, defaultCodexHome: path.join(root, 'empty-home'), command: '/fake/codex', spawn: () => { spawnCount++; throw new Error('must not spawn'); } });
    const tier = { id: 'codex-primary', model: 'gpt-6-luna', email: 'primary@example.com' };
    const history = [{ role: 'user', content: 'Run flutter test test/example_test.dart' }];

    await assert.rejects(adapter.call(tier, history, {}, {
      workspaceDir, reasoningEffort: 'low', approvalPolicy: 'never', requestWorkspaceWriteApproval: async () => false
    }), error => error.category === 'approval_denied' && /승인이 거부되었습니다/.test(error.message));
    await assert.rejects(adapter.call(tier, history, {}, {
      workspaceDir, reasoningEffort: 'low', approvalPolicy: 'read-only', requestWorkspaceWriteApproval: async () => { assert.fail('read-only must not request approval'); }
    }), error => error.category === 'sandbox_permission_blocked' && /읽기 전용 정책/.test(error.message));
    assert.equal(spawnCount, 0);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('BigBrother forces Codex CLI read-only sandbox even when policy requests never/full-access', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-codex-bigbrother-'));
  try {
    const dataDir = path.join(root, 'data');
    const workspaceDir = path.join(root, 'workspace');
    fs.mkdirSync(workspaceDir, { recursive: true });
    createProfile(path.join(dataDir, 'codex-profiles', 'codex-primary'), 'primary@example.com');
    let spawnArgs;
    let spawnEnv;
    const adapter = new CodexCliAdapter({
      dataDir, defaultCodexHome: path.join(root, 'empty-home'), command: '/fake/codex',
      spawn: (_command, args) => {
        spawnArgs = args;
        const child = new EventEmitter();
        child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
        const outputPath = args[args.indexOf('--output-last-message') + 1];
        setImmediate(() => { fs.writeFileSync(outputPath, '읽기 전용 응답'); child.emit('close', 0); });
        return child;
      }
    });
    await adapter.call(
      { id: 'codex-primary', model: 'gpt-6-luna', email: 'primary@example.com' },
      [{ role: 'user', content: '읽기만 해줘.' }], {},
      { workspaceDir, reasoningEffort: 'low', approvalPolicy: 'never', fullAccess: true, allowWorkspaceWrite: false, toolProfile: 'no-tools',
        requestWorkspaceWriteApproval: () => assert.fail('strict BigBrother turns must not request broad workspace approval') }
    );
    assert.equal(spawnArgs[spawnArgs.indexOf('--sandbox') + 1], 'read-only');
    assert.equal(spawnArgs.includes('danger-full-access'), false);
    assert.equal(spawnArgs.some(arg => String(arg).includes('onlychat_mac_screen')), false);

    const taskOwnershipContext = { origin: 'only-chat-internal', originHostId: 'host-test', taskKey: 'task-test',
      ownerChatId: 'manager-chat', repositoryPath: workspaceDir, allowedPaths: ['src/owned.js'] };
    const scopedAdapter = new CodexCliAdapter({
      dataDir, defaultCodexHome: path.join(root, 'empty-home'), command: '/fake/codex',
      spawn: (_command, args, options) => {
        spawnArgs = args;
        spawnEnv = options.env;
        const child = new EventEmitter();
        child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
        const outputPath = args[args.indexOf('--output-last-message') + 1];
        setImmediate(() => { fs.writeFileSync(outputPath, '작업 카드 경로만 수정 가능'); child.emit('close', 0); });
        return child;
      }
    });
    await scopedAdapter.call(
      { id: 'codex-primary', model: 'gpt-6-luna', email: 'primary@example.com' },
      [{ role: 'user', content: 'owned edit' }], {},
      { workspaceDir, sessionId: 'session-task-scoped', reasoningEffort: 'low', approvalPolicy: 'never', fullAccess: true,
        allowWorkspaceWrite: false, taskOwnershipContext, allowedTools: ['read_file', 'write_file', 'exec_command'],
        taskToolBridge: { url: 'http://127.0.0.1:43210', token: 'a'.repeat(64), tools: [{ name: 'browser_status' }] },
        requestWorkspaceWriteApproval: () => assert.fail('exact task-card writes must not request broad approval') }
    );
    assert.equal(spawnArgs[spawnArgs.indexOf('--sandbox') + 1], 'read-only', 'native Codex shell remains read-only');
    assert.ok(spawnArgs.includes('mcp_servers.onlychat_workspace.enabled=true'));
    const enabledToolsSetting = spawnArgs.find(arg => String(arg).startsWith('mcp_servers.onlychat_workspace.enabled_tools='));
    assert.deepEqual(JSON.parse(enabledToolsSetting.slice(enabledToolsSetting.indexOf('=') + 1)),
      ['workspace_file_read', 'workspace_file_edit', 'workspace_file_create', 'workspace_check']);
    assert.equal(spawnEnv.ONLY_CHAT_WRITE_APPROVED, '1');
    assert.deepEqual(JSON.parse(spawnEnv.ONLY_CHAT_TASK_OWNERSHIP_CONTEXT), taskOwnershipContext);
    assert.ok(spawnArgs.includes('mcp_servers.onlychat_task_tools.enabled=true'));
    assert.ok(spawnArgs.includes('mcp_servers.onlychat_task_tools.required=true'));
    assert.ok(spawnArgs.includes('mcp_servers.onlychat_task_tools.enabled_tools=["browser_status"]'));
    assert.equal(spawnEnv.ONLY_CHAT_TASK_TOOL_URL, 'http://127.0.0.1:43210');
    assert.equal(spawnEnv.ONLY_CHAT_TASK_TOOL_TOKEN, 'a'.repeat(64));

    await scopedAdapter.call(
      { id: 'codex-primary', model: 'gpt-6-luna', email: 'primary@example.com' },
      [{ role: 'user', content: 'Check the owned test.' }], {},
      { workspaceDir, sessionId: 'session-task-checks', reasoningEffort: 'low', approvalPolicy: 'never',
        allowWorkspaceWrite: false, taskOwnershipContext: { ...taskOwnershipContext, allowedTools: ['exec_command'] },
        allowedTools: ['exec_command'] }
    );
    assert.equal(spawnArgs[spawnArgs.indexOf('--sandbox') + 1], 'read-only');
    assert.ok(spawnArgs.includes('mcp_servers.onlychat_workspace.enabled_tools=["workspace_check"]'));
    assert.equal(JSON.parse(spawnEnv.ONLY_CHAT_TASK_OWNERSHIP_CONTEXT).taskKey, taskOwnershipContext.taskKey);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false);
  }
});

test('Codex coding prompt enforces end-to-end app verification and session-safe isolated execution', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-codex-e2e-policy-'));
  try {
    const dataDir = path.join(root, 'data');
    const workspaceDir = path.join(root, 'workspace');
    const profileDir = path.join(dataDir, 'codex-profiles', 'codex-primary');
    fs.mkdirSync(workspaceDir, { recursive: true });
    createProfile(profileDir, 'primary@example.com');

    let capturedStdin = '';
    let observedEnv = null;
    const fakeSpawn = (_command, args, opts) => {
      observedEnv = opts?.env || null;
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdin.on('data', chunk => { capturedStdin += String(chunk); });
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      const outputPath = args[args.indexOf('--output-last-message') + 1];
      setImmediate(() => {
        fs.writeFileSync(outputPath, '확인 완료');
        child.emit('close', 0);
      });
      return child;
    };

    const adapter = new CodexCliAdapter({
      dataDir,
      defaultCodexHome: path.join(root, 'empty-home'),
      command: '/fake/codex',
      spawn: fakeSpawn
    });
    await adapter.call(
      { id: 'codex-primary', model: 'gpt-6-luna', email: 'primary@example.com' },
      [{ role: 'user', content: '앱 버그를 고쳐줘.' }],
      {},
      { workspaceDir, reasoningEffort: 'low', approvalPolicy: 'never' }
    );

    assert.match(capturedStdin, /빌드·설치\/적용·실행 확인까지 일괄 진행/);
    assert.match(capturedStdin, /실제 앱 반영을 확인하기 전에는 완료라고 표현하지 마세요/);
    assert.match(capturedStdin, /사용자 세션 데이터 보호와 검증된 격리 실행 경로를 우선 적용/);
    assert.match(capturedStdin, /안전한 적용 경로가 없으면 준비된 변경 내역과 구체적 차단 원인을 보고/);
    assert.equal(observedEnv?.ONLY_CHAT_SESSION_PROTECTED, '1');
    assert.equal(observedEnv?.ONLY_CHAT_ISOLATED_EXECUTION, '1');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
