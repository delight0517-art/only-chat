'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const { once } = require('node:events');
const path = require('node:path');
const { test } = require('node:test');
const { createTaskToolProxyBridge } = require('../src/core/TaskToolProxyBridge.js');
const { AgentEngine } = require('../src/core/AgentEngine.js');

test('Only Chat task tool proxy exposes only task-granted tools and returns calls to the parent executor', async () => {
  const calls = [];
  const bridge = await createTaskToolProxyBridge({
    definitions: [{ type: 'function', function: {
      name: 'google_drive_read', description: 'Read a task-authorized Drive file.',
      parameters: { type: 'object', properties: { fileId: { type: 'string' } }, required: ['fileId'], additionalProperties: false }
    } }],
    executeTool: async (name, args) => { calls.push({ name, args }); return { fileId: args.fileId, content: 'proxied' }; }
  });
  try {
    assert.match(bridge.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(bridge.token.length, 64);
    assert.deepEqual(bridge.tools.map(tool => tool.name), ['google_drive_read']);
    const unauthenticated = await fetch(`${bridge.url}/tools`);
    assert.equal(unauthenticated.status, 401);
    const headers = { authorization: `Bearer ${bridge.token}`, 'content-type': 'application/json' };
    const listed = await fetch(`${bridge.url}/tools`, { headers });
    assert.equal(listed.status, 200);
    assert.deepEqual((await listed.json()).tools, bridge.tools);
    const denied = await fetch(`${bridge.url}/call`, { method: 'POST', headers, body: JSON.stringify({ name: 'gmail_send', arguments: {} }) });
    assert.equal(denied.status, 400);
    const accepted = await fetch(`${bridge.url}/call`, { method: 'POST', headers, body: JSON.stringify({ name: 'google_drive_read', arguments: { fileId: 'task-file' } }) });
    assert.deepEqual(await accepted.json(), { result: { fileId: 'task-file', content: 'proxied' } });
    assert.deepEqual(calls, [{ name: 'google_drive_read', args: { fileId: 'task-file' } }]);
  } finally {
    await bridge.close();
  }
});

test('path-owned CLI executor receives the parent tool bridge and Only Chat executes its allowlisted call', async () => {
  const { parseExecutorPlan } = await import('../src/features/admin-manager/v1.mjs');
  const plan = parseExecutorPlan({ type: 'executor_plan', summary: 'Browser QA',
    feasibility: { status: 'ready', reason: 'browser.qa is executable' },
    tasks: [{ title: 'Inspect browser', prompt: 'Read the current page', files: ['docs/README.md'], allowedTools: ['browser_qa_read'] }] });
  const plannedBrowserTools = plan.tasks[0].allowedTools;
  const calls = [];
  const engine = Object.create(AgentEngine.prototype);
  engine.isolated = false;
  engine.workspaceDir = '/workspace/repo';
  engine.currentSession = { sessionId: 'session_proxy_test' };
  engine.macScreenControl = null;
  engine.tools = { approvalPolicy: 'never', isNotionMcpReadOnlyCall: () => false };
  engine._executeToolCall = async (call, _output, ownership) => {
    calls.push({ call, ownership });
    return { connected: true };
  };
  engine.providerAdapter = async (_tier, _history, _hooks, context) => {
    const listed = await fetch(`${context.taskToolBridge.url}/tools`, {
      headers: { authorization: `Bearer ${context.taskToolBridge.token}` }
    });
    assert.deepEqual((await listed.json()).tools.map(tool => tool.name).sort(), plannedBrowserTools.slice().sort());
    const executed = await fetch(`${context.taskToolBridge.url}/call`, {
      method: 'POST',
      headers: { authorization: `Bearer ${context.taskToolBridge.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'browser_status', arguments: {} })
    });
    assert.deepEqual(await executed.json(), { result: { connected: true } });
    const outside = await fetch(`${context.taskToolBridge.url}/call`, {
      method: 'POST',
      headers: { authorization: `Bearer ${context.taskToolBridge.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'gmail_send', arguments: {} })
    });
    assert.equal(outside.status, 400);
    return { content: 'done', toolCalls: [] };
  };
  const taskOwnershipContext = { origin: 'only-chat-internal', originHostId: 'test-host', taskKey: 'proxy-task',
    ownerChatId: 'manager-chat', repositoryPath: '/workspace/repo', allowedPaths: ['src/owned.js'] };
  const response = await engine._callProviderWithFallback({ id: 'codex', provider: 'codex', model: 'test' }, [], {}, {
    reasoningEffort: 'low', approvalPolicy: 'never', executorMode: true, pathScopedConcurrency: true,
    taskOwnershipContext, allowedTools: plannedBrowserTools
  });
  assert.equal(response.content, 'done');
  assert.deepEqual(calls, [{ call: { name: 'browser_status', args: {} }, ownership: taskOwnershipContext }]);
});

test('proxied mutating calls pass through the parent approval gate before execution', async () => {
  const calls = [];
  const approvals = [];
  const engine = Object.create(AgentEngine.prototype);
  engine.isolated = false;
  engine.workspaceDir = '/workspace/repo';
  engine.currentSession = { sessionId: 'session_approval_test' };
  engine.macScreenControl = null;
  engine.tools = { approvalPolicy: 'on-request', isNotionMcpReadOnlyCall: () => false };
  engine._executeToolCall = async call => { calls.push(call); return { navigated: true }; };
  engine.providerAdapter = async (_tier, _history, _hooks, context) => {
    const headers = { authorization: `Bearer ${context.taskToolBridge.token}`, 'content-type': 'application/json' };
    const denied = await fetch(`${context.taskToolBridge.url}/call`, {
      method: 'POST', headers,
      body: JSON.stringify({ name: 'browser_navigate', arguments: { url: 'https://example.test' } })
    });
    assert.deepEqual(await denied.json(), { error: "Tool call 'browser_navigate' was not approved for this session." });
    assert.equal(denied.status, 200);
    return { content: 'blocked as expected', toolCalls: [] };
  };
  const taskOwnershipContext = { origin: 'only-chat-internal', originHostId: 'test-host', taskKey: 'approval-task',
    ownerChatId: 'manager-chat', repositoryPath: '/workspace/repo', allowedPaths: ['src/owned.js'] };
  const response = await engine._callProviderWithFallback({ id: 'codex', provider: 'codex', model: 'test' }, [], {
    requestToolApproval: async request => { approvals.push(request); return false; }
  }, {
    reasoningEffort: 'low', approvalPolicy: 'on-request', executorMode: true, pathScopedConcurrency: true,
    taskOwnershipContext, allowedTools: ['browser_navigate']
  });
  assert.equal(response.content, 'blocked as expected');
  assert.deepEqual(approvals.map(({ name, args }) => ({ name, args })), [
    { name: 'browser_navigate', args: { url: 'https://example.test' } }
  ]);
  assert.deepEqual(calls, []);
});

test('delegated MCP stdio server lists and calls only the parent-granted tool', async () => {
  const calls = [];
  const bridge = await createTaskToolProxyBridge({
    definitions: [{ type: 'function', function: {
      name: 'browser_status', description: 'Read browser status.',
      parameters: { type: 'object', properties: {}, additionalProperties: false }
    } }],
    executeTool: async (name, args) => { calls.push({ name, args }); return { connected: true }; }
  });
  const child = spawn(process.execPath, [path.resolve(__dirname, '../src/core/TaskToolProxyBridge.js')], {
    env: { ONLY_CHAT_TASK_TOOL_URL: bridge.url, ONLY_CHAT_TASK_TOOL_TOKEN: bridge.token },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  child.stderr.resume();
  const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  let nextId = 1;
  const pending = new Map();
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch (_) { return; }
    const resolve = pending.get(message.id);
    if (resolve) { pending.delete(message.id); resolve(message); }
  });
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP ${method} timed out.`)); }, 3000);
    pending.set(id, message => { clearTimeout(timer); resolve(message); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  try {
    const initialized = await request('initialize', { protocolVersion: '2025-03-26' });
    assert.equal(initialized.result.serverInfo.name, 'onlychat-task-tools');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const listed = await request('tools/list');
    assert.deepEqual(listed.result.tools.map(tool => tool.name), ['browser_status']);
    const called = await request('tools/call', { name: 'browser_status', arguments: {} });
    assert.equal(called.result.isError, false);
    assert.deepEqual(called.result.structuredContent, { connected: true });
    assert.deepEqual(calls, [{ name: 'browser_status', args: {} }]);
  } finally {
    lines.close();
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    await bridge.close();
  }
});
