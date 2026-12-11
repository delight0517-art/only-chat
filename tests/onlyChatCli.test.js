'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { parseGoalDuration, parseChatCommand, requestedEditAnchor, safeToolError, loadOnlyChatWorkspaceContext, formatLockEvidenceSummary, formatOnlyChatWorkspaceContext, executeExactApprovedCommands, streamOnlyChatTurn, runOnlyChatGoal, CLI_APPROVABLE_TOOL_NAMES } = require('../bin/codex.js');

async function main() {
  for (const command of ['chat', 'goal']) {
    const help = spawnSync(process.execPath, [require.resolve('../bin/codex.js'), command, '--help'], {
      encoding: 'utf8', env: { ...process.env, ONLY_CHAT_URL: 'http://127.0.0.1:1' }
    });
    assert.equal(help.status, 0, `${command} --help exits without connecting to Only Chat`);
    assert.match(help.stdout, new RegExp(`my-codex ${command}`));
  }
  assert.equal(parseGoalDuration('3h'), 10_800_000);
  assert.equal(parseGoalDuration('8h'), 28_800_000);
  assert.throws(() => parseGoalDuration('9h'), /1분에서 8시간/);
  assert.throws(() => parseGoalDuration('0m'), /1분에서 8시간/);
  const args = parseChatCommand(['--duration', '2h', '--fixed-duration', '--approve-tool', 'edit_file', '이 목표를 계속 진행']);
  assert.equal(args.durationMs, 7_200_000);
  assert.equal(args.fixedDuration, true);
  assert.equal(args.model, 'auto');
  const managerArgs = parseChatCommand(['--manager-mode', '--approve-workspace-write', '/workspace/only-chat', 'BigBrother 작업으로 진행']);
  assert.equal(managerArgs.managerMode, true);
  assert.equal(managerArgs.approveWorkspaceWrite, '/workspace/only-chat');
  assert.equal(parseChatCommand(['ordinary request']).managerMode, false, 'manager mode stays opt-in');
  assert.throws(() => parseChatCommand(['--manager-mode', 'unscoped manager']), /정확한 작업공간/);
  const scopedArgs = parseChatCommand(['--model', 'gpt-6-luna', '--approve-workspace-write', '/workspace/only-chat', '한 번 진행']);
  assert.equal(scopedArgs.approveWorkspaceWrite, '/workspace/only-chat');
  assert.equal(scopedArgs.model, 'gpt-6-luna');
  const exactCommandArgs = parseChatCommand([
    '--approve-workspace-write', '/workspace/pomodoro', '--approve-command', 'node --test test/scheduleTab.test.js', '--execute-approved-command', 'schedule test'
  ]);
  assert.deepEqual(exactCommandArgs.approveCommands, ['node --test test/scheduleTab.test.js']);
  assert.equal(exactCommandArgs.executeCommandFallback, true);
  assert.throws(() => parseChatCommand(['--execute-approved-command', 'no command']), /승인된 정확한 명령 하나/);
  assert.throws(() => parseChatCommand(['--approve-command', 'node --test test/scheduleTab.test.js', 'schedule test']), /--approve-workspace-write/);
  assert.throws(() => parseChatCommand(['--approve-workspace-write', '/workspace/pomodoro', '--approve-command', '', 'schedule test']), /정확한 명령 문자열/);
  assert.throws(() => parseChatCommand(['--approve-workspace-write', 'relative/path', 'unsafe']), /절대 경로/);
  assert.throws(() => parseChatCommand(['--approve-tool', 'exec_command', 'unsafe']), /승인 가능 도구/);
  const compactToolArgs = parseChatCommand(['--model', 'qwen2.5:3b', '--tool-profile', 'file-edit', '--approve-tool', 'edit_file', '파일 TODO 처리']);
  assert.equal(compactToolArgs.toolProfile, 'file-edit');
  const readOnlyToolArgs = parseChatCommand(['--model', 'qwen2.5:3b', '--tool-profile', 'file-read', 'TODO 상태 읽기']);
  assert.equal(readOnlyToolArgs.toolProfile, 'file-read');
  const selectedReadOnlyWorkspaceArgs = parseChatCommand([
    '--approve-workspace-read', '/Users/test-user/Desktop', '--tool-profile', 'file-read', 'Desktop TODO 읽기'
  ]);
  assert.equal(selectedReadOnlyWorkspaceArgs.approveWorkspaceRead, '/Users/test-user/Desktop');
  assert.equal(selectedReadOnlyWorkspaceArgs.approveWorkspaceWrite, null);
  assert.throws(() => parseChatCommand(['--approve-workspace-read', 'Desktop', '--tool-profile', 'file-read', '읽기']), /절대 경로/);
  assert.throws(() => parseChatCommand(['--approve-workspace-read', '/Users/test-user/Desktop', '읽기']), /file-read/);
  assert.throws(() => parseChatCommand(['--approve-workspace-read', '/Users/test-user/Desktop', '--tool-profile', 'file-read', '--manager-mode', '--approve-workspace-write', '/repo', '읽기']), /file-read/);
  const threefStatusArgs = parseChatCommand(['--model', 'qwen2.5:3b', '--tool-profile', 'embedded-3f-status', '3F Browser 연결 상태를 읽기']);
  assert.equal(threefStatusArgs.toolProfile, 'embedded-3f-status');
  const embeddedThreefReadArgs = parseChatCommand(['--model', 'qwen2.5:3b', '--tool-profile', 'embedded-3f-read', '현재 열린 내장 3F 페이지 읽기']);
  assert.equal(embeddedThreefReadArgs.toolProfile, 'embedded-3f-read');
  const standaloneThreefStatusArgs = parseChatCommand(['--model', 'account-router:gpt-6-luna', '3F Browser 독립 앱 상태를 확인해.']);
  assert.equal(standaloneThreefStatusArgs.toolProfile, 'threef-browser-status');
  const explicitStandaloneThreefStatusArgs = parseChatCommand(['--model', 'account-router:gpt-6-luna', '--tool-profile', 'threef-browser-status', 'threef_browser_status를 호출해.']);
  assert.equal(explicitStandaloneThreefStatusArgs.toolProfile, 'threef-browser-status');
  const browserControlArgs = parseChatCommand([
    ...[...CLI_APPROVABLE_TOOL_NAMES].flatMap(name => ['--approve-tool', name]),
    '등록된 승인 가능 파일 및 브라우저 변경 도구를 승인해.'
  ]);
  assert.deepEqual(browserControlArgs.approveTools, [...CLI_APPROVABLE_TOOL_NAMES]);
  for (const blockedName of ['threef_browser_navigate', 'browser_workspace_restore', 'browser_recipe', 'browser_unregistered_delete']) {
    assert.throws(() => parseChatCommand(['--approve-tool', blockedName, '허용되지 않은 도구']), /승인 가능 도구/);
  }
  assert.throws(() => parseChatCommand(['--tool-profile', 'file-read', '--approve-tool', 'edit_file', '읽기만']), /file-read 프로필/);
  assert.throws(() => parseChatCommand(['--tool-profile', 'all', 'unsafe']), /tool-profile/);
  assert.equal(requestedEditAnchor("In TODO_ROADMAP.md, prepend a bullet before the existing line beginning '- 2026-11-05 KST installed session-search live comparison:'"),
    '- 2026-11-05 KST installed session-search live comparison:');
  assert.equal(requestedEditAnchor('Move the line after the existing line beginning `## Next steps`.'), '## Next steps');
  assert.equal(requestedEditAnchor('Append a note to TODO_ROADMAP.md.'), null, 'generic edits do not invent a line anchor');
  assert.equal(safeToolError({ error: 'MCP bridge failed Bearer abc.def; access_token=secret user@example.com' }),
    'MCP bridge failed Bearer [redacted]; access_token=[redacted] [redacted-email]');
  assert.equal(safeToolError({ isError: true, content: [{ type: 'text', text: 'File unavailable; access_token=hidden' }] }),
    'File unavailable; access_token=[redacted]');
  assert.equal(safeToolError('const error = "file not found";'), '', 'successful tool text must never be printed as an error');

  const mixedLockSummary = formatLockEvidenceSummary({
    repositoryWideLockConclusion: 'unknown',
    repositoryLeaseInventory: { available: true, records: [{ mode: 'edit', leaseId: 'lease-1', owner: 'task-a', paths: [{ path: 'lib/owned.dart' }] }] },
    inProcessPathLocks: { available: true, locks: [] },
    workspaceExecution: { available: true, state: 'free' },
    integrationGuard: { available: true, leasesClear: false },
    applicationRuntimeOrFeatureLock: { available: false, state: 'unknown' }
  });
  assert.match(mixedLockSummary, /저장소 전체 편집 잠금: unknown/);
  assert.match(mixedLockSummary, /현재 저장소의 agent-coord lease: edit lease lease-1 \(task-a; lib\/owned\.dart\)/);
  assert.match(mixedLockSummary, /통합 준비 상태: 대기 필요 .*저장소 전체 편집 잠금이 아님/);
  assert.match(mixedLockSummary, /앱 실행\/기능 잠금: 알 수 없음/);

  const contextCommands = [];
  const liveContext = await loadOnlyChatWorkspaceContext({
    baseUrl: 'http://127.0.0.1:8899', workspaceRoot: '/workspace/only-chat',
    fetchImpl: async (url, options) => {
      assert.equal(url, 'http://127.0.0.1:8899/api/status');
      assert.equal(options.headers.Host, '127.0.0.1:8899');
      return new Response(JSON.stringify({ sessionWorkspaceDir: '/workspace/only-chat-runtime' }), { status: 200 });
    },
    execFileSyncImpl: (command, args) => {
      contextCommands.push({ command, args });
      if (command.endsWith('/agent-coord')) return 'No active leases.\n';
      if (command.endsWith('/app-integration-guard')) return JSON.stringify({ ok: true, leases_clear: true, current_branch: 'main', current_status: { entries: 0, untracked: 0 } });
      if (command.endsWith('/integration-backlog')) return JSON.stringify([
        { id: 'todo_1', kind: 'todo', title: 'Open Only Chat TODO', status: 'recorded', source: 'user', blocker: 'Bearer abc.def; account@example.com' },
        { id: 'todo_2', title: 'Already done', status: 'complete' }
      ]);
      if (args.includes('rev-parse')) return '0123456789abcdef';
      if (args.includes('--show-current')) return 'main';
      throw new Error(`unexpected command ${command}`);
    }
  });
  assert.equal(liveContext.workspaceRoot, '/workspace/only-chat');
  assert.equal(liveContext.serverDefaultWorkspaceRoot, '/workspace/only-chat-runtime', 'an explicit workspace selection may differ from the server launch default');
  assert.equal(liveContext.gitHead, '0123456789abcdef');
  assert.equal(liveContext.integrationBranch, 'main');
  assert.equal(liveContext.leases, 'No active leases.');
  assert.equal(liveContext.integrationGuard.leasesClear, true);
  assert.equal(liveContext.activeBacklog.length, 1, 'completed integration backlog rows are excluded');
  assert.equal(liveContext.activeBacklog[0].blocker, 'Bearer [redacted]; [redacted-email]');
  const compactContext = formatOnlyChatWorkspaceContext(liveContext);
  assert.ok(compactContext.length < 2500, `compact workspace context should fit local-model context (got ${compactContext.length} chars)`);
  assert.match(compactContext, /not a repository-wide edit lock/);
  assert.match(compactContext, /Tool paths are relative to the Workspace root/);
  assert.match(compactContext, /do not invent prefixes such as src\/_tools/);
  assert.match(compactContext, /todo_1 recorded: Open Only Chat TODO/);
  assert.equal(contextCommands.length, 5, 'the CLI calls only fixed read-only status commands for the approved repository');
  const defaultContext = await loadOnlyChatWorkspaceContext({
    baseUrl: 'http://127.0.0.1:8899',
    fetchImpl: async url => new Response(JSON.stringify(url.endsWith('/api/ownership') ? {} : {
      sessionWorkspaceDir: '/workspace/only-chat-runtime'
    }), { status: 200 }),
    execFileSyncImpl: (command, args) => {
      if (command.endsWith('/agent-coord')) return 'No active leases.\n';
      if (command.endsWith('/app-integration-guard')) return JSON.stringify({ ok: true, leases_clear: true, current_branch: 'main', current_status: { entries: 0, untracked: 0 } });
      if (command.endsWith('/integration-backlog')) return '[]';
      if (args.includes('rev-parse')) return '0123456789abcdef';
      if (args.includes('--show-current')) return 'main';
      throw new Error(`unexpected command ${command}`);
    }
  });
  assert.equal(defaultContext.workspaceRoot, '/workspace/only-chat-runtime', 'file-edit chats without an explicit write root use the verified active workspace');
  const selectedWorkspaceContext = await loadOnlyChatWorkspaceContext({
    baseUrl: 'http://127.0.0.1:8899', workspaceRoot: '/workspace/other',
    fetchImpl: async () => new Response(JSON.stringify({ sessionWorkspaceDir: '/workspace/only-chat-runtime' }), { status: 200 }),
    execFileSyncImpl: (command, args) => {
      if (command.endsWith('/agent-coord')) return 'No active leases.\n';
      if (command.endsWith('/app-integration-guard')) return JSON.stringify({ ok: true, leases_clear: true, current_branch: 'main', current_status: { entries: 0, untracked: 0 } });
      if (command.endsWith('/integration-backlog')) return '[]';
      if (args.includes('rev-parse')) return '0123456789abcdef';
      if (args.includes('--show-current')) return 'main';
      throw new Error(`unexpected command ${command}`);
    }
  });
  assert.equal(selectedWorkspaceContext.workspaceRoot, '/workspace/other', 'the user-selected root is inspected even when it differs from the Only Chat launch root');

  const writes = [];
  const approvals = [];
  const events = [
    { type: 'session_started', sessionId: 'ses_0123456789abcdef' },
    { type: 'tier_resolved', tier: { name: 'Antigravity', model: 'gemini-3.8-flash-medium' } },
    { type: 'tool_start', call: { id: 'tool-1', name: 'read_file' } },
    { type: 'tool_end', result: { call: { id: 'tool-1', name: 'read_file' }, result: { content: [{ type: 'text', text: '{"isError":true,"content":[{"type":"text","text":"MCP bridge unavailable; access_token=hidden"}]}' }] } } },
    { type: 'tool_approval_required', requestId: 'req-1', sessionId: 'ses_0123456789abcdef', name: 'edit_file', scopeRequiresExplicit: false },
    { type: 'message_delta', delta: 'Only Chat 응답' },
    { type: 'turn_complete' }
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n';
  const fetchImpl = async (url, options) => {
    if (url.endsWith('/api/tool-approval')) {
      approvals.push(JSON.parse(options.body));
      return new Response('{"ok":true}', { status: 200 });
    }
    const payload = JSON.parse(options.body);
    assert.equal(payload.fullAccess, false);
    assert.equal(payload.managerMode, false);
    assert.equal(payload.modelSelection, 'gemini-3.8-flash-medium');
    assert.equal(payload.reasoningEffort, 'medium');
    assert.equal(payload.toolProfile, 'file-edit');
    return new Response(events, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const result = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_1793780000000', prompt: 'test',
    model: 'gemini-3.8-flash-medium', approveTools: ['edit_file'], toolProfile: 'file-edit', fetchImpl, write: text => writes.push(text)
  });
  assert.equal(result.ok, true);
  assert.equal(result.sessionId, 'ses_0123456789abcdef');
  assert.equal(result.response, 'Only Chat 응답');
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].decision, 'allow_tool');
  assert.ok(writes.some(text => text.includes('[Only Chat 승인 범위: edit_file]')));
  assert.ok(writes.some(text => text.includes('[도구 실패: read_file · MCP bridge unavailable; access_token=[redacted]]')));
  assert.ok(!writes.join('').includes('hidden'));

  const leakedToolCallEvents = [
    { type: 'session_started', sessionId: 'ses_0123456789abcdef' },
    { type: 'message_delta', delta: 'I will inspect the file. ' },
    { type: 'message_delta', delta: '</tool_' },
    { type: 'message_delta', delta: 'call>' },
    { type: 'turn_complete' }
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n';
  const leakedOutput = [];
  const leakedToolCallTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_1793780000001', prompt: 'read a file',
    fetchImpl: async () => new Response(leakedToolCallEvents, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: text => leakedOutput.push(text)
  });
  assert.equal(leakedToolCallTurn.ok, false, 'provider tool-call markup must not be accepted as a successful user-facing answer');
  assert.equal(leakedToolCallTurn.category, 'invalid_provider_output');
  assert.equal(leakedToolCallTurn.response, 'I will inspect the file. ');
  assert.ok(!leakedOutput.join('').includes('tool_call'));

  const workspaceScopeEvent = {
    type: 'tool_approval_required', requestId: 'req-workspace', sessionId: 'ses_0123456789abcdef',
    name: 'codex_cli_workspace_write_scope', scopeRequiresExplicit: false,
    args: { directory: '/workspace/only-chat', reason: 'Codex CLI may write in this workspace.' }
  };
  const workspaceEvents = [
    { type: 'session_started', sessionId: 'ses_0123456789abcdef' },
    workspaceScopeEvent,
    { type: 'message_delta', delta: '작업공간 승인 후 응답' },
    { type: 'turn_complete' }
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n';
  const workspaceApprovals = [];
  let approvedWorkspacePayload;
  const workspaceWrites = [];
  const workspaceTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_1793780000000', prompt: 'scoped approval',
    approveWorkspaceWrite: '/workspace/only-chat',
    fetchImpl: async (url, options) => {
      if (url.endsWith('/api/tool-approval')) {
        workspaceApprovals.push(JSON.parse(options.body));
        return new Response('{"ok":true}', { status: 200 });
      }
      approvedWorkspacePayload = JSON.parse(options.body);
      return new Response(workspaceEvents, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    write: text => workspaceWrites.push(text)
  });
  assert.equal(workspaceTurn.ok, true, 'an exact, explicit workspace path can approve one bounded Codex request');
  assert.equal(workspaceApprovals.length, 1);
  assert.equal(workspaceApprovals[0].decision, 'approve', 'workspace approval does not persist as a session tool grant');
  assert.equal(approvedWorkspacePayload.workspaceDir, '/workspace/only-chat', 'CLI routes the selected root into the new Only Chat session');
  assert.equal(approvedWorkspacePayload.workspaceWriteApproval, true, 'workspace routing carries the explicit one-run approval');
  assert.equal(approvedWorkspacePayload.managerMode, false, 'workspace approval alone does not silently enable manager execution');
  assert.ok(workspaceWrites.some(text => text.includes('[Only Chat 작업공간 쓰기 승인: /workspace/only-chat]')));

  let managerPayload;
  const managerTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_1793780000002', prompt: 'delegate a scoped task',
    managerMode: true, approveWorkspaceWrite: '/workspace/only-chat',
    fetchImpl: async (url, options) => {
      if (url.endsWith('/api/tool-approval')) return new Response('{"ok":true}', { status: 200 });
      managerPayload = JSON.parse(options.body);
      return new Response(workspaceEvents, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }, write: () => {}
  });
  assert.equal(managerTurn.ok, true);
  assert.equal(managerPayload.managerMode, true, 'explicit manager mode reaches the local Only Chat API');
  assert.equal(managerPayload.workspaceDir, '/workspace/only-chat', 'manager mode remains pinned to the approved workspace');
  assert.equal(managerPayload.workspaceWriteApproval, true);
  assert.equal(managerPayload.fullAccess, false, 'manager mode does not imply full access');

  const readOnlyWorkspaceEvents = [
    { type: 'session_started', sessionId: 'ses_readonly_workspace' },
    { type: 'tool_start', call: { id: 'desktop-todo-read', name: 'read_file' } },
    { type: 'tool_end', result: { call: { id: 'desktop-todo-read', name: 'read_file', args: { path: 'only_chat todo.md' } }, result: { ok: true, content: '- Gemini standalone app install\n- Keep Chrome profile private' } } },
    { type: 'message_delta', delta: 'The Desktop TODO contains two items.' },
    { type: 'turn_complete' }
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n';
  let readOnlyWorkspacePayload;
  const readOnlyWorkspaceTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_1793780000004',
    prompt: 'Read only_chat todo.md and summarize its items.',
    toolProfile: 'file-read', approveWorkspaceRead: '/Users/test-user/Desktop',
    workspaceContext: { workspaceRoot: '/Users/test-user/Desktop', readOnlyWorkspace: true },
    fetchImpl: async (_url, options) => {
      readOnlyWorkspacePayload = JSON.parse(options.body);
      return new Response(readOnlyWorkspaceEvents, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }, write: () => {}
  });
  assert.equal(readOnlyWorkspaceTurn.ok, true);
  assert.equal(readOnlyWorkspacePayload.workspaceDir, '/Users/test-user/Desktop');
  assert.equal(readOnlyWorkspacePayload.workspaceReadApproval, true);
  assert.equal(readOnlyWorkspacePayload.workspaceWriteApproval, undefined, 'read selection never sends write approval');
  assert.equal(readOnlyWorkspacePayload.toolProfile, 'file-read');
  assert.match(readOnlyWorkspacePayload.prompt, /Git metadata, repository leases, integration backlog, and write authorization were not queried or granted/);

  const managerPlanResponse = '관리자: 실행 계획을 저장하고 실행자에게 큐를 접수했습니다.';
  const managerPlanTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_1793780000003',
    prompt: 'Inspect the repository TODO and implement the requested source changes.',
    managerMode: true, approveWorkspaceWrite: '/workspace/only-chat',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_0123456789abcdef' })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: managerPlanResponse })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`, 'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }), write: () => {}
  });
  assert.equal(managerPlanTurn.ok, true, 'manager plan acceptance is not rejected for missing direct read_file events');
  assert.equal(managerPlanTurn.response, managerPlanResponse);

  const exactCommand = 'node --test test/scheduleTab.test.js';
  const exactCommandEventArgs = { command: exactCommand, cwd: '/workspace/pomodoro' };
  const exactCommandCall = { id: 'cmd-1', name: 'exec_command', args: exactCommandEventArgs };
  const exactCommandEvents = [
    { type: 'session_started', sessionId: 'ses_0123456789abcdef' },
    { type: 'tool_approval_required', requestId: 'req-exact-command', sessionId: 'ses_0123456789abcdef', name: 'exec_command', args: exactCommandEventArgs, scopeRequiresExplicit: false },
    { type: 'tool_start', call: exactCommandCall },
    { type: 'tool_output', text: '✔ schedule editor saves wake fields (42ms)\nℹ tests 1\nℹ pass 1\nℹ fail 0\n' },
    { type: 'tool_end', result: { call: exactCommandCall, result: { exitCode: 0, stdout: '✔ schedule editor saves wake fields (42ms)\nℹ tests 1\nℹ pass 1\nℹ fail 0\n', stderr: '' } } },
    { type: 'message_delta', delta: 'The schedule test passed.' },
    { type: 'turn_complete' }
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n';
  const exactCommandApprovals = [];
  const exactCommandWrites = [];
  let exactCommandRequestBody;
  const exactCommandTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_exact_command', prompt: 'run the selected test',
    approveWorkspaceWrite: '/workspace/pomodoro', approveCommands: [exactCommand],
    fetchImpl: async (url, options) => {
      if (url.endsWith('/api/tool-approval')) {
        exactCommandApprovals.push(JSON.parse(options.body));
        return new Response('{"ok":true}', { status: 200 });
      }
      exactCommandRequestBody = JSON.parse(options.body);
      return new Response(exactCommandEvents, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    write: text => exactCommandWrites.push(text)
  });
  assert.equal(exactCommandTurn.ok, true);
  assert.equal(exactCommandApprovals.length, 1);
  assert.equal(exactCommandApprovals[0].decision, 'approve', 'exact command approval is one-call only and does not grant exec_command for the whole session');
  assert.match(exactCommandRequestBody.prompt, /Only Chat CLI exact command authorization/);
  assert.match(exactCommandRequestBody.prompt, /cwd: "\/workspace\/pomodoro"/);
  assert.match(exactCommandRequestBody.prompt, /command 1: "node --test test\/scheduleTab\.test\.js"/);
  assert.ok(exactCommandWrites.some(text => text.includes('ℹ pass 1')));

  const unexecutedCommandTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_unexecuted_exact_command', prompt: 'run the selected test',
    approveWorkspaceWrite: '/workspace/pomodoro', approveCommands: [exactCommand],
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_unexecuted_exact_command' })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'The requested test could not be read.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.equal(unexecutedCommandTurn.ok, false, 'a completed model response is not command completion when an approved exact command was not run');
  assert.equal(unexecutedCommandTurn.category, 'approved_command_not_executed');

  const fallbackCalls = [];
  const fallbackOutput = [];
  const fallbackTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_exact_command_fallback', prompt: 'run the selected test',
    approveWorkspaceWrite: '/workspace/pomodoro', approveCommands: [exactCommand], executeCommandFallback: true,
    commandToolRegistryFactory: workspaceRoot => ({
      execCommand: async (command, _onOutput, options) => {
        fallbackCalls.push({ command, cwd: options.cwd, workspaceRoot });
        return { exitCode: 0, stdout: 'tests 7\npass 7\nfail 0\n', stderr: '' };
      }
    }),
    workspaceLeaseFactory: () => ({
      run: async (workspaceRoot, sessionId, operation, options) => {
        assert.equal(workspaceRoot, '/workspace/pomodoro');
        assert.equal(sessionId, 'ses_exact_command_fallback');
        assert.equal(options.waitMs, 2000);
        return operation();
      }
    }),
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_exact_command_fallback' })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'The requested test could not be read.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: text => fallbackOutput.push(text)
  });
  assert.equal(fallbackTurn.ok, true);
  assert.equal(fallbackTurn.category, 'approved_command_fallback');
  assert.deepEqual(fallbackCalls, [{ command: exactCommand, cwd: '/workspace/pomodoro', workspaceRoot: '/workspace/pomodoro' }]);
  assert.match(fallbackOutput.join(''), /CLI가 명시 승인된 정확한 명령을 작업공간 lease 안에서 실행했습니다/);
  assert.match(fallbackOutput.join(''), /pass 7/);

  const mismatchedCommandApprovals = [];
  const mismatchedCommandTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_mismatched_command', prompt: 'run the selected test',
    approveWorkspaceWrite: '/workspace/pomodoro', approveCommands: [exactCommand],
    fetchImpl: async (url, options) => {
      if (url.endsWith('/api/tool-approval')) {
        mismatchedCommandApprovals.push(JSON.parse(options.body));
        return new Response('{"ok":true}', { status: 200 });
      }
      const mismatch = exactCommandEvents.replace('/workspace/pomodoro', '/workspace/other').replace('req-exact-command', 'req-wrong-cwd');
      return new Response(mismatch, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    write: () => {}
  });
  assert.equal(mismatchedCommandTurn.ok, false);
  assert.equal(mismatchedCommandTurn.category, 'approval_required');
  assert.deepEqual(mismatchedCommandApprovals, [], 'a matching command in another working directory is refused');

  let mismatchedScopeApprovalCount = 0;
  const mismatchedScopeTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_1793780000000', prompt: 'mismatch guard',
    approveWorkspaceWrite: '/workspace/only-chat',
    fetchImpl: async (url, options) => {
      if (url.endsWith('/api/tool-approval')) mismatchedScopeApprovalCount++;
      return new Response(`data: ${JSON.stringify({ ...workspaceScopeEvent, args: { directory: '/workspace/other' } })}\n\n`, {
        status: 200, headers: { 'content-type': 'text/event-stream' }
      });
    },
    write: () => {}
  });
  assert.equal(mismatchedScopeTurn.category, 'approval_required', 'a different workspace is not approved');
  assert.equal(mismatchedScopeApprovalCount, 0);

  const fullAccessScopeTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_1793780000000', prompt: 'full access guard',
    approveWorkspaceWrite: '/workspace/only-chat',
    fetchImpl: async () => new Response(`data: ${JSON.stringify({ ...workspaceScopeEvent, scopeRequiresExplicit: true })}\n\n`, {
      status: 200, headers: { 'content-type': 'text/event-stream' }
    }),
    write: () => {}
  });
  assert.equal(fullAccessScopeTurn.category, 'approval_required', 'the workspace flag cannot approve Full Access');

  let goalNow = 1_000;
  let goalWorkspaceTurns = 0;
  let goalWorkspaceContextReads = 0;
  const goalWorkspaceApprovals = [];
  const goalWorkspaceRun = await runOnlyChatGoal({
    baseUrl: 'http://127.0.0.1:8899', prompt: 'continue scoped goal', durationMs: 1_000, fixedDuration: true,
    model: 'gpt-6-luna', approveWorkspaceWrite: '/workspace/only-chat', now: () => goalNow, write: () => {},
    workspaceContextLoader: async () => {
      goalWorkspaceContextReads++;
      return { workspaceRoot: '/workspace/only-chat', integrationBranch: 'main', gitHead: 'abc123', leases: 'No active leases.', activeBacklog: [{ id: 'todo_1', title: 'Open TODO', status: 'recorded' }] };
    },
    fetchImpl: async (url, options) => {
      if (url.endsWith('/api/tool-approval')) {
        goalWorkspaceApprovals.push(JSON.parse(options.body));
        return new Response('{"ok":true}', { status: 200 });
      }
      goalWorkspaceTurns++;
      assert.match(JSON.parse(options.body).prompt, /Open TODO/, 'the current lease/backlog snapshot reaches every Goal turn');
      goalNow += 600;
      const turnEvents = [
        { type: 'session_started', sessionId: 'ses_0123456789abcdef' },
        workspaceScopeEvent,
        { type: 'message_delta', delta: 'goal step' },
        { type: 'turn_complete' }
      ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n';
      return new Response(turnEvents, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
  });
  assert.equal(goalWorkspaceRun.ok, false, 'a Goal deadline without explicit completion is incomplete');
  assert.equal(goalWorkspaceRun.category, 'goal_no_progress', 'repeated identical no-tool turns stop even in fixed-duration mode');
  assert.equal(goalWorkspaceTurns, 2, 'Goal keeps running sequential Only Chat turns until the deadline');
  assert.equal(goalWorkspaceContextReads, 2, 'Goal refreshes the ownership snapshot before each turn');
  assert.equal(goalWorkspaceApprovals.length, 2, 'each Goal turn rechecks the exact workspace scope');
  assert.ok(goalWorkspaceApprovals.every(approval => approval.decision === 'approve'));

  let boundedGoalNow = 10_000;
  let boundedGoalOutput = '';
  const boundedGoalToolEvents = Array.from({ length: 13 }, (_, index) => ({
    type: 'tool_start', call: { id: `goal-tool-${index}`, name: 'call_mcp_tool' }
  })).map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
    + `data: ${JSON.stringify({ type: 'message_delta', delta: 'GOAL_STEP_BLOCKED: narrow test stop' })}\n\n`
    + `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`
    + 'data: [DONE]\n\n';
  const boundedGoalRun = await runOnlyChatGoal({
    baseUrl: 'http://127.0.0.1:8899', prompt: 'bounded goal turn', durationMs: 1_000, fixedDuration: true,
    fetchImpl: async () => {
      boundedGoalNow = 11_001;
      return new Response(boundedGoalToolEvents, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    now: () => boundedGoalNow, write: text => { boundedGoalOutput += text; }
  });
  assert.equal(boundedGoalRun.iteration, 1);
  assert.doesNotMatch(boundedGoalOutput, /회차 제한 도달/, 'a fixed Goal turn can complete more than the old 12-tool ceiling');
  assert.match(boundedGoalOutput, /GOAL_STEP_BLOCKED: narrow test stop/);

  const loopEvents = Array.from({ length: 4 }, (_, index) => `data: ${JSON.stringify({ type: 'tool_start', call: { id: `loop-${index}`, name: 'call_mcp_tool' } })}\n\n`).join('');
  const limitedTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_1793780000000', prompt: 'loop guard', maxToolCalls: 3,
    fetchImpl: async () => new Response(loopEvents, { status: 200, headers: { 'content-type': 'text/event-stream' } }), write: () => {}
  });
  assert.equal(limitedTurn.ok, false);
  assert.equal(limitedTurn.category, 'tool_call_limit', 'CLI stops a provider turn that begins too many tool calls');
  assert.equal(limitedTurn.limit, 3);

  const timedTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_1793780000000', prompt: 'timeout guard', timeoutMs: 5,
    fetchImpl: async (_url, options) => new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })),
    write: () => {}
  });
  assert.equal(timedTurn.ok, false);
  assert.equal(timedTurn.category, 'turn_timeout', 'CLI reports a bounded provider-turn timeout');

  const busyTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_busy', prompt: 'must not overlap',
    fetchImpl: async () => new Response('{"error":"Only Chat busy"}', { status: 409 }), busyRetryDelaysMs: [], write: () => {}
  });
  assert.equal(busyTurn.ok, false);
  assert.equal(busyTurn.category, 'turn_busy', 'an active Only Chat turn is reported as a recoverable busy state');

  const completedAfterBusy = [
    { type: 'session_started', sessionId: 'ses_0123456789abcdef' },
    { type: 'message_delta', delta: 'completed after waiting' },
    { type: 'turn_complete' }
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n';
  let busyAttempts = 0;
  const busyRetryOutput = [];
  const retriedBusyTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_busy_retry', prompt: 'wait for the active task', busyRetryDelaysMs: [0, 0],
    fetchImpl: async () => {
      busyAttempts++;
      if (busyAttempts < 3) return new Response('{"error":"Only Chat busy"}', { status: 409 });
      return new Response(completedAfterBusy, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }, write: text => busyRetryOutput.push(text)
  });
  assert.equal(retriedBusyTurn.ok, true, 'CLI resumes a turn after the active Only Chat request finishes');
  assert.equal(retriedBusyTurn.response, 'completed after waiting');
  assert.equal(busyAttempts, 3, 'a 409 retry is bounded and reuses the original pending turn');
  assert.ok(busyRetryOutput.some(text => /진행 중인 작업이 끝나기를 기다립니다/.test(text)), 'CLI tells the operator when it is waiting for the current Only Chat turn');

  const conflictTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_conflict', prompt: 'do not retry a workspace conflict', busyRetryDelaysMs: [0, 0],
    fetchImpl: async () => new Response('{"error":"session belongs to another workspace"}', { status: 409 }), write: () => {}
  });
  assert.equal(conflictTurn.ok, false);
  assert.equal(conflictTurn.category, 'turn_conflict', 'non-busy conflicts are not mislabeled or retried');

  let now = 1_000;
  const goalRequests = [];
  const goalFetch = async (url, options) => {
    const body = JSON.parse(options.body);
    goalRequests.push(body);
    now += goalRequests.length === 1 ? 400 : 700;
    return new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_0123456789abcdef' })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: `step ${goalRequests.length} complete` })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const goal = await runOnlyChatGoal({
    baseUrl: 'http://127.0.0.1:8899', prompt: 'start goal', durationMs: 1_000,
    fetchImpl: goalFetch, now: () => now, write: () => {}
  });
  assert.equal(goal.ok, false, 'duration expiry cannot be reported as success');
  assert.equal(goal.category, 'goal_time_limit');
  assert.equal(goal.iteration, 2, 'the Goal performs sequential turns until its deadline');
  assert.match(goalRequests[1].prompt, /같은 Goal/);
  assert.equal(goalRequests[1].sessionId, 'ses_0123456789abcdef', 'continuation stays in the same Only Chat session');

  now = 1_000;
  const fixedRequests = [];
  const fixedGoal = await runOnlyChatGoal({
    baseUrl: 'http://127.0.0.1:8899', prompt: 'three-hour goal', durationMs: 1_000, fixedDuration: true,
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      fixedRequests.push(body);
      now += fixedRequests.length === 1 ? 400 : 700;
      const responseText = fixedRequests.length === 1 ? 'GOAL_COMPLETE' : 'step complete';
      return new Response([
        `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_0123456789abcdef' })}\n\n`,
        `data: ${JSON.stringify({ type: 'message_delta', delta: responseText })}\n\n`,
        `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
        'data: [DONE]\n\n'
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    now: () => now, write: () => {}
  });
  assert.equal(fixedGoal.ok, false, 'fixed-duration expiry cannot be reported as success without completion evidence');
  assert.equal(fixedGoal.category, 'goal_time_limit');
  assert.equal(fixedGoal.iteration, 2, 'fixed-duration ignores an early GOAL_COMPLETE marker and continues to the deadline');
  assert.equal(fixedGoal.completedEarly, false);
  assert.match(fixedRequests[1].prompt, /전체 시간이 끝나기 전에는 GOAL_COMPLETE/);

  let contextGoalNow = 1_000;
  let workspaceContextLoadArgs = null;
  let workspaceContextPrompt = '';
  const workspaceContextGoal = await runOnlyChatGoal({
    baseUrl: 'http://127.0.0.1:8899', prompt: 'audit the current workspace locks', durationMs: 10_000,
    toolProfile: 'file-edit',
    workspaceContextLoader: async options => {
      workspaceContextLoadArgs = options;
      return {
        workspaceRoot: '/workspace/only-chat', integrationBranch: 'main', gitHead: 'abc123',
        lockEvidence: {
          repositoryLeaseInventory: { available: true, records: [] },
          inProcessPathLocks: { available: true, locks: [] },
          workspaceExecution: { available: true, state: 'none' }
        },
        integrationGuard: { leasesClear: true }, activeBacklog: []
      };
    },
    fetchImpl: async (url, options) => {
      workspaceContextPrompt = JSON.parse(options.body).prompt;
      contextGoalNow += 100;
      return new Response([
        `data: ${JSON.stringify({ type: 'message_delta', delta: 'GOAL_COMPLETE' })}\n\n`,
        `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
        'data: [DONE]\n\n'
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    now: () => contextGoalNow, write: () => {}
  });
  assert.equal(workspaceContextLoadArgs.baseUrl, 'http://127.0.0.1:8899');
  assert.equal(workspaceContextLoadArgs.workspaceRoot, undefined, 'read scope uses the default workspace without approving writes');
  assert.match(workspaceContextPrompt, /\[Only Chat local coordination snapshot; refreshed for this turn\]/);
  assert.match(workspaceContextPrompt, /agent-coord leases \(exact paths and owners only\): none/);
  assert.equal(workspaceContextGoal.ok, true);
  assert.equal(workspaceContextGoal.completedEarly, true);

  let scopedManagerGoalPayload;
  const scopedManagerGoal = await runOnlyChatGoal({
    baseUrl: 'http://127.0.0.1:8899', prompt: 'delegate through BigBrother', durationMs: 10_000,
    managerMode: true, approveWorkspaceWrite: '/workspace/only-chat', now: () => 2_000,
    workspaceContextLoader: async options => ({ workspaceRoot: options.workspaceRoot, activeBacklog: [] }),
    fetchImpl: async (_url, options) => {
      scopedManagerGoalPayload = JSON.parse(options.body);
      return new Response([
        `data: ${JSON.stringify({ type: 'message_delta', delta: 'GOAL_COMPLETE' })}\n\n`,
        `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`, 'data: [DONE]\n\n'
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }, write: () => {}
  });
  assert.equal(scopedManagerGoal.ok, true);
  assert.equal(scopedManagerGoalPayload.managerMode, true, 'Goal mode passes manager route into each API turn');
  assert.equal(scopedManagerGoalPayload.workspaceDir, '/workspace/only-chat');

  let repeatedNoProgressCalls = 0;
  let repeatedNoProgressNow = 1_000;
  const repeatedNoProgressGoal = await runOnlyChatGoal({
    baseUrl: 'http://127.0.0.1:8899', prompt: 'audit workspace state', durationMs: 60_000,
    fetchImpl: async () => {
      repeatedNoProgressCalls++;
      repeatedNoProgressNow += 100;
      return new Response([
        `data: ${JSON.stringify({ type: 'message_delta', delta: 'GOAL_COMPLETE: pending workspace/lease inspection.' })}\n\n`,
        `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
        'data: [DONE]\n\n'
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    now: () => repeatedNoProgressNow, write: () => {}
  });
  assert.equal(repeatedNoProgressCalls, 2, 'a non-fixed Goal stops when it repeats the same no-tool answer');
  assert.equal(repeatedNoProgressGoal.ok, false);
  assert.equal(repeatedNoProgressGoal.category, 'goal_no_progress');

  now = 1_000;
  let repeatedCompletionCalls = 0;
  const repeatedCompletionGoal = await runOnlyChatGoal({
    baseUrl: 'http://127.0.0.1:8899', prompt: 'make real progress', durationMs: 10_000, fixedDuration: true,
    fetchImpl: async () => {
      repeatedCompletionCalls++;
      now += 100;
      return new Response([
        `data: ${JSON.stringify({ type: 'message_delta', delta: repeatedCompletionCalls === 1
          ? 'There are no remaining actionable tasks. Goal complete.'
          : 'Everything is done; nothing left to do.' })}\n\n`,
        `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
        'data: [DONE]\n\n'
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    now: () => now, write: () => {}
  });
  assert.equal(repeatedCompletionCalls, 2, 'fixed Goal stops when consecutive text-only turns repeat the completion claim in different words');
  assert.equal(repeatedCompletionGoal.ok, false);
  assert.equal(repeatedCompletionGoal.category, 'goal_no_progress');

  let repeatedBlockerCalls = 0;
  let repeatedBlockerNow = 1_000;
  const repeatedBlockerGoal = await runOnlyChatGoal({
    baseUrl: 'http://127.0.0.1:8899', prompt: 'recover storage safely', durationMs: 60 * 60_000, fixedDuration: true,
    fetchImpl: async () => {
      repeatedBlockerCalls++;
      repeatedBlockerNow += 100;
      return new Response([
        `data: ${JSON.stringify({ type: 'message_delta', delta: 'GOAL_STEP_BLOCKED: Google Drive provider refused local eviction.' })}\n\n`,
        `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`, 'data: [DONE]\n\n'
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    now: () => repeatedBlockerNow, write: () => {}
  });
  assert.equal(repeatedBlockerCalls, 2, 'the same root blocker stops after one changed-input retry');
  assert.equal(repeatedBlockerGoal.ok, false);
  assert.equal(repeatedBlockerGoal.category, 'goal_no_progress');
  assert.match(repeatedBlockerGoal.reason, /같은 근본 원인/);

  let hourlyStallCalls = 0;
  let hourlyStallNow = 1_000;
  const hourlyStallGoal = await runOnlyChatGoal({
    baseUrl: 'http://127.0.0.1:8899', prompt: 'investigate a blocked storage route', durationMs: 2 * 60 * 60_000, fixedDuration: true,
    fetchImpl: async () => {
      hourlyStallCalls++;
      hourlyStallNow += hourlyStallCalls === 1 ? 100 : 60 * 60_000;
      const message = hourlyStallCalls === 1
        ? 'GOAL_STEP_BLOCKED: File Provider eviction is unavailable.'
        : 'Still checking the same blocked route.';
      return new Response([
        `data: ${JSON.stringify({ type: 'message_delta', delta: message })}\n\n`,
        `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`, 'data: [DONE]\n\n'
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    now: () => hourlyStallNow, write: () => {}
  });
  assert.equal(hourlyStallCalls, 2, 'an unchanged blocker has a one-hour ceiling');
  assert.equal(hourlyStallGoal.ok, false);
  assert.equal(hourlyStallGoal.category, 'goal_no_progress');
  assert.match(hourlyStallGoal.reason, /60분/);

  let countedToolsNow = 1_000;
  const countedTools = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_tools', prompt: 'read one item',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'read-1', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { name: 'read_file' }, result: { ok: true } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'Read complete.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.equal(countedTools.execution.toolCalls, 1);
  assert.equal(countedTools.execution.successfulTools, 1);
  assert.equal(countedTools.execution.failedTools, 0);

  const passOutputGrounding = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_command_pass_grounding', prompt: 'Run the requested checks and report the result.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'check-1', name: 'exec_command', args: { command: 'npm test' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'check-1', name: 'exec_command', args: { command: 'npm test' } }, result: { exitCode: 0, stdout: 'PASS policy\nPASS integration\n', stderr: '' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'The project check encountered errors and issues in both areas.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`, 'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.equal(passOutputGrounding.ok, true, 'successful PASS command output overrides a contradictory model failure summary');
  assert.equal(passOutputGrounding.category, 'command_output_grounded');
  assert.match(passOutputGrounding.response, /PASS policy\nPASS integration/);
  assert.doesNotMatch(passOutputGrounding.response, /encountered errors|issues/);

  const failedCommandGrounding = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_command_failure_grounding', prompt: 'Run the requested checks and report the result.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'check-2', name: 'exec_command', args: { command: 'npm test' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'check-2', name: 'exec_command', args: { command: 'npm test' } }, result: { exitCode: 1, stdout: '', stderr: 'Swift compile failed: missing type' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'All checks passed successfully.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`, 'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.equal(failedCommandGrounding.ok, false, 'a nonzero command result overrides a contradictory model success summary');
  assert.equal(failedCommandGrounding.category, 'tool_execution_failed');
  assert.match(failedCommandGrounding.response, /종료 코드 1/);
  assert.match(failedCommandGrounding.response, /missing type/);

  const failedToolOutput = [];
  const failedToolTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_failed_tool', prompt: 'edit the TODO',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_failed_tool' })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'edit-1', name: 'edit_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'edit-1', name: 'edit_file' }, result: { ok: false, error: 'Target string not found' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'TODO updated successfully.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: text => failedToolOutput.push(text)
  });
  assert.equal(failedToolTurn.ok, false, 'a completed model turn cannot override a failed edit tool');
  assert.equal(failedToolTurn.category, 'tool_execution_failed');
  assert.equal(failedToolTurn.execution.failedTools, 1);
  assert.match(failedToolOutput.join(''), /도구 실패: edit_file/);

  const recoveredEditOutput = [];
  const recoveredEditEvents = [
    { type: 'session_started', sessionId: 'ses_edit_retry_recovered' },
    { type: 'tool_start', call: { id: 'edit-failed', name: 'edit_file' } },
    { type: 'tool_end', result: { call: { id: 'edit-failed', name: 'edit_file', args: { path: 'TODO_ROADMAP.md', target: 'stale anchor', replacement: '- [ ] verified retry evidence' } }, result: { ok: false, error: 'Target string not found' } } },
    { type: 'tool_start', call: { id: 'edit-retry', name: 'edit_file' } },
    { type: 'tool_end', result: { call: { id: 'edit-retry', name: 'edit_file', args: { path: 'TODO_ROADMAP.md', target: 'current anchor', replacement: '- [ ] verified retry evidence' } }, result: { ok: true } } },
    { type: 'tool_start', call: { id: 'readback', name: 'read_file' } },
    { type: 'tool_end', result: { call: { id: 'readback', name: 'read_file', args: { path: 'TODO_ROADMAP.md' } }, result: { content: '# Roadmap\n- [ ] verified retry evidence\n' } } },
    { type: 'error', category: 'tool_execution_failed' }
  ];
  const recoveredEditTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_edit_retry_recovered',
    prompt: 'Use edit_file to update TODO_ROADMAP.md, then use read_file to verify the replacement.',
    fetchImpl: async () => new Response(recoveredEditEvents.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n', {
      status: 200, headers: { 'content-type': 'text/event-stream' }
    }),
    write: text => recoveredEditOutput.push(text)
  });
  assert.equal(recoveredEditTurn.ok, true, 'a failed edit retry is recovered only after a later successful edit and same-file readback');
  assert.equal(recoveredEditTurn.category, 'mutation_recovered_after_retry');
  assert.equal(recoveredEditTurn.recoveredFrom, 'tool_execution_failed');
  assert.equal(recoveredEditTurn.execution.failedMutatingTools, 1);
  assert.match(recoveredEditTurn.response, /later edit_file succeeded/);
  assert.match(recoveredEditTurn.response, /subsequent read_file of the same path/);
  assert.match(recoveredEditOutput.join(''), /후속 오류 tool_execution_failed 복구/);

  const unverifiedRetryEvents = recoveredEditEvents.map(event => event.type === 'tool_end' && event.result?.call?.name === 'read_file'
    ? { ...event, result: { ...event.result, result: { content: '# Roadmap\n- [ ] old content\n' } } }
    : event);
  const unverifiedRetryTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_edit_retry_unverified',
    prompt: 'Use edit_file to update TODO_ROADMAP.md, then use read_file to verify the replacement.',
    fetchImpl: async () => new Response(unverifiedRetryEvents.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n', {
      status: 200, headers: { 'content-type': 'text/event-stream' }
    }),
    write: () => {}
  });
  assert.equal(unverifiedRetryTurn.ok, false, 'a readback without the requested replacement cannot recover a failed edit');
  assert.equal(unverifiedRetryTurn.category, 'tool_execution_failed');

  const limitedRetryEvents = recoveredEditEvents.slice(0, -1).concat({ type: 'tool_start', call: { id: 'extra-read', name: 'read_file' } });
  const limitedRetryTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_edit_retry_limit', maxToolCalls: 3,
    prompt: 'Use edit_file to update TODO_ROADMAP.md, then use read_file to verify the replacement.',
    fetchImpl: async () => new Response(limitedRetryEvents.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n', {
      status: 200, headers: { 'content-type': 'text/event-stream' }
    }),
    write: () => {}
  });
  assert.equal(limitedRetryTurn.ok, true, 'a tool-call limit after verified edit recovery must preserve the verified result');
  assert.equal(limitedRetryTurn.category, 'mutation_recovered_after_retry');
  assert.equal(limitedRetryTurn.recoveredFrom, 'tool_call_limit');

  const successfulEditOutput = [];
  const successfulEditTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_successful_edit',
    prompt: 'Read the anchor, then use edit_file to append one line to TODO_ROADMAP.md. Use read_file only for checking the result afterward.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_successful_edit' })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'edit-1', name: 'edit_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'edit-1', name: 'edit_file', args: { path: 'TODO_ROADMAP.md' } }, result: { ok: true } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'The requested TODO note is complete.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: text => successfulEditOutput.push(text)
  });
  assert.equal(successfulEditTurn.ok, true, 'a successful requested file edit must not be reported as a missing read');
  assert.equal(successfulEditTurn.execution.successfulMutatingTools, 1);
  assert.match(successfulEditTurn.response, /mutation tool success/);
  assert.match(successfulEditTurn.response, /independently read the target/);
  assert.match(successfulEditOutput.join(''), /mutation tool success/);

  const verifiedEditTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_verified_edit',
    prompt: 'Use edit_file to update TODO_ROADMAP.md, then use read_file to verify the replacement.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_verified_edit' })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'edit-verified', name: 'edit_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'edit-verified', name: 'edit_file', args: { path: 'TODO_ROADMAP.md', target: 'old text', replacement: '- [ ] verified change' } }, result: { ok: true } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'readback-verified', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'readback-verified', name: 'read_file', args: { path: 'TODO_ROADMAP.md' } }, result: { content: '# Roadmap\n- [ ] verified change\n' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'The change is complete.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.equal(verifiedEditTurn.ok, true);
  assert.match(verifiedEditTurn.response, /verified file change/);
  assert.match(verifiedEditTurn.response, /readback contains the requested replacement/);

  const wrongEditAnchorOutput = [];
  const wrongEditAnchorDecisions = [];
  const wrongEditAnchorTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_wrong_edit_anchor',
    prompt: "Prepend exactly one bullet before the existing line beginning '- 2026-11-05 KST installed session-search live comparison:' in TODO_ROADMAP.md.",
    fetchImpl: async (url, init = {}) => {
      if (url.endsWith('/api/tool-approval')) {
        wrongEditAnchorDecisions.push(JSON.parse(init.body).decision);
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response([
        `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_wrong_edit_anchor' })}\n\n`,
        `data: ${JSON.stringify({ type: 'tool_approval_required', requestId: 'reject-wrong-anchor', sessionId: 'ses_wrong_edit_anchor', name: 'edit_file', args: { path: 'TODO_ROADMAP.md', target: 'unrelated TODO-PRIO-01 line', replacement: '- 2026-11-06 evidence\\n- 2026-11-05 KST installed session-search live comparison:' } })}\n\n`,
        `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
        'data: [DONE]\n\n'
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    write: text => wrongEditAnchorOutput.push(text)
  });
  assert.equal(wrongEditAnchorTurn.ok, false, 'an edit whose target omits the user-requested anchor cannot be reported successful');
  assert.equal(wrongEditAnchorTurn.category, 'edit_target_mismatch');
  assert.deepEqual(wrongEditAnchorDecisions, ['reject'], 'Only Chat rejects the mismatched edit before tool execution');
  assert.equal(wrongEditAnchorTurn.execution.successfulFileChangeTools, 0);
  assert.match(wrongEditAnchorOutput.join(''), /기준 줄과 일치하지 않아 파일 변경을 거절/);

  const verifiedEditBeforeMalformedOutput = [];
  const verifiedEditMalformedTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_verified_edit_malformed_output',
    prompt: 'Use edit_file to update TODO_ROADMAP.md, then use read_file to verify the replacement.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_verified_edit_malformed' })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'edit-before-malformed', name: 'edit_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'edit-before-malformed', name: 'edit_file', args: { path: 'TODO_ROADMAP.md', target: 'old text', replacement: '- [x] verified before malformed output' } }, result: { ok: true } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'readback-before-malformed', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'readback-before-malformed', name: 'read_file', args: { path: 'TODO_ROADMAP.md' } }, result: { content: '# Roadmap\n- [x] verified before malformed output\n' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'Unclosed model tool markup: <tool_call>' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: text => verifiedEditBeforeMalformedOutput.push(text)
  });
  assert.equal(verifiedEditMalformedTurn.ok, true, 'a malformed final model response cannot erase a successful edit with exact readback');
  assert.equal(verifiedEditMalformedTurn.category, 'verified_mutation_before_output_error');
  assert.equal(verifiedEditMalformedTurn.recoveredFrom, 'invalid_provider_output');
  assert.match(verifiedEditMalformedTurn.response, /verified file change/);
  assert.match(verifiedEditMalformedTurn.response, /no other requested result is claimed/);
  assert.match(verifiedEditBeforeMalformedOutput.join(''), /파일 변경 확인 · 후속 응답 오류 invalid_provider_output/);

  const todoMutationPriorityTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_todo_mutation_priority',
    prompt: 'List one open TODO item and use edit_file to add a verification note to TODO_ROADMAP.md, then use read_file to verify the edit.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_todo_mutation_priority' })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'todo-edit', name: 'edit_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'todo-edit', name: 'edit_file', args: { path: 'TODO_ROADMAP.md', target: 'old TODO evidence', replacement: '- [x] Verified TODO note' } }, result: { ok: true } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'todo-readback', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'todo-readback', name: 'read_file', args: { path: 'TODO_ROADMAP.md' } }, result: { content: '- [ ] **TODO-EXAMPLE. Open item**: pending\n- [x] Verified TODO note\n' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'The TODO list was updated.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.equal(todoMutationPriorityTurn.ok, true);
  assert.match(todoMutationPriorityTurn.response, /verified file change/, 'explicit TODO edits take precedence over the TODO-list summary');
  assert.doesNotMatch(todoMutationPriorityTurn.response, /Open item/);

  const unverifiedReadTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_unverified_read',
    prompt: 'Read bin/codex.js lines 890-902 exactly with read_file. Do not call edit_file or write_file.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_unverified_read' })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'I read those lines and they say the CLI is ready.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  });
  assert.equal(unverifiedReadTurn.ok, false, 'model claims cannot replace a read_file result');
  assert.equal(unverifiedReadTurn.category, 'read_evidence_missing');
  assert.match(unverifiedReadTurn.response, /도구 결과가 없어/);

  const verifiedReadTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_verified_read',
    prompt: 'Read bin/codex.js lines 890-902 exactly with read_file.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_verified_read' })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'read-1', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'read-1', name: 'read_file' }, result: { ok: true, content: 'const verifiedSource = true;' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'The file contains invented content.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  });
  assert.equal(verifiedReadTurn.ok, true);
  assert.match(verifiedReadTurn.response, /const verifiedSource = true;/);
  assert.doesNotMatch(verifiedReadTurn.response, /invented content/);

  const sourceAnalysisOutput = [];
  const sourceAnalysisPrompt = 'Read Sources/AutoWiFi/HealthProbe.swift and Sources/AutoWiFi/NetworkQualityProbe.swift, analyze the throughput failure path.';
  const sourceAnalysisTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_source_analysis', prompt: sourceAnalysisPrompt,
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_source_analysis' })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'read-health', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'read-health', name: 'read_file', args: { path: 'Sources/AutoWiFi/HealthProbe.swift' } }, result: { ok: true, content: 'HealthProbe.swift: starts a new path monitor.' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'read-quality', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'read-quality', name: 'read_file', args: { path: 'Sources/AutoWiFi/NetworkQualityProbe.swift' } }, result: { ok: true, content: 'NetworkQualityProbe.swift: reports typed failures.' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'HealthProbe.swift says "starts a new path monitor." NetworkQualityProbe.swift says "reports typed failures."' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: text => sourceAnalysisOutput.push(text)
  });
  assert.equal(sourceAnalysisTurn.ok, true);
  assert.match(sourceAnalysisTurn.response, /HealthProbe\.swift says "starts a new path monitor/);
  assert.match(sourceAnalysisTurn.response, /NetworkQualityProbe\.swift says "reports typed failures/);
  assert.doesNotMatch(sourceAnalysisTurn.response, /RAW .* SOURCE/);

  const policySourceQuote = "return { decision: 'unknown', reasonCode: 'url_unavailable' };";
  const markdownQuotedSourceAnalysis = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_markdown_quoted_source_analysis',
    prompt: 'Analyze src/browser/FocusFencePolicy.js and explain the url_unavailable result.',
    toolProfile: 'file-read',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_markdown_quoted_source_analysis' })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'read-policy', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'read-policy', name: 'read_file', args: { path: 'src/browser/FocusFencePolicy.js', start_line: 180, end_line: 182 } }, result: { ok: true, content: policySourceQuote } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: `FocusFencePolicy.js returns “\`${policySourceQuote}\`” for a URL it cannot normalize.` })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`, 'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.equal(markdownQuotedSourceAnalysis.ok, true, 'Markdown code formatting around an exact source quote must not cause a false rejection');
  assert.match(markdownQuotedSourceAnalysis.response, /FocusFencePolicy\.js returns/);

  const codeSpanSourceQuote = 'policy.youtubeQuotaBlocked !== false';
  const codeSpanSourceAnalysis = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_code_span_source_analysis',
    prompt: 'Analyze Sources/ThreeFBrowser/YouTubeUsageReporter.swift and explain the policy fallback.',
    toolProfile: 'file-read',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_code_span_source_analysis' })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'read-reporter', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'read-reporter', name: 'read_file', args: { path: 'Sources/ThreeFBrowser/YouTubeUsageReporter.swift', start_line: 40, end_line: 44 } }, result: { ok: true, content: `const blocked = ${codeSpanSourceQuote};` } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: `YouTubeUsageReporter.swift fails closed when the field is not false: \`${codeSpanSourceQuote}\`.` })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`, 'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.equal(codeSpanSourceAnalysis.ok, true, 'an exact Markdown code-span quote must satisfy source-evidence validation');
  assert.match(codeSpanSourceAnalysis.response, /YouTubeUsageReporter\.swift fails closed/);

  const incompleteSourceAnalysis = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_incomplete_source_analysis', prompt: sourceAnalysisPrompt,
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_incomplete_source_analysis' })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'read-health', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'read-health', name: 'read_file', args: { path: 'Sources/AutoWiFi/HealthProbe.swift' } }, result: { ok: true, content: 'health source' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'read-quality', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'read-quality', name: 'read_file', args: { path: 'Sources/AutoWiFi/NetworkQualityProbe.swift' } }, result: { ok: true, content: 'network source' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'HealthProbe.swift was inspected; no other file was discussed.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  });
  assert.equal(incompleteSourceAnalysis.ok, false);
  assert.equal(incompleteSourceAnalysis.category, 'source_analysis_incomplete');
  assert.match(incompleteSourceAnalysis.response, /NetworkQualityProbe\.swift/);
  assert.match(incompleteSourceAnalysis.response, /Only Chat read_file 실제 결과:[\s\S]*health source[\s\S]*network source/);

  const exactSourceQuote = 'await window.api.updateSettings(patch);\nconst actual = await window.api.getSettings();';
  const exactSourceQuoteTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_exact_source_quote',
    prompt: 'Read renderer/dashboard/schedule.js lines 65-78 and return only the verbatim source lines that call window.api.updateSettings and window.api.getSettings. Do not explain.',
    toolProfile: 'file-read',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_exact_source_quote' })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'read-schedule', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'read-schedule', name: 'read_file', args: { path: 'renderer/dashboard/schedule.js', start_line: 65, end_line: 78 } }, result: { ok: true, content: exactSourceQuote } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'Requested source read completed.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`, 'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.equal(exactSourceQuoteTurn.ok, true, 'a negated "Do not explain" instruction is not a source-analysis request');
  assert.match(exactSourceQuoteTurn.response, /Only Chat read_file 실제 결과:[\s\S]*renderer\/dashboard\/schedule\.js/);
  assert.match(exactSourceQuoteTurn.response, /await window\.api\.updateSettings\(patch\)/);
  assert.match(exactSourceQuoteTurn.response, /await window\.api\.getSettings\(\)/);

  const longEnglishSourcePrompt = 'Analyze the Auto WiFi throughput recovery path using actual workspace files. Read and cite every exact file below: Sources/AutoWiFi/HealthProbe.swift, Sources/AutoWiFi/NetworkQualityProbe.swift, Sources/AutoWiFi/Persistence.swift, Sources/Algorithms/Hysteresis.swift, Tests/AlgorithmsRunner/Runner.swift.';
  const ungroundedEnglishSourceAnalysis = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_ungrounded_english_source_analysis', prompt: longEnglishSourcePrompt,
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_ungrounded_english_source_analysis' })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'read-health', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'read-health', name: 'read_file', args: { path: 'Sources/AutoWiFi/HealthProbe.swift' } }, result: { ok: true, content: 'actual source evidence' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'Generic state machine discussion without any requested filenames.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  });
  assert.equal(ungroundedEnglishSourceAnalysis.ok, false, 'natural English source-analysis requests must not bypass evidence coverage');
  assert.equal(ungroundedEnglishSourceAnalysis.category, 'source_analysis_incomplete');
  assert.match(ungroundedEnglishSourceAnalysis.response, /NetworkQualityProbe\.swift/);
  assert.match(ungroundedEnglishSourceAnalysis.response, /Hysteresis\.swift/);

  const codexCommandReadTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_codex_command_read',
    prompt: 'Analyze Sources/AutoWiFi/HealthProbe.swift from the workspace source.',
    workspaceContext: { workspaceRoot: '/workspace/autowifi' },
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_codex_command_read' })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'cat-health', name: 'exec_command', args: { command: '/bin/zsh -lc "cat Sources/AutoWiFi/HealthProbe.swift"' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_output', text: 'struct HealthProbe { let verified = true }' })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'cat-health', name: 'exec_command', args: { command: '/bin/zsh -lc "cat Sources/AutoWiFi/HealthProbe.swift"' } }, result: { exitCode: 0, stdout: '', stderr: '' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'HealthProbe.swift defines "struct HealthProbe { let verified = true }" as its measured throughput probe.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`, 'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  });
  assert.equal(codexCommandReadTurn.ok, true, 'a successful direct Codex cat of a requested workspace file is source evidence');
  assert.match(codexCommandReadTurn.response, /measured throughput probe/);

  const commandOutput = [];
  const commandOutputTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_command_output',
    prompt: 'Run the requested read-only test and report its exact result.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_command_output' })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'test-command', name: 'exec_command', args: { command: 'node test/example.test.js' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_output', text: 'tests 7\npass 7\naccess_token=secret-token-value' })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'test-command', name: 'exec_command' }, result: { exitCode: 0, stdout: '', stderr: '' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'The test completed.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`, 'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: text => commandOutput.push(text)
  });
  assert.equal(commandOutputTurn.ok, true);
  assert.equal(commandOutputTurn.execution.successfulMutatingTools, 1, 'shell execution remains a side-effect-capable tool');
  assert.equal(commandOutputTurn.execution.successfulFileChangeTools, 0, 'shell success alone is not proof of a file change');
  assert.match(commandOutput.join(''), /종료 코드: 0/);
  assert.match(commandOutput.join(''), /tests 7\npass 7/);
  assert.doesNotMatch(commandOutput.join(''), /secret-token-value/);

  const unsafeCodexCommandReadTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_unsafe_codex_command_read',
    prompt: 'Analyze Sources/AutoWiFi/HealthProbe.swift from the workspace source.',
    workspaceContext: { workspaceRoot: '/workspace/autowifi' },
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_unsafe_codex_command_read' })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'unsafe-cat', name: 'exec_command', args: { command: 'cat Sources/AutoWiFi/HealthProbe.swift && touch marker' } }, result: { exitCode: 0, stdout: 'struct HealthProbe {}', stderr: '' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'HealthProbe.swift defines the measured throughput probe.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`, 'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  });
  assert.equal(unsafeCodexCommandReadTurn.ok, false, 'shell commands are never accepted as read evidence');
  assert.equal(unsafeCodexCommandReadTurn.category, 'read_evidence_missing');

  const todoListOutput = [];
  const todoListTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_todo_list',
    prompt: 'TODO_ROADMAP.md에서 미완료 TODO 중 소스 작업 가능한 항목 하나를 찾아라.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_todo_list' })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'todo-list', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'todo-list', name: 'read_file' }, result: { ok: true, content: '- [ ] **TODO-REAL-01. Real source item**: verified details\n- [ ] **TODO-REAL-02. Another source item**: more details' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'TODO-FAKE-99 is the safest task.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: text => todoListOutput.push(text)
  });
  assert.equal(todoListTurn.ok, true);
  assert.match(todoListTurn.response, /TODO-REAL-01\. Real source item/);
  assert.doesNotMatch(todoListTurn.response, /TODO-FAKE-99/);
  assert.ok(todoListOutput.join('').includes('TODO-REAL-01'));

  const genericCheckboxTodoListTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_generic_checkbox_todo_list',
    prompt: 'TODO_ROADMAP.md에서 미완료 체크박스 목록을 찾아서 보고해.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_generic_checkbox_todo_list' })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'generic-checkbox-read', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'generic-checkbox-read', name: 'read_file', args: { path: 'TODO_ROADMAP.md' } }, result: '- [ ] 2026-11-05 local task without an ID prefix\\n- [ ] Another unchecked row' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: '미완료 체크박스가 없습니다.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.equal(genericCheckboxTodoListTurn.ok, true, 'a successful read returns unchecked checklist rows without TODO IDs');
  assert.match(genericCheckboxTodoListTurn.response, /- \[ \] 2026-11-05 local task without an ID prefix/);
  assert.match(genericCheckboxTodoListTurn.response, /- \[ \] Another unchecked row/);
  assert.doesNotMatch(genericCheckboxTodoListTurn.response, /체크박스를 찾지 못했습니다|체크박스가 없습니다/);

  const reasonedTodoAnswer = '추천: 3F Browser의 다음 작업은 미디어 미리보기 시간 계측 검증입니다. 근거는 현재 재생 추적과 사용량 readback이 아직 확인되지 않았기 때문입니다.';
  const reasonedTodoTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_reasoned_todo_recommendation',
    prompt: '3F Browser 미완료 TODO 항목 중 하나를 추천하고, 근거와 다음 행동을 설명해 주세요.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_reasoned_todo_recommendation' })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'reasoned-todo-read', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'reasoned-todo-read', name: 'read_file', args: { path: 'TODO.md' } }, result: '- [ ] **TODO-3FBROWSER-45. 미디어 미리보기 시간 계측**: 재생 추적 확인\\n- [ ] **TODO-3FBROWSER-47. 알림 다시 표시 기한**: 설치 런타임 확인' } } )}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: reasonedTodoAnswer })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.equal(reasonedTodoTurn.ok, true, 'a reasoned task recommendation must keep the model answer instead of extracting the first checkbox');
  assert.equal(reasonedTodoTurn.response, reasonedTodoAnswer);
  assert.doesNotMatch(reasonedTodoTurn.response, /TODO-3FBROWSER-45/);

  const todoApiCommandOutput = [];
  const todoApiCommandTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_todo_api_command',
    prompt: 'TODO-202 검색 API canary 실행. 아래의 정확한 읽기 전용 명령으로 요청하고 파일 변경은 금지한다. 집계 JSON만 반환해라. COMMAND: node -e "fetch(\'http://127.0.0.1:8899/api/sessions/search/stream\'); if(type===\'complete\'||type===\'incomplete\') console.log(type)"',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_todo_api_command' })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'todo-api-command', name: 'exec_command', args: { command: 'node search-canary.js' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'todo-api-command', name: 'exec_command' }, result: { exitCode: 0, stdout: '{"httpStatus":200,"progressEvents":3,"firstResult":true,"terminal":"cancelled-after-first-result"}', stderr: '' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'Search API returned a first result; the full scan was cancelled.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: text => todoApiCommandOutput.push(text)
  });
  assert.equal(todoApiCommandTurn.ok, true, 'a TODO API command that mentions complete/incomplete events is not a TODO status read');
  assert.match(todoApiCommandTurn.response, /first result/);
  assert.doesNotMatch(todoApiCommandTurn.response, /successful read_file result/);
  assert.ok(todoApiCommandOutput.join('').includes('exec_command'));

  const todoListWithoutReadTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_todo_list_without_read',
    prompt: 'TODO_ROADMAP.md에서 미완료 TODO 목록 하나를 찾아서 보고해.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_todo_list_without_read' })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: '미완료 TODO 체크박스가 없습니다.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.equal(todoListWithoutReadTurn.ok, false, 'a TODO list answer needs successful read_file evidence');
  assert.equal(todoListWithoutReadTurn.category, 'read_evidence_missing');
  assert.match(todoListWithoutReadTurn.response, /성공한 read_file 결과가 없어 TODO를 확인하지 못했습니다/);

  const failedTodoReadTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_todo_list_failed_read',
    prompt: 'TODO_ROADMAP.md에서 미완료 TODO 목록 하나를 찾아서 보고해.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_todo_list_failed_read' })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'todo-read-fail', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'todo-read-fail', name: 'read_file', args: { path: 'TODO_ROADMAP.md' } }, result: { error: 'File not found: wrong-path' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: '미완료 TODO 체크박스가 없습니다.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.equal(failedTodoReadTurn.ok, false, 'a failed TODO file read must not become a successful answer');
  assert.equal(failedTodoReadTurn.category, 'tool_execution_failed');
  assert.match(failedTodoReadTurn.response, /read_file: File not found: wrong-path/);
  assert.doesNotMatch(failedTodoReadTurn.response, /체크박스가 없습니다/);

  const groundedTodoOutput = [];
  const groundedTodoTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_todo_grounding',
    prompt: 'TODO-PRIO-01 완료 여부와 제목을 알려주세요.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'todo-read', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'todo-read', name: 'read_file' }, result: '- [ ] **TODO-PRIO-01. 우선순위 모델 검증**:\\n  - 상세 내용' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'TODO-PRIO-01 is complete and all model checks passed.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: '</tool_call>' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: text => groundedTodoOutput.push(text)
  });
  assert.equal(groundedTodoTurn.ok, true);
  assert.equal(groundedTodoTurn.recoveredFrom, 'invalid_provider_output');
  assert.match(groundedTodoTurn.response, /\[ \].*미완료/);
  assert.match(groundedTodoTurn.response, /TODO-PRIO-01\. 우선순위 모델 검증/);
  assert.ok(!groundedTodoOutput.join('').includes('all model checks passed'), 'unverified model claims are withheld for TODO status prompts');
  assert.match(groundedTodoOutput.join(''), /\[ \].*미완료/);

  const checkboxLineOutput = [];
  const checkboxLineTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_todo_checkbox_line',
    prompt: 'TODO-PRIO-01 체크박스 한 줄만 보여주세요.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'todo-read', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'todo-read', name: 'read_file' }, result: '- [ ] **TODO-PRIO-01. 우선순위별 실제 모델·계정·현재 선택 상태 검증**:' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'TODO-PRIO-01 is done.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: '</tool_call>' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: text => checkboxLineOutput.push(text)
  });
  assert.equal(checkboxLineTurn.ok, true, 'checkbox-line wording should recover from malformed model output using the read_file evidence');
  assert.equal(checkboxLineTurn.recoveredFrom, 'invalid_provider_output');
  assert.match(checkboxLineTurn.response, /\[ \].*미완료/);
  assert.ok(!checkboxLineOutput.join('').includes('is done'), 'unverified completion claims are withheld for checkbox-line requests');
  assert.match(checkboxLineOutput.join(''), /\[ \].*미완료/);

  const exactTodoSection = '- [ ] **TODO-3FBROWSER-01. Only Chat과 3F Browser 연결 확인**:\n  - 실제 탐색 응답 확인\n  - 페이지 읽기 결과 확인';
  const exactTodoSectionTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_todo_section_grounding',
    prompt: 'TODO-3FBROWSER-01 exact requirements and acceptance-criteria from the source.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'todo-read', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'todo-read', name: 'read_file' }, result: exactTodoSection } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'The requested TODO does not exist.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.equal(exactTodoSectionTurn.ok, true);
  assert.match(exactTodoSectionTurn.response, /TODO-3FBROWSER-01/);
  assert.match(exactTodoSectionTurn.response, /실제 탐색 응답 확인/);
  assert.doesNotMatch(exactTodoSectionTurn.response, /does not exist/);

  const exactTitleBulletsTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_todo_exact_title_bullets',
    prompt: 'Read TODO-3FBROWSER-01 and return the exact title and bullet points. Do not paraphrase.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'todo-read', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'todo-read', name: 'read_file' }, result: exactTodoSection } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'I verified that the browser TODO is fully complete.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.equal(exactTitleBulletsTurn.ok, true);
  assert.match(exactTitleBulletsTurn.response, /TODO-3FBROWSER-01\. Only Chat과 3F Browser 연결 확인/);
  assert.match(exactTitleBulletsTurn.response, /실제 탐색 응답 확인/);
  assert.doesNotMatch(exactTitleBulletsTurn.response, /fully complete/);

  const mismatchedTodoSectionTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_todo_section_mismatch',
    prompt: 'TODO-3FBROWSER-01 exact requirements and acceptance-criteria from the source.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'todo-read', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'todo-read', name: 'read_file' }, result: '- [ ] **TODO-OTHER-02. unrelated item**:\\n  - unrelated evidence' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'TODO-3FBROWSER-01 is complete.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.equal(mismatchedTodoSectionTurn.ok, true);
  assert.match(mismatchedTodoSectionTurn.response, /TODO-3FBROWSER-01 원문이 없어 요구사항을 검증하지 못했습니다/);
  assert.doesNotMatch(mismatchedTodoSectionTurn.response, /is complete/);

  const truncatedTodoSectionTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_todo_section_truncated',
    prompt: 'TODO-202 exact requirements and acceptance-criteria from the source.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'todo-read', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'todo-read', name: 'read_file' }, result: 'File head\n[Only Chat read_file bounded output: omitted 120 middle lines (6000 characters). Call read_file again with start_line and end_line for a specific section.]\nFile tail' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'TODO-202 is not in the file.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.equal(truncatedTodoSectionTurn.ok, true);
  assert.match(truncatedTodoSectionTurn.response, /중간 내용이 생략되어 TODO-202 원문을 확인하지 못했습니다/);
  assert.doesNotMatch(truncatedTodoSectionTurn.response, /TODO-202 is not in the file/);

  const embeddedStatusOutput = [];
  const embeddedStatusTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_embedded_3f_status_grounding',
    prompt: 'Use embedded_3f_status to report whether the panel is connected and a site page is open.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'threef-status', name: 'embedded_3f_status' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'threef-status', name: 'embedded_3f_status' }, result: { available: true, isOpen: true, activeUrl: 'about:blank', title: '', controlAvailable: true, statusText: '3F Browser 제어 연결됨 · 열린 페이지 없음' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: '{}' })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: '</tool_call>' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: text => embeddedStatusOutput.push(text)
  });
  assert.equal(embeddedStatusTurn.ok, true, 'a successful embedded 3F status tool result must recover a malformed model follow-up');
  assert.equal(embeddedStatusTurn.recoveredFrom, 'invalid_provider_output');
  assert.match(embeddedStatusTurn.response, /제어 연결됨/);
  assert.match(embeddedStatusTurn.response, /패널 열림/);
  assert.match(embeddedStatusTurn.response, /웹사이트 페이지 없음/);
  assert.ok(!embeddedStatusOutput.join('').includes('{}'), 'the malformed empty model response is withheld from the CLI user');

  const standaloneStatusOutput = [];
  let standaloneStatusRequest;
  const standaloneStatusTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_standalone_3f_status_grounding',
    prompt: 'Only Chat이 직접 3F Browser의 standalone browser status 도구를 호출해 현재 실행 중인 3F 브라우저 제어 서비스의 연결 여부, 활성 탭 URL/제목, 오류 상태를 확인해 주세요. embedded_3f_status는 호출하지 마세요. 아무 페이지도 열거나 바꾸지 말고, 실제 tool event 및 반환값만 근거로 보고하세요.',
    toolProfile: 'threef-browser-status',
    fetchImpl: async (_url, init) => {
      standaloneStatusRequest = JSON.parse(init.body);
      return new Response([
        `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'standalone-status', name: 'browser_status' } })}\n\n`,
        `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'standalone-status', name: 'browser_status' }, result: { enabled: true, available: true, isOpen: true, activeUrl: 'https://example.com/', title: 'Example Domain', controlAvailable: true, statusText: '3F Browser 제어 서비스 연결됨 · 페이지 열림' } } })}\n\n`,
        `data: ${JSON.stringify({ type: 'message_delta', delta: 'The embedded panel is open.' })}\n\n`,
        `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
        'data: [DONE]\n\n'
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    write: text => standaloneStatusOutput.push(text)
  });
  assert.equal(standaloneStatusRequest.toolProfile, 'threef-browser-status');
  assert.equal(standaloneStatusTurn.ok, true);
  assert.match(standaloneStatusTurn.response, /독립 브라우저 창 열림/);
  assert.match(standaloneStatusTurn.response, /페이지 https:\/\/example\.com\//);
  assert.doesNotMatch(standaloneStatusTurn.response, /패널 열림|The embedded panel/);
  assert.ok(standaloneStatusOutput.join('').includes('독립 브라우저 창 열림'));

  const negatedStandaloneNavigationTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_standalone_3f_status_no_navigation',
    prompt: 'Only Chat가 3F Browser 상태를 한 번 확인합니다. 현재 주소와 제목만 보고하세요. 탭 URL, 로그인 계정, 페이지 콘텐츠는 열람하지 말고 이동도 하지 마세요.',
    toolProfile: 'threef-browser-status',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'status-no-navigation', name: 'browser_status' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'status-no-navigation', name: 'browser_status' }, result: { enabled: true, available: true, isOpen: true, activeUrl: 'https://example.com/', title: 'Example Domain', controlAvailable: true } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`, 'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  });
  assert.equal(negatedStandaloneNavigationTurn.ok, true, 'a status request that explicitly forbids navigation must not be classified as navigation');
  assert.match(negatedStandaloneNavigationTurn.response, /독립 브라우저 창 열림/);

  const withoutNavigationStatusTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_standalone_3f_status_without_navigation',
    prompt: 'Only Chat checks the 3F Browser status after the failed new-tab request. Read current URL and title only, without navigating or opening any page.',
    toolProfile: 'threef-browser-status',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'status-without-navigation', name: 'browser_status' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'status-without-navigation', name: 'browser_status' }, result: { enabled: true, available: true, isOpen: true, activeUrl: 'https://example.com/', title: 'Example Domain', controlAvailable: true } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`, 'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  });
  assert.equal(withoutNavigationStatusTurn.ok, true, 'English without-navigating constraints must remain status-only requests');
  assert.match(withoutNavigationStatusTurn.response, /독립 브라우저 창 열림/);

  const embeddedPolicyStatusTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_embedded_policy_status_reason_code',
    prompt: 'Read embedded_3f_status and report the exact Focus Fence decision and reason code.',
    toolProfile: 'embedded-3f-status',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'policy-status', name: 'embedded_3f_status' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'policy-status', name: 'embedded_3f_status' }, result: { available: true, isOpen: true, activeUrl: 'https://example.com/', title: 'Example Domain', controlAvailable: true, policyStatus: { decision: 'allowed', reasonCode: 'rules_allow' } } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'Current URL https://example.com/; Focus Fence decision allowed, reason code rules_allow.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`, 'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.equal(embeddedPolicyStatusTurn.ok, true, 'status-only policy reason codes must not trigger a missing-read_file rejection');
  assert.match(embeddedPolicyStatusTurn.response, /allowed/);
  assert.match(embeddedPolicyStatusTurn.response, /rules_allow/);

  const fileMutationWithThreefSourceOutput = [];
  const fileMutationWithThreefSourceTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_file_mutation_threef_source',
    prompt: [
      'Use edit_file to append a TODO note to TODO_ROADMAP.md, then use read_file to verify it.',
      'The following code-fenced text is source content, not a request to operate the 3F browser:',
      '```',
      '- [ ] **TODO-3FBROWSER-01. Only Chat과 3F Browser가 실제 연결되어 탐색·페이지 읽기를 수행하는지 end-to-end 확인**',
      '- embedded_3f_status and --tool-profile embedded-3f-status; page reading remains unverified.',
      '```'
    ].join('\n'),
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_file_mutation_threef_source' })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'edit-todo', name: 'edit_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'edit-todo', name: 'edit_file', args: { path: 'TODO_ROADMAP.md' } }, result: { path: 'TODO_ROADMAP.md', modified: true } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'read-todo', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'read-todo', name: 'read_file', args: { path: 'TODO_ROADMAP.md' } }, result: '- [ ] **TODO-3FBROWSER-01. Only Chat과 3F Browser가 실제 연결되어 탐색·페이지 읽기를 수행하는지 end-to-end 확인**' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'Updated and read back.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: text => fileMutationWithThreefSourceOutput.push(text)
  });
  assert.equal(fileMutationWithThreefSourceTurn.ok, true, 'code-fenced TODO text mentioning browser read actions must not override a file mutation request');
  assert.equal(fileMutationWithThreefSourceTurn.execution.successfulFileChangeTools, 1);
  assert.match(fileMutationWithThreefSourceTurn.response, /Only Chat mutation tool success/);
  assert.doesNotMatch(fileMutationWithThreefSourceTurn.response, /embedded_3f_read/);

  const navigateOutput = [];
  const embeddedNavigateTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_embedded_3f_navigate_grounding',
    prompt: 'Call embedded_3f_navigate with https://example.com/ and report the verified address.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'threef-navigate', name: 'embedded_3f_navigate' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'threef-navigate', name: 'embedded_3f_navigate', args: { url: 'https://example.com/' } }, result: { ok: true, addressMatchesRequested: true, requestedUrl: 'https://example.com/', url: 'https://example.com/', stdout: 'verified', stderr: '' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: '{}' })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: '</tool_call>' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: text => navigateOutput.push(text)
  });
  assert.equal(embeddedNavigateTurn.ok, true, 'a matching navigation readback must recover a malformed model follow-up');
  assert.equal(embeddedNavigateTurn.recoveredFrom, 'invalid_provider_output');
  assert.match(embeddedNavigateTurn.response, /navigate 성공.*https:\/\/example\.com\//);
  assert.ok(!navigateOutput.join('').includes('{}'), 'the malformed navigation follow-up is withheld');

  const standaloneNavigateOutput = [];
  const standaloneNavigateTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_standalone_3f_navigate_read_grounding',
    prompt: 'Only Chat standalone 3F Browser에서 https://example.com/ 을 열고, 같은 턴에 browser_status로 열린 URL을 확인해.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'standalone-navigate', name: 'browser_navigate' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'standalone-navigate', name: 'browser_navigate', args: { url: 'https://example.com/' } }, result: { ok: true, url: 'https://example.com/', stdout: '3F Browser에서 페이지를 열고 확인했습니다.' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'standalone-status', name: 'browser_status' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'standalone-status', name: 'browser_status' }, result: { controlAvailable: true, isOpen: true, activeUrl: 'https://example.com/', title: 'Example Domain' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: '3F Browser 상태가 Example Domain과 https://example.com/을 확인했습니다.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: text => standaloneNavigateOutput.push(text)
  });
  assert.equal(standaloneNavigateTurn.ok, true, 'the final response is grounded in the standalone browser tools actually used');
  assert.match(standaloneNavigateTurn.response, /독립 3F Browser browser_navigate 성공/);
  assert.match(standaloneNavigateTurn.response, /실제 상태에서 열어 확인했습니다/);
  assert.doesNotMatch(standaloneNavigateTurn.response, /embedded_3f_navigate/);
  assert.doesNotMatch(standaloneNavigateOutput.join(''), /embedded_3f_navigate 결과가 없어/,
    'a contradictory model response is withheld after verified standalone navigation and reading');

  const sourceInspectionAfterNavigationFailure = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_3f_source_inspection_after_navigation_failure',
    prompt: 'The previous standalone browser_navigate to https://www.google.com/search?q=3F+Browser failed. Search only src/browser/ThreefBrowserBridge.js and explain its threef://open fallback.',
    toolProfile: 'file-search',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'search-bridge', name: 'search_files' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'search-bridge', name: 'search_files', args: { path: 'src/browser/ThreefBrowserBridge.js' } }, result: { matches: ['src/browser/ThreefBrowserBridge.js:78: openExternal(url);'] } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'read-bridge', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'read-bridge', name: 'read_file', args: { path: 'src/browser/ThreefBrowserBridge.js', start_line: 75, end_line: 80 } }, result: { ok: true, content: 'openExternal(url);' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'ThreefBrowserBridge.js falls back to `openExternal(url);` for the scheme route.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`, 'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  });
  assert.equal(sourceInspectionAfterNavigationFailure.ok, true,
    'a file-search inspection that mentions a previous browser_navigate must not be classified as a current navigation');
  assert.match(sourceInspectionAfterNavigationFailure.response, /ThreefBrowserBridge\.js falls back/);

  const routeMismatchTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_3f_explicit_route_mismatch',
    prompt: 'Only Chat 자체 브라우저 도구로 3F Browser에서 https://example.com/ 을 열어줘. browser_navigate 결과가 ok:true면 browser_read로 확인해.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'embedded-navigate', name: 'embedded_3f_navigate' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'embedded-navigate', name: 'embedded_3f_navigate', args: { url: 'https://example.com/' } }, result: { ok: true, requestedUrl: 'https://example.com/', addressMatchesRequested: true, url: 'https://example.com/' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'embedded-read', name: 'embedded_3f_read' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'embedded-read', name: 'embedded_3f_read' }, result: { ok: true, stdout: 'Example Domain' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'The standalone browser was used successfully.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  });
  assert.equal(routeMismatchTurn.ok, false);
  assert.equal(routeMismatchTurn.category, 'tool_route_mismatch');
  assert.match(routeMismatchTurn.response, /경로 불일치/);
  assert.match(routeMismatchTurn.response, /내장 패널 도구가 실행됐습니다/);
  assert.match(routeMismatchTurn.response, /embedded_3f_navigate 성공/);
  assert.doesNotMatch(routeMismatchTurn.response, /결과가 없어/,
    'an alternate route result is reported as a mismatch with its evidence, not as a missing result');

  const genericThreefTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_3f_generic_route_grounding',
    prompt: '3F Browser에서 https://example.com/ 을 열고 페이지가 열린 것을 확인해.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'generic-embedded-navigate', name: 'embedded_3f_navigate' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'generic-embedded-navigate', name: 'embedded_3f_navigate', args: { url: 'https://example.com/' } }, result: { ok: true, requestedUrl: 'https://example.com/', addressMatchesRequested: true, url: 'https://example.com/' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'Only Chat browser_navigate 결과가 없어 이동을 검증하지 못했습니다.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  });
  assert.equal(genericThreefTurn.ok, true);
  assert.match(genericThreefTurn.response, /embedded_3f_navigate 성공/);
  assert.doesNotMatch(genericThreefTurn.response, /browser_navigate 결과가 없어/,
    'generic 3F requests are grounded against the actual route selected by Only Chat');

  const historyOutput = [];
  const embeddedHistoryTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_embedded_3f_history_grounding',
    prompt: 'Call embedded_3f_history with action back and report the result.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'threef-history', name: 'embedded_3f_history' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'threef-history', name: 'embedded_3f_history', args: { action: 'back' } }, result: { ok: true, stdout: '3F Browser back 완료', stderr: '', url: 'https://www.youtube.com/' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: '{}' })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: '</tool_call>' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: text => historyOutput.push(text)
  });
  assert.equal(embeddedHistoryTurn.ok, true, 'a verified browser history result must recover a malformed model follow-up');
  assert.equal(embeddedHistoryTurn.recoveredFrom, 'invalid_provider_output');
  assert.match(embeddedHistoryTurn.response, /back 완료, 현재 주소 https:\/\/www\.youtube\.com\//);
  assert.ok(!historyOutput.join('').includes('{}'), 'the malformed empty history follow-up is withheld');

  const failedEmbeddedHistoryTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_embedded_3f_history_failed',
    prompt: 'Call embedded_3f_history with action forward and report the result.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'threef-history-fail', name: 'embedded_3f_history' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'threef-history-fail', name: 'embedded_3f_history', args: { action: 'forward' } }, result: { ok: false, stderr: 'No safe forward page is available.', url: 'https://www.youtube.com/' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: '{}' })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: '</tool_call>' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.equal(failedEmbeddedHistoryTurn.ok, true, 'the CLI can report a grounded tool failure as a completed response');
  assert.match(failedEmbeddedHistoryTurn.response, /embedded_3f_history 실패 또는 미검증: No safe forward page is available/);

  const fencedStatusTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_embedded_3f_fence_status',
    prompt: 'Use embedded_3f_status and report the exact status.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'threef-status', name: 'embedded_3f_status' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'threef-status', name: 'embedded_3f_status' }, result: { available: true, isOpen: true, activeUrl: 'about:blank', controlAvailable: true, statusText: 'Focus Fence 정책을 확인할 수 없어 브라우저 접근을 중단했습니다.' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: '{}' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.match(fencedStatusTurn.response, /Focus Fence 정책을 확인할 수 없어 브라우저 접근을 중단했습니다/);

  const emptyEmbeddedReadTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_embedded_3f_empty_read',
    prompt: 'Call embedded_3f_read and report whether page text was returned.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'threef-read', name: 'embedded_3f_read' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'threef-read', name: 'embedded_3f_read' }, result: { ok: true, stdout: '', stderr: '' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'The page was read successfully.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.match(emptyEmbeddedReadTurn.response, /페이지 텍스트와 오류가 모두 비어 있어 읽기 성공을 검증하지 못했습니다/);
  assert.doesNotMatch(emptyEmbeddedReadTurn.response, /read successfully/);

  const failedEmbeddedReadTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_embedded_3f_failed_read',
    prompt: 'Call embedded_3f_read and report the error.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'threef-read', name: 'embedded_3f_read' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'threef-read', name: 'embedded_3f_read' }, result: { ok: false, stdout: '', stderr: 'Focus Fence policy is unavailable.' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'The read worked.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.match(failedEmbeddedReadTurn.response, /embedded_3f_read 실패: Focus Fence policy is unavailable/);
  assert.doesNotMatch(failedEmbeddedReadTurn.response, /read worked/);

  const failedReadOutput = [];
  const failedReadTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_read_failure_grounding',
    prompt: 'Call read_file for TODO_ROADMAP.md and return the exact TODO-202 acceptance criteria.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'roadmap-read', name: 'read_file' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'roadmap-read', name: 'read_file' }, result: { error: 'The path argument must be a string. access_token=hidden' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: '{}' })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: '</tool_call>' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: text => failedReadOutput.push(text)
  });
  assert.equal(failedReadTurn.ok, false, 'a failed TODO read cannot be reported as a completed evidence request');
  assert.equal(failedReadTurn.category, 'tool_execution_failed');
  assert.match(failedReadTurn.response, /Only Chat 도구 실행 실패 \(1건\):\nread_file: The path argument must be a string/);
  assert.doesNotMatch(failedReadTurn.response, /TODO-202 .*완료|access_token=hidden/);
  assert.ok(!failedReadOutput.join('').includes('{}'), 'malformed output is suppressed while the tool failure is recovered');

  const registryListOutput = [];
  const registryListTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_task_registry_list_grounding',
    prompt: 'Call task_registry_list and task_registry_read three times; summarize results. Do not modify files.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'registry-list', name: 'task_registry_list' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'registry-list', name: 'task_registry_list' }, result: [1, 2, 3].map(index => ({ taskKey: `goal-${index}`, title: `Goal ${index}`, status: 'blocked', ownerChatId: null, blocker: `private blocker ${index}`, repositoryPath: '/private/path' })) } })}\n\n`,
      ...[1, 2, 3].flatMap(index => [
        `data: ${JSON.stringify({ type: 'tool_start', call: { id: `registry-read-${index}`, name: 'task_registry_read' } })}\n\n`,
        `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: `registry-read-${index}`, name: 'task_registry_read' }, result: { taskKey: `goal-${index}`, title: `Goal ${index}`, status: 'blocked', checkpoint: { nextAction: `Action ${index}`, blocker: `Blocker ${index}` }, executionProgress: [{ executionEvidence: { provider: 'provider-private-token', model: 'model-private-token', toolNames: ['read_file', 'exec_command', 'read_file'] } }], repositoryPath: '/private/read-path', accessToken: 'secret-token' } } })}\n\n`
      ]),
      `data: ${JSON.stringify({ type: 'message_delta', delta: '{"name":"task_registry_list","arguments":{"limit":10}}' })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: '</tool_call>' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: text => registryListOutput.push(text)
  });
  assert.equal(registryListTurn.ok, true);
  assert.equal(registryListTurn.recoveredFrom, 'invalid_provider_output');
  assert.match(registryListTurn.response, /goal-1 \| Goal 1 \| blocked \| 담당자: 미할당/);
  assert.match(registryListTurn.response, /goal-2 \| Goal 2 \| blocked \| 담당자: 미할당/);
  assert.match(registryListTurn.response, /goal-3 \| Goal 3 \| blocked \| 담당자: 미할당/);
  assert.match(registryListTurn.response, /Blocker 1/);
  assert.match(registryListTurn.response, /Blocker 2/);
  assert.match(registryListTurn.response, /Blocker 3/);
  assert.match(registryListTurn.response, /provider 1, model 1, tool 2/);
  assert.doesNotMatch(registryListTurn.response, /private blocker|\/private\/path|provider-private-token|model-private-token|secret-token|private\/read-path/);
  assert.doesNotMatch(registryListOutput.join(''), /private blocker|\/private\/path/);
  assert.match(registryListTurn.response, /Only Chat task_registry_list 실제 결과/);
  assert.doesNotMatch(registryListTurn.response, /read_file 도구 결과가 없어/);
  assert.match(registryListOutput.join(''), /task_registry_list 실제 결과/);

  const registryReadTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_task_registry_read_grounding',
    prompt: 'Call task_registry_read with taskKey exactly onlychat-evolution-loop-20261103 and report nextAction/blocker.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'registry-read', name: 'task_registry_read' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'registry-read', name: 'task_registry_read' }, result: { taskKey: 'onlychat-evolution-loop-20261103', title: 'Goal loop', status: 'blocked', ownerChatId: null, checkpoint: { nextAction: 'Use a verified free dispatcher provider.', blocker: 'dispatcher.ready=false, no_verified_free_provider' }, privateMessages: ['do not expose'] } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: '{}' })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: '</tool_call>' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.equal(registryReadTurn.ok, true);
  assert.equal(registryReadTurn.recoveredFrom, 'invalid_provider_output');
  assert.match(registryReadTurn.response, /onlychat-evolution-loop-20261103 .* blocked .* 담당자: 미할당/);
  assert.match(registryReadTurn.response, /다음 조치: Use a verified free dispatcher provider/);
  assert.match(registryReadTurn.response, /차단 사유: dispatcher\.ready=false, no_verified_free_provider/);
  assert.doesNotMatch(registryReadTurn.response, /do not expose/);

  const mismatchedRegistryReadTurn = await streamOnlyChatTurn({
    baseUrl: 'http://127.0.0.1:8899', sessionId: 'session_task_registry_read_mismatch',
    prompt: 'Call task_registry_read with taskKey exactly onlychat-evolution-loop-20261103.',
    fetchImpl: async () => new Response([
      `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'registry-read', name: 'task_registry_read' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'registry-read', name: 'task_registry_read' }, result: { taskKey: 'other-task', title: 'Wrong task', status: 'complete' } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: 'The requested task is complete.' })}\n\n`,
      `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
      'data: [DONE]\n\n'
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: () => {}
  });
  assert.match(mismatchedRegistryReadTurn.response, /작업 ID가 요청한 onlychat-evolution-loop-20261103와 일치하지 않아 세부 상태를 검증하지 못했습니다/);
  assert.doesNotMatch(mismatchedRegistryReadTurn.response, /Wrong task|complete/);

  now = 1_000;
  const interruptedGoalRequests = [];
  const interruptedGoal = await runOnlyChatGoal({
    baseUrl: 'http://127.0.0.1:8899', prompt: 'continue after a bounded turn', durationMs: 1_000, fixedDuration: true,
    fetchImpl: async (url, options) => {
      if (url.endsWith('/api/tool-approval')) return new Response('{"ok":true}', { status: 200 });
      const body = JSON.parse(options.body);
      interruptedGoalRequests.push(body);
      now += interruptedGoalRequests.length === 1 ? 400 : 700;
      if (interruptedGoalRequests.length === 1) {
        const limitEvents = [
          { type: 'session_started', sessionId: 'ses_0123456789abcdef' },
        ...Array.from({ length: 25 }, (_, index) => ({ type: 'tool_start', call: { id: `bounded-${index}`, name: 'call_mcp_tool' } }))
        ];
        return new Response(limitEvents.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response([
        `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_0123456789abcdef' })}\n\n`,
        `data: ${JSON.stringify({ type: 'message_delta', delta: 'next safe step' })}\n\n`,
        `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
        'data: [DONE]\n\n'
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    now: () => now, write: () => {}
  });
  assert.equal(interruptedGoal.ok, false, 'time expiry after a bounded turn remains incomplete');
  assert.equal(interruptedGoal.category, 'goal_time_limit');
  assert.equal(interruptedGoal.iteration, 2, 'fixed-duration continues after one bounded tool-call turn');
  assert.equal(interruptedGoalRequests[1].sessionId, 'ses_0123456789abcdef', 'continuation uses the same Only Chat session');
  assert.match(interruptedGoalRequests[1].prompt, /tool_call_limit/, 'the next turn receives the prior bound as a no-repeat clue');

  now = 1_000;
  const stepBlockedRequests = [];
  const stepBlockedGoal = await runOnlyChatGoal({
    baseUrl: 'http://127.0.0.1:8899', prompt: 'multi-task goal', durationMs: 1_000, fixedDuration: true,
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      stepBlockedRequests.push(body);
      now += stepBlockedRequests.length === 1 ? 400 : 700;
      const responseText = stepBlockedRequests.length === 1
        ? 'GOAL_STEP_BLOCKED: one candidate overlaps an active lease.'
        : 'second task advanced';
      return new Response([
        `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_0123456789abcdef' })}\n\n`,
        `data: ${JSON.stringify({ type: 'message_delta', delta: responseText })}\n\n`,
        `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
        'data: [DONE]\n\n'
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    now: () => now, write: () => {}
  });
  assert.equal(stepBlockedGoal.ok, false, 'time expiry after a blocked subtask remains incomplete');
  assert.equal(stepBlockedGoal.category, 'goal_time_limit');
  assert.equal(stepBlockedGoal.iteration, 2, 'a blocked subtask advances to a distinct next task in fixed-duration mode');
  assert.match(stepBlockedRequests[1].prompt, /one candidate overlaps an active lease/);

  now = 1_000;
  const readEvidenceMissingRequests = [];
  const readEvidenceMissingOutput = [];
  const readEvidenceMissingGoal = await runOnlyChatGoal({
    baseUrl: 'http://127.0.0.1:8899', prompt: 'read_file Sources/App.swift and check lines', durationMs: 1_000, fixedDuration: true,
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      readEvidenceMissingRequests.push(body);
      now += readEvidenceMissingRequests.length === 1 ? 400 : 700;
      if (readEvidenceMissingRequests.length === 1) {
        return new Response([
          `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_0123456789abcdef' })}\n\n`,
          `data: ${JSON.stringify({ type: 'message_delta', delta: 'Sources/App.swift is clean' })}\n\n`,
          `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
          'data: [DONE]\n\n'
        ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response([
        `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_0123456789abcdef' })}\n\n`,
        `data: ${JSON.stringify({ type: 'tool_start', call: { id: 'read-evidence-retry', name: 'read_file' } })}\n\n`,
        `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: 'read-evidence-retry', name: 'read_file', args: { path: 'Sources/App.swift' } }, result: { ok: true, content: 'verified next-step evidence' } } })}\n\n`,
        `data: ${JSON.stringify({ type: 'message_delta', delta: 'next task advanced after missing read evidence' })}\n\n`,
        `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
        'data: [DONE]\n\n'
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    now: () => now, write: text => readEvidenceMissingOutput.push(text)
  });
  assert.equal(readEvidenceMissingGoal.ok, false, 'time expiry after missing read evidence subtask remains incomplete');
  assert.equal(readEvidenceMissingGoal.category, 'goal_time_limit');
  assert.equal(readEvidenceMissingGoal.iteration, 2, 'fixed-duration continues after read_evidence_missing error');
  assert.equal(readEvidenceMissingRequests[1].sessionId, 'ses_0123456789abcdef');
  assert.match(readEvidenceMissingRequests[1].prompt, /Only Chat 읽기 근거 부재/);
  assert.match(readEvidenceMissingOutput.join(''), /하위 회차 도구 오류 기록/);

  now = 1_000;
  const repeatedMissingOutput = [];
  const repeatedMissingGoal = await runOnlyChatGoal({
    baseUrl: 'http://127.0.0.1:8899', prompt: 'read_file Sources/App.swift and check lines', durationMs: 10_000, fixedDuration: true,
    fetchImpl: async () => {
      now += 100;
      return new Response([
        `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_0123456789abcdef' })}\n\n`,
        `data: ${JSON.stringify({ type: 'message_delta', delta: 'Sources/App.swift is clean' })}\n\n`,
        `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
        'data: [DONE]\n\n'
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    now: () => now, write: text => repeatedMissingOutput.push(text)
  });
  assert.equal(repeatedMissingGoal.ok, false);
  assert.equal(repeatedMissingGoal.category, 'goal_no_progress', 'repeated read_evidence_missing triggers circuit breaker');
  assert.match(repeatedMissingGoal.reason, /한 번의 변경된 재시도 뒤 같은 도구 실패가 반복되었습니다/);

  now = 1_000;
  let nonFixedReadMissingTurns = 0;
  const nonFixedReadMissingGoal = await runOnlyChatGoal({
    baseUrl: 'http://127.0.0.1:8899', prompt: 'read_file Sources/App.swift and check lines', durationMs: 10_000,
    fetchImpl: async () => {
      nonFixedReadMissingTurns++;
      return new Response([
        `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_0123456789abcdef' })}\n\n`,
        `data: ${JSON.stringify({ type: 'message_delta', delta: 'Sources/App.swift is clean' })}\n\n`,
        `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
        'data: [DONE]\n\n'
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    now: () => now, write: () => {}
  });
  assert.equal(nonFixedReadMissingGoal.ok, false);
  assert.equal(nonFixedReadMissingGoal.category, 'read_evidence_missing', 'non-fixed Goal keeps its fail-closed behavior');
  assert.equal(nonFixedReadMissingTurns, 1, 'non-fixed Goal does not retry a missing read');

  let repeatedLimitNow = 1_000;
  let repeatedLimitTurn = 0;
  const repeatedLimitRequests = [];
  const repeatedLimitOutput = [];
  const repeatedLimitStream = Array.from({ length: 25 }, (_, index) =>
    `data: ${JSON.stringify({ type: 'tool_start', call: { id: `repeat-${index}`, name: 'call_mcp_tool' } })}\n\n`
  ).join('');
  const repeatedLimitGoal = await runOnlyChatGoal({
    baseUrl: 'http://127.0.0.1:8899', prompt: 'continue after tool limits and one blocked task', durationMs: 10_000, fixedDuration: true,
    fetchImpl: async (_url, options) => {
      repeatedLimitNow += repeatedLimitTurn === 6 ? 20_000 : 100;
      const body = JSON.parse(options.body);
      repeatedLimitRequests.push(body);
      repeatedLimitTurn++;
      const response = repeatedLimitTurn <= 5
        ? repeatedLimitStream
        : [
          `data: ${JSON.stringify({ type: 'message_delta', delta: repeatedLimitTurn === 6 ? 'GOAL_STEP_BLOCKED: YouTube quota gate.' : 'next unrelated Only Chat task advanced' })}\n\n`,
          `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
          'data: [DONE]\n\n'
        ].join('');
      return new Response(response, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    now: () => repeatedLimitNow, write: text => repeatedLimitOutput.push(text)
  });
  assert.equal(repeatedLimitGoal.iteration, 7, 'five limited turns block only the current subtask and the fixed Goal continues');
  assert.equal(repeatedLimitTurn, 7, 'after one budget-blocked task and one policy-blocked task, another task starts');
  assert.match(repeatedLimitRequests[4].prompt, /tool_call_limit/);
  assert.match(repeatedLimitRequests[5].prompt, /도구\/시간 제한 5회 연속/);
  assert.match(repeatedLimitRequests[6].prompt, /YouTube quota gate/);
  assert.doesNotMatch(repeatedLimitOutput.join(''), /서로 다른 하위 작업 5개가 연속으로 막혀/);

  now = 1_000;
  const blockedGoal = await runOnlyChatGoal({
    baseUrl: 'http://127.0.0.1:8899', prompt: 'blocked goal', durationMs: 1_000, fixedDuration: true,
    fetchImpl: async () => {
      now += 100;
      return new Response([
        `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_0123456789abcdef' })}\n\n`,
        `data: ${JSON.stringify({ type: 'message_delta', delta: 'GOAL_BLOCKED: MCP workspace read returned an error; verify canonical root access.' })}\n\n`,
        `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
        'data: [DONE]\n\n'
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    now: () => now, write: () => {}
  });
  assert.equal(blockedGoal.ok, false);
  assert.equal(blockedGoal.category, 'goal_no_progress', 'a blocked Goal is reported as incomplete with a circuit-breaker checkpoint');
  assert.match(blockedGoal.reason, /MCP workspace read returned an error; verify canonical root access/);
  assert.match(blockedGoal.checkpoint.nextAction, /근거 있는 경로/);

  now = 1_000;
  const goalWorkspaceRequests = [];
  const mockGoalContext = {
    workspaceRoot: '/workspace/only-chat',
    integrationBranch: 'main',
    gitHead: 'abcdef1',
    activeBacklog: [],
    lockEvidence: { repositoryLeaseInventory: { available: true, records: [] } },
    integrationGuard: { leasesClear: true }
  };
  const multiTurnGoal = await runOnlyChatGoal({
    baseUrl: 'http://127.0.0.1:8899',
    prompt: 'multi turn goal with workspace approval',
    durationMs: 10_000,
    fixedDuration: false,
    approveWorkspaceWrite: '/workspace/only-chat',
    managerMode: true,
    workspaceContextLoader: async () => mockGoalContext,
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      goalWorkspaceRequests.push(body);
      now += 1_000;
      const turnResponse = goalWorkspaceRequests.length === 1
        ? 'first turn done with mutation'
        : 'GOAL_COMPLETE';
      return new Response([
        `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_first_turn_resolved' })}\n\n`,
        `data: ${JSON.stringify({ type: 'tool_start', call: { id: `call-${goalWorkspaceRequests.length}`, name: 'edit_file', args: { path: 'file.js' } } })}\n\n`,
        `data: ${JSON.stringify({ type: 'tool_end', result: { call: { id: `call-${goalWorkspaceRequests.length}`, name: 'edit_file' }, ok: true } } )}\n\n`,
        `data: ${JSON.stringify({ type: 'message_delta', delta: turnResponse })}\n\n`,
        `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
        'data: [DONE]\n\n'
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    now: () => now,
    write: () => {}
  });
  assert.equal(multiTurnGoal.ok, true, 'goal completes after multiple turns');
  assert.equal(goalWorkspaceRequests.length, 2, 'two turns were executed');
  assert.equal(goalWorkspaceRequests[0].workspaceDir, '/workspace/only-chat', 'turn 1 includes workspaceDir');
  assert.equal(goalWorkspaceRequests[0].workspaceWriteApproval, true, 'turn 1 includes workspaceWriteApproval');
  assert.equal(goalWorkspaceRequests[0].managerMode, true, 'turn 1 preserves managerMode');
  assert.equal(goalWorkspaceRequests[1].sessionId, 'ses_first_turn_resolved', 'turn 2 uses the resolved sessionId');
  assert.equal(goalWorkspaceRequests[1].workspaceDir, undefined, 'turn 2 omits workspaceDir on subsequent turn');
  assert.equal(goalWorkspaceRequests[1].workspaceWriteApproval, undefined, 'turn 2 does not redeclare workspaceWriteApproval');
  assert.equal(goalWorkspaceRequests[1].workspaceReadApproval, undefined, 'turn 2 does not redeclare workspaceReadApproval');
  assert.equal(goalWorkspaceRequests[1].managerMode, true, 'turn 2 preserves managerMode');

  now = 20_000;
  const managerRequests = [];
  const registryReads = [];
  const managerTaskKey = `manager-${'a'.repeat(48)}`;
  const managerGoal = await runOnlyChatGoal({
    baseUrl: 'http://127.0.0.1:8899',
    prompt: 'manager goal waits for its BBS task',
    durationMs: 30_000,
    fixedDuration: false,
    managerMode: true,
    workspaceContextLoader: async () => mockGoalContext,
    fetchImpl: async (url, options) => {
      if (options.method === 'GET') {
        registryReads.push(url);
        assert.equal(managerRequests.length, 1, 'no second manager plan is sent while the first BBS task is active');
        const status = registryReads.length === 1 ? 'executing' : 'completed';
        return new Response(JSON.stringify({ task: { taskKey: managerTaskKey, status } }), {
          status: 200, headers: { 'content-type': 'application/json' }
        });
      }
      managerRequests.push(JSON.parse(options.body));
      now += managerRequests.length === 1 ? 100 : 5_000;
      const turnText = managerRequests.length === 1
        ? `실행 계획 ${managerTaskKey}를 저장하고 실행자 1개 작업을 큐에 접수했습니다.`
        : 'GOAL_COMPLETE';
      return new Response([
        `data: ${JSON.stringify({ type: 'session_started', sessionId: 'ses_manager_plan' })}\n\n`,
        `data: ${JSON.stringify({ type: 'message_delta', delta: turnText })}\n\n`,
        `data: ${JSON.stringify({ type: 'turn_complete' })}\n\n`,
        'data: [DONE]\n\n'
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    now: () => now,
    write: () => {}
  });
  assert.equal(managerGoal.ok, true, 'manager Goal resumes after the accepted BBS task reaches a terminal success');
  assert.equal(managerRequests.length, 2, 'manager Goal continues after settlement without duplicate plan submissions');
  assert.equal(registryReads.length, 2, 'manager Goal reads Task Registry until the BBS task settles');
  assert.ok(managerRequests[1].sessionId === 'ses_manager_plan', 'follow-up turn resumes the existing Goal session');

  console.log('Only Chat CLI duration, scoped approval, and SSE response checks passed');
}

const testWatchdog = setTimeout(() => {
  console.error('Only Chat CLI test timed out before completing.');
  process.exitCode = 1;
}, 30_000);
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => clearTimeout(testWatchdog));
