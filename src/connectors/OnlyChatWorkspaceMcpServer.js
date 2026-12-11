'use strict';

const readline = require('node:readline');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const os = require('node:os');
const { TaskRegistryStore } = require('../core/TaskRegistryStore.js');
const { runOwnedFileMutation } = require('../core/FileMutationGate.js');

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_OUTPUT_BYTES = 8 * 1024;
const SECRET_NAME = /(?:^|\/)(?:\.env(?:\.[^/]*)?|[^/]*(?:auth|credential|secret|token|cookie)[^/]*\.(?:json|ya?ml|txt)|[^/]+\.(?:pem|key|p12|pfx))$/i;

const readTool = {
  name: 'workspace_file_read',
  description: 'Read a UTF-8 regular file under Only Chat’s selected workspace. Always pass path. For long files, pass start_line and end_line to read a focused excerpt (maximum 400 lines per call); omit them only for a short file. Without max_bytes, returned text is limited to 8 KiB; set max_bytes for a larger result. Example: {"path":"src/example.js","start_line":40,"end_line":100,"max_bytes":12000}. Secret-like files and symlinks are rejected.',
  inputSchema: { type: 'object', properties: { path: { type: 'string', minLength: 1, maxLength: 256 }, start_line: { type: 'integer', minimum: 1 }, end_line: { type: 'integer', minimum: 1 }, max_bytes: { type: 'integer', minimum: 1, maximum: MAX_OUTPUT_BYTES } }, required: ['path'], additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
};
const editTool = {
  name: 'workspace_file_edit',
  description: 'Edit one exact, unique text occurrence in a regular file. Pass {"path":"src/example.js","target":"literal text copied from workspace_file_read","replacement":"exact replacement text"}; do not pass a patch or diff. Requires an active BigBrother task card, matching owner and repository, exact allowed path, and an unchanged hash snapshot.',
  inputSchema: { type: 'object', properties: {
    path: { type: 'string', minLength: 1, maxLength: 256, description: 'Exact task-owned workspace-relative file path.' },
    target: { type: 'string', minLength: 1, maxLength: 100000, description: 'Unique literal substring copied verbatim from a successful workspace_file_read result. Do not send a patch, diff, or description.' },
    replacement: { type: 'string', maxLength: 100000, description: 'Exact text that replaces the one target occurrence; an empty string deletes only that occurrence.' }
  }, required: ['path', 'target', 'replacement'], additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
};
const createTool = {
  name: 'workspace_file_create',
  description: 'Create a UTF-8 file without overwriting an existing file. Requires an active BigBrother task card, matching owner and repository, exact allowed path, and an unchanged hash snapshot.',
  inputSchema: { type: 'object', properties: { path: { type: 'string', minLength: 1, maxLength: 256 }, content: { type: 'string', maxLength: 100000 } }, required: ['path', 'content'], additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
};
const checkTool = {
  name: 'workspace_check',
  description: 'Run one bounded project check with a fixed executable and arguments; arbitrary shell commands are rejected. Preferred form: {"kind":"node-test","path":"tests/file.test.js"} or {"kind":"commit-slice","paths":["src/example.js","tests/example.test.js"],"message":"task-commit"} (use paths, not path, and include only task-owned paths). Fixed command aliases are also accepted: "node --test tests/file.test.js", "node --check src/file.js", "flutter test test/file_test.dart", "flutter analyze lib/file.dart", "dart analyze lib/file.dart", "swiftc -parse ios/File.swift", "git diff --check", or "agent-coord commit-slice --repo . --paths <task-owned existing paths> -m <single-token-message>". Every file check or commit-slice must use exact existing task-owned paths; diff checks only the task card paths.',
  inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: ['syntax', 'node-test', 'flutter-test', 'flutter-analyze', 'dart-analyze', 'swift-parse', 'diff', 'commit-slice'] }, path: { type: 'string', maxLength: 256 }, paths: { type: 'array', minItems: 1, maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 256 } }, message: { type: 'string', minLength: 1, maxLength: 128 }, command: { type: 'string', maxLength: 512 } }, anyOf: [{ required: ['kind'] }, { required: ['command'] }], additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
};

