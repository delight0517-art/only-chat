'use strict';

const assert = require('node:assert/strict');
const { DesktopServer, createOnlyChatActivitySnapshot } = require('../src/ui/desktop/server.js');

const checkedAt = 1_794_529_600_000;
const active = createOnlyChatActivitySnapshot({
  activeTurnCount: 2,
  checkedAt,
  startedAt: checkedAt - 1000,
  lastProgressAt: checkedAt - 250,
  progressSeq: 7,
  completedCount: 123
});
assert.deepEqual(active, {
  schema: 1,
  source: 'onlychat_progress',
  available: true,
  checkedAt: checkedAt / 1000,
  active: true,
  activeTurnCount: 2,
  startedAt: (checkedAt - 1000) / 1000,
  lastProgressAt: (checkedAt - 250) / 1000,
  progressSeq: 7,
  completedCount: 123
});

const idle = createOnlyChatActivitySnapshot({ activeTurnCount: 0, checkedAt });
assert.equal(idle.active, false);
assert.equal(idle.activeTurnCount, 0);
assert.equal(idle.startedAt, null);
assert.equal(idle.lastProgressAt, null);
assert.equal(idle.progressSeq, 0);
assert.equal(idle.completedCount, 0);

const nowIso = new Date(checkedAt - 5000).toISOString();
const queuedOnly = DesktopServer.prototype._forAiActiveSnapshot.call({
  forAiInbox: {
    entries: {
      q1: { status: 'queued', createdAt: nowIso, updatedAt: nowIso },
      c1: { status: 'completed', createdAt: nowIso, updatedAt: nowIso }
    }
  }
}, checkedAt);
assert.equal(queuedOnly.count, 0);

const runningAndQueued = DesktopServer.prototype._forAiActiveSnapshot.call({
  forAiInbox: {
    entries: {
      q1: { status: 'queued', createdAt: nowIso, updatedAt: nowIso },
      r1: { status: 'running', createdAt: nowIso, updatedAt: nowIso }
    }
  }
}, checkedAt);
assert.equal(runningAndQueued.count, 1);

console.log('onlyChat35CloserActivity.test.js: PASS');
