'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '../src/ui/desktop/app.js'), 'utf8');

// Assert existence of required functions and patterns
assert.ok(source.includes('sessionPromptQueue = []'), 'sessionPromptQueue array must exist');
assert.ok(source.includes('function enqueueSessionPrompt('), 'enqueueSessionPrompt function must exist');
assert.ok(source.includes('function flushNextQueuedSessionPrompt('), 'flushNextQueuedSessionPrompt function must exist');
const enqueueSource = source.slice(source.indexOf('function enqueueSessionPrompt('), source.indexOf('async function flushNextQueuedSessionPrompt('));
const flushSource = source.slice(source.indexOf('async function flushNextQueuedSessionPrompt('), source.indexOf('function handleComposerKeydown('));
const sendStart = source.indexOf('async function handleSend(');
const sendEnd = source.indexOf('let activeGoal = null;', sendStart);
const sendSource = source.slice(sendStart, sendEnd);
const turnCoreStart = source.indexOf('async function executeTurnCore(');
const turnCoreEnd = source.indexOf('function clearCurrentAbortControllerIfSame(', turnCoreStart);
const turnCoreSource = source.slice(turnCoreStart, turnCoreEnd);
const loadSessionStart = source.indexOf('async function loadSession(');
const loadSessionEnd = source.indexOf('// ============================================================================\n// Metamorphic Hub', loadSessionStart);
const loadSessionSource = source.slice(loadSessionStart, loadSessionEnd);
const sessionSwitchSource = loadSessionSource.slice(loadSessionSource.indexOf('if (requestId !== sessionLoadRequestId)'));
assert.match(enqueueSource, /sessionId:\s*currentSessionId/, 'queued prompts retain the originating session ID');
assert.match(sendSource, /const turnSessionId = currentSessionId/,
  'a turn captures the active session before awaiting provider work');
assert.match(sendSource, /sessionId:\s*turnSessionId/,
  'the request is sent to the session captured for that turn');
assert.match(flushSource, /await loadSession\(next\.sessionId, next\.sessionTitle, next\.sessionSource\)/,
  'queued prompts reopen their originating session before dispatch');
const queuedDispatchSource = flushSource.slice(flushSource.indexOf('sessionPromptQueueFlushInFlight = true;'));
assert.ok(queuedDispatchSource.indexOf('await loadSession(next.sessionId') < queuedDispatchSource.indexOf('sessionPromptQueue.shift()'),
  'a queued prompt is not removed until its target session opens');
assert.match(flushSource, /sessionPromptQueueFlushInFlight/, 'queue flush is serialized while a queued turn is resumed');
assert.match(loadSessionSource, /진행 중인 일반 응답은 백그라운드에서 계속됩니다/,
  'session switch explains that a normal active response continues');
assert.doesNotMatch(sessionSwitchSource, /clearSessionPromptQueue\(/,
  'switching chats does not discard session-bound queued prompts');
assert.match(sessionSwitchSource, /if \(activeGoal\) \{[\s\S]*?abortActiveTurn\(\)/,
  'switching away still stops an active Goal turn after pausing it');
assert.ok(/sessionId,\s*\.\.\.\(isNewChatAlias\(sessionId\)/.test(turnCoreSource),
  'turn requests use their captured session ID');
assert.ok(source.includes('function adjustUiZoom('), 'adjustUiZoom function must exist');
assert.ok(source.includes('function resetUiZoom('), 'resetUiZoom function must exist');

console.log('PASS sessionPromptQueue & UI zoom syntax checks');
