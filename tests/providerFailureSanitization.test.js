'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgentEngine, providerFailureCategory, safeProviderAttemptSummary } = require('../src/core/AgentEngine.js');
const { DEFAULT_PRESET_TIERS } = require('../src/priority/PriorityChainEngine.js');

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-provider-failure-'));
  const markers = ['private@example.invalid', 'sk-fake-token-12345', 'PROMPT_SECRET_MARKER', 'OUTPUT_SECRET_MARKER', 'stderr-secret-marker'];
  const syntheticError = new Error(`network unavailable ${markers.join(' ')}`);
  syntheticError.code = 'provider_error';
  syntheticError.param = 'messages';
  syntheticError.toolCapabilityFailure = true;
  syntheticError.stderr = `stderr ${markers[4]}`;
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.map(String).join(' '));

  try {
    const engine = new AgentEngine({
      isolated: true,
      dataDir,
      workspaceDir: path.join(dataDir, 'workspace'),
      notify: () => {},
      providerAdapter: async () => { throw syntheticError; }
    });
    engine.priorityChain.setTiers([
      { ...DEFAULT_PRESET_TIERS[0], tier: 1, id: 'disabled-first', enabled: false },
      { ...DEFAULT_PRESET_TIERS[0], tier: 2, id: 'synthetic-attempted-tier', model: 'gpt-6-luna', enabled: true }
    ]);

    let surfacedFailure;
    try {
      await engine.executeTurn('synthetic prompt', { reasoningEffort: 'low' });
      assert.fail('expected provider failure');
    } catch (error) {
      surfacedFailure = error;
    }

    assert.strictEqual(surfacedFailure.category, 'network_unavailable');
    assert.strictEqual(surfacedFailure.model, 'gpt-6-luna');
    assert.strictEqual(surfacedFailure.rank, 2, 'error metadata retains the numeric rank of the attempted tier');
    assert.strictEqual(surfacedFailure.attempts[0].code, 'provider_error', 'safe upstream error codes survive failure classification for self-diagnosis');
    assert.strictEqual(surfacedFailure.attempts[0].param, 'messages', 'only allowlisted provider parameters survive classification');
    assert.strictEqual(surfacedFailure.attempts[0].toolCapabilityFailure, true, 'tool capability rejection is preserved as a safe boolean');
    assert.strictEqual(surfacedFailure.message, 'All eligible provider tiers failed.');
    const exposed = JSON.stringify({
      logs: warnings,
      failure: { message: surfacedFailure.message, category: surfacedFailure.category, model: surfacedFailure.model, tier: surfacedFailure.tier, stderr: surfacedFailure.stderr, attempts: surfacedFailure.attempts }
    });
    for (const marker of markers) assert.ok(!exposed.includes(marker), `sensitive marker leaked: ${marker}`);
    assert.ok(warnings.some(line => line.includes('network_unavailable')), 'safe category must remain in the logs');
    assert.ok(warnings.some(line => line.includes('gpt-6-luna')), 'safe model must remain in the logs');
    assert.equal(providerFailureCategory(new Error('HTTP 403')), 'provider_failure', 'bare HTTP 403 is not enough to classify a sandbox block');
    assert.equal(providerFailureCategory(new Error('sandbox permission denied')), 'sandbox_permission_blocked');
    assert.equal(providerFailureCategory(new Error('AI Account Router returned HTTP 503 (missing_credential).')), 'authentication');
    assert.equal(providerFailureCategory(new Error('ChatGPT sign-in is required.')), 'authentication');
    assert.equal(providerFailureCategory(Object.assign(new Error('AI Account Router request failed.'), { code: 'provider-quota' })), 'quota_rate_limit');
    assert.equal(providerFailureCategory(Object.assign(new Error('AI Account Router request failed.'), { code: 'invalid_api_key' })), 'authentication');

    const providerAttempts = JSON.parse(safeProviderAttemptSummary([{
      category: 'provider_failure', provider: 'antigravity-cli', model: 'synthetic-model', rank: 1,
      code: 'provider-error', param: 'reasoning_effort', httpStatus: 503, toolRequestFailure: true,
      account: markers[0], message: markers[1], apiKey: markers[2], responseBody: markers[3]
    }]));
    assert.deepEqual(providerAttempts, [{ category: 'provider_failure', provider: 'antigravity-cli', model: 'synthetic-model',
      rank: 1, code: 'provider-error', param: 'reasoning_effort', httpStatus: 503, toolRequestFailure: true }]);
    assert.ok(!JSON.stringify(providerAttempts).includes(markers[0]), 'provider diagnostics must not retain account identity');

    engine.priorityChain.setTiers([{ id: 'synthetic-dispatch-tier', tier: 1, provider: 'synthetic', model: 'gpt-6-luna', enabled: true }]);
    engine.priorityChain.isTierReady = () => true;
    const failedTask = await engine._executeDispatchedTask({ id: 'provider-failure-diagnostic', title: 'Safe failure diagnostic',
      prompt: 'Return a provider failure.', allowedTools: [], targetFiles: [] });
    assert.equal(failedTask.status, 'failed');
    assert.match(failedTask.error, /Provider attempts: \[\{"category":"network_unavailable","provider":"synthetic"/);
    assert.match(failedTask.error, /"code":"provider_error"/);
    assert.match(failedTask.error, /"param":"messages"/);
    for (const marker of markers) assert.ok(!failedTask.error.includes(marker), `task error leaked: ${marker}`);
  } finally {
    console.warn = originalWarn;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

main().then(() => console.log('PASS provider failure sanitization')).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
