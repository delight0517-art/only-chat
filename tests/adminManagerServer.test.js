'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { execFileSync } = require('node:child_process');
const { DesktopServer, managerReviewEvidence, managerReviewSourceReadEvidence, managerMissingQuoteCorrection } = require('../src/ui/desktop/server.js');

function testManagerMissingQuoteCorrectionTargetsOnlyUnverifiedInScopeLines() {
  const task = {
    execution: { tasks: [{ files: ['src/core/example.js'] }] },
    executionProgress: [{ id: 'executor-1', attempt: 1,
      result: 'Claim one src/core/example.js:1 and claim two src/core/example.js:2; verified src/core/example.js:3; outside docs/other.js:4' }]
  };
  const evidence = [{ executorId: 'executor-1', attempt: 1, tool: 'read_file', path: 'src/core/example.js', inScope: true,
    verifiedQuotes: [{ citationLine: 3, citationEndLine: 3 }] }];
  assert.deepEqual(managerMissingQuoteCorrection(task, evidence), ['src/core/example.js:1', 'src/core/example.js:2']);
  assert.deepEqual(managerMissingQuoteCorrection(task, [...evidence,
    { ...evidence[0], verifiedQuotes: [{ citationLine: 1, citationEndLine: 1 }] }]), ['src/core/example.js:2'],
  'already verified citations are excluded');
}

function testManagerReviewEvidenceForCheckOnlyPlans() {
  const base = { execution: { tasks: [{ allowedTools: ['read_file', 'exec_command'] }] },
    executionProgress: [{ id: 'executor-check', attempt: 1 }] };
  assert.ok(managerReviewEvidence(base, 1).includes('check:read-only-scope-unchanged'),
    'bounded check tools retain the unchanged-scope proof');
  const editPlan = structuredClone(base);
  editPlan.execution.tasks[0].allowedTools.push('edit_file');
  assert.ok(!managerReviewEvidence(editPlan, 1).includes('check:read-only-scope-unchanged'),
    'edit-capable plans do not receive read-only scope proof');
}

