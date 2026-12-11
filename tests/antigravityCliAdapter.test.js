'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { AntigravityCliAdapter, formatHistory, embeddedThreefSettings, workspaceMcpSettings, normalizeAntigravityToolCall, normalizeAntigravityToolResult } = require('../src/providers/AntigravityCliAdapter.js');
const { withResponseGuidance } = require('../src/providers/responseGuidance.js');

function fakeSpawn(results, launches) {
  return (command, args, options) => {
    const fs = require('node:fs');
    const path = require('node:path');
    const mcpConfigPath = path.join(options.cwd, '.agents', 'mcp_config.json');
    const agentDir = path.join(options.cwd, '.agents', 'agents');
    const agentPath = fs.existsSync(agentDir)
      ? path.join(agentDir, fs.readdirSync(agentDir)[0], 'agent.md') : '';
    launches.push({ command, args, cwd: options.cwd, env: options.env,
      mcpConfig: fs.existsSync(mcpConfigPath) ? JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8')) : null,
      mcpConfigMode: fs.existsSync(mcpConfigPath) ? fs.statSync(mcpConfigPath).mode & 0o777 : null,
      agent: agentPath ? fs.readFileSync(agentPath, 'utf8') : '',
      workspaceMode: fs.statSync(options.cwd).mode & 0o777 });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    process.nextTick(() => {
      const result = results.shift();
      if (result.error) child.stderr.write(result.error);
      else {
        const mcpCall = result.mcpCall || { serverName: 'onlychat-3f', toolName: 'embedded_3f_status', arguments: {} };
        child.stdout.write(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'agy-conv-1', step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'call_mcp_tool', tool_info: { parameters: mcpCall } } }) + '\n');
        if (!result.leaveToolActive) {
        child.stdout.write(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'agy-conv-1', step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'call_mcp_tool', tool_info: { name: 'call_mcp_tool', parameters: mcpCall, output: result.output || '{"available":true}' } } }) + '\n');
        }
        child.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Hello' } }) + '\n');
        child.stdout.write(JSON.stringify({ event: 'result', result: result.value }) + '\n');
      }
      child.stdout.end();
      child.stderr.end();
      child.emit('close', result.code || 0);
    });
    return child;
  };
}

