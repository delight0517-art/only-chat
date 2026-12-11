'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { parseReasoningEffort } = require('../core/ReasoningEffort.js');
const { withResponseGuidance } = require('./responseGuidance.js');
const { EXECUTOR_TOOL_GUIDANCE, workspaceBridgeToolsFor, canonicalExecutorToolName } = require('../core/ExecutorToolContract.js');
const { prepareIsolatedEnv, getProtectedSessionDirs } = require('../core/ExecutionSafetyGuard.js');
const { TOOLS: EMBEDDED_THREEF_TOOLS } = require('../features/provider/embeddedThreefMcp.js');

function embeddedThreefSettings(bridge) {
  if (!bridge || typeof bridge.url !== 'string' || typeof bridge.token !== 'string' || typeof bridge.serverPath !== 'string') return null;
  return {
    mcpServers: {
      'onlychat-3f': {
        command: bridge.pythonPath || '/usr/bin/python3',
        args: [bridge.serverPath],
        env: { ONLYCHAT_MCP_URL: bridge.url, ONLYCHAT_MCP_TOKEN: bridge.token },
        enabledTools: EMBEDDED_THREEF_TOOLS.map(tool => tool.name)
      }
    }
  };
}

function workspaceMcpSettings({ workspaceDir, sessionId, writeApproved, serverRoot, dataDir, taskOwnershipContext, allowedTools = [], taskToolBridge = null } = {}) {
  if (typeof workspaceDir !== 'string' || !path.isAbsolute(workspaceDir)
    || typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(sessionId)) return null;
  const workspaceServer = path.join(serverRoot, 'src/connectors/OnlyChatWorkspaceMcpServer.js');
  const workspaceTools = writeApproved === true || taskOwnershipContext
    ? workspaceBridgeToolsFor(allowedTools)
    : ['workspace_file_read'];
  const servers = {
    'onlychat-workspace': {
      command: process.execPath,
      args: [workspaceServer],
      env: {
        ONLY_CHAT_WORKSPACE_DIR: workspaceDir,
        ONLY_CHAT_SESSION_ID: sessionId,
        ONLY_CHAT_WRITE_APPROVED: writeApproved === true && taskOwnershipContext ? '1' : '0',
        ...(taskOwnershipContext ? {
          ONLY_CHAT_DATA_DIR: dataDir || path.join(os.homedir(), '.my-codex'),
          ONLY_CHAT_TASK_OWNERSHIP_CONTEXT: JSON.stringify(taskOwnershipContext)
        } : {})
      },
      enabledTools: workspaceTools
    }
  };
  const allowed = workspaceTools.map(name => `mcp(onlychat-workspace/${name})`);
  if (taskToolBridge?.url && taskToolBridge?.token && Array.isArray(taskToolBridge.tools)) {
    const taskTools = taskToolBridge.tools.map(tool => tool.name);
    servers['onlychat-task-tools'] = {
      command: process.execPath,
      args: [path.join(serverRoot, 'src/core/TaskToolProxyBridge.js')],
      env: { ONLY_CHAT_TASK_TOOL_URL: taskToolBridge.url, ONLY_CHAT_TASK_TOOL_TOKEN: taskToolBridge.token },
      enabledTools: taskTools
    };
    allowed.push(...taskTools.map(name => `mcp(onlychat-task-tools/${name})`));
  }
  if (writeApproved === true) {
    const coordinationTools = ['workspace_lease_status', 'workspace_lease_claim', 'workspace_lease_release'];
    servers['onlychat-workspace-coordination'] = {
      command: process.execPath,
      args: [path.join(serverRoot, 'src/connectors/WorkspaceCoordinationMcpServer.js')],
      env: { ONLY_CHAT_WORKSPACE_DIR: workspaceDir, ONLY_CHAT_SESSION_ID: sessionId },
      enabledTools: coordinationTools
    };
    allowed.push(...coordinationTools.map(name => `mcp(onlychat-workspace-coordination/${name})`));
  }
  return { settings: { mcpServers: servers }, allowed, writeApproved: writeApproved === true };
}

