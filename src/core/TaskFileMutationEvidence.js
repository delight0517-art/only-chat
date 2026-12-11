'use strict';

const fs = require('node:fs');
const path = require('node:path');

const FILE_MUTATION_TOOLS = new Set(['write_file', 'edit_file', 'apply_patch']);

function parseArguments(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) { return {}; }
}

function normalizedScopedPath(root, value) {
  if (typeof value !== 'string' || !value.trim() || value.split(/[\\/]/u).includes('..')) return null;
  const absolute = path.resolve(root, value);
  const relative = path.relative(root, absolute);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  return path.posix.normalize(relative.split(path.sep).join('/'));
}

function successfulTaskFileMutationTools(records, workspaceDir, targetFiles, allowedTools) {
  if (!Array.isArray(records) || !Array.isArray(targetFiles) || !Array.isArray(allowedTools)) return [];
  let root;
  try { root = fs.realpathSync(path.resolve(workspaceDir)); } catch (_) { return []; }
  const init = records.find(record => record?.type === 'session_init');
  try {
    if (!init || fs.realpathSync(init.workspaceDir) !== root) return [];
  } catch (_) { return []; }
  const targets = new Set(targetFiles.map(value => normalizedScopedPath(root, value)).filter(Boolean));
  const allowed = new Set(allowedTools);
  const calls = new Map();
  for (const record of records) {
    if (record?.type !== 'assistant_tool_calls' || !Array.isArray(record.toolCalls)) continue;
    for (const call of record.toolCalls) {
      if (typeof call?.id !== 'string') continue;
      const queue = calls.get(call.id) || [];
      queue.push(call);
      calls.set(call.id, queue);
    }
  }
  const successful = new Set();
  for (const record of records) {
    if (record?.type !== 'tool_result' || !FILE_MUTATION_TOOLS.has(record.tool)) continue;
    const call = calls.get(String(record.tool_call_id || ''))?.shift();
    if (!call || !allowed.has(record.tool)) continue;
    const args = parseArguments(call.arguments);
    let paths = [];
    if (record.tool === 'apply_patch') {
      const patch = typeof args.patch === 'string' ? args.patch : '';
      paths = [...patch.matchAll(/^diff --git a\/([^\s]+) b\/([^\s]+)$/gmu)]
        .filter(match => match[1] === match[2]).map(match => match[2]);
    } else {
      paths = [args.path || args.file_path].filter(value => typeof value === 'string');
    }
    const normalized = paths.map(value => normalizedScopedPath(root, value));
    if (!normalized.length || normalized.some(value => !value || !targets.has(value))) continue;
    const result = record.result && typeof record.result === 'object' && !Array.isArray(record.result) ? record.result : {};
    let resultPath = typeof result.path === 'string' ? path.resolve(root, result.path) : null;
    try { if (resultPath) resultPath = fs.realpathSync(resultPath); } catch (_) { resultPath = null; }
    const resultRelative = resultPath ? path.relative(root, resultPath).split(path.sep).join('/') : null;
    const succeeded = record.tool === 'edit_file'
      ? result.modified === true && normalized.includes(resultRelative) && !result.error
      : record.tool === 'write_file'
        ? Number.isSafeInteger(result.bytes) && result.bytes >= 0 && normalized.includes(resultRelative) && !result.error
        : Number(result.exitCode) === 0 && !result.error;
    if (succeeded) successful.add(record.tool);
  }
  return [...successful];
}

module.exports = { successfulTaskFileMutationTools };