function testManagerReviewSourceReadEvidence() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-bbs-source-evidence-'));
  try {
    const source = 'const verified = true;\nreturn verified;';
    const quote = 'const verified = true;';
    const quoteTwo = 'return verified;';
    const sessionId = 'ses_0123456789abcdef';
    const records = [
      { type: 'session_init', workspaceDir: root },
      { type: 'assistant_tool_calls', toolCalls: [{ id: 'read-1', name: 'read_file', arguments: { path: 'src/core/example.js' } }] },
      { type: 'tool_result', tool_call_id: 'read-1', tool: 'read_file', result: source }
    ];
    const task = {
      repositoryPath: fs.realpathSync(root),
      execution: { tasks: [{ files: ['src/core/example.js'] }] },
      executionProgress: [{ id: 'executor-1', attempt: 1, sessionId,
        result: `정확한 인용 — \`src/core/example.js:1\`\n“${quote}”\n정확한 인용 — \`src/core/example.js:2\`\n“${quoteTwo}”` }]
    };
    const readEvidence = managerReviewSourceReadEvidence(task, { readSession: id => id === sessionId ? records : null });
    assert.equal(readEvidence.length, 1);
    assert.equal(readEvidence[0].path, 'src/core/example.js');
    assert.equal(readEvidence[0].resultSha256, crypto.createHash('sha256').update(source).digest('hex'));
    const expectedQuotes = [quote, quoteTwo].map((text, index) => ({
      sha256: crypto.createHash('sha256').update(text).digest('hex'),
      quote: text,
      characterCount: text.length,
      citationLine: index + 1, citationEndLine: index + 1,
      sourceLine: index + 1, sourceEndLine: index + 1
    }));
    assert.deepEqual(readEvidence[0].verifiedQuote, expectedQuotes[0]);
    assert.deepEqual(readEvidence[0].verifiedQuotes, expectedQuotes, 'every citation from one read result is verified independently');
    assert.equal(JSON.stringify(readEvidence).includes(source), false, 'source text is not copied into review metadata');

    const inlineCitation = structuredClone(task);
    inlineCitation.executionProgress[0].result = `**원문 인용** — \`src/core/example.js:1\`: “\`${quote}\`”`;
    const inlineEvidence = managerReviewSourceReadEvidence(inlineCitation, { readSession: () => records });
    assert.deepEqual(inlineEvidence[0].verifiedQuote, {
      sha256: crypto.createHash('sha256').update(quote).digest('hex'), quote, characterCount: quote.length,
      citationLine: 1, citationEndLine: 1, sourceLine: 1, sourceEndLine: 1
    }, 'same-line citations with inline code delimiters are verified');
    assert.equal(inlineEvidence[0].verifiedQuotes.length, 1);

    const basenameAlias = structuredClone(task);
    basenameAlias.executionProgress[0].result = `정확한 인용 — example.js:1\\n“${quote}”`;
    const basenameEvidence = managerReviewSourceReadEvidence(basenameAlias, { readSession: () => records });
    assert.equal(basenameEvidence[0].verifiedQuote?.citationLine, 1, 'a unique basename alias resolves within allowed paths');

    const ambiguousAlias = structuredClone(task);
    ambiguousAlias.execution.tasks[0].files.push('other/example.js');
    ambiguousAlias.executionProgress[0].result = `정확한 인용 — example.js:1\\n“${quote}”`;
    const ambiguousEvidence = managerReviewSourceReadEvidence(ambiguousAlias, { readSession: () => records });
    assert.equal(ambiguousEvidence[0].verifiedQuote, undefined, 'same-basename paths make a shortened alias ambiguous');

    const wrongScope = structuredClone(task);
    wrongScope.execution.tasks[0].files = ['README.md'];
    const wrongScopeEvidence = managerReviewSourceReadEvidence(wrongScope, { readSession: () => records });
    assert.equal(wrongScopeEvidence.length, 1, 'out-of-scope read attempts remain visible to the reviewer');
    assert.equal(wrongScopeEvidence[0].inScope, false);
    assert.equal(wrongScopeEvidence[0].pathClass, 'repository_outside_task_scope');
    assert.equal(wrongScopeEvidence[0].verifiedQuote, undefined);
    const wrongWorkspace = structuredClone(task);
    assert.deepEqual(managerReviewSourceReadEvidence(wrongWorkspace, { readSession: () => [
      { type: 'session_init', workspaceDir: path.dirname(root) }, ...records.slice(1)
    ] }), [], 'sessions from another workspace are omitted');
    const mismatch = structuredClone(task);
    mismatch.executionProgress[0].result = `**정확한 인용 — \`src/core/example.js\`:**\n> “This text did not come from that source.”`;
    const mismatchEvidence = managerReviewSourceReadEvidence(mismatch, { readSession: () => records });
    assert.equal(mismatchEvidence.length, 1);
    assert.equal(mismatchEvidence[0].verifiedQuote, undefined, 'unmatched worker quotes are not marked verified');

    const multiLineMatch = structuredClone(task);
    const multiLineQuote = `${quote}\n${quoteTwo}`;
    multiLineMatch.executionProgress[0].result = `정확한 인용 — \`src/core/example.js:1-2\`\n“${multiLineQuote}”`;
    const multiLineEvidence = managerReviewSourceReadEvidence(multiLineMatch, { readSession: () => records });
    assert.equal(multiLineEvidence[0].verifiedQuote?.sha256,
      crypto.createHash('sha256').update(multiLineQuote).digest('hex'), 'inclusive multi-line citations verify joined source lines');
    assert.deepEqual({ citationLine: multiLineEvidence[0].verifiedQuote?.citationLine,
      citationEndLine: multiLineEvidence[0].verifiedQuote?.citationEndLine,
      sourceLine: multiLineEvidence[0].verifiedQuote?.sourceLine,
      sourceEndLine: multiLineEvidence[0].verifiedQuote?.sourceEndLine },
    { citationLine: 1, citationEndLine: 2, sourceLine: 1, sourceEndLine: 2 }, 'review receipts preserve the full inclusive cited/source interval');

    const indentedRecords = structuredClone(records);
    const indentedSource = '  "name": "only-chat",\n  "version": "1.0.1",';
    indentedRecords[2].result = indentedSource;
    const indentedMultiLine = structuredClone(task);
    indentedMultiLine.executionProgress[0].result = `정확한 인용 — \`src/core/example.js:1-2\`\n> “  "name": "only-chat",\n>   "version": "1.0.1",”`;
    const indentedEvidence = managerReviewSourceReadEvidence(indentedMultiLine, { readSession: () => indentedRecords });
    const normalizedIndentedQuote = '"name": "only-chat",\n  "version": "1.0.1",';
    assert.equal(indentedEvidence[0].verifiedQuote?.sha256,
      crypto.createHash('sha256').update(normalizedIndentedQuote).digest('hex'), 'blockquoted multi-line citations preserve continuation indentation');

    const mismatchedMultiLine = structuredClone(task);
    mismatchedMultiLine.executionProgress[0].result = `정확한 인용 — \`src/core/example.js:1-2\`\n“${quote}\nThis line is not in the source.”`;
    const mismatchedMultiLineEvidence = managerReviewSourceReadEvidence(mismatchedMultiLine, { readSession: () => records });
    assert.equal(mismatchedMultiLineEvidence[0].verifiedQuote, undefined, 'multi-line citations reject text outside the cited range');

    const wrongLine = structuredClone(task);
    wrongLine.executionProgress[0].result = `**정확한 인용 — \`src/core/example.js:2\`:**\n> “${quote}”`;
    const wrongLineEvidence = managerReviewSourceReadEvidence(wrongLine, { readSession: () => records });
    assert.equal(wrongLineEvidence[0].verifiedQuote, undefined, 'quotes must match the cited source line');

    const searchRecords = [
      { type: 'session_init', workspaceDir: root },
      { type: 'assistant_tool_calls', toolCalls: [{ id: 'search-1', name: 'search_files',
        arguments: { path: 'src/core/example.js', query: 'verified' } }] },
      { type: 'tool_result', tool_call_id: 'search-1', tool: 'search_files', result: {
        path: 'src/core/example.js', query: 'verified', matches: [
          '42:const verified = true;', 'src/core/example.js:51:return verified;'
        ]
      } }
    ];
    const searchTask = { repositoryPath: fs.realpathSync(root), execution: { tasks: [{ files: ['src/core/example.js'] }] },
      executionProgress: [{ id: 'executor-search', attempt: 1, sessionId, result: '' }] };
    const searchEvidence = managerReviewSourceReadEvidence(searchTask, { readSession: () => searchRecords });
    assert.equal(searchEvidence.length, 1);
    assert.equal(searchEvidence[0].successful, true);
    assert.deepEqual(searchEvidence[0].matchedLineNumbers, [42, 51], 'accepts the actual `line:match` format and path-prefixed lines');

    const wrappedSearchRecords = [
      { type: 'session_init', workspaceDir: root },
      { type: 'assistant_tool_calls', toolCalls: [{ id: 'wrapped-search-1', name: 'search_files',
        arguments: { path: 'src/core/example.js', query: 'verified' } }] },
      { type: 'tool_result', tool_call_id: 'wrapped-search-1', tool: 'search_files', result: {
        name: 'call_mcp_tool', parameters: { ToolName: 'search_files' },
        output: JSON.stringify({ path: 'src/core/example.js', query: 'verified', matches: ['42:const verified = true;'] })
      } }
    ];
    const wrappedSearchEvidence = managerReviewSourceReadEvidence(searchTask, { readSession: () => wrappedSearchRecords });
    assert.equal(wrappedSearchEvidence.length, 1);
    assert.equal(wrappedSearchEvidence[0].inScope, true, 'MCP output envelopes preserve the exact task-relative search scope');
    assert.equal(wrappedSearchEvidence[0].pathClass, 'task_scope');
    assert.equal(wrappedSearchEvidence[0].successful, true, 'a JSON search result in the MCP output envelope is recognized');
    assert.deepEqual(wrappedSearchEvidence[0].matchedLineNumbers, [42]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function freePort() {
  const socket = net.createServer();
  await new Promise((resolve, reject) => socket.listen(0, '127.0.0.1', resolve).once('error', reject));
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

async function main() {
  testManagerReviewEvidenceForCheckOnlyPlans();
  testManagerMissingQuoteCorrectionTargetsOnlyUnverifiedInScopeLines();
  testManagerReviewSourceReadEvidence();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-admin-server-'));
  const selectedWorkspace = path.join(profile, 'selected-workspace');
  fs.mkdirSync(selectedWorkspace, { recursive: true });
  execFileSync('git', ['init', '-q', selectedWorkspace]);
  execFileSync('git', ['-C', selectedWorkspace, '-c', 'user.name=OnlyChat Test', '-c', 'user.email=onlychat-test@example.invalid', 'commit', '--allow-empty', '-qm', 'test']);
  let adapterInvocation = null;
  const server = new DesktopServer({
    port: await freePort(),
    isolated: true,
    dataDir: profile,
    workspaceDir: path.join(profile, 'workspace'),
    providerAdapter: async (_tier, history, _hooks, context) => {
      adapterInvocation = { history, context };
      return { content: 'attempted', toolCalls: [{ id: 'blocked', name: 'exec_command', args: { command: 'touch forbidden' } }] };
    }
  });
  assert.equal(typeof server.engine.providerAdapter, 'function', 'the isolated test server keeps its injected synthetic provider');
  let url;
  try {
    server.engine.priorityChain.upsertTier({ id: 'synthetic', name: 'Synthetic', provider: 'test', model: 'offline' });
    ({ url } = await server.start());
    const statusResponse = await fetch(`${url}/api/admin-manager/status`);
    assert.equal(statusResponse.status, 200);
    const status = await statusResponse.json();
    assert.equal(status.apiVersion, 1);
    assert.match(status.sourceCommitAtStart, /^[a-f0-9]{40}$/);
    assert.equal(status.sourceCommitAtStart, execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: server.projectRoot, encoding: 'utf8'
    }).trim());
    assert.ok(status.capabilities.length >= 10);
    assert.equal(status.modules.find(module => module.id === 'admin-manager').state, 'loaded');
    assert.equal(status.modules.find(module => module.id === 'external-qa').state, process.platform === 'darwin' ? 'loaded' : 'unavailable');
    assert.equal(status.modules.some(module => module.sourceHash && !/^[a-f0-9]{64}$/.test(module.sourceHash)), false);
    assert.equal(JSON.stringify(status).includes(profile), false);
    assert.deepEqual(status.dispatcher, { ready: false, blockedReason: 'isolated_runtime' });
    assert.equal(status.workspaceRepository.verified, false);
    assert.equal(status.capabilities.find(capability => capability.id === 'work.delegate').state, 'unavailable');
    assert.equal(status.capabilities.find(capability => capability.id === 'chat.respond').state, 'executable');
    assert.equal(status.capabilities.find(capability => capability.id === 'workspace.file-write').state, 'unavailable', 'isolated mode has no BigBrother task registry and must not advertise writes');
    assert.equal(status.capabilities.find(capability => capability.id === 'self-improvement').state, 'unavailable', 'isolated mode must not advertise self-improvement');
    assert.equal(status.capabilities.find(capability => capability.id === 'drive.sync').state, 'unavailable', 'isolated mode has no enabled Evolution relay');
    assert.equal(status.capabilities.find(capability => capability.id === 'browser.qa').state, 'unavailable', 'isolated mode must not advertise 3F browser QA');
    assert.equal(status.capabilities.find(capability => capability.id === 'external.qa').state, 'unavailable', 'isolated mode must not advertise native screen capture');

    const originalIsolated = server.isolated;
    const originalTaskRegistryStore = server.taskRegistryStore;
    const originalDispatcherReadiness = server.engine._getDispatcherAllowedProviderIds;
    const originalEvolutionInbox = server.evolutionInbox;
    const originalSyncEnabled = server.syncEnabled;
    const originalThreefControlSettings = server.threefControlSettings;
    const originalThreefBridge = server.threefBridge;
    const originalNativeScreenAvailability = server.isNativeMacScreenControlAvailable;
    const originalScreenControlEnabled = server.isMacScreenControlEnabled;
    try {
      server.isolated = false;
      server.isNativeMacScreenControlAvailable = () => process.platform === 'darwin';
      server.isMacScreenControlEnabled = () => false;
      server.taskRegistryStore = {};
      server.threefControlSettings = { get: () => ({ enabled: true }) };
      server.threefBridge = { isAvailable: () => true };
      server.engine._getDispatcherAllowedProviderIds = async () => [];
      const blockedResponse = await fetch(`${url}/api/admin-manager/status`);
      const blockedStatus = await blockedResponse.json();
      assert.deepEqual(blockedStatus.dispatcher, { ready: false, blockedReason: 'no_verified_dispatch_provider' });
      assert.equal(blockedStatus.capabilities.find(capability => capability.id === 'work.delegate').state, 'unavailable');
      assert.equal(blockedStatus.capabilities.find(capability => capability.id === 'workspace.file-write').state, 'executable');
      assert.equal(blockedStatus.capabilities.find(capability => capability.id === 'self-improvement').state, 'unavailable', 'file writes without a verified worker must not advertise self-improvement');
      assert.equal(blockedStatus.selfImprovementRepository.verified, true, 'the app canonical repository is verified independently of the conversation workspace');

      server.engine._getDispatcherAllowedProviderIds = async () => ['account-router-local'];
      const readyResponse = await fetch(`${url}/api/admin-manager/status`);
      const unverifiedWorkspaceStatus = await readyResponse.json();
      assert.equal(unverifiedWorkspaceStatus.workspaceRepository.verified, false);
      assert.equal(unverifiedWorkspaceStatus.selfImprovementRepository.verified, true);
      assert.equal(unverifiedWorkspaceStatus.dispatcher.ready, true);
      assert.equal(unverifiedWorkspaceStatus.capabilities.find(capability => capability.id === 'work.delegate').state, 'executable');
      assert.equal(unverifiedWorkspaceStatus.capabilities.find(capability => capability.id === 'self-improvement').state, 'executable',
        'self-improvement uses the independently verified Only Chat repository when the active conversation folder is not Git');
      assert.equal(unverifiedWorkspaceStatus.capabilities.find(capability => capability.id === 'external.qa').state,
        process.platform === 'darwin' ? 'settings-only' : 'unavailable', 'Mac QA is shown as settings-only until screen control is enabled');

      server.isMacScreenControlEnabled = () => process.platform === 'darwin';

      server.engine.initSession({ workspaceDir: selectedWorkspace });
      const selectedWorkspaceStatusResponse = await fetch(`${url}/api/admin-manager/status`);
      const readyStatus = await selectedWorkspaceStatusResponse.json();
      assert.deepEqual(readyStatus.dispatcher, { ready: true, blockedReason: null });
      assert.equal(readyStatus.workspaceRepository.verified, true);
      assert.equal(readyStatus.workspaceRepository.repositoryPath, '.');
      assert.equal(readyStatus.capabilities.find(capability => capability.id === 'work.delegate').state, 'executable');
      const selfImprovement = readyStatus.capabilities.find(capability => capability.id === 'self-improvement');
      assert.equal(selfImprovement.state, 'executable', 'self-improvement requires both scoped file writes and a verified delegated worker');
      assert.match(selfImprovement.description, /정확한 작업 경로.*task 소유권\/lease/);
      assert.equal(readyStatus.capabilities.find(capability => capability.id === 'browser.qa').state, 'executable', 'configured 3F control exposes browser QA to BigBrother');
      assert.equal(readyStatus.capabilities.find(capability => capability.id === 'external.qa').state,
        process.platform === 'darwin' ? 'executable' : 'unavailable', 'enabled native Mac screen control exposes external app QA');

      const nestedMetadataSession = server.engine.initSession();
      delete nestedMetadataSession.workspaceDir;
      nestedMetadataSession.metadata = { metadata: { workspaceDir: selectedWorkspace } };
      const metadataOnlyStatusResponse = await fetch(`${url}/api/admin-manager/status`);
      const metadataOnlyStatus = await metadataOnlyStatusResponse.json();
      assert.equal(Object.hasOwn(nestedMetadataSession, 'workspaceDir'), false);
      assert.equal(metadataOnlyStatus.workspaceRepository.verified, true);
      assert.equal(metadataOnlyStatus.workspaceRepository.repositoryPath, '.');
      assert.equal(metadataOnlyStatus.capabilities.find(capability => capability.id === 'self-improvement').state, 'executable');

      server.taskRegistryStore = null;
      const noScopedWriteResponse = await fetch(`${url}/api/admin-manager/status`);
      const noScopedWriteStatus = await noScopedWriteResponse.json();
      assert.equal(noScopedWriteStatus.capabilities.find(capability => capability.id === 'self-improvement').state, 'unavailable', 'delegation without a task-owned write path cannot advertise self-improvement');
      server.taskRegistryStore = {};

      server.threefBridge = { isAvailable: () => false };
      const disconnectedBrowserResponse = await fetch(`${url}/api/admin-manager/status`);
      const disconnectedBrowserStatus = await disconnectedBrowserResponse.json();
      assert.equal(disconnectedBrowserStatus.capabilities.find(capability => capability.id === 'browser.qa').state, 'unavailable', 'an unavailable 3F control route must not be advertised');
      server.threefBridge = originalThreefBridge;
      server.threefControlSettings = { get: () => ({ enabled: false }) };
      const disabledBrowserResponse = await fetch(`${url}/api/admin-manager/status`);
      const disabledBrowserStatus = await disabledBrowserResponse.json();
      assert.equal(disabledBrowserStatus.capabilities.find(capability => capability.id === 'browser.qa').state, 'unavailable', 'disabled 3F control must not be advertised');
      server.threefControlSettings = originalThreefControlSettings;

      server.syncEnabled = true;
      server.evolutionInbox = { status: () => ({ enabled: false }) };
      let relayResponse = await fetch(`${url}/api/admin-manager/status`);
      let relayStatus = await relayResponse.json();
      assert.equal(relayStatus.capabilities.find(capability => capability.id === 'drive.sync').state, 'unavailable', 'legacy whole-workspace sync cannot advertise the Evolution relay');
      assert.equal(relayStatus.modules.find(module => module.id === 'evolution-relay').state, 'loaded', 'non-isolated server has the allowlisted relay module loaded even while it is unconfigured');

      server.evolutionInbox = { status: () => ({ enabled: true }) };
      relayResponse = await fetch(`${url}/api/admin-manager/status`);
      relayStatus = await relayResponse.json();
      assert.equal(relayStatus.capabilities.find(capability => capability.id === 'drive.sync').state, 'executable', 'an enabled Evolution relay is exposed as an executable sync capability');
    } finally {
      server.isolated = originalIsolated;
      server.isNativeMacScreenControlAvailable = originalNativeScreenAvailability;
      server.isMacScreenControlEnabled = originalScreenControlEnabled;
      server.taskRegistryStore = originalTaskRegistryStore;
      server.engine._getDispatcherAllowedProviderIds = originalDispatcherReadiness;
      server.evolutionInbox = originalEvolutionInbox;
      server.syncEnabled = originalSyncEnabled;
      server.threefControlSettings = originalThreefControlSettings;
      server.threefBridge = originalThreefBridge;
    }

    const staleFiles = new Set([
      path.join(server.projectRoot, 'src/core/AgentEngine.js'),
      path.join(server.projectRoot, 'src/core/SessionStore.js'),
      path.join(server.projectRoot, 'src/core/NativeSessionBridge.js')
    ]);
    const originalStatSync = fs.statSync;
    fs.statSync = function (filePath, ...args) {
      const stats = originalStatSync.call(fs, filePath, ...args);
      return staleFiles.has(path.resolve(String(filePath)))
        ? new Proxy(stats, { get(target, property) { return property === 'mtimeMs' ? Date.now() + 60_000 : Reflect.get(target, property, target); } })
        : stats;
    };
    let staleStatus;
    try { staleStatus = server._adminManagerSnapshot('1.0.0'); }
    finally { fs.statSync = originalStatSync; }
    assert.equal(staleStatus.modules.find(module => module.id === 'session-store').state, 'stale');
    assert.equal(staleStatus.modules.find(module => module.id === 'agent-engine').state, 'stale');
    assert.equal(staleStatus.capabilities.find(capability => capability.id === 'chat.respond').state, 'unavailable');
    assert.equal(staleStatus.capabilities.find(capability => capability.id === 'workspace.file-write').state, 'unavailable');
    assert.equal(staleStatus.modules.find(module => module.id === 'native-session-bridge').state, 'stale');
    assert.equal(staleStatus.capabilities.find(capability => capability.id === 'sessions.read').state, 'unavailable');

    const invalidEffort = await fetch(`${url}/api/turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: '사용자 대화', managerMode: true, reasoningEffort: 'turbo' })
    });
    assert.equal(invalidEffort.status, 400);

    const selectedWorkspaceSha = execFileSync('git', ['-C', selectedWorkspace, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const wasIsolated = server.isolated;
    server.isolated = false;
    try {
      const selectedSessionId = `session_${Date.now()}`;
      const selectedWorkspaceResponse = await fetch(`${url}/api/turn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: '선택 작업공간 근거 전달 회귀 검사', managerMode: true, reasoningEffort: 'high', fullAccess: false,
          sessionId: selectedSessionId, workspaceDir: selectedWorkspace, workspaceWriteApproval: true })
      });
      assert.equal(selectedWorkspaceResponse.status, 200, selectedWorkspaceResponse.status === 200 ? '' : await selectedWorkspaceResponse.text());
      const selectedWorkspaceEvents = await selectedWorkspaceResponse.text();
      assert.ok(adapterInvocation, selectedWorkspaceEvents);
      assert.equal(adapterInvocation.context.workspaceDir, fs.realpathSync(selectedWorkspace));
      assert.match(adapterInvocation.history[0].content, new RegExp(`repositoryPath=\\.; baseline HEAD=${selectedWorkspaceSha}`));
      assert.equal(adapterInvocation.history[0].content.includes(selectedWorkspace), false,
        'manager context must not expose the absolute selected-workspace path');

      const repeatedWorkspaceResponse = await fetch(`${url}/api/turn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: '선택 작업공간 후속 요청 회귀 검사', managerMode: true, reasoningEffort: 'high', fullAccess: false,
          sessionId: selectedSessionId })
      });
      assert.equal(repeatedWorkspaceResponse.status, 200);
      const repeatedWorkspaceEvents = await repeatedWorkspaceResponse.text();
      assert.ok(adapterInvocation, repeatedWorkspaceEvents);
      assert.equal(adapterInvocation.context.workspaceDir, fs.realpathSync(selectedWorkspace));
      assert.match(adapterInvocation.history[0].content, new RegExp(`repositoryPath=\\.; baseline HEAD=${selectedWorkspaceSha}`));
    } finally {
      server.isolated = wasIsolated;
    }

    const response = await fetch(`${url}/api/turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: '사용자 대화', managerMode: true, reasoningEffort: 'high', fullAccess: false })
    });
    assert.equal(response.status, 200);
    const events = await response.text();
    assert.ok(adapterInvocation, events);
    assert.equal(adapterInvocation.history[0].role, 'system');
    assert.match(adapterInvocation.history[0].content, /workspace\.file-write/);
    assert.match(adapterInvocation.history[0].content, /self-improvement/);
    assert.match(adapterInvocation.history[0].content, /권한 확대나 승인 우회/);
    assert.equal(adapterInvocation.history.some(item => item.content === '사용자 대화'), true);
    assert.equal(adapterInvocation.context.reasoningEffort, 'high');
    assert.match(events, /관리자 모드는 작업을 직접 실행하지 않습니다/);
    assert.doesNotMatch(events, /manager_delegated/);
    assert.doesNotMatch(events, /tool_start/);
    assert.match(events, /turn_complete/);
    const saved = server.engine.sessions.readSession(server.engine.currentSession.sessionId);
    assert.equal(saved.some(item => typeof item.content === 'string' && item.content.startsWith('Only Chat 관리자 모드입니다.')), false);
    assert.equal(saved.some(item => item.type === 'tool_result'), false);
    console.log('admin manager readiness API, provider gating, ephemeral context and tool-call rejection passed');
  } finally {
    server.stop();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
