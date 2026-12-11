'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const { readLocalJevAdvice, jevAdviceMessage } = require('../src/core/JevPreflight');
const { AgentEngine } = require('../src/core/AgentEngine');

test('local Jev returns only allowlisted advice and receives bounded text via stdin', async () => {
  const enginePath = __filename;
  const run = (command, args, options, callback) => {
    assert.equal(args.at(-1), enginePath);
    assert.ok(!args.includes('a'.repeat(1500)));
    assert.equal(options.timeout, 4500);
    const stdin = new PassThrough();
    stdin.on('data', bytes => assert.equal(bytes.length, 1200));
    stdin.on('finish', () => callback(null, JSON.stringify({ status: 'done', provider: 'ollama:qwen2.5:3b', route: 'local_scout', risk: 'low', extra: 'ignore me' })));
    return { stdin };
  };
  const advice = await readLocalJevAdvice('a'.repeat(1500), { enginePath, run });
  assert.deepEqual(advice, { route: 'local_scout', risk: 'low', provider: 'ollama:qwen2.5:3b' });
  assert.match(jevAdviceMessage(advice).content, /Honor the selected provider, tool scope, dependencies, and approval checks/);
  const unavailable = await readLocalJevAdvice('x', { enginePath, run: (_cmd, _args, _options, callback) => {
    callback(null, '{"status":"done","provider":"unverified","route":"chatgpt","risk":"high"}');
    return {};
  } });
  assert.equal(unavailable, null);
});

test('local Jev advice reaches normal chat and BigBrother manager inference', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-jev-inference-'));
  const providerHistories = [];
  const preflightScopes = [];
  const preflightTimeouts = [];
  const advice = { route: 'local_scout', risk: 'medium', provider: 'ollama:qwen2.5:3b' };
  const engine = new AgentEngine({
    isolated: true,
    dataDir,
    workspaceDir: path.join(dataDir, 'workspace'),
    dispatcherAutoStart: false,
    jevPreflight: async (prompt, options) => {
      assert.match(prompt, /Jev integration prompt/);
      preflightTimeouts.push(options?.timeout);
      return advice;
    },
    providerAdapter: async (_tier, history) => {
      providerHistories.push(history);
      return { content: 'synthetic response', toolCalls: [] };
    }
  });

  try {
    engine.priorityChain.upsertTier({ id: 'jev-test', name: 'Jev test provider', provider: 'test', model: 'offline', enabled: true });
    await engine.executeTurn('Jev integration prompt for normal chat.', {
      reasoningEffort: 'low',
      onJevPreflight: event => preflightScopes.push(event.scope)
    });
    await engine.executeTurn('Jev integration prompt for BBS manager.', {
      reasoningEffort: 'low',
      managerMode: true,
      managerSystemMessage: { role: 'system', content: 'Synthetic BigBrother manager instructions.' },
      onJevPreflight: event => preflightScopes.push(event.scope)
    });

    assert.equal(providerHistories.length, 2);
    for (const history of providerHistories) {
      assert.match(history[0].content, /Local Jev preflight \(ollama:qwen2\.5:3b\)/);
      assert.match(history[0].content, /route suggestion local_scout, risk medium/);
    }
    assert.equal(providerHistories[1][1].content, 'Synthetic BigBrother manager instructions.');
    assert.deepEqual(preflightScopes, ['chat', 'bbs-manager']);
    assert.deepEqual(preflightTimeouts, [4_500, 25_000], 'BBS manager Jev gets a bounded cold-start window without delaying normal chat');
  } finally {
    engine.dispatcher.stop();
    engine.skills.stopWatching();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