const SAFE_COMMAND_TOKEN = /^[^\s;&|<>$`()'"\\]+$/u;
const SAFE_COMMIT_MESSAGE_TOKEN = /^[A-Za-z0-9._:/-]+$/u;

function isExecutableFile(candidatePath, platform = process.platform) {
  if (typeof candidatePath !== 'string' || !candidatePath) return false;
  try {
    const stat = fs.statSync(candidatePath);
    if (!stat.isFile()) return false;
    if (platform !== 'win32') fs.accessSync(candidatePath, fs.constants.X_OK);
    return true;
  } catch (_) {
    return false;
  }
}

function resolveAgentCoordPath(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const homeDir = options.homeDir || os.homedir();
  const explicit = options.agentCoordPath || env.ONLY_CHAT_AGENT_COORD_BIN || env.AGENT_COORD_BIN;
  if (typeof explicit === 'string' && explicit.trim()) {
    const trimmed = explicit.trim();
    if (path.isAbsolute(trimmed) && isExecutableFile(trimmed, platform)) return trimmed;
  }
  const executableNames = platform === 'win32'
    ? ['agent-coord.exe', 'agent-coord.cmd', 'agent-coord.bat', 'agent-coord']
    : ['agent-coord'];
  const pathDelimiter = platform === 'win32' ? ';' : ':';
  const rawPath = typeof env.PATH === 'string' ? env.PATH : (typeof env.Path === 'string' ? env.Path : '');
  const pathDirs = rawPath
    .split(pathDelimiter)
    .map(item => item.trim())
    .filter(item => item && path.isAbsolute(item));
  const standardDirs = platform === 'win32'
    ? [
      ...(homeDir ? [path.join(homeDir, '.local', 'bin'), path.join(homeDir, 'bin')] : []),
      ...(typeof env.APPDATA === 'string' && path.isAbsolute(env.APPDATA) ? [path.join(env.APPDATA, 'npm')] : [])
    ]
    : [
      ...(homeDir ? [
        path.join(homeDir, '.codex', 'bin'),
        path.join(homeDir, '.local', 'bin'),
        path.join(homeDir, 'bin'),
        path.join(homeDir, '.cargo', 'bin'),
        path.join(homeDir, '.npm-global', 'bin')
      ] : []),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin'
    ];
  const seenDirs = new Set();
  for (const dir of [...pathDirs, ...standardDirs]) {
    if (!dir || seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    for (const name of executableNames) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return 'agent-coord';
}

function editTargetValidationError(reason) {
  const notFound = reason === 'not_found';
  const error = new Error(notFound ? 'Target string not found' : 'Target string must occur exactly once');
  error.code = notFound ? 'EDIT_TARGET_NOT_FOUND' : 'EDIT_TARGET_NOT_UNIQUE';
  error.preWrite = true;
  error.toolFailure = Object.freeze({ type: 'EDIT_TARGET_VALIDATION', version: 1, reason: notFound ? 'not_found' : 'not_unique' });
  return error;
}

function normalizeWorkspaceCheckArguments(args) {
  if (typeof args.command !== 'string') return args;
  const command = args.command;
  let normalized = null;
  const fixedCommands = [
    [/^node --test ([^\s;&|<>$`()'"\\]+)$/u, 'node-test'],
    [/^node --check ([^\s;&|<>$`()'"\\]+)$/u, 'syntax'],
    [/^flutter test ([^\s;&|<>$`()'"\\]+)$/u, 'flutter-test'],
    [/^flutter analyze ([^\s;&|<>$`()'"\\]+)$/u, 'flutter-analyze'],
    [/^dart analyze ([^\s;&|<>$`()'"\\]+)$/u, 'dart-analyze'],
    [/^swiftc -parse ([^\s;&|<>$`()'"\\]+)$/u, 'swift-parse']
  ];
  for (const [pattern, kind] of fixedCommands) {
    const match = pattern.exec(command);
    if (match) { normalized = { kind, path: match[1] }; break; }
  }
  if (!normalized && command === 'git diff --check') normalized = { kind: 'diff' };
  if (!normalized) {
    const commitSliceMatch = /^agent-coord commit-slice --repo \. --paths (.+) -m ([^\s;&|<>$`()'"\\]+)$/u.exec(command);
    if (commitSliceMatch) {
      const paths = commitSliceMatch[1].split(' ');
      const message = commitSliceMatch[2];
      if (paths.length > 0 && paths.every(item => SAFE_COMMAND_TOKEN.test(item) && !item.startsWith('-'))
        && SAFE_COMMIT_MESSAGE_TOKEN.test(message) && !message.startsWith('-')) {
        normalized = { kind: 'commit-slice', paths, message };
      }
    }
  }
  if (!normalized) throw new Error('Unsupported workspace_check command. Use one exact fixed check form from the tool description.');
  const extraStructuredFields = Object.keys(args).filter(key => key !== 'command');
  if (!extraStructuredFields.length) return normalized;
  if (normalized.kind === 'commit-slice') {
    if (extraStructuredFields.some(key => !['kind', 'paths', 'message'].includes(key))
      || (args.kind !== undefined && args.kind !== 'commit-slice')
      || (args.message !== undefined && args.message !== normalized.message)
      || (args.paths !== undefined && (!Array.isArray(args.paths) || args.paths.length !== normalized.paths.length || args.paths.some((item, index) => item !== normalized.paths[index])))) {
      throw new Error('workspace_check command conflicts with kind/path.');
    }
    return normalized;
  }
  if (extraStructuredFields.some(key => !['kind', 'path'].includes(key))
    || args.kind !== normalized.kind || args.path !== normalized.path) {
    throw new Error('workspace_check command conflicts with kind/path.');
  }
  return normalized;
}

function createServer(options = {}) {
  const workspaceInput = options.workspaceDir || process.env.ONLY_CHAT_WORKSPACE_DIR || '';
  if (!workspaceInput) throw new Error('Only Chat workspace tools are not configured.');
  const workspaceDir = fs.realpathSync(path.resolve(workspaceInput));
  const sessionId = String(options.sessionId || process.env.ONLY_CHAT_SESSION_ID || '');
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(sessionId)) throw new Error('Only Chat session identity is unavailable.');
  let taskOwnershipContext = options.taskOwnershipContext || null;
  const rawTaskContext = process.env.ONLY_CHAT_TASK_OWNERSHIP_CONTEXT;
  if (!taskOwnershipContext && typeof rawTaskContext === 'string' && rawTaskContext.length <= 16_384) {
    try { taskOwnershipContext = JSON.parse(rawTaskContext); } catch (_) {}
  }
  const hasTaskOwnership = taskOwnershipContext?.origin === 'only-chat-internal'
    && typeof taskOwnershipContext.originHostId === 'string'
    && typeof taskOwnershipContext.taskKey === 'string'
    && typeof taskOwnershipContext.ownerChatId === 'string'
    && taskOwnershipContext.repositoryPath === workspaceDir
    && Array.isArray(taskOwnershipContext.allowedPaths) && taskOwnershipContext.allowedPaths.length > 0
    && Array.isArray(taskOwnershipContext.allowedTools);
  const allowedTaskTools = new Set(taskOwnershipContext?.allowedTools || []);
  const taskWriteApproval = (options.writeApproved === true || process.env.ONLY_CHAT_WRITE_APPROVED === '1') && hasTaskOwnership;
  const taskReadApproved = hasTaskOwnership && allowedTaskTools.has('read_file');
  const writeApproved = taskWriteApproval && ['write_file', 'edit_file', 'apply_patch'].some(name => allowedTaskTools.has(name));
  const checkApproved = hasTaskOwnership && (allowedTaskTools.has('exec_command') || allowedTaskTools.has('bash'));
  const taskRegistryStore = options.taskRegistryStore || (writeApproved || checkApproved
    ? new TaskRegistryStore({ dataDir: options.dataDir || process.env.ONLY_CHAT_DATA_DIR || path.join(os.homedir(), '.my-codex') })
    : null);
  const nodePath = options.nodePath || process.execPath;
  const resolveAgentCoord = () => resolveAgentCoordPath({
    agentCoordPath: options.agentCoordPath,
    env: options.env,
    platform: options.platform,
    homeDir: options.homeDir
  });
  const run = options.run || runProcess;
  const tools = hasTaskOwnership
    ? [...(allowedTaskTools.has('read_file') ? [readTool] : []),
      ...(writeApproved && (allowedTaskTools.has('edit_file') || allowedTaskTools.has('apply_patch')) ? [editTool] : []),
      ...(writeApproved && allowedTaskTools.has('write_file') ? [createTool] : []),
      ...(checkApproved ? [checkTool] : [])]
    : [readTool];
  const owner = `onlychat-${crypto.createHash('sha256').update(sessionId).digest('hex').slice(0, 20)}`;

  function resolveFile(value, allowMissing = false) {
    if (typeof value !== 'string' || !value || value.length > 256 || value.includes('\\') || value.includes('\0') || path.isAbsolute(value)) {
      throw new Error('Workspace paths must be normalized relative file paths.');
    }
    const parts = value.split('/');
    if (parts.some(part => !part || part === '.' || part === '..') || parts.includes('.git')) throw new Error('Workspace paths cannot traverse directories or address .git.');
    const relative = parts.join('/');
    if (SECRET_NAME.test(relative)) throw new Error('Secret-like files are not available through Only Chat workspace tools.');
    let current = workspaceDir;
    for (let index = 0; index < parts.length; index += 1) {
      current = path.join(current, parts[index]);
      try {
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink()) throw new Error('Workspace tools do not follow symbolic links.');
        if (index < parts.length - 1 && !stat.isDirectory()) throw new Error('Workspace path parent is not a directory.');
        if (index === parts.length - 1 && !stat.isFile()) throw new Error('Workspace target must be a regular file.');
        if (index === parts.length - 1 && stat.nlink > 1) throw new Error('Workspace tools reject hard-linked files.');
      } catch (error) {
        if (error.code === 'ENOENT' && allowMissing && index === parts.length - 1) continue;
        if (error.code === 'ENOENT') throw new Error('Workspace file or parent directory does not exist.');
        throw error;
      }
    }
    const parent = fs.realpathSync(path.dirname(current));
    const parentRelative = path.relative(workspaceDir, parent);
    if (parentRelative === '..' || parentRelative.startsWith(`..${path.sep}`) || path.isAbsolute(parentRelative)) throw new Error('Workspace path resolves outside the selected workspace.');
    return { fullPath: current, relative };
  }

  function assertWrite(name, capability) {
    if (!writeApproved || !taskRegistryStore || !allowedTaskTools.has(capability)) {
      throw new Error(`${name} requires the '${capability}' capability on a validated BigBrother task card.`);
    }
  }

  function assertRead(relative) {
    if (!hasTaskOwnership) return;
    if (!taskReadApproved) throw new Error("workspace_file_read requires the 'read_file' capability on a validated BigBrother task card.");
    if (!taskOwnershipContext.allowedPaths.includes(relative)) {
      throw new Error('workspace_file_read requires an exact path listed on the BigBrother task card.');
    }
  }

  function ownedMutation(relative, operation) {
    return runOwnedFileMutation({ strict: true, context: taskOwnershipContext, store: taskRegistryStore,
      filePaths: [path.join(workspaceDir, relative)], operation });
  }

  async function invoke(name, args = {}) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be an object.');
    if (name === 'workspace_file_read') {
      if (Object.keys(args).some(key => !['path', 'start_line', 'end_line', 'max_bytes'].includes(key))) throw new Error('Unsupported workspace_file_read arguments.');
      const maxBytes = args.max_bytes ?? DEFAULT_OUTPUT_BYTES;
      if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_OUTPUT_BYTES) throw new Error(`max_bytes must be between 1 and ${MAX_OUTPUT_BYTES}.`);
      const { fullPath, relative } = resolveFile(args.path);
      assertRead(relative);
      const stat = fs.statSync(fullPath);
      if (stat.size > MAX_FILE_BYTES) throw new Error('Workspace file is too large; request a smaller source file.');
      const lines = fs.readFileSync(fullPath, 'utf8').split('\n');
      const start = args.start_line ?? 1;
      const end = args.end_line ?? Math.min(lines.length, start + 99);
      if (!Number.isInteger(start) || !Number.isInteger(end) || end < start || end - start > 399) throw new Error('Read ranges are limited to 400 lines.');
      const content = lines.slice(start - 1, end).join('\n');
      let boundedContent = content;
      const totalBytes = Buffer.byteLength(content);
      if (totalBytes > maxBytes) {
        boundedContent = '';
        let usedBytes = 0;
        for (const character of content) {
          const characterBytes = Buffer.byteLength(character);
          if (usedBytes + characterBytes > maxBytes) break;
          boundedContent += character;
          usedBytes += characterBytes;
        }
      }
      return { path: relative, startLine: start, endLine: Math.min(end, lines.length), totalLines: lines.length,
        content: boundedContent, ...(totalBytes > maxBytes ? { truncated: true, totalBytes, maxBytes } : {}) };
    }
    if (name === 'workspace_file_edit') {
      if (!allowedTaskTools.has('edit_file') && !allowedTaskTools.has('apply_patch')) {
        throw new Error("workspace_file_edit requires the 'edit_file' or 'apply_patch' capability on a validated BigBrother task card.");
      }
      if (!writeApproved || !taskRegistryStore) throw new Error('workspace_file_edit requires a validated BigBrother task card.');
      if (Object.keys(args).length !== 3 || typeof args.target !== 'string' || !args.target || typeof args.replacement !== 'string') {
        throw new Error('workspace_file_edit expects exactly {path,target,replacement}; copy a unique literal target from workspace_file_read and do not pass patch or diff.');
      }
      const { fullPath, relative } = resolveFile(args.path);
      const stat = fs.statSync(fullPath);
      if (stat.size > MAX_FILE_BYTES) throw new Error('Workspace file is too large to edit.');
      return ownedMutation(relative, () => {
        const previous = fs.readFileSync(fullPath, 'utf8');
        const first = previous.indexOf(args.target);
        if (first < 0) throw editTargetValidationError('not_found');
        if (previous.indexOf(args.target, first + args.target.length) >= 0) throw editTargetValidationError('not_unique');
        const updated = previous.slice(0, first) + args.replacement + previous.slice(first + args.target.length);
        const temporary = path.join(path.dirname(fullPath), `.onlychat-${crypto.randomBytes(8).toString('hex')}.tmp`);
        try {
          fs.writeFileSync(temporary, updated, { encoding: 'utf8', mode: stat.mode & 0o777, flag: 'wx' });
          fs.renameSync(temporary, fullPath);
        } finally { try { fs.unlinkSync(temporary); } catch (_) {} }
        return { path: relative, modified: true, bytes: Buffer.byteLength(updated) };
      });
    }
    if (name === 'workspace_file_create') {
      assertWrite(name, 'write_file');
      if (Object.keys(args).length !== 2 || typeof args.content !== 'string') throw new Error('path and content are required.');
      const { fullPath, relative } = resolveFile(args.path, true);
      if (Buffer.byteLength(args.content) > 100_000) throw new Error('New files are limited to 100 KB.');
      return ownedMutation(relative, () => {
        fs.writeFileSync(fullPath, args.content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        return { path: relative, created: true, bytes: Buffer.byteLength(args.content) };
      });
    }
    if (name === 'workspace_check') {
      if (!checkApproved || !taskRegistryStore) throw new Error('workspace_check requires a validated BigBrother task card with exec_command or bash capability.');
      if (Object.keys(args).some(key => !['kind', 'path', 'paths', 'message', 'command'].includes(key))) throw new Error('Unsupported workspace_check arguments.');
      args = normalizeWorkspaceCheckArguments(args);
      let filePaths, command, argv, timeoutMs;
      if (args.kind === 'diff' && args.path === undefined && args.paths === undefined && args.message === undefined) {
        filePaths = taskOwnershipContext.allowedPaths;
        command = '/usr/bin/git';
        argv = ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--check', '--', ...filePaths];
        timeoutMs = 10_000;
      } else if (args.kind === 'commit-slice') {
        if (args.path !== undefined || !Array.isArray(args.paths) || args.paths.length < 1 || args.paths.length > 32
          || typeof args.message !== 'string' || !args.message || args.message.length > 128
          || !SAFE_COMMIT_MESSAGE_TOKEN.test(args.message) || args.message.startsWith('-')) {
          throw new Error('commit-slice requires paths and a single-token message.');
        }
        filePaths = args.paths.map(item => resolveFile(item).relative);
        command = resolveAgentCoord();
        argv = ['commit-slice', '--repo', '.', '--paths', ...filePaths, '-m', args.message];
        timeoutMs = 30_000;
      } else {
        if (args.paths !== undefined || args.message !== undefined) throw new Error('Unsupported workspace_check arguments.');
        const { fullPath, relative } = resolveFile(args.path);
        filePaths = [relative];
        command = args.kind === 'flutter-test' ? 'flutter' : nodePath;
        timeoutMs = 300_000;
        if (args.kind === 'syntax' && relative.endsWith('.js')) argv = ['--check', fullPath];
        else if (args.kind === 'node-test' && /\.(?:test|spec)\.js$/u.test(relative)) argv = ['--test', fullPath];
        else if (args.kind === 'flutter-test' && relative.endsWith('_test.dart')) argv = ['test', fullPath];
        else if (args.kind === 'flutter-analyze' && relative.endsWith('.dart')) { command = 'flutter'; argv = ['analyze', fullPath]; }
        else if (args.kind === 'dart-analyze' && relative.endsWith('.dart')) { command = 'dart'; argv = ['analyze', fullPath]; }
        else if (args.kind === 'swift-parse' && relative.endsWith('.swift')) { command = 'swiftc'; argv = ['-parse', fullPath]; }
        else throw new Error('Check kind must match one task-owned JavaScript, Dart, or Swift file, git diff --check, or agent-coord commit-slice.');
      }
      const authorization = await taskRegistryStore.authorizeFileMutation({ ...taskOwnershipContext, filePaths });
      if (!authorization.authorized) throw new Error(`BigBrother task lease denied workspace_check: ${authorization.reason}`);
      return run(command, argv, workspaceDir, timeoutMs);
    }
    throw new Error(`Unknown Only Chat workspace tool: ${String(name)}`);
  }

  async function handle(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
    const id = message.id;
    const reply = (result, error) => error
      ? { jsonrpc: '2.0', id: id ?? null, error: { code: -32603, message: String(error.message || error) } }
      : { jsonrpc: '2.0', id, result };
    try {
      switch (message.method) {
        case 'initialize': return reply({ protocolVersion: message.params?.protocolVersion || '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'onlychat-workspace', version: '1.0.0' } });
        case 'notifications/initialized':
        case 'notifications/cancelled': return null;
        case 'ping': return reply({});
        case 'tools/list': return reply({ tools });
        case 'tools/call': {
          const result = await invoke(message.params?.name, message.params?.arguments || {});
          return reply({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError: false });
        }
        default: return id === undefined ? null : reply(null, new Error(`Unsupported method: ${String(message.method)}`));
      }
    } catch (error) {
      if (message.method === 'tools/call') {
        const failure = error?.preWrite === true && error?.toolFailure?.type === 'EDIT_TARGET_VALIDATION'
          && error.toolFailure.version === 1 && ['not_found', 'not_unique'].includes(error.toolFailure.reason)
          ? { error: String(error.message || error), preWrite: true, toolFailure: error.toolFailure }
          : null;
        return reply({ content: [{ type: 'text', text: String(error.message || error) }], ...(failure ? { structuredContent: failure } : {}), isError: true });
      }
      return reply(null, error);
    }
  }
  return { tools, invoke, handle, workspaceDir, sessionId, writeApproved };
}

function runProcess(command, args, cwd, timeoutMs) {
  return new Promise(resolve => {
    const child = spawn(command, args, { cwd, shell: false, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32') child.kill('SIGTERM');
      else {
        try { process.kill(-child.pid, 'SIGTERM'); }
        catch (error) { if (error.code !== 'ESRCH') child.kill('SIGTERM'); }
      }
    }, timeoutMs);
    child.stdout.on('data', chunk => { stdout = (stdout + chunk.toString()).slice(-MAX_OUTPUT_BYTES); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-MAX_OUTPUT_BYTES); });
    child.on('error', error => { clearTimeout(timer); resolve({ exitCode: 127, error: error.message }); });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ exitCode: timedOut ? 124 : (code ?? 1), timedOut, stdout, stderr, command: [path.basename(command), ...args.map(arg => path.relative(cwd, arg) || arg)] });
    });
  });
}

if (require.main === module) {
  const server = createServer();
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on('line', line => {
    if (Buffer.byteLength(line) > 1024 * 1024) return;
    try { void server.handle(JSON.parse(line)).then(result => { if (result) process.stdout.write(`${JSON.stringify(result)}\n`); }); }
    catch (_) { process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON-RPC message.' } })}\n`); }
  });
}

module.exports = { createServer, runProcess, resolveAgentCoordPath, readTool, editTool, createTool, checkTool };