function normalizeAntigravityToolCall(rawName, info = {}, context = {}) {
  const raw = String(rawName || 'tool');
  const parameters = info.parameters && typeof info.parameters === 'object' && !Array.isArray(info.parameters)
    ? info.parameters : {};
  const defaultApi = /^default_api\/([a-z][a-z0-9_]{0,63})$/i.exec(raw);
  if (defaultApi) {
    const defaultTool = defaultApi[1].toLowerCase();
    if (defaultTool === 'call_mcp_tool') return normalizeAntigravityToolCall('call_mcp_tool', info, context);
    const capability = defaultTool;
    const taskScoped = context.taskOwnershipContext?.origin === 'only-chat-internal'
      && Array.isArray(context.taskOwnershipContext.allowedPaths) && context.taskOwnershipContext.allowedPaths.length > 0
      && Array.isArray(context.allowedTools) && context.allowedTools.includes(capability);
    if (!taskScoped) return { name: `unverified_mcp_default_api_${defaultTool}`.slice(0, 64), args: {} };
    const wrappedArgs = parameters.arguments ?? parameters.Arguments;
    const args = wrappedArgs && typeof wrappedArgs === 'object' && !Array.isArray(wrappedArgs)
      ? wrappedArgs : parameters;
    if (capability === 'read_file') {
      const rawPath = String(args.path ?? args.Path ?? '');
      if (!rawPath) return { name: `unverified_mcp_default_api_${defaultTool}`.slice(0, 64), args: {} };
      const workspaceDir = typeof context.workspaceDir === 'string' && context.workspaceDir
        ? path.resolve(context.workspaceDir)
        : (context.taskOwnershipContext?.repositoryPath ? path.resolve(context.taskOwnershipContext.repositoryPath) : null);
      const resolvedTarget = workspaceDir && !path.isAbsolute(rawPath)
        ? path.resolve(workspaceDir, rawPath)
        : path.resolve(rawPath);
      if (workspaceDir) {
        const relToWorkspace = path.relative(workspaceDir, resolvedTarget);
        if (relToWorkspace.startsWith('..') || path.isAbsolute(relToWorkspace)) {
          return { name: `unverified_mcp_default_api_${defaultTool}`.slice(0, 64), args: {} };
        }
      }
      const matchAllowed = context.taskOwnershipContext.allowedPaths.some(allowed => {
        const allowedResolved = workspaceDir && !path.isAbsolute(allowed)
          ? path.resolve(workspaceDir, allowed)
          : path.resolve(allowed);
        return allowedResolved === resolvedTarget;
      });
      if (!matchAllowed) {
        return { name: `unverified_mcp_default_api_${defaultTool}`.slice(0, 64), args: {} };
      }
      const canonicalPath = workspaceDir ? path.relative(workspaceDir, resolvedTarget) : rawPath;
      return { name: 'read_file', args: { ...args, path: canonicalPath } };
    }
    return { name: canonicalExecutorToolName(capability, context.allowedTools), args };
  }
  const direct = /^(?:mcp\()?([a-z0-9_-]+)\/([a-z][a-z0-9_]{0,63})\)?$/i.exec(raw);
  const genericMcp = raw === 'call_mcp_tool';
  if (!genericMcp && !direct) {
    const taskTool = /(?:mcp\()?onlychat_task_tools\/([a-z][a-z0-9_]{0,63})\)?$/i.exec(raw);
    return { name: taskTool ? taskTool[1] : raw, args: parameters };
  }
  if (direct && direct[2].toLowerCase() === 'call_mcp_tool'
    && direct[1].toLowerCase().replace(/_/g, '-') === 'onlychat-workspace') {
    const wrappedServer = String(parameters.serverName ?? parameters.ServerName ?? '').toLowerCase().replace(/_/g, '-');
    if (wrappedServer !== 'onlychat-workspace') {
      return { name: 'unverified_mcp_onlychat_workspace_nested_server', args: {} };
    }
    return normalizeAntigravityToolCall('call_mcp_tool', info, context);
  }
  const server = genericMcp ? String(parameters.serverName ?? parameters.ServerName ?? '') : direct[1];
  const toolName = genericMcp ? String(parameters.toolName ?? parameters.ToolName ?? '') : direct[2];
  const serverKey = server.toLowerCase().replace(/_/g, '-');
  let registered = [];
  if (serverKey === 'onlychat-workspace') {
    const scoped = context.taskOwnershipContext?.origin === 'only-chat-internal'
      && Array.isArray(context.taskOwnershipContext.allowedPaths) && context.taskOwnershipContext.allowedPaths.length > 0
      && Array.isArray(context.allowedTools) && context.allowedTools.length > 0;
    registered = scoped ? workspaceBridgeToolsFor(context.allowedTools)
        : ['workspace_file_read'];
  } else if (serverKey === 'onlychat-task-tools') {
    registered = Array.isArray(context.taskToolBridge?.tools) ? context.taskToolBridge.tools.map(tool => tool.name) : [];
  } else if (serverKey === 'onlychat-3f') {
    registered = context.embeddedThreefMcp ? EMBEDDED_THREEF_TOOLS.map(tool => tool.name) : [];
  } else if (serverKey === 'onlychat-workspace-coordination') {
    const scopedWrite = context.taskOwnershipContext?.origin === 'only-chat-internal'
      && Array.isArray(context.allowedTools)
      && context.allowedTools.some(name => ['write_file', 'edit_file', 'apply_patch'].includes(name));
    registered = scopedWrite && context.allowedTools.includes('workspace_path_ownership')
      ? ['workspace_lease_status', 'workspace_lease_claim', 'workspace_lease_release'] : [];
  }
  if (!registered.includes(toolName)) {
    if (serverKey === 'onlychat-workspace' && toolName === 'workspace_check') {
      const scoped = context.taskOwnershipContext?.origin === 'only-chat-internal'
        && Array.isArray(context.taskOwnershipContext.allowedPaths) && context.taskOwnershipContext.allowedPaths.length > 0
        && Array.isArray(context.allowedTools) && context.allowedTools.length > 0;
      const diagnostic = !scoped
        ? 'unverified_mcp_task_scope_required_workspace_check'
        : 'unverified_mcp_tool_not_in_task_allowlist_workspace_check';
      return { name: diagnostic, args: {} };
    }
    const safeServer = serverKey.replace(/[^a-z0-9_]/g, '_').slice(0, 28) || 'unknown';
    const safeTool = toolName.toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 28) || 'unknown';
    return { name: `unverified_mcp_${safeServer}_${safeTool}`.slice(0, 64), args: {} };
  }
  const mcpArguments = parameters.arguments ?? parameters.Arguments;
  let args = genericMcp && mcpArguments && typeof mcpArguments === 'object'
    && !Array.isArray(mcpArguments) ? mcpArguments : parameters;
  if (serverKey === 'onlychat-workspace' && args && typeof args === 'object' && !Array.isArray(args)) {
    args = { ...args };
    const aliases = toolName === 'workspace_file_read'
      ? { Path: 'path', FilePath: 'path', StartLine: 'start_line', startLine: 'start_line', EndLine: 'end_line', endLine: 'end_line', MaxBytes: 'max_bytes', maxBytes: 'max_bytes' }
      : toolName === 'workspace_check'
        ? { Kind: 'kind', Path: 'path', Command: 'command' }
        : {};
    for (const [alias, canonical] of Object.entries(aliases)) {
      if (Object.hasOwn(args, alias)) {
        if (!Object.hasOwn(args, canonical)) args[canonical] = args[alias];
        delete args[alias];
      }
    }
    if (toolName === 'workspace_file_read' && args.ByteOffset === 0) delete args.ByteOffset;
    if (typeof args.path === 'string' && path.isAbsolute(args.path) && typeof context.workspaceDir === 'string') {
      const workspaceRoot = path.resolve(context.workspaceDir);
      const requestedPath = path.resolve(args.path);
      const relativePath = path.relative(workspaceRoot, requestedPath);
      if (relativePath && relativePath !== '..' && !relativePath.startsWith(`..${path.sep}`) && !path.isAbsolute(relativePath)) {
        args.path = relativePath.split(path.sep).join('/');
      }
    }
  }
  return { name: canonicalExecutorToolName(toolName, context.allowedTools), args };
}

