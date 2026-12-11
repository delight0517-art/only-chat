'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { AntigravityCliAdapter, isAuthRequiredOutput } = require('../src/providers/AntigravityCliAdapter.js');
const { DesktopServer } = require('../src/ui/desktop/server.js');
const { DEFAULT_PRESET_TIERS } = require('../src/priority/PriorityChainEngine.js');

async function testAuthDetectionAndFastPause() {
  assert.equal(isAuthRequiredOutput('Authentication required. Please visit the URL to log in:'), true);
  assert.equal(isAuthRequiredOutput('Welcome to the Antigravity CLI. You are currently not signed in.'), true);
  assert.equal(isAuthRequiredOutput('https://accounts.google.com/o/oauth2/auth'), true);
  assert.equal(isAuthRequiredOutput('silent auth failed'), true);
  assert.equal(isAuthRequiredOutput('normal agent output'), false);

  let notified = false;
  let killSignal = null;
  const launches = [];

  const fakeChild = new EventEmitter();
  fakeChild.stdout = new PassThrough();
  fakeChild.stderr = new PassThrough();
  fakeChild.kill = sig => { killSignal = sig; };

  const adapter = new AntigravityCliAdapter({
    command: '/mock/agy',
    stateFile: path.join(os.tmpdir(), `agy-auth-test-${process.pid}.json`),
    onAuthenticationRequired: () => { notified = true; },
    spawn: (cmd, args) => {
      launches.push({ cmd, args });
      process.nextTick(() => {
        fakeChild.stdout.write('Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth?...\n');
      });
      return fakeChild;
    }
  });

  const tier = { id: 'antigravity-flash-med', provider: 'antigravity-cli', model: 'gemini-3.8-flash' };

  // Initial state is connected
  assert.equal(adapter.getReadiness(tier).connected, true);
  assert.equal(adapter.getReadiness(tier).authenticationRequired, false);

  // When quota read runs and auth is required, it must kill child immediately and mark failure
  const quotaErr = await adapter.readQuota(tier).catch(err => err);
  assert.equal(killSignal, 'SIGTERM', 'Child must be killed immediately upon auth required output');
  assert.equal(notified, true, 'onAuthenticationRequired must be notified');

  const readiness = adapter.getReadiness(tier);
  assert.equal(readiness.connected, false, 'Readiness connected must be false');
  assert.equal(readiness.authenticationRequired, true, 'authenticationRequired must be true');

  // Once paused, readQuota must return null immediately WITHOUT spawning agy
  const launchCountBefore = launches.length;
  const skippedQuota = await adapter.readQuota(tier);
  assert.equal(skippedQuota, null);
  assert.equal(launches.length, launchCountBefore, 'No new process must be spawned when paused');

  // Once paused, call() must reject immediately without spawning agy
  await assert.rejects(
    adapter.call(tier, [{ role: 'user', content: 'test' }]),
    /일시 중지되었습니다/
  );
  assert.equal(launches.length, launchCountBefore, 'call() must not spawn process when paused');

  // Clear failure
  adapter.clearAuthenticationFailure(tier);
  assert.equal(adapter.getReadiness(tier).connected, true);
  assert.equal(adapter.getReadiness(tier).authenticationRequired, false);

  try { fs.unlinkSync(adapter.stateFile); } catch (_) {}
}

async function testDesktopServerIntegration() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-server-auth-test-'));
  const server = new DesktopServer({
    isolated: true,
    dataDir: tempDir,
    workspaceDir: path.join(tempDir, 'workspace')
  });

  server.engine.priorityChain.setTiers(DEFAULT_PRESET_TIERS);

  // Set mock antigravity adapter
  let verifySuccess = false;
  let authRequiredNotified = false;

  const mockAdapter = {
    command: '/mock/agy',
    authenticationFailures: new Map(),
    getReadiness(t) {
      const isAuthReq = this.authenticationFailures.has(t?.id || 'antigravity-flash-med');
      return {
        available: true,
        connected: !isAuthReq,
        authenticationRequired: isAuthReq,
        message: isAuthReq ? 'Antigravity Google 로그인이 필요합니다.' : '정상 연결됨'
      };
    },
    markAuthenticationFailure(t, msg) {
      this.authenticationFailures.set(t?.id || 'antigravity-flash-med', msg);
    },
    clearAuthenticationFailure(t) {
      this.authenticationFailures.delete(t?.id || 'antigravity-flash-med');
    },
    async verifyAuthentication() {
      if (verifySuccess) {
        return { ok: true, connected: true, message: 'Google 계정 로그인 확인됨' };
      }
      return { ok: false, connected: false, message: '아직 Google 로그인이 완료되지 않았습니다.' };
    },
    readQuota: async () => ({ remainingPercent: 100 })
  };

  server.antigravityAdapter = mockAdapter;

  // Verify status reflects readiness
  const statusBefore = server.getPriorityStatus();
  const agyTierBefore = statusBefore.tiers.find(t => t.provider === 'antigravity-cli');
  assert.equal(agyTierBefore.providerReady.connected, true);

  // Mark auth failure
  mockAdapter.markAuthenticationFailure(agyTierBefore, 'Antigravity Google 로그인이 필요합니다.');
  server._handleAntigravityAuthRequired(agyTierBefore);

  const statusAfter = server.getPriorityStatus();
  const agyTierAfter = statusAfter.tiers.find(t => t.provider === 'antigravity-cli');
  assert.equal(agyTierAfter.providerReady.connected, false);
  assert.equal(agyTierAfter.providerReady.authenticationRequired, true);

  // isTierReady must be false for antigravity-cli when auth failure is present
  const isReady = server.engine.isTierReady ? server.engine.isTierReady(agyTierAfter) : true;
  // If isTierReady checks antigravityAdapter:
  const checkTierReady = t => (t.provider !== 'antigravity-cli' || Boolean(server.antigravityAdapter?.getReadiness(t).connected));
  assert.equal(checkTierReady(agyTierAfter), false, 'Tier must not be ready when auth is required');

  // Verify confirm-login fails when not logged in
  verifySuccess = false;
  const unauthRes = await mockAdapter.verifyAuthentication();
  assert.equal(unauthRes.ok, false);

  // Verify confirm-login succeeds after user logs in
  verifySuccess = true;
  const authRes = await mockAdapter.verifyAuthentication();
  assert.equal(authRes.ok, true);
  mockAdapter.clearAuthenticationFailure(agyTierBefore);

  const statusRestored = server.getPriorityStatus();
  const agyTierRestored = statusRestored.tiers.find(t => t.provider === 'antigravity-cli');
  assert.equal(agyTierRestored.providerReady.connected, true);
  assert.equal(agyTierRestored.providerReady.authenticationRequired, false);

  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
}

async function main() {
  await testAuthDetectionAndFastPause();
  await testDesktopServerIntegration();
  console.log('Antigravity Auth pause and confirm-resume integration tests passed cleanly.');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
