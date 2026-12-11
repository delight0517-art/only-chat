'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const recovery = require('../src/ui/desktop/rendererRecovery.js');

test('GPU crash on Windows triggers software fallback only once', () => {
  assert.equal(recovery.isRecoverableGpuExit('win32', { type: 'GPU', reason: 'crashed' }), true);
  assert.equal(recovery.isRecoverableGpuExit('win32', { type: 'GPU', reason: 'oom' }), true);
  assert.equal(recovery.isRecoverableGpuExit('win32', { type: 'GPU', reason: 'launch-failed' }), false);
  assert.equal(recovery.isRecoverableGpuExit('darwin', { type: 'GPU', reason: 'crashed' }), false);
  assert.equal(recovery.usesSoftwareRendering('win32', ['app.exe', recovery.SOFTWARE_RENDERING_ARG]), true);
  assert.equal(recovery.usesSoftwareRendering('darwin', ['app', recovery.SOFTWARE_RENDERING_ARG]), false);
  assert.deepEqual(
    recovery.softwareRenderingRelaunchArgs(['--profile=test', recovery.SOFTWARE_RENDERING_ARG]),
    ['--profile=test', recovery.SOFTWARE_RENDERING_ARG],
  );
});

test('renderer crash recovery is bounded and stops after software fallback fails', () => {
  assert.equal(recovery.nextRecoveryAction({ attempts: 0, softwareRendering: false }), 'reload-renderer');
  assert.equal(recovery.nextRecoveryAction({ attempts: 1, softwareRendering: false }), 'restart-with-software-rendering');
  assert.equal(recovery.nextRecoveryAction({ attempts: 1, softwareRendering: true }), 'stop-after-fallback-failure');
});

test('heartbeat timeout only fires for visible, idle-to-load renderer windows', () => {
  assert.equal(recovery.isHeartbeatStale({ lastHeartbeatAt: 100, now: 30_100, visible: true, loading: false }), true);
  assert.equal(recovery.isHeartbeatStale({ lastHeartbeatAt: 100, now: 30_100, visible: false, loading: false }), false);
  assert.equal(recovery.isHeartbeatStale({ lastHeartbeatAt: 100, now: 30_100, visible: true, loading: true }), false);
  assert.equal(recovery.isHeartbeatStale({ lastHeartbeatAt: 100, now: 30_099, visible: true, loading: false }), false);
});
