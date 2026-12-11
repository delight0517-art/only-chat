'use strict';

const BASE_EXECUTOR_TOOL_GUIDANCE = [
  'Executor plans use Only Chat capability names, not necessarily the literal names shown by a provider bridge.',
  'read_file maps to workspace_file_read; edit_file/workspace_file_edit is preferred for an existing file (apply_patch is a supported alias mapping to workspace_file_edit when needed); write_file maps to workspace_file_create for a new file. exec_command maps to workspace_check for fixed, bounded project checks (JavaScript syntax/tests, Flutter test/analyze, Dart analyze, Swift parse, git diff --check, and task-owned agent-coord commit-slice). Prefer the structured form {"kind":"node-test","path":"tests/example.test.js"} or {"kind":"commit-slice","paths":["src/example.js","tests/example.test.js"],"message":"task-commit"} (use paths, not path, and include only task-owned paths); exact command aliases such as "node --test tests/example.test.js" or "agent-coord commit-slice --repo . --paths <task-owned existing paths> -m <single-token-message>" are normalized to the same fixed executable and task-owned path(s). Arbitrary shell syntax and other commands remain rejected.',
  'When locating a named symbol, use only tools listed in the task allowedTools. If search_files is allowed, search the exact task-listed repository-relative file path (never an absolute path or repository root) for the literal symbol. Call read_file with the returned 1-based line range only when read_file is also listed in allowedTools. When only search_files is allowed, cite only exact matching lines returned by that search; do not call read_file as a fallback. If the allowed search results do not provide enough evidence, report the claim as unknown or blocked. Do not use exec_command with rg/grep/sed for source discovery; exec_command is restricted to the fixed checks above. If a search fails, use a distinct in-scope query only when the task permits it; never retry the same failed call or broaden the path.',
  'This internal executor turn is already attached to the manager-created BigBrother task card; its taskOwnershipContext carries the validated task key, owner, repository, exact allowed paths, and tools. Only capabilities listed on that card are exposed. Non-workspace Only Chat tools are proxied to the parent engine, which applies the current approval policy and connected-tool checks. Do not require task_registry_* tools to rediscover the card or refuse an edit because those tools are not exposed.',
  'If an exact, bounded workspace_check test or syntax check returns a nonzero exit code, inspect that result, make only the correction already allowed by this task, then rerun the same exact check command. Continue only after that same command passes. This bounded recovery never permits repeating a permission/approval failure, timed-out command, scope violation, or mutation command.',
  'For 3F Browser QA, use browser_qa_read for status/read/ARIA inspection or browser_qa when navigation or interaction is needed. Choose these only when the browser.qa capability is executable; the plan aliases expand to exact parent tool names and retain the parent approval and Focus Fence checks.',
  'External or global MCP servers (such as jib-sajang, local_work, run_mac_workflow, run_local_mac_agent, gemini-spark-launcher, or aside-jev) are strictly denied in scoped BBS sessions and must never be called even if global user or plugin rules mention them.'
];

const WORKSPACE_PATH_OWNERSHIP_GUIDANCE =
  'workspace_path_ownership maps to workspace_lease_status, workspace_lease_claim, or workspace_lease_release and reports local agent-coord leases/open write handles only; it does not create BigBrother task ownership. After checking exact paths for a conflicting local writer, use workspace_file_edit/create for the requested scoped change. The mutation bridge revalidates the attached BigBrother card and rejects paths or hashes outside it.';

const WORKSPACE_NO_COORDINATION_GUIDANCE =
  'workspace_path_ownership is not granted in allowedTools for this task. Do not attempt to call workspace_lease_status, workspace_lease_claim, workspace_lease_release, or any coordination MCP tools. Proceed with the task using only the granted tools.';

const FINAL_EXECUTOR_TOOL_GUIDANCE =
  'Use the actual tool name present in this session. Do not call read_file on a file the task says to create; create that exact, task-scoped path with workspace_file_create. Never substitute shell or an unlisted tool.';

function executorToolGuidanceFor(allowedTools = []) {
  const allowed = new Set(Array.isArray(allowedTools) ? allowedTools : []);
  const lines = [...BASE_EXECUTOR_TOOL_GUIDANCE];
  if (allowed.has('workspace_path_ownership')) {
    lines.push(WORKSPACE_PATH_OWNERSHIP_GUIDANCE);
  } else {
    lines.push(WORKSPACE_NO_COORDINATION_GUIDANCE);
  }
  lines.push(FINAL_EXECUTOR_TOOL_GUIDANCE);
  return lines.join('\n');
}

const EXECUTOR_TOOL_GUIDANCE = executorToolGuidanceFor(['workspace_path_ownership']);

