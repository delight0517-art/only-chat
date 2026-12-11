'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const app = fs.readFileSync(path.join(__dirname, '../src/ui/desktop/app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '../src/ui/desktop/index.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '../src/ui/desktop/app.css'), 'utf8');
const feedbackStart = app.indexOf('function setSessionHistoryFeedback(');
const loadSessionStart = app.indexOf('async function loadSession(', feedbackStart);
const loadSessionEnd = app.indexOf('\n// ============================================================================', loadSessionStart);
assert.ok(feedbackStart >= 0 && loadSessionStart > feedbackStart && loadSessionEnd > loadSessionStart);

function makeElement(tagName) {
  return {
    tagName,
    children: [],
    listeners: {},
    dataset: {},
    style: {},
    hidden: false,
    disabled: false,
    textContent: '',
    replaceChildren(...children) { this.children = children; this.textContent = children.map(child => child.textContent || '').join(''); },
    appendChild(child) { this.children.push(child); this.textContent += child.textContent || ''; return child; },
    append(...children) { children.forEach(child => this.appendChild(child)); },
    addEventListener(type, callback) { this.listeners[type] = callback; },
    setAttribute(name, value) { this[name] = value; }
  };
}

function makeContext(responses) {
  const feedback = makeElement('div');
  const status = makeElement('div');
  const timeline = makeElement('div');
  const composerInput = { value: 'unsent draft', readOnly: false, focus() {} };
  const microphone = { disabled: false };
  let activeGoal = { goalPrompt: 'continue work' };
  let abortController = { abort() {} };
  let generating = true;
  let pauseCount = 0;
  let abortCount = 0;
  const context = vm.createContext({
    composerInput,
    btnMicrophone: microphone,
    sessionResumePendingCount: 0,
    sessionResumeOriginalComposerReadOnly: false,
    sessionResumeOriginalMicrophoneDisabled: false,
    sessionResumeQueue: Promise.resolve(),
    sessionLoadRequestId: 0,
    currentSessionId: 'ses_aaaaaaaaaaaaaaaa',
    currentSessionSource: 'internal',
    currentCodexThreadId: null,
    currentAbortController: abortController,
    isGenerating: generating,
    isRecording: false,
    activeGoal,
    emptyState: { style: {} },
    titlebarThreadTitle: { textContent: '' },
    timeline,
    document: {
      getElementById(id) { return id === 'sessionHistoryFeedback' ? feedback : id === 'sessionListStatus' ? status : null; },
      createElement: makeElement
    },
    AbortSignal: { timeout: () => ({}) },
    confirm: () => true,
    fetch: async () => responses.shift(),
    console: { warn() {} },
    pauseActiveGoal() { pauseCount++; activeGoal = null; context.activeGoal = null; },
    persistRestartRecovery() {},
    abortActiveTurn() { abortCount++; abortController = null; generating = false; context.currentAbortController = null; context.isGenerating = false; },
    applyFullAccessModeForSession() {},
    loadSessions: async () => true,
    refreshPriorityStatus: async () => {},
    appendUserMessage() {},
    createAssistantContainer() { throw new Error('not used by empty test transcript'); },
    handleStreamEvent() {},
    setAssistantWorkStatus() {},
    window: { OnlyChatPresentation: null }
  });
  vm.runInContext(`${app.slice(feedbackStart, loadSessionEnd)}\nglobalThis.openSession = loadSession;`, context);
  return { context, feedback, status, composerInput, timeline, get pauseCount() { return pauseCount; }, get abortCount() { return abortCount; } };
}

test('failed history resume keeps the current goal and draft and offers visible recovery', async () => {
  const session = makeContext([
    { ok: false, status: 404 },
    { ok: true, json: async () => ({ ok: true, session: { source: 'internal', sessionId: 'ses_bbbbbbbbbbbbbbbb', title: 'Saved chat', turns: [] } }) }
  ]);
  const failed = await session.context.openSession('ses_bbbbbbbbbbbbbbbb', 'Saved chat', 'internal');
  assert.equal(failed, false);
  assert.equal(session.pauseCount, 0, 'a failed selection must not pause the current Goal');
  assert.equal(session.abortCount, 0, 'a failed selection must not abort the current response');
  assert.equal(session.composerInput.value, 'unsent draft', 'a failed selection must preserve the unsent draft');
  assert.equal(session.context.currentSessionId, 'ses_aaaaaaaaaaaaaaaa');
  assert.equal(session.feedback.hidden, false, 'resume errors are visible in the sidebar');
  assert.match(session.feedback.textContent, /현재 대화와 진행 중인 작업은 유지/);
  assert.deepEqual(session.feedback.children[1].children.map(button => button.textContent), ['다시 시도', '목록 새로고침']);

  const reopened = await session.feedback.children[1].children[0].listeners.click();
  assert.equal(reopened, true, 'the visible retry opens the saved conversation after the service recovers');
  assert.equal(session.context.currentSessionId, 'ses_bbbbbbbbbbbbbbbb');
  assert.equal(session.context.titlebarThreadTitle.textContent, 'Saved chat');
  assert.equal(session.pauseCount, 1, 'switching pauses the prior Goal only after resume succeeds');
  assert.equal(session.abortCount, 1, 'switching aborts prior work only after resume succeeds');
  assert.equal(session.composerInput.value, '', 'a confirmed successful switch clears the prior draft');
  assert.equal(session.feedback.hidden, true);
});

test('sidebar history feedback has an accessible visible status region', () => {
  assert.match(html, /id="sessionHistoryFeedback"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(css, /\.session-history-feedback\s*\{[^}]*margin:/s);
  assert.match(css, /\.session-history-feedback\[hidden\]\s*\{\s*display:\s*none/);
});
