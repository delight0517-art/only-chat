'use strict';

(() => {
  const STORAGE_KEY = 'onlyChat.restartRecovery.v1';
  const MAX_TEXT = 64 * 1024;

  function boundedText(value, max = MAX_TEXT) {
    return typeof value === 'string' ? value.slice(0, max) : '';
  }

  function normalizeGoal(goal) {
    if (!goal || typeof goal !== 'object' || typeof goal.goalPrompt !== 'string' || !goal.goalPrompt.trim()) return null;
    return {
      goalPrompt: boundedText(goal.goalPrompt, 16 * 1024),
      durationMs: Number.isFinite(goal.durationMs) ? Math.max(60_000, Math.min(goal.durationMs, 480 * 60_000)) : 30 * 60_000,
      deadline: Number.isFinite(goal.deadline) ? goal.deadline : Date.now() + 30 * 60_000,
      fixedDuration: goal.fixedDuration === true,
      iteration: Number.isInteger(goal.iteration) && goal.iteration > 0 ? goal.iteration : 1,
      sessionId: boundedText(goal.sessionId, 256),
      substantiveProgress: Number.isInteger(goal.substantiveProgress) ? Math.max(0, goal.substantiveProgress) : 0,
      lastSubstantiveProgressAt: Number.isFinite(goal.lastSubstantiveProgressAt) ? goal.lastSubstantiveProgressAt : Date.now(),
      blockerProgress: goal.blockerProgress && typeof goal.blockerProgress === 'object' && !Array.isArray(goal.blockerProgress)
        ? Object.fromEntries(Object.entries(goal.blockerProgress).slice(-32).map(([key, value]) => [boundedText(key, 400), Number(value) || 0]))
        : {},
      blockedSteps: Array.isArray(goal.blockedSteps) ? goal.blockedSteps.slice(-8).map(step => boundedText(step, 1200)) : [],
      previousNoToolAnswer: boundedText(goal.previousNoToolAnswer, 3000),
      consecutiveErrors: Number.isInteger(goal.consecutiveErrors) ? Math.max(0, goal.consecutiveErrors) : 0,
      stalledSince: Number.isFinite(goal.stalledSince) ? goal.stalledSince : null,
      blockerFingerprint: boundedText(goal.blockerFingerprint, 400),
      lastBlockerReason: boundedText(goal.lastBlockerReason, 1200),
      nextTurnPrompt: boundedText(goal.nextTurnPrompt, 32 * 1024),
      currentTurnPrompt: boundedText(goal.currentTurnPrompt, 32 * 1024),
      inFlight: goal.inFlight === true
    };
  }

  function normalizeRecovery(value) {
    if (!value || typeof value !== 'object' || value.version !== 1) return null;
    return {
      version: 1,
      savedAt: Number.isFinite(value.savedAt) ? value.savedAt : Date.now(),
      sessionId: boundedText(value.sessionId, 256),
      sessionSource: ['internal', 'codex', 'antigravity'].includes(value.sessionSource) ? value.sessionSource : '',
      title: boundedText(value.title, 300),
      composerDraft: boundedText(value.composerDraft),
      pendingPrompt: boundedText(value.pendingPrompt),
      pendingTurn: value.pendingTurn === true,
      goal: normalizeGoal(value.goal)
    };
  }

  function saveRecovery(value, storage = window.localStorage) {
    try {
      const recovery = normalizeRecovery({ ...value, version: 1, savedAt: Date.now() });
      if (!recovery) return false;
      storage.setItem(STORAGE_KEY, JSON.stringify(recovery));
      return true;
    } catch (_) { return false; }
  }

  function loadRecovery(storage = window.localStorage) {
    try {
      const raw = storage.getItem(STORAGE_KEY);
      if (!raw || raw.length > 256 * 1024) return null;
      return normalizeRecovery(JSON.parse(raw));
    } catch (_) { return null; }
  }

  function clearRecovery(storage = window.localStorage) {
    try { storage.removeItem(STORAGE_KEY); return true; }
    catch (_) { return false; }
  }

  window.OnlyChatRestartRecovery = Object.freeze({ saveRecovery, loadRecovery, clearRecovery });
})();
