'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { CompletedWorkJournal } = require('./CompletedWorkJournal');
const { GptNotifier } = require('./GptNotifier');
const { TaskClarityEngine } = require('./TaskClarityEngine');
const { taskPriorityFromMessage } = require('../core/ForAiTaskPriority');
const { UNVERIFIED_COMPLETION_RE, NEEDS_USER_BLOCKER_RE } = require('./ForAiDirectRunner');
const { readPreparedChanges } = require('../core/ExecutionSafetyGuard');

const TRANSIENT_BLOCK_BACKOFF_MS = [60_000, 180_000, 300_000];
const MAX_TRANSIENT_STEP_RETRIES = 3;
const TRANSIENT_INFRA_ERROR_RE = /작업 카드에 사용할 수 있는 검증된 AI Account Router 계정|network_unavailable|provider-unavailable|provider_unavailable|WORKSPACE_BUSY|작업공간은 다른 Only Chat 작업이 사용 중|All eligible provider tiers failed/i;

/**
 * 🎯 CodexGoalEngine
 * 
 * Codex의 Goal-Driven 지속 루프 (Autonomous Step-by-Step Loop Engine):
 * 1. 목표(Goal)를 등록하면 실행 가능한 개별 Step들로 분할(Decompose)합니다.
 * 2. 이미 완료된 Step은 CompletedWorkJournal을 통해 건너뛰어(Skip) 중복 작업을 방지합니다.
 * 3. 멈춤 없이 1단계씩 순차 실행하며, 완료 이벤트 수신 시 자동으로 다음 단계로 전진합니다.
 * 4. 유저 피드백이 필요한 Step은 GPT 알리미로 질문을 발송하고, 승인 시 자동 재개됩니다.
 */
class CodexGoalEngine extends EventEmitter {
  constructor({ dataDir, dispatcher, journal, gptNotifier } = {}) {
    super();
    if (!dataDir) throw new TypeError('dataDir is required for CodexGoalEngine');
    this.dataDir = dataDir;
    this.storeFile = path.join(dataDir, 'codex-goals-store.json');
    this.dispatcher = dispatcher;
    this.journal = journal || new CompletedWorkJournal({ dataDir });
    this.gptNotifier = gptNotifier || new GptNotifier();
    this._retryTimers = new Map();
    this.goals = this._load();
    this.reconcileStaleRunningGoals(0);
    this.pruneTerminalGoals();

    // 디스패처 이벤트 구독하여 스텝 완료/차단/실패 감지
    if (this.dispatcher && typeof this.dispatcher.on === 'function') {
      this.dispatcher.on('worker_completed', event => this._handleWorkerCompletion(event));
      this.dispatcher.on('worker_blocked', event => this._handleWorkerFailure(event, { blocked: true }));
      this.dispatcher.on('worker_failed', event => this._handleWorkerFailure(event, { blocked: false }));
    }
  }

  _clearRetryTimer(goalId) {
    const existing = this._retryTimers.get(goalId);
    if (existing) {
      clearTimeout(existing);
      this._retryTimers.delete(goalId);
    }
  }

  reconcileStaleRunningGoals(maxAgeMs = 10 * 60 * 1000) {
    const cutoff = Date.now() - maxAgeMs;
    let changed = false;
    for (const goal of Object.values(this.goals)) {
      if (!goal || typeof goal !== 'object') continue;
      const updatedMs = Date.parse(goal.updatedAt || goal.createdAt || '') || 0;
      if (goal.status === 'active' && updatedMs > 0 && updatedMs < cutoff) {
        let resetAny = false;
        for (const step of goal.steps || []) {
          if (step && step.status === 'running') {
            step.status = 'pending';
            step.taskId = null;
            resetAny = true;
          }
        }
        if (resetAny) {
          goal.status = 'interrupted';
          goal.updatedAt = new Date().toISOString();
          changed = true;
        }
      }
    }
    if (changed) {
      try { this._save(); } catch (_) {}
    }
  }

