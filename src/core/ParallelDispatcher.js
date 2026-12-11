/**
 * @project My-Codex
 * @provenance:rogan-core
 * @author GeunHu Kim (김근후) & AI Architect
 * @license MIT
 * @description Adaptive Memory-governed Parallel Work Dispatcher.
 * Automatically distributes queued tasks across independent workers based on real-time OS RAM headroom.
 */
'use strict';

const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { canRecoverWorkspace } = require('./CoordinationRecovery');
const { hasSettledExecutorEvidence } = require('./TaskRegistryStore.js');
const { UNVERIFIED_COMPLETION_RE, NEEDS_USER_BLOCKER_RE } = require('../connectors/ForAiDirectRunner');
const { validateExecutionBoundary, getProtectedSessionDirs, readPreparedChanges } = require('./ExecutionSafetyGuard');

const DARWIN_MEMORY_SAMPLE_INTERVAL_MS = 15_000;
const DARWIN_MEMORY_SAMPLE_TIMEOUT_MS = 1_500;
const MUTATING_FILE_TOOL_NAMES = new Set([
  'write_file', 'edit_file', 'apply_patch', 'workspace_file_create', 'workspace_file_edit', 'file_change'
]);
const MAX_RECOVERABLE_READ_FAILURES = 8;
const MAX_PRE_EXECUTION_CORRECTION_FAILURES = 4;

function isSafeReadToolRecovery(task, result) {
  const evidence = result?.executionEvidence;
  const fingerprints = evidence?.failedReadCallFingerprints;
  const suppressedRepeatCount = evidence?.suppressedRepeatCount === undefined ? 0 : evidence.suppressedRepeatCount;
  return task?.requireToolExecution !== false
    && result?.toolRecovery?.kind === 'read_only_tool_failure'
    && typeof result?.sessionId === 'string' && result.sessionId.length > 0
    && Number.isInteger(evidence?.attemptedCount)
    && Number.isInteger(evidence?.successfulCount)
    && Number.isInteger(evidence?.failedCount)
    && Number.isInteger(suppressedRepeatCount) && suppressedRepeatCount >= 0
    && evidence.failedCount > 0 && evidence.failedCount <= MAX_RECOVERABLE_READ_FAILURES
    && evidence.attemptedCount === evidence.successfulCount + evidence.failedCount + suppressedRepeatCount
    && Array.isArray(fingerprints) && fingerprints.length === evidence.failedCount
    && fingerprints.every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))
    && new Set(fingerprints).size === fingerprints.length
    && evidence.approvalBlockedCount === 0
    && evidence.approvalUnavailableCount === 0
    && evidence.approvalDeniedCount === 0
    && evidence.approvalExpiredCount === 0
    && evidence.approvalInvalidCount === 0
    && evidence.allowedToolViolationCount === 0
    && Array.isArray(evidence.disallowedToolNames) && evidence.disallowedToolNames.length === 0;
}

function isSafePreExecutionToolRecovery(task, result) {
  const evidence = result?.executionEvidence;
  const fingerprints = result?.toolRecovery?.failedCallFingerprints;
  const suppressedRepeatCount = evidence?.suppressedRepeatCount === undefined ? 0 : evidence.suppressedRepeatCount;
  return task?.requireToolExecution !== false
    && typeof task?.registryTaskKey === 'string' && task.registryTaskKey.length > 0
    && typeof task?.managerOwnerChatId === 'string' && task.managerOwnerChatId.length > 0
    && result?.toolRecovery?.kind === 'pre_execution_validation_failure'
    && typeof result?.sessionId === 'string' && result.sessionId.length > 0
    && Number.isInteger(evidence?.attemptedCount)
    && Number.isInteger(evidence?.successfulCount)
    && Number.isInteger(evidence?.failedCount)
    && Number.isInteger(suppressedRepeatCount) && suppressedRepeatCount >= 0
    && evidence.failedCount > 0 && evidence.failedCount <= MAX_PRE_EXECUTION_CORRECTION_FAILURES
    && evidence.attemptedCount === evidence.successfulCount + evidence.failedCount + suppressedRepeatCount
    && Array.isArray(evidence.preExecutionValidationFailureFingerprints)
    && Array.isArray(fingerprints) && fingerprints.length === evidence.failedCount
    && JSON.stringify(fingerprints) === JSON.stringify(evidence.preExecutionValidationFailureFingerprints)
    && fingerprints.every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))
    && new Set(fingerprints).size === fingerprints.length
    && evidence.approvalBlockedCount === 0
    && evidence.approvalUnavailableCount === 0
    && evidence.approvalDeniedCount === 0
    && evidence.approvalExpiredCount === 0
    && evidence.approvalInvalidCount === 0
    && evidence.allowedToolViolationCount === 0
    && Array.isArray(evidence.disallowedToolNames) && evidence.disallowedToolNames.length === 0;
}

function pendingBoundedCheckFailures(evidence) {
  const failed = evidence?.failedCheckCallFingerprints;
  const recovered = evidence?.recoveredCheckCallFingerprints;
  if (!Array.isArray(failed) || !Array.isArray(recovered) || failed.length < 1 || failed.length > 4
    || [...failed, ...recovered].some(value => typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))) return [];
  const pending = [];
  const seen = new Map();
  for (const fingerprint of failed) {
    const occurrence = (seen.get(fingerprint) || 0) + 1;
    seen.set(fingerprint, occurrence);
    if (occurrence > recovered.filter(value => value === fingerprint).length) pending.push(fingerprint);
  }
  return pending;
}