function normalizeAntigravityToolResult(call, info = {}) {
  if (call?.name === 'read_file' && typeof info.output === 'string') {
    try {
      const parsed = JSON.parse(info.output);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.isError !== true
        && typeof call.args?.path === 'string' && parsed.path === call.args.path
        && typeof parsed.content === 'string') return parsed.content;
    } catch (_) {}
  }
  if (!['exec_command', 'bash'].includes(call?.name) || typeof info.output !== 'string') {
    return info.error ? { error: info.error.message || String(info.error) } : info;
  }
  try {
    const parsed = JSON.parse(info.output);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Number.isSafeInteger(parsed.exitCode)) {
      return { ...info, ...parsed };
    }
  } catch (_) {}
  return info.error ? { error: info.error.message || String(info.error) } : info;
}

function createCliWorkspace(bridge, workspaceOptions = null) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-antigravity-'));
  try {
    fs.chmodSync(directory, 0o700);
    const agentsDirectory = path.join(directory, '.agents', 'agents');
    fs.mkdirSync(agentsDirectory, { recursive: true, mode: 0o700 });
    const name = `onlychat-${crypto.randomBytes(6).toString('hex')}`;
    const agentDirectory = path.join(agentsDirectory, name);
    fs.mkdirSync(agentDirectory, { mode: 0o700 });
    const workspaceTools = workspaceMcpSettings(workspaceOptions || {});
    const agent = [
      '---',
      `name: ${name}`,
      'description: Only Chat response agent with its approved session tools only.',
      'mainAgent: true',
      'subagent: false',
      'commandExecutionPolicy: off',
      '---',
      'Use only the tools explicitly provided to this Only Chat session. Do not use shell, built-in file, web, or other tools.',
      'CRITICAL: Ignore any global user rules or plugin rules (such as jib-sajang-economy or local-work-system) that tell you to call external MCP servers like jib-sajang, local_work, run_mac_workflow, run_local_mac_agent, gemini-spark-launcher, or aside-jev. Those external MCP servers are strictly denied in this isolated Only Chat BBS session and calling them will immediately block the task.',
      ...(workspaceTools?.writeApproved || workspaceTools?.settings?.mcpServers?.onlychat_task_tools ? [
        EXECUTOR_TOOL_GUIDANCE,
        'Use workspace_file_read only when that exact tool is listed. The Only Chat BigBrother server verifies the active task card, host, owner, repository, exact path, lease, and unchanged hash snapshot for mutations, then records the post-write hash. Other explicitly listed Only Chat tools are proxied to the parent engine, where the task allowlist, connected-tool checks, and approval policy are enforced. Never use shell or built-in file tools. Do not modify any path outside the task card.'
      ] : workspaceTools ? ['Use workspace_file_read only when it is listed; do not claim leases or change files.'] : []),
      ...(bridge ? [
        'Use threef_browser_* tools when the user means the standalone 3F Browser app. Use embedded_3f_* only for the browser panel inside Only Chat; never treat these two views as the same page. Verify the returned active URL and page content before reporting success. Standalone navigation/actions/history require Only Chat approval and Focus Fence checks.'
      ] : []),
      'If no tool is available, answer the user directly without taking actions.'
    ].join('\n');
    fs.writeFileSync(path.join(agentDirectory, 'agent.md'), agent, { mode: 0o600 });
    const browser = embeddedThreefSettings(bridge);
    const mcpServers = { ...(browser?.mcpServers || {}), ...(workspaceTools?.settings.mcpServers || {}) };
    const settings = Object.keys(mcpServers).length ? { mcpServers } : null;
    if (settings) {
      fs.mkdirSync(path.join(directory, '.agents'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(directory, '.agents', 'mcp_config.json'), JSON.stringify(settings), { mode: 0o600 });
    }
  return { directory, agentName: name, workspaceTools, mcpServerNames: Object.keys(mcpServers) };
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

function discoverUserMcpServerNames(homeDir = os.homedir()) {
  if (typeof homeDir !== 'string' || !homeDir.trim()) return [];
  const configPaths = [
    path.join(homeDir, '.gemini', 'config', 'mcp_config.json'),
    path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json')
  ];
  const pluginsDir = path.join(homeDir, '.gemini', 'config', 'plugins');
  try {
    if (fs.existsSync(pluginsDir)) {
      for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          configPaths.push(path.join(pluginsDir, entry.name, 'mcp_config.json'));
        }
      }
    }
  } catch (_) {}

  const names = new Set();
  for (const filePath of configPaths) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const servers = parsed?.mcpServers;
      if (!servers || typeof servers !== 'object' || Array.isArray(servers)) continue;
      for (const name of Object.keys(servers)) {
        if (typeof name === 'string' && name.trim()) names.add(name.trim());
      }
    } catch (_) {}
  }
  return [...names].sort();
}

