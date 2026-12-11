'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CodexGoalEngine } = require('../src/connectors/CodexGoalEngine');
const { ForAiFeedbackInbox } = require('../src/connectors/ForAiFeedbackInbox');

test('CodexGoalEngine prunes and archives excess terminal goals while preserving active goals', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-prune-'));
  try {
    const storePath = path.join(tmpDir, 'codex-goals-store.json');
    const now = Date.now();
    const seed = {
      'goal-active': {
        id: 'goal-active',
        status: 'active',
        createdAt: new Date(now - 10 * 86400 * 1000).toISOString(),
        updatedAt: new Date(now - 10 * 86400 * 1000).toISOString(),
        rawGoalText: 'active',
        steps: [{ stepIndex: 0, status: 'pending', result: 'keep' }],
      },
    };
    for (let i = 0; i < 150; i++) {
      const ts = new Date(now - i * 60 * 1000).toISOString();
      seed[`goal-term-${i}`] = {
        id: `goal-term-${i}`,
        status: 'completed',
        createdAt: ts,
        updatedAt: ts,
        rawGoalText: 'x'.repeat(2500),
        steps: [{ stepIndex: 0, status: 'completed', result: 'y'.repeat(2500) }],
      };
    }
    fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));

    const engine = new CodexGoalEngine({ dataDir: tmpDir });
    assert.ok(engine.goals['goal-active'], 'active goal must be preserved');
    const termRemaining = Object.values(engine.goals).filter(g => g.status === 'completed');
    assert.equal(termRemaining.length, 120, 'should keep newest 120 terminal goals');
    assert.ok(termRemaining[0].rawGoalText.length <= 1000, 'terminal rawGoalText should be trimmed');
    assert.ok(termRemaining[0].steps[0].result.length <= 600, 'terminal step.result should be trimmed');

    const backupFiles = fs.readdirSync(path.join(tmpDir, 'backups'));
    assert.ok(backupFiles.some(f => f.startsWith('codex-goals-archive-')), 'evicted goals should be archived');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ForAiFeedbackInbox requeues recent running entries on restart instead of marking permanently interrupted', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-requeue-'));
  try {
    const inboxFile = path.join(tmpDir, 'for-ai-feedback-inbox.json');
    const nowIso = new Date().toISOString();
    const oldIso = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(inboxFile, JSON.stringify({
      version: 1,
      entries: {
        recentRunning: {
          id: 'recentRunning',
          status: 'running',
          createdAt: nowIso,
          updatedAt: nowIso,
          restartRetryCount: 0,
        },
        exhaustedRunning: {
          id: 'exhaustedRunning',
          status: 'running',
          createdAt: nowIso,
          updatedAt: nowIso,
          restartRetryCount: 2,
        },
        staleRunning: {
          id: 'staleRunning',
          status: 'running',
          createdAt: oldIso,
          updatedAt: oldIso,
          restartRetryCount: 0,
        },
      },
    }), { mode: 0o600 });

    const inbox = new ForAiFeedbackInbox({ dataDir: tmpDir, dispatcher: { on() {} } });
    assert.equal(inbox.entries.recentRunning.status, 'queued');
    assert.equal(inbox.entries.recentRunning.inboxQueued, true);
    assert.equal(inbox.entries.recentRunning.restartRetryCount, 1);

    assert.equal(inbox.entries.exhaustedRunning.status, 'interrupted');
    assert.equal(inbox.entries.staleRunning.status, 'interrupted');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