function workspaceBridgeToolsFor(allowedTools = []) {
  const allowed = new Set(Array.isArray(allowedTools) ? allowedTools : []);
  return [
    ...(allowed.has('read_file') ? ['workspace_file_read'] : []),
    ...(allowed.has('write_file') || allowed.has('edit_file') || allowed.has('apply_patch')
      ? ['workspace_file_edit', 'workspace_file_create'] : []),
    ...(allowed.has('exec_command') || allowed.has('bash') ? ['workspace_check'] : [])
  ];
}

function canonicalPlanToolName(name) {
  let value = typeof name === 'string' ? name.trim() : '';
  if (value.startsWith('guest_')) value = value.slice('guest_'.length);
  if (value === 'workspace_file_read') return 'read_file';
  if (value === 'workspace_file_edit') return 'edit_file';
  if (value === 'workspace_file_create') return 'write_file';
  if (value === 'workspace_check') return 'exec_command';
  if (['workspace_lease_status', 'workspace_lease_claim', 'workspace_lease_release'].includes(value)) {
    return 'workspace_path_ownership';
  }
  return value;
}

function countExactFingerprintRecoveries(failedList, recoveredList) {
  if (!Array.isArray(failedList) || !Array.isArray(recoveredList)) {
    return 0;
  }
  const pool = new Map();
  for (const fp of failedList) {
    if (typeof fp === 'string' && fp.length > 0) {
      pool.set(fp, (pool.get(fp) || 0) + 1);
    }
  }
  let matched = 0;
  for (const fp of recoveredList) {
    if (typeof fp === 'string' && fp.length > 0) {
      const count = pool.get(fp) || 0;
      if (count > 0) {
        matched += 1;
        pool.set(fp, count - 1);
      }
    }
  }
  return matched;
}

function assertExecutorEvidenceContract(evidence, { requireToolExecution = true } = {}) {
  if (!evidence || typeof evidence !== 'object') {
    if (requireToolExecution) {
      throw new Error('Task execution evidence is missing or invalid');
    }
    return true;
  }
  const failed = Number.isInteger(evidence.failedCount) ? evidence.failedCount : 0;
  const recoveredCheck = countExactFingerprintRecoveries(
    evidence.failedCheckCallFingerprints,
    evidence.recoveredCheckCallFingerprints
  );
  const recoveredRead = countExactFingerprintRecoveries(
    evidence.failedReadCallFingerprints,
    evidence.recoveredReadCallFingerprints
  );
  const totalRecovered = recoveredCheck + recoveredRead;
  const unrecovered = Math.max(0, failed - totalRecovered);
  if (unrecovered > 0) {
    throw new Error(`Unrecovered tool execution failures detected: ${unrecovered}`);
  }
  return true;
}

const PLAN_TOOL_ALIASES = Object.freeze({
  browser_qa_read: ['browser_status', 'browser_read', 'browser_aria'],
  browser_qa: ['browser_status', 'browser_navigate', 'browser_read', 'browser_aria', 'browser_act', 'browser_history']
});

function expandPlanToolNames(name) {
  const canonical = canonicalPlanToolName(name);
  return PLAN_TOOL_ALIASES[canonical] ? [...PLAN_TOOL_ALIASES[canonical]] : [canonical];
}

function canonicalExecutorToolName(name, allowedTools = []) {
  const allowed = new Set(Array.isArray(allowedTools) ? allowedTools : []);
  let actual = typeof name === 'string' ? name.trim() : '';
  const mcpTool = /^MCP · [^/]+\/([a-z][a-z0-9_]*)$/i.exec(actual);
  if (mcpTool) actual = mcpTool[1];
  if (actual.startsWith('guest_')) actual = actual.slice('guest_'.length);
  if (allowed.has(actual)) return actual;

  if (actual === 'workspace_file_read') return 'read_file';
  if (actual === 'workspace_file_edit' || actual === 'workspace_file_create' || actual === 'file_change') {
    return ['write_file', 'edit_file', 'apply_patch'].find(candidate => allowed.has(candidate)) || actual;
  }
  if (actual === 'workspace_check') return allowed.has('bash') && !allowed.has('exec_command') ? 'bash' : 'exec_command';
  if (['workspace_lease_status', 'workspace_lease_claim', 'workspace_lease_release'].includes(actual)) {
    return 'workspace_path_ownership';
  }
  return actual;
}

module.exports = { EXECUTOR_TOOL_GUIDANCE, executorToolGuidanceFor, workspaceBridgeToolsFor, canonicalExecutorToolName, canonicalPlanToolName, expandPlanToolNames, assertExecutorEvidenceContract };
