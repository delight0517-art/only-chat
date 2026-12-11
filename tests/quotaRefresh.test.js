'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  DesktopServer, nextQuotaRefreshDelay, nextQuotaResetRefreshDelay, QUOTA_REFRESH_INTERVAL_MS,
  QUOTA_RECOVERY_REFRESH_INTERVAL_MS, QUOTA_RESET_REFRESH_GRACE_MS
} = require('../src/ui/desktop/server.js');
const { DEFAULT_PRESET_TIERS } = require('../src/priority/PriorityChainEngine.js');

const resetNow = Date.parse('2026-11-13T12:00:00Z');
const resetChain = {
  chain: { tiers: [
    { id: 'high', enabled: true, provider: 'antigravity-cli' },
    { id: 'disabled', enabled: false, provider: 'antigravity-cli' },
    { id: 'local', enabled: true, provider: 'ollama' }
  ] },
  tierHealth: new Map([
    ['high', { nextResetAt: '2026-11-13T12:10:00Z' }],
    ['disabled', { nextResetAt: '2026-11-13T12:01:00Z' }],
    ['local', { nextResetAt: '2026-11-13T12:02:00Z' }]
  ])
};
assert.equal(
  nextQuotaResetRefreshDelay(resetChain, resetNow),
  10 * 60 * 1000 + QUOTA_RESET_REFRESH_GRACE_MS,
  'a known enabled Antigravity reset should trigger a near-reset refresh'
);
assert.equal(nextQuotaResetRefreshDelay(resetChain, Date.parse('2026-11-13T12:11:00Z')), null,
  'expired reset timestamps must not schedule an immediate retry loop');
assert.equal(nextQuotaRefreshDelay(resetChain, resetNow), 10 * 60 * 1000 + QUOTA_RESET_REFRESH_GRACE_MS,
  'a known reset should be checked before the normal refresh interval');
const recoveringChain = {
  chain: { tiers: [{ id: 'high', enabled: true, provider: 'antigravity-cli' }] },
  tierHealth: new Map([['high', { isThrottled: true, quotaState: 'below-threshold', nextResetAt: null }]])
};
assert.equal(nextQuotaRefreshDelay(recoveringChain, resetNow), QUOTA_RECOVERY_REFRESH_INTERVAL_MS,
  'a throttled higher-priority tier should be rechecked on a bounded recovery interval');
recoveringChain.tierHealth.get('high').nextResetAt = '2026-11-13T12:02:00Z';
assert.equal(nextQuotaRefreshDelay(recoveringChain, resetNow), 2 * 60 * 1000 + QUOTA_RESET_REFRESH_GRACE_MS,
  'a known near reset should take precedence over the recovery interval');