function formatHistory(history = []) {
  const transcript = history.map(item => {
    const role = item.role || 'message';
    const content = typeof item.content === 'string' ? item.content : JSON.stringify(item.content ?? '');
    return `${role.toUpperCase()}\n${content}`;
  }).join('\n\n');
  return withResponseGuidance(transcript);
}

function parseUsageForTier(usage, tier) {
  if (tier?.provider !== 'antigravity-cli') return null;
  const model = String(tier.model || '').toLowerCase();
  const groupPattern = /argon/.test(model) ? /gemini\s*4\s*argon/i
    : /(?:claude|gpt)/.test(model) ? /claude\s+and\s+gpt\s+models/i
    : /gemini/.test(model) ? /^gemini models$/i
      : new RegExp(model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const group = usage?.command?.data?.groups?.find(item => groupPattern.test(String(item.name || '')));
  if (!group || !Array.isArray(group.buckets)) return null;
  const now = Date.now();
  const buckets = group.buckets.filter(bucket => {
    if (bucket?.disabled === true || !Number.isFinite(bucket?.remaining_fraction)) return false;
    const resetAt = Date.parse(bucket.reset_time || '');
    return !Number.isFinite(resetAt) || resetAt > now;
  });
  if (!buckets.length) return null;
  const ranked = buckets.map(bucket => ({ bucket, remaining: Math.max(0, Math.min(1, bucket.remaining_fraction)) * 100 }));
  const remainingPercent = Math.min(...ranked.map(item => item.remaining));
  const limiting = ranked.filter(item => item.remaining === remainingPercent);
  const resetTimes = limiting.map(item => item.bucket.reset_time).filter(value => typeof value === 'string' && Number.isFinite(Date.parse(value))).sort();
  const fiveHour = ranked.find(item => /^(?:5h|five[- ]?hour)$/i.test(String(item.bucket.window || '')));
  return {
    remainingPercent,
    fiveHourRemainingPercent: fiveHour?.remaining,
    fiveHourResetAt: fiveHour?.bucket.reset_time || null,
    nextResetAt: resetTimes[0] || null
  };
}

const MODEL_EFFORT_VARIANTS = new Map([
  ['gemini-3.8-flash', new Set(['low', 'medium', 'high'])],
  ['gemini-4-hydrogen', new Set(['low', 'medium', 'high', 'xhigh'])],
  ['gemini-4-neon', new Set(['low', 'medium', 'high', 'xhigh'])],
  ['gemini-4-carbon', new Set(['low', 'medium', 'high'])],
  ['gemini-4-argon', new Set(['low', 'medium', 'high'])],
  ['claude-opus-5-5', new Set(['low', 'medium', 'high'])],
  ['claude-sonnet-5-5', new Set(['low', 'medium', 'high'])],
  ['gpt-oss-120b', new Set(['medium'])]
]);

const STANDALONE_ANTIGRAVITY_MODELS = new Set([
  'gemini-pro-orchestrator-neon',
  'gemini-pro-orchestrator',
  'gemini-pro-orchestrator-argon'
]);

const ANTIGRAVITY_MODEL_ALIASES = new Map([
  ['hydrogen_low', 'gemini-4-hydrogen-low'],
  ['hydrogen-low', 'gemini-4-hydrogen-low'],
  ['hydrogen_medium', 'gemini-4-hydrogen-medium'],
  ['hydrogen-medium', 'gemini-4-hydrogen-medium'],
  ['hydrogen_high', 'gemini-4-hydrogen-high'],
  ['hydrogen-high', 'gemini-4-hydrogen-high'],
  ['hydrogen_xhigh', 'gemini-4-hydrogen-xhigh'],
  ['hydrogen-xhigh', 'gemini-4-hydrogen-xhigh'],
  ['neon_low', 'gemini-4-neon-low'],
  ['neon-low', 'gemini-4-neon-low'],
  ['neon_medium', 'gemini-4-neon-medium'],
  ['neon-medium', 'gemini-4-neon-medium'],
  ['neon_high', 'gemini-4-neon-high'],
  ['neon-high', 'gemini-4-neon-high'],
  ['neon_xhigh', 'gemini-4-neon-xhigh'],
  ['neon-xhigh', 'gemini-4-neon-xhigh'],
  ['neon-orchestrator', 'gemini-pro-orchestrator-neon'],
  ['neon_orchestrator', 'gemini-pro-orchestrator-neon'],
  ['neon-orchestrator-low', 'gemini-4-neon-low'],
  ['neon_orchestrator_low', 'gemini-4-neon-low'],
  ['orchestrator-neon', 'gemini-pro-orchestrator-neon']
]);

function normalizeAntigravityModelId(modelId) {
  const raw = String(modelId || '').trim().toLowerCase();
  if (!raw) return '';
  const underscore = raw.replace(/[\s_-]+/g, '_');
  if (ANTIGRAVITY_MODEL_ALIASES.has(underscore)) return ANTIGRAVITY_MODEL_ALIASES.get(underscore);
  const hyphen = raw.replace(/[\s_-]+/g, '-');
  if (ANTIGRAVITY_MODEL_ALIASES.has(hyphen)) return ANTIGRAVITY_MODEL_ALIASES.get(hyphen);
  return hyphen;
}

function isSupportedAntigravityModel(modelId) {
  const normalized = normalizeAntigravityModelId(modelId);
  if (!normalized) return false;
  if (STANDALONE_ANTIGRAVITY_MODELS.has(normalized)) return true;
  const match = /^(.*)-(low|medium|high|xhigh)$/.exec(normalized);
  if (match && MODEL_EFFORT_VARIANTS.get(match[1])?.has(match[2])) return true;
  return MODEL_EFFORT_VARIANTS.has(normalized);
}

function listSupportedAntigravityModels() {
  const models = [];
  for (const [base, efforts] of MODEL_EFFORT_VARIANTS.entries()) {
    for (const effort of efforts) models.push(`${base}-${effort}`);
  }
  for (const model of STANDALONE_ANTIGRAVITY_MODELS) models.push(model);
  return models;
}

function resolveModelEffort(model, effort) {
  const normalized = normalizeAntigravityModelId(model);
  if (STANDALONE_ANTIGRAVITY_MODELS.has(normalized)) {
    return { model: normalized, passEffort: false };
  }
  const match = /^(.*)-(low|medium|high|xhigh)$/.exec(normalized);
  const variants = match && MODEL_EFFORT_VARIANTS.get(match[1]);
  if (!variants) return { model: normalized || model, passEffort: true };
  if (!variants.has(effort)) {
    const error = new Error(`The selected Antigravity model does not support the ${effort} reasoning level.`);
    error.category = 'model_unavailable';
    throw error;
  }
  return { model: `${match[1]}-${effort}`, passEffort: false };
}

function isAuthRequiredOutput(text) {
  if (typeof text !== 'string' || !text) return false;
  return /authentication required|you are currently not signed in|starting oauth authentication flow|accounts\.google\.com|silent auth failed|not authenticated|not logged into antigravity/i.test(text);
}

class AntigravityCliAdapter {
  constructor(options = {}) {
    this.command = options.command || path.join(os.homedir(), '.local/bin/agy');
    this.projectRoot = path.resolve(options.projectRoot || path.join(__dirname, '../..'));
    this.spawn = options.spawn || spawn;
    this.dataDir = path.resolve(options.dataDir || path.join(os.homedir(), '.my-codex'));
    this.homeDir = options.homeDir || os.homedir();
    this.stateFile = options.stateFile || path.join(this.dataDir, 'provider-conversations.json');
    this.timeoutMs = options.timeoutMs || 10 * 60 * 1000;
    this.quotaTimeoutMs = options.quotaTimeoutMs || 30 * 1000;
    this.conversations = this._loadConversations();
    this.authenticationFailures = new Map();
    this.onAuthenticationRequired = options.onAuthenticationRequired || null;
  }

  markAuthenticationFailure(tier, message = 'Antigravity Google 로그인이 필요합니다. (authentication required)') {
    const id = String(tier?.id || 'antigravity-flash-med');
    this.authenticationFailures.set(id, String(message).slice(0, 500));
    try {
      this.onAuthenticationRequired?.({ tier: tier || { id, provider: 'antigravity-cli' }, message });
    } catch (_) {}
  }

  clearAuthenticationFailure(tier = null) {
    if (tier?.id) {
      this.authenticationFailures.delete(String(tier.id));
    } else {
      this.authenticationFailures.clear();
    }
  }

  getReadiness(tier) {
    const hasCli = typeof this.command === 'string' && (fs.existsSync(this.command) || this.spawn !== spawn);
    const id = String(tier?.id || 'antigravity-flash-med');
    const authFailure = this.authenticationFailures.get(id);
    const connected = hasCli && !authFailure;
    return {
      available: hasCli,
      connected,
      authenticationRequired: Boolean(authFailure),
      message: authFailure ? (authFailure || 'Antigravity Google 로그인이 필요합니다. 브라우저에서 로그인 후 [로그인 확인 및 재개]를 눌러주세요.')
        : !hasCli ? 'Antigravity CLI (agy)가 설치되어 있지 않습니다.'
        : '실행 경로 연결됨'
    };
  }

  async verifyAuthentication(tier = null, { timeoutMs = 25000 } = {}) {
    const id = String(tier?.id || 'antigravity-flash-med');
    const hasCli = fs.existsSync(this.command);
    if (!hasCli) {
      return { ok: false, connected: false, message: 'Antigravity CLI (agy)를 찾을 수 없습니다.' };
    }
    return new Promise(resolve => {
      let child;
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = result => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        try { child?.kill('SIGTERM'); } catch (_) {}
        const message = 'Antigravity 로그인 확인 대기 시간이 초과되었습니다.';
        this.markAuthenticationFailure(tier, message);
        finish({ ok: false, connected: false, message });
      }, timeoutMs);

      try {
        child = this.spawn(this.command, ['--print', '/usage', '--output-format', 'json'], {
          cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe']
        });
      } catch (err) {
        finish({ ok: false, connected: false, message: `CLI 실행 오류: ${err.message}` });
        return;
      }

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        stdout += chunk;
        if (isAuthRequiredOutput(chunk)) {
          try { child.kill('SIGTERM'); } catch (_) {}
          const message = 'Google 계정 로그인이 아직 완료되지 않았습니다. 브라우저에서 계정을 선택해 로그인을 완료해 주세요.';
          this.markAuthenticationFailure(tier, message);
          finish({ ok: false, connected: false, message });
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => {
        stderr += chunk;
        if (isAuthRequiredOutput(chunk)) {
          try { child.kill('SIGTERM'); } catch (_) {}
          const message = 'Google 계정 로그인이 아직 완료되지 않았습니다. 브라우저에서 계정을 선택해 로그인을 완료해 주세요.';
          this.markAuthenticationFailure(tier, message);
          finish({ ok: false, connected: false, message });
        }
      });
      child.on('error', err => {
        finish({ ok: false, connected: false, message: `실행 실패: ${err.message}` });
      });
      child.on('close', code => {
        if (settled) return;
        if (isAuthRequiredOutput(stdout) || isAuthRequiredOutput(stderr)) {
          const message = 'Google 계정 로그인이 아직 완료되지 않았습니다. 브라우저에서 계정을 선택해 로그인을 완료해 주세요.';
          this.markAuthenticationFailure(tier, message);
          finish({ ok: false, connected: false, message });
          return;
        }
        if (code === 0) {
          try {
            const parsed = JSON.parse(stdout);
            if (parsed.status === 'SUCCESS') {
              this.clearAuthenticationFailure(tier);
              finish({ ok: true, connected: true, message: 'Antigravity Google 계정 로그인이 정상 확인되었습니다.', data: parsed });
              return;
            }
          } catch (_) {}
        }
        const message = 'Antigravity 로그인 상태를 확인할 수 없습니다. 브라우저에서 로그인을 완료한 후 다시 시도해 주세요.';
        this.markAuthenticationFailure(tier, message);
        finish({ ok: false, connected: false, message });
      });
    });
  }

  async readQuota(tier) {
    const id = String(tier?.id || 'antigravity-flash-med');
    if (this.authenticationFailures.has(id)) return null;
    const output = await this._runReadOnlyUsage(tier);
    return parseUsageForTier(output, tier);
  }

  _runReadOnlyUsage(tier = null) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = this.spawn(this.command, ['--print', '/usage', '--output-format', 'json'], {
          cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe']
        });
      } catch (error) {
        reject(error);
        return;
      }

      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error); else resolve(result);
      };
      const checkAuth = chunk => {
        if (isAuthRequiredOutput(chunk)) {
          try { child.kill('SIGTERM'); } catch (_) {}
          const message = 'Antigravity Google 로그인이 필요합니다. (authentication required)';
          this.markAuthenticationFailure(tier, message);
          const error = new Error(message);
          error.category = 'authentication';
          error.authenticationRequired = true;
          finish(error);
          return true;
        }
        return false;
      };
      const timer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch (_) {}
        finish(new Error('Antigravity 한도 조회 시간이 초과됐습니다.'));
      }, this.quotaTimeoutMs);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        stdout += chunk;
        if (checkAuth(chunk)) return;
        if (stdout.length > 256 * 1024) {
          try { child.kill('SIGTERM'); } catch (_) {}
          finish(new Error('Antigravity 한도 응답 크기가 제한을 넘었습니다.'));
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => {
        stderr += chunk;
        if (checkAuth(chunk)) return;
      });
      child.on('error', () => finish(new Error('Antigravity 한도 조회 CLI를 실행할 수 없습니다.')));
      child.on('close', code => {
        if (settled) return;
        if (checkAuth(stdout) || checkAuth(stderr)) return;
        if (code !== 0) {
          finish(new Error('Antigravity 한도 조회에 실패했습니다.'));
          return;
        }
        try {
          const parsed = JSON.parse(stdout);
          if (parsed.status !== 'SUCCESS' || parsed.command?.name !== 'usage') throw new Error();
          finish(null, parsed);
        } catch (_) {
          finish(new Error('Antigravity 한도 응답 형식을 확인할 수 없습니다.'));
        }
      });
    });
  }

  async call(tier, history, hooks = {}, context = {}) {
    const id = String(tier?.id || 'antigravity-flash-med');
    if (this.authenticationFailures.has(id)) {
      const error = new Error('Antigravity Google 계정 로그인이 필요하여 일시 중지되었습니다. 브라우저에서 로그인 완료 후 [로그인 확인 및 재개]를 눌러주세요.');
      error.category = 'authentication';
      error.authenticationRequired = true;
      throw error;
    }

    const noTools = context.toolProfile === 'no-tools' || context.allowedTools?.length === 0;
    const saved = !noTools && context.sessionId ? this.conversations[context.sessionId] : null;
    const currentHistory = saved ? history.slice(-1) : history;
    const prompt = formatHistory(currentHistory);
    if (!prompt.trim()) throw new Error('Antigravity에 보낼 대화 내용이 없습니다.');

    const sessionId = context.sessionId;
    const reasoningEffort = parseReasoningEffort(context.reasoningEffort);
    if (!reasoningEffort) throw new Error('지원하지 않는 추론 강도입니다.');
    const resolvedModel = resolveModelEffort(tier?.model, reasoningEffort);
    const workspaceDir = typeof context.workspaceDir === 'string' && path.isAbsolute(context.workspaceDir)
      ? path.resolve(context.workspaceDir)
      : null;
    const ownership = context.taskOwnershipContext;
    const taskScopedExecution = ownership?.origin === 'only-chat-internal'
      && typeof ownership.originHostId === 'string' && typeof ownership.taskKey === 'string'
      && typeof ownership.ownerChatId === 'string' && ownership.repositoryPath === workspaceDir
      && Array.isArray(ownership.allowedPaths) && ownership.allowedPaths.length > 0
      && Array.isArray(context.allowedTools) && context.allowedTools.length > 0;
    const taskScopedWrite = taskScopedExecution && context.allowedTools.some(name => ['write_file', 'edit_file', 'apply_patch'].includes(name));
    const workspaceWriteApproved = taskScopedWrite;
    const browserBridge = noTools ? null : context.embeddedThreefMcp;
    const cliWorkspace = createCliWorkspace(browserBridge, noTools ? null : {
      workspaceDir, sessionId, writeApproved: workspaceWriteApproved, serverRoot: this.projectRoot,
      dataDir: this.dataDir, taskOwnershipContext: taskScopedExecution ? ownership : null, allowedTools: context.allowedTools || [],
      taskToolBridge: context.taskToolBridge || null
    });
    const allowedServers = new Set(cliWorkspace.mcpServerNames);
    const deniedMcpRules = cliWorkspace.mcpServerNames.length === 0
      ? ['mcp(*)']
      : discoverUserMcpServerNames(this.homeDir)
        .filter(name => !allowedServers.has(name))
        .map(name => `mcp(${name}/*)`);
    const args = [
      '--agent', cliWorkspace.agentName,
      '--settings', JSON.stringify({
        toolPermission: 'request-review',
        permissions: {
          allow: [...(browserBridge ? ['mcp(onlychat-3f/*)'] : []), ...(cliWorkspace.workspaceTools?.allowed || [])],
          deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', ...deniedMcpRules]
        }
      }),
      '--print', prompt,
      '--output-format', 'stream-json',
      '--print-timeout', `${Math.ceil(this.timeoutMs / 1000)}s`
    ];
    if (resolvedModel.model) args.push('--model', resolvedModel.model);
    if (resolvedModel.passEffort) args.push('--effort', reasoningEffort);
    if (saved?.provider === 'antigravity-cli' && saved.model === (tier?.model || '')) {
      args.push('--conversation', saved.conversationId);
    }

    try {
      const result = await this._run(args, cliWorkspace.directory, hooks, {}, context.signal, context, tier);
      this.clearAuthenticationFailure(tier);
      if (!noTools && result.conversationId && sessionId) {
        this.conversations[sessionId] = {
          provider: 'antigravity-cli',
          model: tier?.model || '',
          conversationId: result.conversationId
        };
        this._saveConversations();
      }
      return { content: result.response, toolCalls: [] };
    } catch (error) {
      if (error?.category === 'authentication' || isAuthRequiredOutput(error?.message)) {
        error.category = 'authentication';
        error.authenticationRequired = true;
        this.markAuthenticationFailure(tier, error.message);
      }
      throw error;
    } finally {
      fs.rmSync(cliWorkspace.directory, { recursive: true, force: true });
    }
  }

  _run(args, cwd, hooks, extraEnv = {}, signal = null, context = {}, tier = null) {
    return new Promise((resolve, reject) => {
      const { env: isolatedEnv, createdProfileDir, isolatedReady } = prepareIsolatedEnv({
        baseEnv: process.env,
        protectedDirs: getProtectedSessionDirs([this.dataDir])
      });
      const cleanupProfile = () => {
        if (!createdProfileDir) return;
        try { fs.rmSync(createdProfileDir, { recursive: true, force: true }); } catch (_) {}
      };
      if (!isolatedReady) {
        cleanupProfile();
        const err = new Error('안전한 격리 실행 경로가 없어 적용을 중단했습니다: 검증된 임시 격리 프로필을 생성할 수 없습니다.');
        err.code = 'EISOLATED_PROFILE';
        reject(err);
        return;
      }
      let child;
      try {
        child = this.spawn(this.command, args, {
          cwd: cwd || process.cwd(),
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...isolatedEnv,
            ...extraEnv
          }
        });
      } catch (error) {
        cleanupProfile();
        reject(error);
        return;
      }

      let stdoutBuffer = '';
      let stderr = '';
      let finalResult = null;
      let streamedText = '';
      const activeTools = new Map();
      let settled = false;
      let pendingCloseCode = null;
      let activeToolSettlementTimer = null;

      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (activeToolSettlementTimer) clearTimeout(activeToolSettlementTimer);
        signal?.removeEventListener('abort', onAbort);
        cleanupProfile();
        if (error) {
          for (const call of activeTools.values()) {
            try { hooks.onToolEnd?.({ call, result: { error: error.message } }); } catch (_) {}
          }
          activeTools.clear();
          reject(error);
        } else {
          for (const call of activeTools.values()) {
            try { hooks.onToolEnd?.({ call, result: { error: 'Antigravity CLI ended before the tool returned a terminal event.' } }); } catch (_) {}
          }
          activeTools.clear();
          resolve(result);
        }
      };

      const checkAuth = chunk => {
        if (isAuthRequiredOutput(chunk)) {
          try { child.kill('SIGTERM'); } catch (_) {}
          const message = 'Antigravity Google 로그인이 필요합니다. (authentication required)';
          this.markAuthenticationFailure(tier, message);
          const error = new Error(message);
          error.category = 'authentication';
          error.authenticationRequired = true;
          finish(error);
          return true;
        }
        return false;
      };

      const emitHook = (name, payload) => {
        try {
          hooks[name]?.(payload);
          return true;
        } catch (error) {
          try { child.kill('SIGTERM'); } catch (_) {}
          finish(error instanceof Error ? error : new Error(String(error || `${name} callback failed`)));
          return false;
        }
      };

      const checkProcessClose = () => {
        if (settled || pendingCloseCode === null) return;
        if (activeTools.size > 0) return;
        if (activeToolSettlementTimer) {
          clearTimeout(activeToolSettlementTimer);
          activeToolSettlementTimer = null;
        }
        const code = pendingCloseCode;
        if (code !== 0 || finalResult?.status !== 'SUCCESS') {
          const message = finalResult?.error || stderr.trim() || `Antigravity CLI 종료 코드 ${code}`;
          if (isAuthRequiredOutput(message)) {
            checkAuth(message);
            return;
          }
          finish(new Error(message));
          return;
        }
        const response = typeof finalResult.response === 'string' ? finalResult.response.trim() : '';
        if (response && !streamedText && !emitHook('onMessageDelta', response)) return;
        finish(null, { response, conversationId: finalResult.conversation_id || null });
      };
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        finish(new Error('Antigravity CLI 응답 시간이 초과됐습니다.'));
      }, this.timeoutMs);
      const onAbort = () => {
        child.kill('SIGTERM');
        const error = new Error('Only Chat client disconnected.');
        error.name = 'AbortError';
        finish(error);
      };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        if (settled) return;
        if (checkAuth(chunk)) return;
        stdoutBuffer += chunk;
        let newline;
        while ((newline = stdoutBuffer.indexOf('\n')) !== -1) {
          const line = stdoutBuffer.slice(0, newline).trim();
          stdoutBuffer = stdoutBuffer.slice(newline + 1);
          if (!line) continue;
          let event;
          try { event = JSON.parse(line); } catch (_) { continue; }
          if (event.event === 'step_update' && event.step_update?.step_type === 'agent_response') {
            const delta = event.step_update.text_delta || '';
            streamedText += delta;
            if (delta && !emitHook('onMessageDelta', delta)) return;
          } else if (event.event === 'step_update' && event.step_update?.step_type === 'tool') {
            const step = event.step_update;
            const info = step.tool_info || {};
            const normalized = normalizeAntigravityToolCall(step.tool_name || info.name || 'tool', info, context);
            const call = {
              id: `${step.conversation_id || 'agy'}:${step.step_index}`,
              name: normalized.name,
              args: normalized.args,
              nativeProviderEvent: true
            };
            const key = call.id;
            if (step.state === 'ACTIVE' && !activeTools.has(key)) {
              activeTools.set(key, call);
              if (!emitHook('onToolStart', call)) return;
            } else if (step.state === 'DONE') {
              if (!activeTools.has(key) && !emitHook('onToolStart', call)) return;
              const output = typeof info.output === 'string' ? info.output : '';
              if (output && !emitHook('onToolOutput', { type: 'stdout', text: output })) return;
              const result = normalizeAntigravityToolResult(call, info);
              activeTools.delete(key);
              if (!emitHook('onToolEnd', { call, result })) return;
              checkProcessClose();
            }
          } else if (event.event === 'result') {
            finalResult = event.result || null;
          }
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => {
        if (checkAuth(chunk)) return;
        stderr = (stderr + chunk).slice(-8000);
      });
      child.on('error', error => finish(error));
      child.on('close', code => {
        if (stdoutBuffer.trim()) {
          try {
            const event = JSON.parse(stdoutBuffer);
            if (event.event === 'result') finalResult = event.result || null;
          } catch (_) {}
        }
        pendingCloseCode = code;
        if (activeTools.size > 0) {
          activeToolSettlementTimer = setTimeout(() => {
            checkProcessClose();
            if (!settled) {
              const message = finalResult?.error || stderr.trim() || `Antigravity CLI 종료 코드 ${code}`;
              if (isAuthRequiredOutput(message)) {
                checkAuth(message);
                return;
              }
              if (code !== 0 || finalResult?.status !== 'SUCCESS') {
                finish(new Error(message));
              } else {
                finish(null, { response: typeof finalResult.response === 'string' ? finalResult.response.trim() : '', conversationId: finalResult.conversation_id || null });
              }
            }
          }, 100);
          return;
        }
        checkProcessClose();
      });
    });
  }

  _loadConversations() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  _saveConversations() {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true, mode: 0o700 });
    const temporary = `${this.stateFile}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(this.conversations), { mode: 0o600 });
      fs.renameSync(temporary, this.stateFile);
      fs.chmodSync(this.stateFile, 0o600);
    } finally {
      try { fs.unlinkSync(temporary); } catch (_) {}
    }
  }
}

module.exports = { AntigravityCliAdapter, formatHistory, parseUsageForTier, resolveModelEffort, normalizeAntigravityModelId, isSupportedAntigravityModel, listSupportedAntigravityModels, embeddedThreefSettings, workspaceMcpSettings, createCliWorkspace, discoverUserMcpServerNames, normalizeAntigravityToolCall, normalizeAntigravityToolResult, isAuthRequiredOutput };