function isSafeBoundedCheckRecovery(task, result) {
  const evidence = result?.executionEvidence;
  const pending = pendingBoundedCheckFailures(evidence);
  const failedTools = evidence?.failedToolCallFingerprints;
  const suppressedRepeatCount = evidence?.suppressedRepeatCount === undefined ? 0 : evidence.suppressedRepeatCount;
  return task?.requireToolExecution !== false
    && typeof task?.registryTaskKey === 'string' && task.registryTaskKey.length > 0
    && typeof task?.managerOwnerChatId === 'string' && task.managerOwnerChatId.length > 0
    && (!result?.toolRecovery || result.toolRecovery.kind === 'bounded_check_failure')
    && typeof result?.sessionId === 'string' && result.sessionId.length > 0
    && pending.length > 0
    && (!result?.toolRecovery?.failedCheckCallFingerprints
      || JSON.stringify(pending) === JSON.stringify(result.toolRecovery.failedCheckCallFingerprints))
    && Array.isArray(failedTools) && failedTools.length === evidence.failedCount
    && failedTools.every(value => evidence.failedCheckCallFingerprints.includes(value))
    && Number.isInteger(evidence.attemptedCount) && Number.isInteger(evidence.successfulCount)
    && Number.isInteger(evidence.failedCount)
    && Number.isInteger(suppressedRepeatCount) && suppressedRepeatCount >= 0
    && evidence.attemptedCount === evidence.successfulCount + evidence.failedCount + suppressedRepeatCount
    && evidence.successfulCount > 0
    && evidence.approvalBlockedCount === 0 && evidence.approvalUnavailableCount === 0
    && evidence.approvalDeniedCount === 0 && evidence.approvalExpiredCount === 0 && evidence.approvalInvalidCount === 0
    && evidence.allowedToolViolationCount === 0
    && evidence.boundedCheckRecoveryAuthorized === true
    && Array.isArray(evidence.disallowedToolNames) && evidence.disallowedToolNames.length === 0;
}

function executionScopeSnapshot(task) {
  return JSON.stringify({
    targetFiles: Array.isArray(task.targetFiles) ? task.targetFiles : [],
    allowedTools: Array.isArray(task.allowedTools) ? task.allowedTools : [],
    repositoryPath: task.repositoryPath || null,
    registryTaskKey: task.registryTaskKey || null,
    managerOwnerChatId: task.managerOwnerChatId || null
  });
}

function readDarwinAvailablePercent() {
  try {
    const output = execFileSync('/usr/bin/memory_pressure', ['-Q'], {
      encoding: 'utf8',
      timeout: DARWIN_MEMORY_SAMPLE_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    return parseDarwinAvailablePercent(output);
  } catch (_) {
    return null;
  }
}

function parseDarwinAvailablePercent(output) {
  const match = String(output).match(/system-wide memory free percentage:\s*(\d+(?:\.\d+)?)%/i);
  if (!match) return null;
  const percent = Number(match[1]);
  return Number.isFinite(percent) && percent >= 0 && percent <= 100 ? percent : null;
}

function hasSuccessfulToolExecutionEvidence(evidence) {
  if (!evidence || typeof evidence !== 'object') return false;
  const attemptedCount = Number(evidence.attemptedCount);
  const successfulCount = Number(evidence.successfulCount);
  const suppressedRepeatCount = evidence.suppressedRepeatCount == null
    ? 0
    : Number(evidence.suppressedRepeatCount);
  const failedCount = evidence.failedCount == null
    ? attemptedCount - (successfulCount + suppressedRepeatCount)
    : Number(evidence.failedCount);
  const allowedToolViolationCount = evidence.allowedToolViolationCount;
  const recoveredReadCallFingerprints = evidence.recoveredReadCallFingerprints == null
    ? [] : evidence.recoveredReadCallFingerprints;
  const recoveredPreExecutionValidationFailureFingerprints = evidence.recoveredPreExecutionValidationFailureFingerprints == null
    ? [] : evidence.recoveredPreExecutionValidationFailureFingerprints;
  const priorSuccessfulFileMutationTools = evidence.priorSuccessfulFileMutationTools == null
    ? [] : evidence.priorSuccessfulFileMutationTools;
  return hasSettledExecutorEvidence(evidence)
    && Number.isInteger(attemptedCount)
    && Number.isInteger(successfulCount)
    && Number.isInteger(failedCount)
    && Number.isInteger(suppressedRepeatCount)
    && suppressedRepeatCount >= 0
    && successfulCount > 0
    && attemptedCount === successfulCount + failedCount + suppressedRepeatCount
    && Number.isInteger(allowedToolViolationCount)
    && allowedToolViolationCount === 0
    && Array.isArray(evidence.disallowedToolNames)
    && evidence.disallowedToolNames.length === 0
    && Array.isArray(evidence.toolNames)
    && evidence.toolNames.length > 0
    && evidence.toolNames.length <= attemptedCount
    && evidence.toolNames.every(name => typeof name === 'string' && /^[a-z][a-z0-9_]{0,63}$/i.test(name))
    && Array.isArray(recoveredReadCallFingerprints)
    && recoveredReadCallFingerprints.length <= MAX_RECOVERABLE_READ_FAILURES
    && recoveredReadCallFingerprints.every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))
    && new Set(recoveredReadCallFingerprints).size === recoveredReadCallFingerprints.length
    && Array.isArray(recoveredPreExecutionValidationFailureFingerprints)
    && recoveredPreExecutionValidationFailureFingerprints.length <= MAX_PRE_EXECUTION_CORRECTION_FAILURES
    && recoveredPreExecutionValidationFailureFingerprints.every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))
    && new Set(recoveredPreExecutionValidationFailureFingerprints).size === recoveredPreExecutionValidationFailureFingerprints.length
    && Array.isArray(priorSuccessfulFileMutationTools)
    && priorSuccessfulFileMutationTools.length <= MUTATING_FILE_TOOL_NAMES.size
    && priorSuccessfulFileMutationTools.every(name => MUTATING_FILE_TOOL_NAMES.has(name))
    && new Set(priorSuccessfulFileMutationTools).size === priorSuccessfulFileMutationTools.length
    && ['provider', 'model', 'tierId'].every(key => typeof evidence[key] === 'string' && evidence[key].trim().length > 0);
}