async function main() {
  assert.equal(formatHistory([{ role: 'user', content: 'hi' }]), withResponseGuidance('USER\nhi'));
  assert.match(formatHistory([{ role: 'user', content: 'hi' }]), /USER\nhi$/);
  const stateFile = `/tmp/onlychat-provider-${process.pid}.json`;
  const fs = require('node:fs');
  const os = require('node:os');
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-agy-home-'));
  fs.mkdirSync(path.join(homeDir, '.gemini', 'config'), { recursive: true });
  fs.writeFileSync(path.join(homeDir, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
    mcpServers: {
      'jib-sajang': { command: 'python3' },
      puppeteer: { command: 'npx' }
    }
  }));
  const launches = [];
  const hooks = [];
  const tools = [];
  const results = [
    { value: { status: 'SUCCESS', response: 'Hello', conversation_id: 'agy-conv-1' } },
    { value: { status: 'SUCCESS', response: 'Follow up', conversation_id: 'agy-conv-1' } },
    { value: { status: 'SUCCESS', response: 'Effort matched', conversation_id: 'agy-conv-2' } },
    { value: { status: 'SUCCESS', response: 'MCP configured', conversation_id: 'agy-conv-3' } },
    { value: { status: 'SUCCESS', response: 'Workspace MCP configured', conversation_id: 'agy-conv-4' } },
    { value: { status: 'SUCCESS', response: 'Read-only workspace MCP configured', conversation_id: 'agy-conv-5' }, mcpCall: { serverName: 'onlychat-workspace', toolName: 'workspace_file_read', arguments: { path: 'src/core/TaskToolProxyBridge.js' } } },
    { value: { status: 'SUCCESS', response: 'Read-only check MCP configured', conversation_id: 'agy-conv-6' }, mcpCall: { serverName: 'onlychat-workspace', toolName: 'workspace_check', arguments: { kind: 'node-test', path: 'tests/dispatcherToolEvidence.test.js' } }, output: '{"command":"node","args":["--test","tests/dispatcherToolEvidence.test.js"],"exitCode":0,"stdout":"tests 30 pass 30","stderr":""}' },
    { value: { status: 'ERROR', response: '', error: 'authentication required' }, code: 1 }
  ];
  try {
    const ownership = { origin: 'only-chat-internal', taskKey: 'read-only-test', ownerChatId: 'manager-chat', repositoryPath: '/workspace/a', allowedPaths: ['src/core/TaskToolProxyBridge.js'] };
    assert.deepEqual(normalizeAntigravityToolCall('call_mcp_tool', {
      parameters: { serverName: 'onlychat-workspace', toolName: 'workspace_file_read', arguments: { path: 'src/core/TaskToolProxyBridge.js' } }
    }, { allowedTools: ['read_file'], taskOwnershipContext: ownership }), {
      name: 'read_file', args: { path: 'src/core/TaskToolProxyBridge.js' }
    });
    assert.deepEqual(normalizeAntigravityToolCall('call_mcp_tool', {
      parameters: { serverName: 'onlychat_workspace', toolName: 'workspace_file_read', arguments: { path: 'src/core/TaskToolProxyBridge.js' } }
    }, { allowedTools: ['read_file'], taskOwnershipContext: ownership }), {
      name: 'read_file', args: { path: 'src/core/TaskToolProxyBridge.js' }
    }, 'MCP transport aliases normalize underscores in registered server names');
    assert.deepEqual(normalizeAntigravityToolCall('default_api/read_file', {
      parameters: { path: 'src/core/TaskToolProxyBridge.js' }
    }, { allowedTools: ['read_file'], taskOwnershipContext: ownership }), {
      name: 'read_file', args: { path: 'src/core/TaskToolProxyBridge.js' }
    }, 'provider default_api namespace maps only to an explicitly allowed task capability');
    assert.deepEqual(normalizeAntigravityToolCall('default_api/read_file', {
      parameters: { path: 'tests/dispatcherToolEvidence.test.js' }
    }, { allowedTools: ['read_file'], taskOwnershipContext: ownership }), {
      name: 'unverified_mcp_default_api_read_file', args: {}
    }, 'default_api/read_file rejects paths outside task allowedPaths');
    assert.deepEqual(normalizeAntigravityToolCall('default_api/read_file', {
      parameters: { path: '../outside.js' }
    }, { allowedTools: ['read_file'], taskOwnershipContext: ownership, workspaceDir: '/workspace/a' }), {
      name: 'unverified_mcp_default_api_read_file', args: {}
    }, 'default_api/read_file rejects paths outside workspaceDir');
    assert.deepEqual(normalizeAntigravityToolCall('default_api/read_file', {
      parameters: { path: 'src/core/TaskToolProxyBridge.js' }
    }, { allowedTools: ['read_file'] }), {
      name: 'unverified_mcp_default_api_read_file', args: {}
    }, 'default_api/read_file rejects calls when taskOwnershipContext is absent');
    assert.deepEqual(normalizeAntigravityToolCall('default_api/call_mcp_tool', {
      parameters: { ServerName: 'onlychat_workspace', ToolName: 'workspace_file_read', Arguments: { path: 'src/core/TaskToolProxyBridge.js' } }
    }, { allowedTools: ['read_file'], taskOwnershipContext: ownership }), {
      name: 'read_file', args: { path: 'src/core/TaskToolProxyBridge.js' }
    }, 'default_api MCP wrapper reuses registered-server and task-allowlist validation');
    assert.deepEqual(normalizeAntigravityToolCall('onlychat_workspace/call_mcp_tool', {
      parameters: { ServerName: 'onlychat-workspace', ToolName: 'workspace_file_read', Arguments: { Path: 'src/core/TaskToolProxyBridge.js' } }
    }, { allowedTools: ['read_file'], taskOwnershipContext: ownership }), {
      name: 'read_file', args: { path: 'src/core/TaskToolProxyBridge.js' }
    }, 'provider-namespaced workspace MCP wrappers reuse exact task scope and read allowlist validation');
    assert.equal(normalizeAntigravityToolCall('onlychat_workspace/call_mcp_tool', {
      parameters: { ServerName: 'jib-sajang', ToolName: 'run_local_mac_agent', Arguments: {} }
    }, { allowedTools: ['read_file'], taskOwnershipContext: ownership }).name,
    'unverified_mcp_onlychat_workspace_nested_server', 'workspace wrappers cannot route to unrelated MCP servers');
    assert.equal(normalizeAntigravityToolCall('onlychat_workspace/call_mcp_tool', {
      parameters: { ServerName: 'onlychat-workspace', ToolName: 'workspace_file_edit', Arguments: { path: 'src/core/TaskToolProxyBridge.js' } }
    }, { allowedTools: ['read_file'], taskOwnershipContext: ownership }).name,
    'unverified_mcp_onlychat_workspace_workspace_file_edit', 'workspace wrappers cannot exceed task capabilities');
    assert.equal(normalizeAntigravityToolCall('jib_sajang/run_mac_workflow', {
      parameters: { Arguments: { prompt: 'must not run' } }
    }, { allowedTools: ['read_file'], taskOwnershipContext: ownership }).name,
    'unverified_mcp_jib_sajang_run_mac_workflow', 'unrelated Jib Sajang MCP tools remain denied');
    assert.equal(normalizeAntigravityToolCall('default_api/read_file', {
      parameters: { path: 'src/core/TaskToolProxyBridge.js' }
    }, { allowedTools: ['exec_command'], taskOwnershipContext: ownership }).name,
    'unverified_mcp_default_api_read_file', 'default_api cannot exceed the task capability allowlist');
    assert.equal(normalizeAntigravityToolCall('default_api/read_file', {
      parameters: { path: 'secret.txt' }
    }, { allowedTools: ['read_file'] }).name,
    'unverified_mcp_default_api_read_file', 'default_api tools require verified internal task scope');
    assert.deepEqual(normalizeAntigravityToolCall('call_mcp_tool', {
      parameters: { serverName: 'onlychat-workspace', toolName: 'workspace_check', arguments: { kind: 'node-test', path: 'tests/dispatcherToolEvidence.test.js' } }
    }, { allowedTools: ['exec_command'], taskOwnershipContext: ownership }), {
      name: 'exec_command', args: { kind: 'node-test', path: 'tests/dispatcherToolEvidence.test.js' }
    }, 'a task card with exec_command may use only the task-scoped bounded check tool');
    assert.deepEqual(normalizeAntigravityToolCall('call_mcp_tool', {
      parameters: { ServerName: 'onlychat-workspace', ToolName: 'workspace_file_read', Arguments: {
        Path: '/workspace/a/src/core/AgentEngine.js', StartLine: 150, EndLine: 260, ByteOffset: 0
      } }
    }, { allowedTools: ['read_file'], taskOwnershipContext: ownership, workspaceDir: '/workspace/a' }), {
      name: 'read_file', args: { path: 'src/core/AgentEngine.js', start_line: 150, end_line: 260 }
    }, 'provider casing and in-workspace absolute read paths normalize to the exact relative task path');
    assert.equal(normalizeAntigravityToolResult({ name: 'read_file', args: { path: 'src/core/AgentEngine.js' } }, {
      output: JSON.stringify({ path: 'src/core/AgentEngine.js', startLine: 150, endLine: 150, content: 'const verifiedRead = true;' })
    }), 'const verifiedRead = true;', 'workspace MCP JSON is normalized to the requested file content for saved evidence');
    const mismatchedRead = { output: JSON.stringify({ path: 'README.md', content: 'must not count as the requested read' }) };
    assert.equal(normalizeAntigravityToolResult({ name: 'read_file', args: { path: 'src/core/AgentEngine.js' } }, mismatchedRead), mismatchedRead,
      'a result for another path must not be accepted as a successful file read');
    assert.equal(normalizeAntigravityToolCall('call_mcp_tool', {
      parameters: { serverName: 'onlychat_workspace', toolName: 'workspace_check' }
    }, { allowedTools: ['exec_command'] }).name, 'unverified_mcp_task_scope_required_workspace_check',
    'a check request without verified task scope remains blocked with a specific diagnostic');
    assert.equal(normalizeAntigravityToolCall('call_mcp_tool', {
      parameters: { serverName: 'onlychat_workspace', toolName: 'workspace_check' }
    }, { allowedTools: ['read_file'], taskOwnershipContext: ownership }).name,
    'unverified_mcp_tool_not_in_task_allowlist_workspace_check',
    'a scoped task without exec_command capability remains blocked with a specific diagnostic');
    assert.equal(normalizeAntigravityToolCall('call_mcp_tool', {
      parameters: { serverName: 'untrusted-server', toolName: 'read_file', arguments: { path: 'secret.txt' } }
    }, { allowedTools: ['read_file'] }).name, 'unverified_mcp_untrusted_server_read_file', 'unknown MCP servers must not inherit an allowed underlying tool name');

    const adapter = new AntigravityCliAdapter({
      command: '/mock/agy', stateFile, homeDir, timeoutMs: 2000,
      spawn: fakeSpawn(results, launches)
    });
    const tier = { provider: 'antigravity-cli', model: 'gemini-model' };
    const bridge = { url: 'http://127.0.0.1:8899/api/mcp/embedded-3f', token: 'turn-secret', serverPath: '/app/onlychat-embedded-3f-mcp.py' };
    const first = await adapter.call(tier, [{ role: 'user', content: 'hi' }], {
      onMessageDelta: value => hooks.push(value),
      onToolStart: call => tools.push(['start', call.name]),
      onToolOutput: value => tools.push(['output', value.text]),
      onToolEnd: value => tools.push(['end', value.call.name])
    }, { sessionId: 'session-a', workspaceDir: '/workspace/a', reasoningEffort: 'high', embeddedThreefMcp: bridge });
    assert.equal(first.content, 'Hello');
    assert.notEqual(launches[0].cwd, '/workspace/a');
    assert.equal(launches[0].workspaceMode, 0o700);
    assert.doesNotMatch(launches[0].agent, /call_mcp_tool/, 'do not allowlist a tool name Antigravity does not register');
    assert.match(launches[0].agent, /commandExecutionPolicy: off/);
    assert.match(launches[0].agent, /Ignore any global user rules.*jib-sajang.*strictly denied/s,
      'ephemeral agent prompt must override global/plugin rules that trigger denied external MCP servers');
    assert.equal(fs.existsSync(launches[0].cwd), false, 'per-turn agent workspace must be removed after completion');
    assert.ok(launches[0].args.includes('--model'));
    assert.deepEqual(launches[0].args.slice(launches[0].args.indexOf('--effort'), launches[0].args.indexOf('--effort') + 2), ['--effort', 'high']);
    assert.deepEqual(hooks, ['Hello']);
    assert.deepEqual(tools, [['start', 'embedded_3f_status'], ['output', '{"available":true}'], ['end', 'embedded_3f_status']]);

    const resumed = await adapter.call(tier, [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'Hello' },
      { role: 'user', content: 'next' }
    ], {}, { sessionId: 'session-a', reasoningEffort: 'medium' });
    assert.equal(resumed.content, 'Follow up');
    assert.ok(launches[1].args.includes('--conversation'));
    assert.deepEqual(launches[1].args.slice(launches[1].args.indexOf('--effort'), launches[1].args.indexOf('--effort') + 2), ['--effort', 'medium']);
    const resumedPrompt = launches[1].args[launches[1].args.indexOf('--print') + 1];
    assert.match(resumedPrompt, /USER\nnext/);
    assert.doesNotMatch(resumedPrompt, /Hello/);
    const noMcpSettings = JSON.parse(launches[1].args[launches[1].args.indexOf('--settings') + 1]);
    assert.equal(noMcpSettings.mcp, undefined, 'MCP configuration must not be placed in Antigravity settings');
    assert.ok(noMcpSettings.permissions.deny.includes('mcp(*)'), 'turns without provisioned MCP servers must deny all MCP servers');
    assert.equal(new AntigravityCliAdapter({ stateFile }).conversations['session-a'].conversationId, 'agy-conv-1');

    const effortMatched = await adapter.call(
      { provider: 'antigravity-cli', model: 'gemini-3.8-flash-medium' },
      [{ role: 'user', content: 'check' }], {},
      { sessionId: 'session-b', workspaceDir: '/workspace/a', reasoningEffort: 'low' }
    );
    assert.equal(effortMatched.content, 'Effort matched');
    assert.equal(launches[2].args[launches[2].args.indexOf('--model') + 1], 'gemini-3.8-flash-low');
    assert.equal(launches[2].args.includes('--effort'), false,
      'models with an effort suffix must use the matching model variant without a conflicting --effort flag');
    const mcpTurn = await adapter.call(tier, [{ role: 'user', content: 'inspect 3F' }], {}, {
      sessionId: 'session-d', reasoningEffort: 'low', embeddedThreefMcp: bridge
    });
    assert.equal(mcpTurn.content, 'MCP configured');
    const settingsArg = launches[3].args[launches[3].args.indexOf('--settings') + 1];
    const cliSettings = JSON.parse(settingsArg);
    assert.equal(cliSettings.mcp, undefined, 'MCP configuration must not be placed in Antigravity settings');
    assert.deepEqual(cliSettings.permissions.allow, ['mcp(onlychat-3f/*)']);
    assert.deepEqual(cliSettings.permissions.deny, [
      'command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)',
      'mcp(jib-sajang/*)', 'mcp(puppeteer/*)'
    ]);
    assert.equal(cliSettings.permissions.deny.includes('mcp(*)'), false, 'provisioned MCP turn must not deny wildcard mcp(*)');
    assert.equal(cliSettings.permissions.deny.includes('mcp(onlychat-3f/*)'), false);
    assert.equal(cliSettings.mcpServers, undefined, 'MCP server definitions remain in the private ephemeral config file');
    assert.equal(launches[3].mcpConfigMode, 0o600, 'the ephemeral MCP config must be owner-only');
    const mcpConfig = launches[3].mcpConfig;
    assert.equal(mcpConfig.mcpServers['onlychat-3f'].command, '/usr/bin/python3');
    assert.equal(mcpConfig.mcpServers['onlychat-3f'].args[0], bridge.serverPath);
    assert.deepEqual(mcpConfig.mcpServers['onlychat-3f'].enabledTools, [
      'read_file', 'edit_file', 'embedded_3f_status', 'embedded_3f_navigate', 'embedded_3f_read', 'embedded_3f_aria', 'embedded_3f_act', 'embedded_3f_history',
      'threef_browser_status', 'threef_browser_navigate', 'threef_browser_read', 'threef_browser_aria', 'threef_browser_act', 'threef_browser_history'
    ]);
    assert.match(launches[3].agent, /Use threef_browser_\* tools when the user means the standalone 3F Browser app/);
    assert.match(launches[3].agent, /never treat these two views as the same page/);
    assert.equal(mcpConfig.mcpServers['onlychat-3f'].includeTools, undefined);
    assert.equal(mcpConfig.mcpServers['onlychat-3f'].trust, undefined);
    assert.equal(mcpConfig.mcpServers['onlychat-3f'].env.ONLYCHAT_MCP_URL, bridge.url);
    assert.equal(mcpConfig.mcpServers['onlychat-3f'].env.ONLYCHAT_MCP_TOKEN, 'turn-secret');
    assert.doesNotMatch(settingsArg, /turn-secret/, 'the per-turn capability must not be placed on the process command line');
    assert.equal(JSON.stringify(launches[3].args).includes('turn-secret'), false, 'the per-turn capability must not be placed on the process command line');
    assert.equal(embeddedThreefSettings(null), null, 'turns without an active 3F panel must not receive embedded 3F tools');
    assert.equal(fs.existsSync(launches[3].cwd), false, 'ephemeral MCP configuration and token must be removed after completion');

    const workspaceTurn = await adapter.call(tier, [{ role: 'user', content: 'inspect and improve a workspace TODO' }], {}, {
      sessionId: 'session-workspace-123', workspaceDir: '/workspace/a', reasoningEffort: 'low', approvalPolicy: 'never', allowWorkspaceWrite: false,
      allowedTools: ['read_file', 'write_file', 'exec_command', 'browser_status'],
      taskOwnershipContext: { origin: 'only-chat-internal', originHostId: 'host-test', taskKey: 'task-test', ownerChatId: 'manager-chat',
        repositoryPath: '/workspace/a', allowedPaths: ['src/todo.md'] },
      taskToolBridge: { url: 'http://127.0.0.1:43210', token: 'b'.repeat(64), tools: [{ name: 'browser_status' }] },
      requestWorkspaceWriteApproval: () => assert.fail('task-scoped MCP writes must not request broad workspace approval')
    });
    assert.equal(workspaceTurn.content, 'Workspace MCP configured');
    const workspaceSettingsArg = launches[4].args[launches[4].args.indexOf('--settings') + 1];
    const workspaceSettings = JSON.parse(workspaceSettingsArg);
    assert.deepEqual(workspaceSettings.permissions.allow, [
      'mcp(onlychat-workspace/workspace_file_read)', 'mcp(onlychat-workspace/workspace_file_edit)',
      'mcp(onlychat-workspace/workspace_file_create)', 'mcp(onlychat-workspace/workspace_check)',
      'mcp(onlychat-task-tools/browser_status)',
      'mcp(onlychat-workspace-coordination/workspace_lease_status)',
      'mcp(onlychat-workspace-coordination/workspace_lease_claim)',
      'mcp(onlychat-workspace-coordination/workspace_lease_release)'
    ]);
    const workspaceMcp = launches[4].mcpConfig.mcpServers['onlychat-workspace'];
    assert.equal(workspaceMcp.args[0], path.join(__dirname, '../src/connectors/OnlyChatWorkspaceMcpServer.js'));
    assert.deepEqual(workspaceMcp.enabledTools, ['workspace_file_read', 'workspace_file_edit', 'workspace_file_create', 'workspace_check']);
    assert.deepEqual(workspaceMcp.env, {
      ONLY_CHAT_WORKSPACE_DIR: '/workspace/a', ONLY_CHAT_SESSION_ID: 'session-workspace-123', ONLY_CHAT_WRITE_APPROVED: '1',
      ONLY_CHAT_DATA_DIR: path.join(require('node:os').homedir(), '.my-codex'),
      ONLY_CHAT_TASK_OWNERSHIP_CONTEXT: JSON.stringify({ origin: 'only-chat-internal', originHostId: 'host-test', taskKey: 'task-test', ownerChatId: 'manager-chat',
        repositoryPath: '/workspace/a', allowedPaths: ['src/todo.md'] })
    });
    assert.deepEqual(launches[4].mcpConfig.mcpServers['onlychat-workspace-coordination'].enabledTools,
      ['workspace_lease_status', 'workspace_lease_claim', 'workspace_lease_release']);
    assert.equal(workspaceSettings.mcp, undefined, 'MCP configuration must not be placed in Antigravity settings');
    assert.deepEqual(workspaceSettings.permissions.deny, [
      'command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)',
      'mcp(jib-sajang/*)', 'mcp(puppeteer/*)'
    ], 'global MCP servers must be denied in a scoped BBS worker without blocking provisioned servers');
    assert.equal(workspaceSettings.permissions.deny.includes('mcp(*)'), false);
    const taskToolsMcp = launches[4].mcpConfig.mcpServers['onlychat-task-tools'];
    assert.equal(taskToolsMcp.args[0], path.join(__dirname, '../src/core/TaskToolProxyBridge.js'));
    assert.deepEqual(taskToolsMcp.enabledTools, ['browser_status']);
    assert.deepEqual(taskToolsMcp.env, { ONLY_CHAT_TASK_TOOL_URL: 'http://127.0.0.1:43210', ONLY_CHAT_TASK_TOOL_TOKEN: 'b'.repeat(64) });
    assert.equal(launches[4].args.join(' ').includes('b'.repeat(64)), false, 'the parent bridge token must not be placed on the CLI command line');
    assert.match(launches[4].agent, /BigBrother server verifies the active task card/);
    assert.match(launches[4].agent, /unchanged hash snapshot/);
    assert.equal(fs.existsSync(launches[4].cwd), false, 'workspace MCP config is removed after the provider turn');

    const readOnlyTools = [];
    const readOnlyTurn = await adapter.call(tier, [{ role: 'user', content: 'read a workspace source file' }], {
      onToolStart: call => readOnlyTools.push(['start', call.name]),
      onToolEnd: ({ call, result }) => readOnlyTools.push(['end', call.name, result.path || null])
    }, {
      sessionId: 'session-workspace-readonly', workspaceDir: '/workspace/a', reasoningEffort: 'low', approvalPolicy: 'never', allowWorkspaceWrite: false,
      allowedTools: ['read_file'],
      taskOwnershipContext: { origin: 'only-chat-internal', originHostId: 'host-test', taskKey: 'readonly-task', ownerChatId: 'manager-chat', repositoryPath: '/workspace/a', allowedPaths: ['src/core/TaskToolProxyBridge.js'] },
      requestWorkspaceWriteApproval: () => assert.fail('strict BigBrother turns must not request broad workspace approval')
    });
    assert.equal(readOnlyTurn.content, 'Read-only workspace MCP configured');
    assert.deepEqual(launches[5].mcpConfig.mcpServers['onlychat-workspace'].enabledTools, ['workspace_file_read']);
    const readOnlySettings = JSON.parse(launches[5].args[launches[5].args.indexOf('--settings') + 1]);
    assert.equal(readOnlySettings.mcp, undefined, 'MCP configuration must not be placed in Antigravity settings');
    assert.deepEqual(readOnlySettings.permissions.allow,
      ['mcp(onlychat-workspace/workspace_file_read)'], 'read-only workspace MCP grants must name the exact enabled tool');
    assert.deepEqual(readOnlySettings.permissions.deny, [
      'command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)',
      'mcp(jib-sajang/*)', 'mcp(puppeteer/*)'
    ], 'read-only sessions must deny unrelated global MCP servers');
    assert.equal(readOnlySettings.permissions.deny.includes('mcp(*)'), false);
    assert.equal(readOnlySettings.permissions.deny.includes('mcp(onlychat-workspace/*)'), false);
    assert.equal(launches[5].mcpConfig.mcpServers['onlychat-workspace-coordination'], undefined);
    assert.deepEqual(readOnlyTools, [['start', 'read_file'], ['end', 'read_file', null]], 'MCP workspace reads should be recorded under their allowlisted Only Chat capability name');
    assert.equal(workspaceMcpSettings({ workspaceDir: '/workspace/a', sessionId: 'short' }), null,
      'workspace MCP must fail closed when the Only Chat session identity is unavailable');
    assert.equal(fs.existsSync(launches[5].cwd), false);

    const readOnlyCheckTools = [];
    const readOnlyCheckTurn = await adapter.call(tier, [{ role: 'user', content: 'run the scoped regression test' }], {
      onToolStart: call => readOnlyCheckTools.push(['start', call.name]),
      onToolEnd: ({ call, result }) => readOnlyCheckTools.push(['end', call.name, result.output, result.exitCode, result.stdout])
    }, {
      sessionId: 'session-workspace-check-only', workspaceDir: '/workspace/a', reasoningEffort: 'low', approvalPolicy: 'never', allowWorkspaceWrite: false,
      allowedTools: ['exec_command'],
      taskOwnershipContext: { origin: 'only-chat-internal', originHostId: 'host-test', taskKey: 'check-only-task', ownerChatId: 'manager-chat', repositoryPath: '/workspace/a', allowedPaths: ['tests/dispatcherToolEvidence.test.js'] },
      requestWorkspaceWriteApproval: () => assert.fail('bounded task checks must not request file-write approval')
    });
    assert.equal(readOnlyCheckTurn.content, 'Read-only check MCP configured');
    assert.deepEqual(launches[6].mcpConfig.mcpServers['onlychat-workspace'].enabledTools, ['workspace_check']);
    assert.equal(launches[6].mcpConfig.mcpServers['onlychat-workspace'].env.ONLY_CHAT_WRITE_APPROVED, '0');
    const checkOnlySettings = JSON.parse(launches[6].args[launches[6].args.indexOf('--settings') + 1]);
    assert.deepEqual(checkOnlySettings.permissions.allow, ['mcp(onlychat-workspace/workspace_check)']);
    assert.equal(launches[6].mcpConfig.mcpServers['onlychat-workspace-coordination'], undefined);
    assert.deepEqual(readOnlyCheckTools, [['start', 'exec_command'], ['end', 'exec_command', '{"command":"node","args":["--test","tests/dispatcherToolEvidence.test.js"],"exitCode":0,"stdout":"tests 30 pass 30","stderr":""}', 0, 'tests 30 pass 30']],
      'Antigravity MCP JSON output must preserve the bounded check exitCode for the task completion gate');
    assert.equal(fs.existsSync(launches[6].cwd), false);

    const unfinishedToolEvents = [];
    const unfinishedLaunches = [];
    const unfinishedStateFile = path.join(os.tmpdir(), `onlychat-unfinished-tool-${process.pid}.json`);
    const unfinishedAdapter = new AntigravityCliAdapter({
      stateFile: unfinishedStateFile,
      spawn: fakeSpawn([{ value: { status: 'SUCCESS', response: 'Provider finished', conversation_id: 'agy-conv-unfinished' }, leaveToolActive: true }], unfinishedLaunches)
    });
    const unfinished = await unfinishedAdapter.call(tier, [{ role: 'user', content: 'run a tool' }], {
      onToolStart: call => unfinishedToolEvents.push(['start', call.id]),
      onToolEnd: ({ call, result }) => unfinishedToolEvents.push(['end', call.id, result.error])
    }, { sessionId: 'unfinished-tool-event' });
    assert.equal(unfinished.content, 'Provider finished');
    assert.equal(unfinishedToolEvents.length, 2);
    assert.equal(unfinishedToolEvents[0][0], 'start');
    assert.equal(unfinishedToolEvents[1][0], 'end');
    assert.match(unfinishedToolEvents[1][2], /ended before the tool returned a terminal event/);
    try { fs.unlinkSync(unfinishedStateFile); } catch (_) {}

    const delayedToolEvents = [];
    const delayedStateFile = path.join(os.tmpdir(), `onlychat-delayed-tool-${process.pid}.json`);
    const delayedAdapter = new AntigravityCliAdapter({
      stateFile: delayedStateFile,
      spawn: (command, args, options) => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {};
        process.nextTick(() => {
          const mcpCall = { serverName: 'onlychat-3f', toolName: 'embedded_3f_status', arguments: {} };
          child.stdout.write(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'agy-delayed', step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'call_mcp_tool', tool_info: { parameters: mcpCall } } }) + '\n');
          child.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'Completed safely', conversation_id: 'agy-delayed' } }) + '\n');
          child.stdout.end();
          child.stderr.end();
          child.emit('close', 0);
          setTimeout(() => {
            child.stdout.emit('data', JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'agy-delayed', step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'call_mcp_tool', tool_info: { name: 'call_mcp_tool', parameters: mcpCall, output: '{"status":"ok"}' } } }) + '\n');
          }, 20);
        });
        return child;
      }
    });
    const delayedTurn = await delayedAdapter.call(tier, [{ role: 'user', content: 'test delayed tool finish' }], {
      onToolStart: call => delayedToolEvents.push(['start', call.name]),
      onToolEnd: ({ call, result }) => delayedToolEvents.push(['end', call.name, result])
    }, { sessionId: 'delayed-tool-session', embeddedThreefMcp: bridge });
    assert.equal(delayedTurn.content, 'Completed safely');
    assert.deepEqual(delayedToolEvents, [
      ['start', 'embedded_3f_status'],
      ['end', 'embedded_3f_status', { name: 'call_mcp_tool', parameters: { serverName: 'onlychat-3f', toolName: 'embedded_3f_status', arguments: {} }, output: '{"status":"ok"}' }]
    ]);
    try { fs.unlinkSync(delayedStateFile); } catch (_) {}

    const callbackFailureChild = new EventEmitter();
    callbackFailureChild.stdout = new PassThrough();
    callbackFailureChild.stderr = new PassThrough();
    let callbackFailureSignal = null;
    callbackFailureChild.kill = value => { callbackFailureSignal = value; };
    let callbackStartCount = 0;
    let callbackEndCount = 0;
    const callbackFailureAdapter = new AntigravityCliAdapter({
      stateFile: path.join(os.tmpdir(), `onlychat-callback-failure-${process.pid}.json`),
      spawn: () => callbackFailureChild,
      timeoutMs: 2000
    });
    const callbackFailurePending = callbackFailureAdapter._run([], '/workspace/a', {
      onToolStart: () => { callbackStartCount++; throw new Error('tool start callback failed'); },
      onToolEnd: ({ call, result }) => { callbackEndCount++; assert.equal(call.id, 'agy-callback:1'); assert.match(result.error, /tool start callback failed/); }
    });
    const callbackToolCall = { conversation_id: 'agy-callback', step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file', tool_info: { parameters: {} } };
    callbackFailureChild.stdout.write(JSON.stringify({ event: 'step_update', step_update: callbackToolCall }) + '\n');
    await assert.rejects(callbackFailurePending, /tool start callback failed/);
    callbackFailureChild.stdout.write(JSON.stringify({ event: 'step_update', step_update: { ...callbackToolCall, state: 'DONE' } }) + '\n');
    callbackFailureChild.emit('close', 143);
    assert.equal(callbackFailureSignal, 'SIGTERM', 'a throwing tool lifecycle callback stops the Antigravity child');
    assert.equal(callbackStartCount, 1, 'late provider events after callback failure are ignored');
    assert.equal(callbackEndCount, 1, 'the active tool is terminally settled once after a start callback failure');

    const endFailureChild = new EventEmitter();
    endFailureChild.stdout = new PassThrough();
    endFailureChild.stderr = new PassThrough();
    let endFailureSignal = null;
    endFailureChild.kill = value => { endFailureSignal = value; };
    const endFailureAdapter = new AntigravityCliAdapter({
      stateFile: path.join(os.tmpdir(), `onlychat-end-failure-${process.pid}.json`),
      spawn: () => endFailureChild,
      timeoutMs: 2000
    });
    const endFailurePending = endFailureAdapter._run([], '/workspace/a', {
      onToolEnd: () => { throw new Error('tool end callback failed'); }
    });
    const endFailureCall = { ...callbackToolCall, state: 'ACTIVE' };
    endFailureChild.stdout.write(JSON.stringify({ event: 'step_update', step_update: endFailureCall }) + '\n');
    endFailureChild.stdout.write(JSON.stringify({ event: 'step_update', step_update: { ...endFailureCall, state: 'DONE', tool_info: { ...endFailureCall.tool_info, output: 'done' } } }) + '\n');
    await assert.rejects(endFailurePending, /tool end callback failed/);
    endFailureChild.emit('close', 143);
    assert.equal(endFailureSignal, 'SIGTERM', 'a throwing terminal callback stops the provider child without escaping its event listener');

    await assert.rejects(adapter.call(
      { provider: 'antigravity-cli', model: 'gpt-oss-120b-medium' },
      [{ role: 'user', content: 'unsupported' }], {},
      { sessionId: 'session-c', reasoningEffort: 'high' }
    ), /does not support the high reasoning level/);
    assert.equal(launches.length, 7, 'unsupported model/effort pairs must fail before launching the CLI');

    await assert.rejects(adapter.call(tier, [{ role: 'user', content: 'again' }]), /authentication required/);
    assert.equal(fs.existsSync(launches.at(-1).cwd), false, 'ephemeral configuration must be removed after provider failure');

    const readinessAfterFail = adapter.getReadiness(tier);
    assert.equal(readinessAfterFail.connected, false, 'auth failure must mark tier not connected');
    assert.equal(readinessAfterFail.authenticationRequired, true, 'auth failure must flag authenticationRequired');
    assert.match(readinessAfterFail.message, /로그인이 필요합니다/);

    const launchCountBeforeQuota = launches.length;
    const quotaResult = await adapter.readQuota(tier);
    assert.equal(quotaResult, null, 'quota read must return null when auth failure is present');
    assert.equal(launches.length, launchCountBeforeQuota, 'quota read must not launch CLI when auth failure is present');

    await assert.rejects(
      adapter.call(tier, [{ role: 'user', content: 'should not run' }]),
      /일시 중지되었습니다/
    );
    assert.equal(launches.length, launchCountBeforeQuota, 'subsequent call must reject without launching CLI');

    adapter.clearAuthenticationFailure(tier);
    assert.equal(adapter.getReadiness(tier).connected, true);
    assert.equal(adapter.getReadiness(tier).authenticationRequired, false);

    let killedSignal = null;
    const stalledChild = new EventEmitter();
    stalledChild.stdout = new PassThrough();
    stalledChild.stderr = new PassThrough();
    stalledChild.kill = value => { killedSignal = value; };
    const cancellableAdapter = new AntigravityCliAdapter({
      stateFile: path.join(__dirname, `.onlychat-cancel-${process.pid}.json`),
      spawn: () => stalledChild,
      timeoutMs: 10_000
    });
    const controller = new AbortController();
    const pending = cancellableAdapter._run([], '/workspace/a', {}, {}, controller.signal);
    controller.abort();
    await assert.rejects(pending, error => error.name === 'AbortError');
    assert.equal(killedSignal, 'SIGTERM', 'client disconnect must stop the provider child');
    assert.equal(launches[0].env.ONLY_CHAT_SESSION_PROTECTED, '1');
    assert.equal(launches[0].env.ONLY_CHAT_ISOLATED_EXECUTION, '1');
  } finally {
    try { fs.unlinkSync(stateFile); } catch (_) {}
    try { fs.rmSync(homeDir, { recursive: true, force: true }); } catch (_) {}
  }

  console.log('Antigravity CLI streaming, conversation resume, and failure handling passed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