  _load() {
    try {
      if (!fs.existsSync(this.storeFile)) return {};
      const raw = fs.readFileSync(this.storeFile, 'utf8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  pruneTerminalGoals({ maxTerminalGoals = 120, maxAgeMs = 3 * 24 * 60 * 60 * 1000, save = true } = {}) {
    const TERMINAL = new Set(['completed', 'blocked', 'failed', 'superseded', 'interrupted']);
    const cutoff = Date.now() - maxAgeMs;
    let changed = false;
    const terminal = [];

    for (const [id, goal] of Object.entries(this.goals)) {
      if (!goal || typeof goal !== 'object') {
        delete this.goals[id];
        changed = true;
        continue;
      }
      if (!TERMINAL.has(goal.status)) continue;
      if (typeof goal.rawGoalText === 'string' && goal.rawGoalText.length > 1000) {
        goal.rawGoalText = goal.rawGoalText.slice(0, 1000);
        changed = true;
      }
      if (Array.isArray(goal.steps)) {
        for (const step of goal.steps) {
          if (step && typeof step.result === 'string' && step.result.length > 600) {
            step.result = step.result.slice(0, 600);
            changed = true;
          }
        }
      }
      const ts = Date.parse(goal.updatedAt || goal.createdAt || '') || 0;
      terminal.push({ id, goal, ts });
    }

    terminal.sort((a, b) => b.ts - a.ts);
    const evicted = {};
    let keptTerminal = 0;
    for (const item of terminal) {
      const withinAge = item.ts > 0 && item.ts >= cutoff;
      if (keptTerminal < maxTerminalGoals && withinAge) {
        keptTerminal += 1;
      } else {
        evicted[item.id] = item.goal;
        delete this.goals[item.id];
        changed = true;
      }
    }

    const evictedCount = Object.keys(evicted).length;
    if (evictedCount > 0) {
      try {
        const archiveDir = path.join(this.dataDir, 'backups');
        fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
        const day = new Date().toISOString().slice(0, 10);
        const archivePath = path.join(archiveDir, `codex-goals-archive-${day}.json`);
        let existing = {};
        if (fs.existsSync(archivePath)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
            if (parsed && typeof parsed === 'object') existing = parsed;
          } catch (_) {}
        }
        Object.assign(existing, evicted);
        const tmpArchive = `${archivePath}.${process.pid}.tmp`;
        fs.writeFileSync(tmpArchive, JSON.stringify(existing), { mode: 0o600 });
        fs.renameSync(tmpArchive, archivePath);
      } catch (_) {}
    }

    if (changed && save) {
      try { this._save(); } catch (_) {}
    }
    return { evictedCount, keptTerminal, changed };
  }

  _save() {
    if (Object.keys(this.goals).length > 260) {
      this.pruneTerminalGoals({ save: false });
    }
    fs.mkdirSync(path.dirname(this.storeFile), { recursive: true, mode: 0o700 });
    const tmp = `${this.storeFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.goals), { mode: 0o600 });
    fs.renameSync(tmp, this.storeFile);
  }

  /**
   * 목표 텍스트를 실행 가능한 단계(Steps) 목록으로 분해
   */
  decomposeGoal(goalText, project = 'for_ai', { skipJournal = false } = {}) {
    if (!goalText || !goalText.trim()) return [];

    const rawLines = goalText.replace(/\r\n/g, '\n').split('\n');
    const filteredLines = [];
    let inAutoFooter = false;
    for (const raw of rawLines) {
      const t = raw.trim();
      if (!t) continue;
      if (t.startsWith('─── 🤖 Auto FOR AI') || t.startsWith('--- 🤖 Auto FOR AI')) {
        inAutoFooter = true;
        continue;
      }
      if (inAutoFooter) {
        if (t.startsWith('───') || t === '---') inAutoFooter = false;
        continue;
      }
      if (
        t.startsWith('#') ||
        t.startsWith('📌') ||
        t === '---' ||
        /^\[Auto FOR AI 상태\]/i.test(t) ||
        /^\[For AI 자동 감지/i.test(t) ||
        /^\[(신규 추가 요구|미완료 백로그|변경 섹션|중단 작업 자동 복구)/.test(t)
      ) {
        continue;
      }
      filteredLines.push(t);
    }

    const checklistLines = filteredLines.filter(l => /^[-*]\s*\[[ xX]\]/.test(l));
    const linesToDecompose = checklistLines.length > 0 ? checklistLines : filteredLines;

    const steps = [];
    const seenStepKeys = new Set();
    let stepIndex = 1;

    for (const line of linesToDecompose) {
      const clean = line
        .replace(/^[-*•\d.]+\s*/, '')
        .replace(/^\[[ xX]\]\s*/, '')
        .trim();

      if (!clean) continue;
      const dedupeKey = clean.toLowerCase().replace(/\s+/g, ' ');
      if (seenStepKeys.has(dedupeKey)) continue;
      seenStepKeys.add(dedupeKey);

      const isAlreadyChecked = /^\s*[-*]\s*\[[xX]\]/.test(line) ||
        ((line.includes('완료') || line.includes('끝남') || line.includes('해결됨')) && !/^[-*]\s*\[\s*\]/.test(line));

      const isRecordedDone = skipJournal ? false : this.journal.isCompleted(project, clean);

      steps.push({
        stepIndex: stepIndex++,
        raw: line,
        title: clean,
        isCompleted: isAlreadyChecked || isRecordedDone,
        skipReason: isRecordedDone ? 'already_in_journal' : (isAlreadyChecked ? 'marked_done' : null),
        status: (isAlreadyChecked || isRecordedDone) ? 'completed' : 'pending',
        taskId: null,
        completedAt: (isAlreadyChecked || isRecordedDone) ? new Date().toISOString() : null
      });
    }

    return steps;
  }

  /**
   * 새로운 Codex Goal 등록 및 자동 시작
   */
  createGoal({ goalId, project, title, rawGoalText, sourceKey = null, skipJournal = false, accountRouterModelSelection = null }) {
    if (!goalId) goalId = `goal_${crypto.randomBytes(8).toString('hex')}`;
    const steps = this.decomposeGoal(rawGoalText, project, { skipJournal });
    const resolvedTitle = title || (steps[0] ? steps[0].title : 'Codex Goal Task');
    const normalizedSourceKey = sourceKey ? String(sourceKey).trim() : null;
    const supersededGoals = [];
    for (const existing of Object.values(this.goals)) {
      if (!existing || existing.goalId === goalId) continue;
      const sameSource = (normalizedSourceKey && existing.sourceKey && existing.sourceKey === normalizedSourceKey)
        || (!normalizedSourceKey && !existing.sourceKey
          && existing.title === resolvedTitle
          && Array.isArray(existing.steps)
          && existing.steps.length === steps.length
          && (steps.length === 0 || existing.steps[0]?.title === steps[0]?.title));
      if (existing.project === project && existing.status === 'active' && sameSource) {
        for (const st of existing.steps || []) {
          if (st && st.status === 'running') {
            st.status = 'pending';
            st.taskId = null;
          }
        }
        existing.status = 'superseded';
        existing.updatedAt = new Date().toISOString();
        supersededGoals.push(existing);
      }
    }

    const goal = {
      goalId,
      project,
      sourceKey: normalizedSourceKey,
      ...(accountRouterModelSelection ? { accountRouterModelSelection } : {}),
      priority: taskPriorityFromMessage(rawGoalText),
      title: resolvedTitle,
      rawGoalText,
      status: 'active',
      currentStepIndex: 0,
      totalSteps: steps.length,
      steps,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    this.goals[goalId] = goal;
    this._save();

    for (const oldGoal of supersededGoals) {
      this._clearRetryTimer(oldGoal.goalId);
      this.emit('goal_superseded', { goalId: oldGoal.goalId, replacedBy: goalId, project });
    }
    this.emit('goal_created', goal);

    // 첫 번째 미완료 단계 즉시 트리거
    this.executeNextStep(goalId);

    return goal;
  }

  /**
   * 다음 미완료 단계 실행 (Codex 한 단계씩 지속 진행 루프)
   */
  executeNextStep(goalId) {
    this._clearRetryTimer(goalId);
    const goal = this.goals[goalId];
    if (!goal || goal.status !== 'active') {
      return null;
    }

    // 다음 실행할 pending 스텝 탐색
    const nextStep = goal.steps.find(s => s.status === 'pending');

    if (!nextStep) {
      // 모든 단계가 완료됨!
      goal.status = 'completed';
      goal.updatedAt = new Date().toISOString();
      this._save();

      this.emit('goal_completed', goal);
      this.gptNotifier.sendAutoStartNotice({
        project: goal.project,
        taskId: goalId,
        summary: `🎉 모든 단계 목표 완수 완료! (${goal.totalSteps}/${goal.totalSteps} 단계 완료)`
      }).catch(() => {});

      return { status: 'all_steps_completed', goalId };
    }

    // 스텝 실행 시작
    const retryNum = Number(nextStep.transientRetryCount || 0);
    const taskId = retryNum > 0
      ? `codex_${goalId}_step_${nextStep.stepIndex}_retry${retryNum}`
      : `codex_${goalId}_step_${nextStep.stepIndex}`;
    nextStep.status = 'running';
    nextStep.taskId = taskId;
    goal.currentStepIndex = nextStep.stepIndex;
    goal.updatedAt = new Date().toISOString();
    this._save();

    // 질문 필요 여부 사전 검증
    const clarity = TaskClarityEngine.evaluate(nextStep.title, goal.project);
    if (clarity.needsClarification) {
      nextStep.status = 'needs_clarification';
      this._save();

      this.gptNotifier.sendClarificationAlert({
        project: goal.project,
        taskId,
        summary: `[Goal Step ${nextStep.stepIndex}] ${nextStep.title}`,
        questions: clarity.questions
      }).catch(() => {});

      return { status: 'needs_clarification', step: nextStep };
    }

    // 디스패처로 작업 제출
    if (this.dispatcher && typeof this.dispatcher.enqueueTasks === 'function') {
      this.dispatcher.enqueueTasks([{
        id: taskId,
        title: `[Goal Step ${nextStep.stepIndex}/${goal.totalSteps}] ${nextStep.title}`,
        prompt: [
          `목표 단계 실행 (${nextStep.stepIndex}/${goal.totalSteps}): ${nextStep.title}`,
          `프로젝트: ${goal.project} | Goal ID: ${goalId}`,
          '도구 사용 규칙: 이 단계에 제공·허용된 읽기/검색 도구만 사용해 관련 파일과 원인을 조사하세요. 셸 명령(`run_command`/`bash`)이나 파일 수정·외부 전송은 절대 호출하지 마세요.',
          '작업공간 경로 규칙: `search_files` 호출 시 하위 디렉터리나 절대 경로를 절대 추측하지 말고, `path` 인자를 생략하거나 반드시 `.`만 넘기세요.',
          '앱 수정·복구 시 소스 편집만으로 끝내지 말고 허용된 범위에서 빌드·설치/적용·실행 확인까지 일괄 진행하며, 실제 앱 반영을 확인하기 전에는 완료라고 표현하지 마세요.',
          '실행 파이프라인에서는 사용자 세션 데이터 보호와 검증된 격리 실행 경로를 우선 적용하고, 안전한 적용 경로가 없으면 준비된 변경 내역과 구체적 차단 원인을 보고하세요.',
          '이 단일 단계에 대해 정확한 원인 분석과 수정 대상 파일 경로·검증 계획을 정리해 보고하면 자동으로 다음 단계로 넘어갑니다.'
        ].join('\n'),
        allowedTools: ['read_file', 'list_files', 'search_files'],
        forAiProject: goal.project,
        goalId,
        stepIndex: nextStep.stepIndex,
        priority: taskPriorityFromMessage(goal.rawGoalText, goal.priority),
        requireToolExecution: true
      }], goal.accountRouterModelSelection ? { accountRouterModelSelection: goal.accountRouterModelSelection } : {});
    }

    this.emit('step_started', { goalId, step: nextStep });
    return { status: 'step_dispatched', step: nextStep };
  }

  /**
   * 워커 작업 완료 핸들러 -> 완료 마킹 & 자동으로 다음 단계 트리거!
   */
  _handleWorkerCompletion(event) {
    const task = event?.task;
    if (!task?.goalId || !task?.stepIndex) return;

    const goal = this.goals[task.goalId];
    if (!goal || goal.status !== 'active') return;

    const step = goal.steps.find(s => s.stepIndex === task.stepIndex);
    if (step) {
      const resText = event?.result?.result ?? task?.result;
      const allowedTools = Array.isArray(task.allowedTools) ? task.allowedTools : [];
      const allowsMutating = allowedTools.some(t => ['edit_file', 'write_file', 'apply_patch', 'exec_command'].includes(String(t)));
      if (allowsMutating && typeof resText === 'string' && UNVERIFIED_COMPLETION_RE.test(resText)) {
        const isSafetyBlocker = NEEDS_USER_BLOCKER_RE.test(resText);
        const targetWorkspace = task.workspaceDir || task.projectRoot || task.repositoryPath;
        const preparedChanges = isSafetyBlocker
          ? (Array.isArray(task.preparedChanges) ? task.preparedChanges : (targetWorkspace ? readPreparedChanges(targetWorkspace) : []))
          : undefined;
        this._handleWorkerFailure({
          task,
          reason: isSafetyBlocker
            ? `안전한 적용 경로 또는 격리 실행 경로가 없어 단계를 완료 처리하지 않았습니다: ${resText.slice(0, 240)}`
            : `실제 앱 반영·검증 미완료로 단계를 완료 처리하지 않았습니다: ${resText.slice(0, 240)}`,
          ...(Array.isArray(preparedChanges) ? { preparedChanges } : {})
        }, { blocked: true });
        return;
      }
      step.status = 'completed';
      step.isCompleted = true;
      step.completedAt = new Date().toISOString();
      const sid = event?.result?.sessionId || task?.sessionId;
      if (typeof sid === 'string' && sid.trim()) {
        step.sessionId = sid.trim();
      }
      if (typeof resText === 'string' && resText.trim()) {
        step.result = resText.slice(0, 600);
      }

      // 🛡️ 중복 방지 저널에 영구 기록
      this.journal.recordCompletion(goal.project, step.title, {
        taskId: task.id,
        result: 'success'
      });

      this._save();
      this.emit('step_completed', { goalId: task.goalId, step });

      // 🚀 다음 단계로 멈춤 없이 전진!
      setImmediate(() => this.executeNextStep(task.goalId));
    }
  }

  _handleWorkerFailure(event, { blocked = false } = {}) {
    const task = event?.task;
    if (!task?.goalId || !task?.stepIndex) return;

    this._clearRetryTimer(task.goalId);
    const goal = this.goals[task.goalId];
    if (!goal || goal.status !== 'active') return;

    const step = goal.steps.find(s => s.stepIndex === task.stepIndex);
    if (!step) return;

    const errorText = String(
      event?.error
      || event?.reason
      || event?.result?.reason
      || event?.result?.error
      || event?.task?.error
      || ''
    );
    const retries = Number(step.transientRetryCount || 0);
    if (TRANSIENT_INFRA_ERROR_RE.test(errorText) && retries < MAX_TRANSIENT_STEP_RETRIES) {
      const delayMs = TRANSIENT_BLOCK_BACKOFF_MS[retries] || TRANSIENT_BLOCK_BACKOFF_MS[TRANSIENT_BLOCK_BACKOFF_MS.length - 1];
      step.transientRetryCount = retries + 1;
      step.status = 'pending';
      step.taskId = null;
      step.lastTransientError = errorText.slice(0, 300);
      goal.status = 'active';
      goal.updatedAt = new Date().toISOString();
      this._save();

      const timer = setTimeout(() => {
        this._retryTimers.delete(task.goalId);
        const latest = this.goals[task.goalId];
        if (latest && latest.status === 'active') {
          this.executeNextStep(task.goalId);
        }
      }, delayMs);
      if (typeof timer.unref === 'function') timer.unref();
      this._retryTimers.set(task.goalId, timer);

      this.emit('step_transient_retry_scheduled', {
        goalId: task.goalId,
        stepIndex: step.stepIndex,
        retryCount: step.transientRetryCount,
        delayMs,
        error: errorText.slice(0, 200)
      });
      return;
    }

    step.status = blocked ? 'blocked' : 'failed';
    const preparedChanges = Array.isArray(event?.preparedChanges)
      ? event.preparedChanges
      : (Array.isArray(task?.preparedChanges) ? task.preparedChanges : null);
    if (errorText) {
      step.blockerReason = errorText.slice(0, 400);
      goal.lastBlockerReason = errorText.slice(0, 400);
    }
    if (preparedChanges) {
      step.preparedChanges = preparedChanges;
      goal.lastPreparedChanges = preparedChanges;
    }
    goal.status = blocked ? 'blocked' : 'failed';
    goal.updatedAt = new Date().toISOString();
    this._save();
    this.emit('step_failed', {
      goalId: task.goalId,
      step,
      blocked,
      error: errorText,
      ...(preparedChanges ? { preparedChanges } : {})
    });
  }

  /**
   * 특정 Goal의 진행률 및 상태 조회
   */
  getGoalProgress(goalId) {
    const goal = this.goals[goalId];
    if (!goal) return null;

    const completed = goal.steps.filter(s => s.isCompleted).length;
    const total = goal.steps.length;
    const percent = total > 0 ? Math.round((completed / total) * 100) : 0;

    return {
      goalId: goal.goalId,
      project: goal.project,
      title: goal.title,
      status: goal.status,
      completedSteps: completed,
      totalSteps: total,
      progressPercent: percent,
      steps: goal.steps
    };
  }
}

module.exports = { CodexGoalEngine };