assert.equal(nextQuotaRefreshDelay({ chain: { tiers: [] }, tierHealth: new Map() }, resetNow), QUOTA_REFRESH_INTERVAL_MS,
  'healthy or unconfigured routing should keep the normal refresh interval');

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-quota-refresh-'));
  let server;
  try {
    let reads = 0;
    let resolveRead;
    server = new DesktopServer({
      isolated: true,
      dataDir: tempDir,
      workspaceDir: path.join(tempDir, 'workspace'),
      enableQuotaRefresh: true,
      quotaRefreshReader: tier => {
        assert.equal(tier.id, 'antigravity-flash-med');
        reads += 1;
        return new Promise(resolve => { resolveRead = resolve; });
      }
    });

    server.engine.priorityChain.setTiers(DEFAULT_PRESET_TIERS);
    // The isolated server has no real Codex adapter; make the fixture tiers ready so
    // this test exercises quota routing rather than local account discovery.
    server.engine.priorityChain.isTierReady = () => true;
    assert.equal(server.quotaRefreshIntervalMs, QUOTA_REFRESH_INTERVAL_MS, 'production quota refresh interval must be exactly 30 minutes');
    server._startQuotaRefresh();
    assert.equal(reads, 1, 'startup should begin one immediate quota read');
    const firstRefresh = server.quotaRefreshInFlight;
    const secondRefresh = server.refreshProviderQuotas();
    assert.strictEqual(secondRefresh, firstRefresh, 'a concurrent refresh should join the in-flight read');
    assert.equal(reads, 1, 'a concurrent refresh must not duplicate the provider call');

    resolveRead({ remainingPercent: 0, nextResetAt: '2026-10-31T01:37:09Z' });
    await firstRefresh;
    const priority = server.engine.priorityChain;
    assert.equal(priority.resolveActiveTier()?.id, 'codex-secondary', 'an exhausted refresh should route to tier 2');

    for (const malformed of [null, {}, { remainingPercent: '100' }, { remainingPercent: Number.NaN }]) {
      const health = priority.tierHealth.get('antigravity-flash-med');
      health.isThrottled = true;
      health.totalRemainingPercent = null;
      health.quotaState = 'limit-detected';
      const previousReads = reads;
      server.quotaRefreshReader = async () => { reads += 1; return malformed; };
      await server.refreshProviderQuotas();
      assert.equal(reads, previousReads + 1);
      assert.equal(health.totalRemainingPercent, null, 'malformed quota must not invent a numeric percentage');
      assert.equal(health.isThrottled, true, 'malformed quota must preserve exhausted/throttled state');
      assert.equal(priority.resolveActiveTier()?.id, 'codex-secondary', 'failed/malformed refresh must keep exhausted account out of active pool');
    }
    server.quotaRefreshReader = async () => { reads += 1; throw new Error('synthetic read failure'); };
    await server.refreshProviderQuotas();
    assert.equal(priority.tierHealth.get('antigravity-flash-med').totalRemainingPercent, null);
    assert.equal(priority.resolveActiveTier()?.id, 'codex-secondary');
    assert.equal(reads, 6);
    server.codexQuotaRefreshReader = async tier => ({ remainingPercent: tier.id === 'codex-secondary' ? 0 : 50 });
    await server.refreshProviderQuotas();
    assert.equal(priority.resolveActiveTier()?.id, 'codex-primary', 'a depleted Codex tier also falls back');
    server.codexQuotaRefreshReader = async () => ({ remainingPercent: 42 });
    await server.refreshProviderQuotas();
    assert.equal(priority.resolveActiveTier()?.id, 'codex-secondary', 'the higher Codex tier returns automatically after a fresh quota read');

    const tierId = 'antigravity-flash-med';
    const high = priority.tierHealth.get(tierId);
    const quotaRead = () => {
      let resolve, reject;
      server.quotaRefreshReader = () => new Promise((success, failure) => { resolve = success; reject = failure; });
      const pending = server.refreshProviderQuotas();
      return { pending, resolve, reject };
    };
    const oldModelRead = quotaRead();
    priority.upsertTier({ id: tierId, model: 'gemini-replacement' });
    oldModelRead.resolve({ remainingPercent: 0 });
    await oldModelRead.pending;
    assert.equal(high.totalRemainingPercent, null, 'a read for the previous model cannot update its replacement');
    assert.equal(high.quotaRefreshError, 'read-failed');

    const oldAccountRead = quotaRead();
    priority.upsertTier({ id: tierId, email: 'replacement@example.invalid' });
    priority.updateTierQuota(tierId, 48);
    oldAccountRead.reject(new Error('old account disconnected'));
    await oldAccountRead.pending;
    assert.equal(high.quotaRefreshError, null, 'an old account error cannot overwrite newer good health');
    assert.equal(priority.resolveActiveTier()?.id, tierId);

    const obsoleteRead = quotaRead();
    priority.markTierQuotaExhausted(tierId);
    obsoleteRead.resolve({ remainingPercent: 92 });
    await obsoleteRead.pending;
    assert.equal(high.quotaState, 'limit-detected', 'a late good snapshot cannot clear a newer provider rate limit');
    assert.equal(priority.resolveActiveTier()?.id, 'codex-secondary');

    const recoveryRead = quotaRead();
    priority.setTierRank('codex-primary', 2);
    recoveryRead.resolve({ remainingPercent: 61 });
    await recoveryRead.pending;
    assert.equal(high.totalRemainingPercent, 61, 'reordering a different account leaves this read valid');
    assert.equal(priority.resolveActiveTier()?.id, tierId, 'fresh confirmed recovery restores the higher priority');
    const reloaded = new DesktopServer({ isolated: true, dataDir: tempDir, workspaceDir: server.workspaceDir });
    try {
      reloaded.engine.priorityChain.isTierReady = () => true;
      assert.equal(reloaded.engine.priorityChain.tierHealth.get(tierId).totalRemainingPercent, 61);
      assert.equal(reloaded.engine.priorityChain.resolveActiveTier()?.id, tierId);
    } finally { reloaded.stop(); }

    console.log('Quota refresh passed: 30-minute healthy interval, 5-minute throttled recovery, reset-time refresh, in-flight deduplication, and exhausted-state preservation.');
  } finally {
    server?.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
