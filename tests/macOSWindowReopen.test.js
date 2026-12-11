'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../macOS/OnlyChatApp.swift'), 'utf8');

const reopenStart = source.indexOf('func applicationShouldHandleReopen(');
assert.notEqual(reopenStart, -1, 'the native macOS app must handle Dock/app activation when it has no visible window');
const reopenEnd = source.indexOf('\n    func applicationWillTerminate', reopenStart);
assert.notEqual(reopenEnd, -1, 'the reopen delegate method must be bounded before termination handling');
const reopenMethod = source.slice(reopenStart, reopenEnd);
assert.match(reopenMethod, /window\.makeKeyAndOrderFront\(nil\)/, 'reopen must bring the retained Only Chat window back');
assert.match(reopenMethod, /activate\(ignoringOtherApps:\s*true\)/, 'reopen must activate the app after restoring its window');
assert.match(reopenMethod, /serverProcess\?\.isRunning\s*!=\s*true/, 'Dock reopen must recover when the Only Chat backend exited');
assert.match(reopenMethod, /serverRestartAttempts\s*=\s*0/, 'a user-requested reopen resets the exhausted automatic retry budget');
assert.match(reopenMethod, /serverRestartWorkItem\?\.cancel\(\)/, 'reopen cancels any stale scheduled retry before starting');
assert.match(reopenMethod, /startServer\(\)/, 'reopen starts the backend again without quitting the app or clearing saved data');
assert.match(reopenMethod, /return true/, 'the app delegate must handle the reopen event');

const closePolicy = source.match(/func applicationShouldTerminateAfterLastWindowClosed\(_ sender: NSApplication\) -> Bool \{([^}]+)\}/);
assert.ok(closePolicy, 'the native app must declare its last-window policy');
assert.match(closePolicy[1], /\bfalse\b/, 'closing the last window must keep the macOS app available for reopen');
assert.match(source, /window\.isReleasedWhenClosed\s*=\s*false/, 'the main NSWindow must remain retained so reopen can show it');

const activateStart = source.indexOf('func applicationDidBecomeActive(');
assert.notEqual(activateStart, -1, 'activating an already-running Only Chat app must check server recovery');
const activateEnd = source.indexOf('\n    func applicationShouldHandleReopen(', activateStart);
assert.notEqual(activateEnd, -1, 'activation recovery must precede reopen handling');
const activateMethod = source.slice(activateStart, activateEnd);
assert.match(activateMethod, /guard hasFinishedLaunching else \{ return \}/, 'activation must not race initial launch');
assert.match(activateMethod, /recoverServerIfNeeded\(cancelPendingRetry:\s*false,\s*reloadIfAlreadyLoaded:\s*false\)/, 'activation must recover a stopped backend without disrupting a live attached session or pending retry');

const recoverStart = source.indexOf('private func recoverServerIfNeeded(');
assert.notEqual(recoverStart, -1, 'native app must expose a guarded server recovery helper');
const startServerStart = source.indexOf('\n    private func startServer()', recoverStart);
assert.notEqual(startServerStart, -1, 'recoverServerIfNeeded must delegate into startServer');
const recoverMethod = source.slice(recoverStart, startServerStart);
assert.match(recoverMethod, /guard !appIsTerminating,\s*!serverRecoveryAlertPresented else \{ return \}/, 'recovery must not run during termination or stack behind an open alert');
assert.match(recoverMethod, /guard serverProcess\?\.isRunning\s*!=\s*true,\s*!serverLaunchInProgress else \{ return \}/, 'recovery must never disturb a running DesktopServer child or duplicate an in-flight launch');
assert.match(recoverMethod, /if !cancelPendingRetry,\s*serverRestartWorkItem\s*!=\s*nil/, 'passive activation must respect a scheduled retry');
assert.match(recoverMethod, /serverRestartAttempts\s*=\s*0/, 'manual or post-exhaustion recovery resets the retry budget');
assert.match(recoverMethod, /startServer\(\)/, 'recovery must go through startServer so server probing prevents duplicates');

const probeStart = source.indexOf('\n    private func probeForExistingServer(', startServerStart);
assert.notEqual(probeStart, -1, 'startServer must be followed by probeForExistingServer');
const startServerMethod = source.slice(startServerStart, probeStart);
assert.match(startServerMethod, /probeForExistingServer\(root:\s*root\)/, 'startServer must probe for an existing compatible server before spawning a child');
assert.match(startServerMethod, /self\.serverNeedsWebViewReload \|\| self\.webView\.url\.map\(self\.isLocalAppURL\) != true/, 'probing a healthy already-loaded server must not needlessly reload the active UI');
assert.match(startServerMethod, /self\.launchServer\(root:\s*root\)/, 'startServer launches DesktopServer only when probing finds no compatible server');

const scheduleStart = source.indexOf('private func scheduleServerRestart(');
assert.notEqual(scheduleStart, -1, 'scheduleServerRestart must exist');
const waitStart = source.indexOf('\n    private func waitForServer(', scheduleStart);
assert.notEqual(waitStart, -1, 'waitForServer must follow scheduleServerRestart');
const scheduleMethod = source.slice(scheduleStart, waitStart);
assert.match(scheduleMethod, /showServerRecoveryAlert\(/, 'exhausted automatic retries must present an actionable recovery warning');

const alertStart = source.indexOf('private func showServerRecoveryAlert(');
assert.notEqual(alertStart, -1, 'exhausted-retry warning must have a dedicated actionable sheet');
const showErrorStart = source.indexOf('\n    private func showError(', alertStart);
assert.notEqual(showErrorStart, -1, 'showError must remain available for non-retryable notices');
const alertMethod = source.slice(alertStart, showErrorStart);
assert.match(alertMethod, /addButton\(withTitle:\s*"서버 다시 시작"\)/, 'exhausted-retry warning must offer a Retry server action');
assert.match(alertMethod, /addButton\(withTitle:\s*"닫기"\)/, 'exhausted-retry warning must offer a Dismiss action');
assert.match(alertMethod, /beginSheetModal\(for:\s*window\)/, 'exhausted-retry warning must remain a window sheet so normal quit works');
assert.match(alertMethod, /if response == \.alertFirstButtonReturn[\s\S]*recoverServerIfNeeded\(cancelPendingRetry:\s*true,\s*reloadIfAlreadyLoaded:\s*true\)/, 'clicking Retry server must safely restart via recoverServerIfNeeded');
assert.doesNotMatch(alertMethod, /terminate\(|exit\(|SIGKILL|kill\(/, 'exhausted-retry warning must never auto-quit or force-kill');
assert.doesNotMatch(recoverMethod, /terminate\(|exit\(|SIGKILL|kill\(/, 'recovery path must never auto-quit or force-kill');

console.log('macOSWindowReopen passed');