function hasRequiredFileMutationEvidence(task, evidence) {
  const mutationWasAllowed = Array.isArray(task?.allowedTools)
    && task.allowedTools.some(name => MUTATING_FILE_TOOL_NAMES.has(name));
  if (!mutationWasAllowed) return true;
  return Array.isArray(evidence?.toolNames)
    && (evidence.toolNames.some(name => MUTATING_FILE_TOOL_NAMES.has(name))
      || (Array.isArray(evidence.priorSuccessfulFileMutationTools)
        && evidence.priorSuccessfulFileMutationTools.some(name => MUTATING_FILE_TOOL_NAMES.has(name))));
}

function normalizeOutputContract(contract) {
  if (contract === undefined || contract === null) return null;
  if (!contract || typeof contract !== 'object' || Array.isArray(contract)
    || Object.keys(contract).some(key => key !== 'requiredPhrases')) {
    throw new TypeError('Output contract must contain only requiredPhrases.');
  }
  const phrases = contract.requiredPhrases;
  if (!Array.isArray(phrases) || phrases.length < 1 || phrases.length > 16
    || phrases.some(phrase => typeof phrase !== 'string' || !phrase.trim() || phrase.trim().length > 160)) {
    throw new TypeError('Output contract requires 1–16 non-empty phrases of at most 160 characters.');
  }
  return { requiredPhrases: [...new Set(phrases.map(phrase => phrase.trim()))] };
}

function checkOutputContract(contract, result) {
  if (!contract) return { required: false, passed: true, missingCount: 0 };
  const response = (typeof result === 'string' ? result : result?.result || '').toLowerCase();
  const missingCount = contract.requiredPhrases.reduce((count, phrase) => (
    response.includes(phrase.toLowerCase()) ? count : count + 1
  ), 0);
  return { required: true, passed: missingCount === 0, missingCount, requiredCount: contract.requiredPhrases.length };
}

class ParallelDispatcher extends EventEmitter {
  constructor(options = {}) {
    super();
    this.maxGlobalConcurrency = options.maxGlobalConcurrency || 3;
    this.minHostReserveBytes = 4 * 1024 * 1024 * 1024; // 4 GiB reserve
    this.platform = options.platform || process.platform;
    this.getTotalMemory = options.getTotalMemory || os.totalmem;
    this.getFreeMemory = options.getFreeMemory || os.freemem;
    this.readAvailablePercent = options.readAvailablePercent || readDarwinAvailablePercent;
    this.now = options.now || Date.now;
    this.memorySampleIntervalMs = options.memorySampleIntervalMs || DARWIN_MEMORY_SAMPLE_INTERVAL_MS;
    this.executeTask = options.executeTask || null;
    this.recoverTask = options.recoverTask || null;
    this.maxRecoveryAttempts = 2;
    this.maxExecutionCorrectionAttempts = 1;
    this.maxCompletionCorrectionAttempts = 1;
    this.maxPreExecutionToolCorrectionAttempts = 1;
    this.recoveryControllers = new Map();
    this.workerControllers = new Map();
    this.stopping = false;
    this.canStartTask = options.canStartTask || (() => true);
    this.lastMemorySampleAt = 0;
    this.lastAvailablePercent = null;
    this.queue = []; // Array of { id, title, prompt, files, status, priority, addedAt }
    this.activeWorkers = new Map(); // id -> { id, task, startedAt, process }
    this.completedTasks = [];
    this.terminalTasks = [];
    this.isTicking = false;
    this.tickRequested = false;

    // Start periodic dispatcher loop (checks queue every 2 seconds)
    this.timer = options.autoStart === false ? null : setInterval(() => this.tick(), 2000);
    this.timer?.unref?.();
  }

  /**
   * Measure current physical RAM headroom and calculate maximum safe concurrent workers
   */
  getMemoryMetrics() {
    const totalBytes = this.getTotalMemory();
    const freeBytes = this.getFreeMemory();
    const freePercent = Math.round((freeBytes / totalBytes) * 100);
    const sampledAt = this.now();
    if (this.platform === 'darwin' && sampledAt - this.lastMemorySampleAt >= this.memorySampleIntervalMs) {
      this.lastMemorySampleAt = sampledAt;
      const percent = this.readAvailablePercent();
      this.lastAvailablePercent = Number.isFinite(percent) && percent >= 0 && percent <= 100
        ? Math.round(percent)
        : null;
    }
    const availablePercent = this.platform === 'darwin' && this.lastAvailablePercent !== null
      ? this.lastAvailablePercent
      : freePercent;
    const availableBytes = Math.floor((totalBytes * availablePercent) / 100);
    const memorySource = this.platform === 'darwin' && this.lastAvailablePercent !== null
      ? 'memory_pressure'
      : 'os.freemem';
    const totalGb = (totalBytes / (1024 ** 3)).toFixed(1);
    const freeGb = (freeBytes / (1024 ** 3)).toFixed(1);
    const availableGb = (availableBytes / (1024 ** 3)).toFixed(1);

    let allowedWorkers = 0;
    let pressureLevel = 'normal';

    if (availablePercent >= 35 && availableBytes >= this.minHostReserveBytes) {
      allowedWorkers = Math.min(3, this.maxGlobalConcurrency);
      pressureLevel = 'low (쾌적)';
    } else if (availablePercent >= 25 && availableBytes >= this.minHostReserveBytes) {
      allowedWorkers = Math.min(2, this.maxGlobalConcurrency);
      pressureLevel = 'moderate (적정)';
    } else if (availablePercent >= 15) {
      allowedWorkers = 1;
      pressureLevel = 'elevated (가벼운 작업 1개)';
    } else {
      allowedWorkers = 0;
      pressureLevel = 'critical (대기/스로틀링)';
    }

    return {
      totalBytes,
      freeBytes,
      totalGb,
      freeGb,
      freePercent,
      availableBytes,
      availableGb,
      availablePercent,
      memorySource,
      allowedWorkers,
      pressureLevel,
      activeWorkerCount: this.activeWorkers.size
    };
  }

