'use strict';

const fs = require('node:fs');
const path = require('node:path');

const RESTART_PAUSED_TASKS_FILENAME = 'restart-paused-tasks.json';

function serializeTaskForRestart(task) {
  if (!task || typeof task !== 'object') return null;
  const allowedTools = Array.isArray(task.allowedTools)
    ? task.allowedTools.filter(name => typeof name === 'string' && /^[a-z][a-z0-9_]{0,63}$/i.test(name))
    : [];
  if (allowedTools.length === 0) return null;

  const resumeSessionId = typeof task.resumeSessionId === 'string' && task.resumeSessionId.trim()
    ? task.resumeSessionId.trim()
    : (typeof task.sessionId === 'string' && task.sessionId.trim() ? task.sessionId.trim() : null);

  return {
    id: String(task.id || `task_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`),
    title: typeof task.title === 'string' && task.title.trim() ? task.title : '재개된 작업',
    prompt: typeof task.prompt === 'string' && task.prompt.trim()
      ? task.prompt
      : '이전 서버 재시작 또는 재빌드 전에 일시중지된 작업입니다. 저장된 세션과 진행 상태를 이어서 완료하세요.',
    files: Array.isArray(task.targetFiles) ? [...task.targetFiles] : (Array.isArray(task.files) ? [...task.files] : []),
    allowedTools: [...new Set(allowedTools)],
    ...(task.outputContract ? { outputContract: task.outputContract } : {}),
    ...(typeof task.registryTaskKey === 'string' && task.registryTaskKey ? { registryTaskKey: task.registryTaskKey } : {}),
    ...(typeof task.managerOwnerChatId === 'string' && task.managerOwnerChatId ? { managerOwnerChatId: task.managerOwnerChatId } : {}),
    ...(typeof task.accountRouterModelSelection === 'string' ? { accountRouterModelSelection: task.accountRouterModelSelection } : {}),
    ...(typeof task.forAiProject === 'string' ? { forAiProject: task.forAiProject } : {}),
    ...(typeof task.forAiReceiptKey === 'string' ? { forAiReceiptKey: task.forAiReceiptKey } : {}),
    ...(typeof task.goalId === 'string' && task.goalId ? { goalId: task.goalId } : {}),
    ...(Number.isInteger(task.stepIndex) ? { stepIndex: task.stepIndex } : {}),
    ...(typeof task.repositoryPath === 'string' ? { repositoryPath: task.repositoryPath } : {}),
    ...(resumeSessionId ? { resumeSessionId } : {}),
    ...(typeof task.validationFeedback === 'string' && task.validationFeedback.trim()
      ? { validationFeedback: task.validationFeedback } : {}),
    requireToolExecution: task.requireToolExecution !== false,
    priority: Number.isInteger(task.priority) ? Math.max(0, Math.min(100, task.priority)) : 0,
    resumeFromPause: true
  };
}

function collectRestartableTasks(dispatcher) {
  if (!dispatcher) return [];
  const byId = new Map();
  const candidates = [
    ...(Array.isArray(dispatcher.queue) ? dispatcher.queue : []),
    ...Array.from(dispatcher.activeWorkers?.values?.() || []).map(worker => worker?.task).filter(Boolean)
  ];
  for (const task of candidates) {
    if (!task || ['completed', 'blocked', 'failed'].includes(task.status)) continue;
    const serialized = serializeTaskForRestart(task);
    if (serialized) byId.set(serialized.id, serialized);
  }
  return [...byId.values()];
}

function savePausedTasksSnapshot(filePath, tasks) {
  const normalized = (Array.isArray(tasks) ? tasks : []).map(serializeTaskForRestart).filter(Boolean);
  if (normalized.length === 0) {
    try { fs.unlinkSync(filePath); } catch (_) {}
    return { savedCount: 0, filePath };
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const payload = {
    version: 1,
    savedAt: new Date().toISOString(),
    tasks: normalized
  };
  try {
    const fd = fs.openSync(tempPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(payload, null, 2));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tempPath, filePath);
    fs.chmodSync(filePath, 0o600);
    return { savedCount: normalized.length, filePath };
  } finally {
    try { fs.unlinkSync(tempPath); } catch (_) {}
  }
}

function consumePausedTasksSnapshot(filePath) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    return [];
  }
  if (!stat.isFile()
    || (typeof process.getuid === 'function' && stat.uid !== process.getuid())
    || (stat.mode & 0o077) !== 0
    || stat.size > 1024 * 1024) {
    return [];
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || raw.version !== 1 || !Array.isArray(raw.tasks)) return [];
    const tasks = raw.tasks.map(serializeTaskForRestart).filter(Boolean);
    if (tasks.length !== raw.tasks.length) return [];
    try { fs.unlinkSync(filePath); } catch (_) {}
    return tasks;
  } catch (_) {
    return [];
  }
}

module.exports = {
  RESTART_PAUSED_TASKS_FILENAME,
  serializeTaskForRestart,
  collectRestartableTasks,
  savePausedTasksSnapshot,
  consumePausedTasksSnapshot
};