  /**
   * Enqueue a batch of requests (e.g. Rogan's 10 candidate requests)
   */
  enqueueTasks(tasks, managerContext = {}) {
    if (!Array.isArray(tasks) || tasks.some(task => !Array.isArray(task?.allowedTools)
      || task.allowedTools.length < 1 || task.allowedTools.length > 32
      || task.allowedTools.some(name => typeof name !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/i.test(name)))) {
      throw new TypeError('Each queued task requires 1–32 valid allowedTools names.');
    }
    const enqueued = [];
    for (const t of tasks) {
      const taskObj = {
        id: t.id || `task_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        title: t.title || t.prompt?.substring(0, 40) || '무제 작업',
        prompt: t.prompt || t.title,
        targetFiles: Array.isArray(t.files) ? [...t.files] : [],
        allowedTools: [...new Set(t.allowedTools)],
        outputContract: normalizeOutputContract(t.outputContract),
        ...(managerContext.registryTaskKey ? {
          registryTaskKey: managerContext.registryTaskKey, managerOwnerChatId: managerContext.managerOwnerChatId
        } : {}),
        ...(typeof managerContext.accountRouterModelSelection === 'string'
          ? { accountRouterModelSelection: managerContext.accountRouterModelSelection } : {}),
        ...(typeof t.forAiProject === 'string' ? { forAiProject: t.forAiProject } : {}),
        ...(typeof t.forAiReceiptKey === 'string' ? { forAiReceiptKey: t.forAiReceiptKey } : {}),
        ...(typeof t.goalId === 'string' && t.goalId ? { goalId: t.goalId } : {}),
        ...(Number.isInteger(t.stepIndex) ? { stepIndex: t.stepIndex } : {}),
        ...(typeof t.repositoryPath === 'string' ? { repositoryPath: t.repositoryPath } : {}),
        ...(typeof t.workspaceDir === 'string' ? { workspaceDir: t.workspaceDir } : {}),
        ...(typeof t.projectRoot === 'string' ? { projectRoot: t.projectRoot } : {}),
        ...(typeof t.resumeSessionId === 'string' && t.resumeSessionId ? { resumeSessionId: t.resumeSessionId } : {}),
        ...(typeof t.validationFeedback === 'string' && t.validationFeedback.trim()
          ? { validationFeedback: t.validationFeedback.slice(0, 1600) } : {}),
        requireToolExecution: t.requireToolExecution !== false,
        priority: Number.isInteger(t.priority) ? Math.max(0, Math.min(100, t.priority)) : 0,
        status: 'queued', // 'queued' | 'running' | 'completed' | 'blocked'
        blockReason: null,
        addedAt: Date.now()
      };
      this.queue.push(taskObj);
      this.queue.sort((a, b) => (b.priority || 0) - (a.priority || 0) || a.addedAt - b.addedAt);
      enqueued.push(taskObj);
    }
    this.emit('queue_updated', { queueLength: this.queue.length });
    this.tick();
    return enqueued;
  }

  controlTask(taskId, action) {
    const active = this.activeWorkers.get(taskId);
    const task = active?.task || this.queue.find(item => item.id === taskId);
    if (!task) return { ok: false, reason: 'not_found' };
    if (action === 'pause') {
      if (task.status === 'running') {
        task.pauseRequested = true;
        return { ok: true, status: 'pausing' };
      }
      if (task.status === 'queued' || task.status === 'waiting') {
        task.status = 'paused';
        this.emit('worker_paused', { task, queued: true });
        this.emit('queue_updated', { queueLength: this.queue.length });
        return { ok: true, status: 'paused' };
      }
      return { ok: false, reason: 'not_pauseable', status: task.status };
    }
    if (action === 'resume') {
      if (task.status === 'running' && task.pauseRequested) {
        task.pauseRequested = false;
        return { ok: true, status: 'running' };
      }
      if (task.status !== 'paused') return { ok: false, reason: 'not_resumable', status: task.status };
      task.resumeFromPause = true;
      task.pauseRequested = false;
      task.status = 'queued';
      task.addedAt = this.now();
      this.emit('queue_updated', { queueLength: this.queue.length });
      void this.tick();
      return { ok: true, status: 'queued' };
    }
    return { ok: false, reason: 'invalid_action' };
  }

  cancelByRegistryTaskKey(taskKey, reason = '작업 소유권이 만료되어 실행을 중단합니다.') {
    let cancelled = 0;
    for (const [id, worker] of this.activeWorkers) {
      if (worker.task?.registryTaskKey !== taskKey) continue;
      const controller = this.workerControllers.get(id);
      if (!controller || controller.signal.aborted) continue;
      const error = new Error(String(reason).slice(0, 240));
      error.name = 'AbortError';
      controller.abort(error);
      cancelled++;
    }
    return { cancelled };
  }

  /**
   * Dispatcher loop: matches queued tasks to available concurrency slots
   */
  async tick() {
    if (this.stopping) return;
    if (this.isTicking) { this.tickRequested = true; return; }
    this.isTicking = true;

    try {
      const mem = this.getMemoryMetrics();
      const availableSlots = Math.max(0, Math.min(mem.allowedWorkers, this.maxGlobalConcurrency) - this.activeWorkers.size);

      if (availableSlots <= 0 || this.queue.length === 0) {
        return;
      }

      // Serialize tasks sharing the same forAiProject to avoid owner_still_active lease collisions
      const activeForAiProjects = new Set();
      for (const worker of this.activeWorkers.values()) {
        if (worker?.task?.forAiProject) activeForAiProjects.add(worker.task.forAiProject);
      }
      const tasksToStart = [];
      for (const t of this.queue) {
        if (t.status !== 'queued' || !this.canStartTask(t)) continue;
        if (t.forAiProject && activeForAiProjects.has(t.forAiProject)) continue;
        if (t.forAiProject) activeForAiProjects.add(t.forAiProject);
        tasksToStart.push(t);
        if (tasksToStart.length >= availableSlots) break;
      }

      for (const task of tasksToStart) {
        if (this.stopping) break;
        if (!this.canStartTask(task)) continue;
        await this._startWorker(task);
      }
    } finally {
      this.isTicking = false;
      if (this.tickRequested && !this.stopping) {
        this.tickRequested = false;
        queueMicrotask(() => { void this.tick(); });
      }
    }
  }

  async _startWorker(task) {
    task.status = 'running';
    task.startedAt = Date.now();
    const controller = new AbortController();
    this.workerControllers.set(task.id, controller);
    this.activeWorkers.set(task.id, {
      id: task.id,
      task,
      startedAt: task.startedAt
    });

    this.emit(task.recoveryAttempts || task.resumeSessionId ? 'worker_resumed' : 'worker_started', { task, activeCount: this.activeWorkers.size });

    void this._runWorker(task, controller.signal);
  }

  async _runWorker(task, signal = new AbortController().signal) {
    try {
      if (task.toolRecoveryScope && task.toolRecoveryScope !== executionScopeSnapshot(task)) {
        task.status = 'blocked';
        task.blockReason = '도구 복구 전 작업의 허용 도구·대상 경로·소유자 범위가 변경되어 재개하지 않았습니다.';
        this.emit('worker_blocked', { task, reason: task.blockReason });
        this.terminalTasks.push(task);
        return;
      }
      if (task.forAiProject && (task.workspaceDir || task.projectRoot || task.repositoryPath)) {
        const targetWorkspace = task.workspaceDir || task.projectRoot || task.repositoryPath;
        const boundary = validateExecutionBoundary(targetWorkspace, {
          protectedDirs: getProtectedSessionDirs(Array.isArray(this.protectedDirs) ? this.protectedDirs : []),
          checkTempRoot: false
        });
        if (!boundary.ok) {
          task.status = 'blocked';
          task.safetyBoundaryBlocked = true;
          task.blockReason = boundary.reason;
          task.preparedChanges = readPreparedChanges(targetWorkspace);
          this.emit('worker_blocked', { task, reason: task.blockReason, preparedChanges: task.preparedChanges });
          this.terminalTasks.push(task);
          return;
        }
      }
      if (typeof this.executeTask !== 'function') {
        task.status = 'blocked';
        task.blockReason = '작업 실행기가 연결되지 않았습니다.';
        this.emit('worker_blocked', { task, reason: task.blockReason });
        this.terminalTasks.push(task);
      } else {
        const result = await this.executeTask(task, { signal });
        if (signal.aborted) {
          task.status = 'blocked';
          task.blockReason = signal.reason?.message || '작업 실행이 취소되었습니다.';
          this.emit('worker_blocked', { task, reason: task.blockReason, result });
          this.terminalTasks.push(task);
          return;
        }
        const reportedStatus = typeof result === 'string' ? result : result?.status;
        const queueBoundedCheckRetry = () => {
          if (!isSafeBoundedCheckRecovery(task, result)
            || (task.boundedCheckRecoveryAttempts || 0) >= 1 || this.stopping) return false;
          task.boundedCheckRecoveryAttempts = (task.boundedCheckRecoveryAttempts || 0) + 1;
          task.boundedCheckRecovery = {
            failedCheckCallFingerprints: [...pendingBoundedCheckFailures(result.executionEvidence)]
          };
          task.toolRecoveryScope = executionScopeSnapshot(task);
          task.resumeSessionId = result.sessionId;
          task.validationFeedback = '검증된 작업 범위에서 허용된 테스트/검사가 실패했습니다. 실패한 검사를 고치기 위해 이 작업에서 이미 허용된 파일만 수정하고, 실패한 것과 정확히 같은 검사 명령을 같은 세션에서 한 번 더 실행하세요. 테스트 명령 자체를 바꾸거나 반복 실행하지 마세요. 승인·권한·대상 경로·도구 목록을 바꾸지 말고, 같은 검사가 통과한 뒤에만 완료를 보고하세요.';
          task.status = 'waiting';
          task.boundedCheckRecoveryPending = true;
          this.emit('worker_waiting', {
            task, reason: '범위가 고정된 테스트 실패를 같은 세션에서 한 번 복구합니다.',
            recoveryType: 'bounded_check_failure', correctionAttempt: task.boundedCheckRecoveryAttempts
          });
          return true;
        };
        if (result && typeof result === 'object') {
          task.executionEvidence = result.executionEvidence || null;
          task.sessionId = result.sessionId || task.sessionId || null;
          if (typeof result.result === 'string') task.result = result.result;
        }
        if (reportedStatus === 'completed') {
          const ev = result?.executionEvidence;
          const isCompletedForAiReadOnlyExploration = Boolean(
            task.forAiProject
            && !task.registryTaskKey
            && !(Array.isArray(task.targetFiles) && task.targetFiles.length > 0)
            && ev
            && Number(ev.successfulCount || 0) >= 1
            && Number(ev.allowedToolViolationCount || 0) === 0
            && Number(ev.approvalBlockedCount || 0) === 0
            && (!Array.isArray(ev.disallowedToolNames) || ev.disallowedToolNames.length === 0)
            && (typeof ev.nonReadOnlyFailedCount === 'number'
              ? ev.nonReadOnlyFailedCount === 0
              : (Number(ev.failedCount || 0) === 0
                || (Array.isArray(ev.failedReadCallFingerprints) && ev.failedReadCallFingerprints.length > 0
                  && Array.isArray(ev.failedToolCallFingerprints) && ev.failedToolCallFingerprints.length >= Number(ev.failedCount || 0)
                  && ev.failedToolCallFingerprints.every(fp => ev.failedReadCallFingerprints.includes(fp)))))
          );
          const expectedRecoveredReadCalls = task.readToolRecovery?.failedReadCallFingerprints || [];
          const actualRecoveredReadCalls = result?.executionEvidence?.recoveredReadCallFingerprints || [];
          if (!isCompletedForAiReadOnlyExploration
            && (JSON.stringify(expectedRecoveredReadCalls) !== JSON.stringify(actualRecoveredReadCalls)
              || (expectedRecoveredReadCalls.length > 0 && task.readToolRecoveryAttempts !== 1))) {
            task.blockReason = '완료 증거의 복구 기록이 이 작업에서 관측한 읽기 전용 도구 실패와 일치하지 않습니다.';
            task.completedAt = undefined;
            task.status = 'blocked';
            this.emit('worker_blocked', { task, reason: task.blockReason, result });
            this.terminalTasks.push(task);
            return;
          }
          const expectedPreExecutionFailures = task.preExecutionToolRecovery?.failedCallFingerprints || [];
          const actualPreExecutionFailures = result?.executionEvidence?.recoveredPreExecutionValidationFailureFingerprints || [];
          if (JSON.stringify(expectedPreExecutionFailures) !== JSON.stringify(actualPreExecutionFailures)
            || (expectedPreExecutionFailures.length > 0 && task.preExecutionToolCorrectionAttempts !== 1)) {
            task.blockReason = '완료 증거의 실행 전 도구 교정 기록이 실제 교정 대상과 일치하지 않습니다.';
            task.completedAt = undefined;
            task.status = 'blocked';
            this.emit('worker_blocked', { task, reason: task.blockReason, result });
            this.terminalTasks.push(task);
            return;
          }
          if (task.requireToolExecution !== false && !isCompletedForAiReadOnlyExploration && !hasSuccessfulToolExecutionEvidence(result?.executionEvidence)) {
            if (queueBoundedCheckRetry()) return;
            task.blockReason = Number(result?.executionEvidence?.allowedToolViolationCount || 0) > 0
              ? '작업 허용 목록 밖 도구 이벤트가 있어 완료로 표시하지 않았습니다.'
              : '성공한 도구 실행 증거나 실행 계정 메타데이터가 부족해 완료로 표시하지 않았습니다.';
            task.executionEvidence = result?.executionEvidence || null;
            task.completedAt = undefined;
            const executionEvidence = result?.executionEvidence;
            const noToolWasAttempted = executionEvidence
              && executionEvidence.attemptedCount === 0
              && executionEvidence.successfulCount === 0
              && executionEvidence.failedCount === 0
              && executionEvidence.allowedToolViolationCount === 0
              && executionEvidence.approvalBlockedCount === 0;
            if (noToolWasAttempted && typeof result?.sessionId === 'string' && result.sessionId
              && (task.executionCorrectionAttempts || 0) < this.maxExecutionCorrectionAttempts
              && !this.stopping) {
              task.executionCorrectionAttempts = (task.executionCorrectionAttempts || 0) + 1;
              task.resumeSessionId = result.sessionId;
              const allowedTools = Array.isArray(task.allowedTools) ? task.allowedTools.filter(name => typeof name === 'string') : [];
              const targetFiles = Array.isArray(task.targetFiles) ? task.targetFiles.filter(file => typeof file === 'string') : [];
              task.validationFeedback = [
                '성공한 허용 도구 실행 증거가 없습니다. 이전 결과나 완료 주장을 증거로 사용하지 마세요.',
                `이번 회차 허용 capability: ${allowedTools.length ? allowedTools.join(', ') : '없음'}.`,
                `정확한 대상 파일: ${targetFiles.length ? targetFiles.join(', ') : '없음'}.`,
                '나열된 capability만 실제로 호출하고 성공 결과를 받은 뒤에만 요약하세요. 사용할 도구가 없거나 호출이 실패하면 다른 도구·경로를 시도하지 말고 blocked 사유를 보고하세요. 승인, 허용 목록, 대상 경로를 바꾸지 마세요.'
              ].join(' ');
              task.status = 'waiting';
              task.completionCorrectionPending = true;
              this.emit('worker_waiting', { task, reason: task.blockReason, correctionAttempt: task.executionCorrectionAttempts });
              return;
            }
            task.status = 'blocked';
            this.emit('worker_blocked', { task, reason: task.blockReason, result });
            this.terminalTasks.push(task);
            return;
          }
          if (task.requireToolExecution !== false && !hasRequiredFileMutationEvidence(task, result?.executionEvidence)) {
            task.blockReason = '파일 수정 도구가 허용된 작업에서 성공한 파일 변경 실행 증거가 없어 완료로 표시하지 않았습니다.';
            task.executionEvidence = result?.executionEvidence || null;
            task.completedAt = undefined;
            if (typeof result?.sessionId === 'string' && result.sessionId
              && (task.completionCorrectionAttempts || 0) < this.maxCompletionCorrectionAttempts
              && !this.stopping) {
              task.completionCorrectionAttempts = (task.completionCorrectionAttempts || 0) + 1;
              task.resumeSessionId = result.sessionId;
              task.validationFeedback = task.blockReason;
              task.status = 'waiting';
              task.completionCorrectionPending = true;
              this.emit('worker_waiting', { task, reason: task.blockReason, correctionAttempt: task.completionCorrectionAttempts });
            } else {
              task.status = 'blocked';
              this.emit('worker_blocked', { task, reason: task.blockReason, result });
              this.terminalTasks.push(task);
            }
            return;
          }
          const outputContractResult = checkOutputContract(task.outputContract, result);
          if (!outputContractResult.passed) {
            task.status = 'blocked';
            task.blockReason = `필수 응답 항목 ${outputContractResult.missingCount}/${outputContractResult.requiredCount}개가 누락되어 완료로 표시하지 않았습니다.`;
            task.outputContractResult = outputContractResult;
            task.completedAt = undefined;
            this.emit('worker_blocked', { task, reason: task.blockReason, result });
            this.terminalTasks.push(task);
            return;
          }
          const executedMutatingTool = Array.isArray(ev?.toolNames)
            && ev.toolNames.some(name => MUTATING_FILE_TOOL_NAMES.has(name) || name === 'exec_command');
          if (task.forAiProject && (!isCompletedForAiReadOnlyExploration || executedMutatingTool)
            && typeof result?.result === 'string' && UNVERIFIED_COMPLETION_RE.test(result.result)) {
            task.status = 'blocked';
            const isSafetyBlocker = NEEDS_USER_BLOCKER_RE.test(result.result);
            if (isSafetyBlocker) {
              const targetWorkspace = task.workspaceDir || task.projectRoot || task.repositoryPath;
              task.safetyBoundaryBlocked = true;
              task.blockReason = `안전한 적용 경로 또는 격리 실행 경로가 없어 적용을 중단했습니다: ${result.result.slice(0, 240)}`;
              task.preparedChanges = targetWorkspace ? readPreparedChanges(targetWorkspace) : [];
            } else {
              task.blockReason = '실제 앱 반영·검증(빌드·설치/적용·실행 확인) 미완료로 완료로 표시하지 않았습니다.';
            }
            task.completedAt = undefined;
            this.emit('worker_blocked', {
              task,
              reason: task.blockReason,
              result,
              ...(Array.isArray(task.preparedChanges) ? { preparedChanges: task.preparedChanges } : {})
            });
            this.terminalTasks.push(task);
            return;
          }
          if (outputContractResult.required) task.outputContractResult = outputContractResult;
          task.status = 'completed';
          task.completedAt = Date.now();
          task.result = result?.result;
          this.completedTasks.push(task);
          this.emit('worker_completed', { task, result });
        } else if (reportedStatus === 'paused') {
          task.status = 'paused';
          task.resumeSessionId = result.sessionId || task.sessionId || task.resumeSessionId || null;
          task.sessionId = task.resumeSessionId;
          task.pauseRequested = false;
          this.emit('worker_paused', { task, queued: false });
        } else if (reportedStatus === 'blocked') {
          if (queueBoundedCheckRetry()) return;
          if (isSafePreExecutionToolRecovery(task, result)
            && (task.preExecutionToolCorrectionAttempts || 0) < this.maxPreExecutionToolCorrectionAttempts
            && !this.stopping) {
            task.preExecutionToolCorrectionAttempts = (task.preExecutionToolCorrectionAttempts || 0) + 1;
            task.preExecutionToolRecovery = { failedCallFingerprints: [...result.toolRecovery.failedCallFingerprints] };
            task.toolRecoveryScope = executionScopeSnapshot(task);
            task.resumeSessionId = result.sessionId;
            task.validationFeedback = 'Only Chat가 일부 허용된 도구 호출을 실행 전에 인자 검사로 거부했습니다. 실패한 도구·인자 조합은 다시 호출하지 않습니다. 같은 세션에서 실패 결과를 읽고 현재 도구 설명과 스키마에 맞는 수정된 인자로만 계속하세요. 허용 도구, 승인, 저장소, 경로, 소유자를 넓히거나 바꾸지 마세요. 필요한 실제 작업과 검사를 완료한 뒤에만 완료를 보고하세요.';
            task.status = 'waiting';
            task.preExecutionToolCorrectionPending = true;
            this.emit('worker_waiting', {
              task, reason: '부작용 없이 실행 전 검증에서 거부된 도구 인자를 한 번 교정합니다.',
              recoveryType: 'pre_execution_validation_failure', correctionAttempt: task.preExecutionToolCorrectionAttempts
            });
            return;
          }
          if (isSafeReadToolRecovery(task, result)
            && (task.readToolRecoveryAttempts || 0) < 1 && !this.stopping) {
            task.readToolRecoveryAttempts = 1;
            task.readToolRecovery = {
              failedReadCallFingerprints: [...result.executionEvidence.failedReadCallFingerprints]
            };
            task.toolRecoveryScope = executionScopeSnapshot(task);
            task.resumeSessionId = result.sessionId;
            task.validationFeedback = '읽기 전용 도구 호출이 실패했습니다. 기존 세션의 실패 결과를 확인하고, 같은 도구·인자 호출을 반복하지 말고 현재 허용된 다른 읽기 경로나 인자로 이어가세요. 권한, 승인, 파일 범위와 도구 목록은 바꾸지 마세요.';
            task.status = 'waiting';
            task.toolRecoveryPending = true;
            this.emit('worker_waiting', {
              task, reason: '읽기 전용 도구 실패를 같은 작업 범위에서 한 번 복구합니다.', recoveryType: 'safe_read_tool_failure'
            });
            return;
          }
          if (this.recoverTask && canRecoverWorkspace(result)
            && (task.recoveryAttempts || 0) < this.maxRecoveryAttempts && !this.stopping) {
            void this._recoverWorker(task, result);
            return;
          }
          task.status = 'blocked';
          task.blockReason = result?.reason || result?.error || 'AgentEngine이 작업을 차단했습니다.';
          this.emit('worker_blocked', { task, reason: task.blockReason, result });
          this.terminalTasks.push(task);
        } else {
          const error = result?.error || `AgentEngine이 완료를 보고하지 않았습니다${reportedStatus ? ` (status: ${reportedStatus})` : ''}.`;
          task.status = 'failed';
          task.error = error;
          this.emit('worker_failed', { task, error, result });
          this.terminalTasks.push(task);
        }
      }
    } catch (err) {
      if ((signal.aborted || err?.name === 'AbortError') && task.pauseRequested === true) {
        task.status = 'paused';
        task.resumeSessionId = task.sessionId || task.resumeSessionId || null;
        task.pauseRequested = false;
        this.emit('worker_paused', { task, queued: false, abortedForPause: true });
        return;
      }
      if (signal.aborted || err?.name === 'AbortError') {
        task.status = 'blocked';
        task.blockReason = signal.reason?.message || '작업 실행이 취소되었습니다.';
        this.emit('worker_blocked', { task, reason: task.blockReason, error: err });
      } else {
        task.status = 'failed';
        task.error = err?.message || String(err);
        this.emit('worker_failed', { task, error: err });
      }
      this.terminalTasks.push(task);
    } finally {
      this.workerControllers.delete(task.id);
      this.activeWorkers.delete(task.id);
      this.queue = this.queue.filter(q => q.id !== task.id || q.status === 'waiting' || q.status === 'paused');
      if ((task.completionCorrectionPending || task.toolRecoveryPending || task.preExecutionToolCorrectionPending
        || task.boundedCheckRecoveryPending) && !this.stopping) {
        task.completionCorrectionPending = false;
        task.toolRecoveryPending = false;
        task.preExecutionToolCorrectionPending = false;
        task.boundedCheckRecoveryPending = false;
        if (task.toolRecoveryScope && task.toolRecoveryScope !== executionScopeSnapshot(task)) {
          task.status = 'blocked';
          task.blockReason = '도구 복구 중 작업의 허용 도구·대상 경로·소유자 범위가 변경되어 재개하지 않았습니다.';
          this.emit('worker_blocked', { task, reason: task.blockReason });
          this.terminalTasks.push(task);
          this.emit('queue_updated', { queueLength: this.queue.length });
          this.tick();
          return;
        }
        task.status = 'queued';
      }
      this.emit('queue_updated', { queueLength: this.queue.length });
      this.tick();
    }
  }

  async _recoverWorker(task, result) {
    task.status = 'waiting';
    task.recoveryAttempts = (task.recoveryAttempts || 0) + 1;
    task.recovery = { ...result.recovery, attempt: task.recoveryAttempts };
    const controller = new AbortController();
    this.recoveryControllers.set(task.id, controller);
    this.emit('worker_waiting', { task, reason: result.reason, recovery: task.recovery });
    try {
      const outcome = await this.recoverTask(task, result, { signal: controller.signal });
      if (outcome?.ready === true && !controller.signal.aborted && !this.stopping) {
        task.recovery.recheckedAt = outcome.evidence?.readAt || task.recovery.observedAt;
        task.status = 'queued';
        this.emit('worker_ready', { task, recovery: task.recovery, evidence: outcome.evidence });
        return;
      }
      task.blockReason = `작업 재개 전 소유권 확인이 필요합니다 (${outcome?.reason || 'owner_unverified'}). 복구 계획과 미완료 작업은 보존했습니다.`;
    } catch (error) {
      task.blockReason = error?.name === 'AbortError'
        ? '작업 대기가 취소되었습니다. 실행하지 않은 작업과 복구 계획은 보존했습니다.'
        : '소유권 재확인에 실패했습니다. 실행하지 않은 작업과 복구 계획은 보존했습니다.';
    } finally {
      this.recoveryControllers.delete(task.id);
      if (task.status !== 'queued') {
        task.status = 'blocked';
        this.queue = this.queue.filter(item => item.id !== task.id);
        this.terminalTasks.push(task);
        this.emit('worker_blocked', { task, reason: task.blockReason, result });
      }
      this.emit('queue_updated', { queueLength: this.queue.length });
      this.tick();
    }
  }

  getSnapshot() {
    const mem = this.getMemoryMetrics();
    return {
      memory: mem,
      recovery: { version: 1, scope: 'workspace_execution', preToolOnly: true,
        maxAttempts: this.maxRecoveryAttempts, waitingCount: this.recoveryControllers.size },
      queue: this.queue,
      activeWorkers: Array.from(this.activeWorkers.values()),
      completedCount: this.completedTasks.length,
      completedTasks: this.completedTasks,
      terminalTasks: this.terminalTasks
    };
  }

  stop() {
    this.stopping = true;
    for (const controller of this.recoveryControllers.values()) controller.abort();
    if (this.timer) clearInterval(this.timer);
  }
}

module.exports = { ParallelDispatcher, parseDarwinAvailablePercent, readDarwinAvailablePercent, hasSuccessfulToolExecutionEvidence };
