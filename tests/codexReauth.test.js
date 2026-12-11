'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { CodexCliAdapter } = require('../src/providers/CodexCliAdapter.js');

function authProfile(profile, email) {
  const token = `header.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.signature`;
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(profile, 'auth.json'), JSON.stringify({ tokens: { id_token: token } }), { mode: 0o600 });
}

test('reauth is account-scoped, strips inherited API credentials, and verifies the completed account', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-reauth-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const command = path.join(root, 'codex');
  fs.writeFileSync(command, 'fixture');
  const dataDir = path.join(root, 'data');
  let spawned = 0;
  let capturedArgs;
  let capturedEnv;
  let child;
  const adapter = new CodexCliAdapter({ dataDir, command, defaultCodexHome: path.join(root, 'default-home'), spawn: (_command, args, options) => {
    spawned += 1;
    capturedArgs = args;
    capturedEnv = options.env;
    child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    return child;
  } });
  const tier = { id: 'codex-secondary', provider: 'codex', email: 'SECONDARY@example.com' };

  const started = adapter.startReauthentication(tier);
  assert.equal(started.state, 'starting');
  assert.deepEqual(capturedArgs, ['login', '--device-auth']);
  assert.match(capturedEnv.CODEX_HOME, /codex-profiles[\/]codex-secondary$/);
  for (const key of ['OPENAI_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_FEDERATION_RULE_ID', 'OPENAI_IDENTITY_TOKEN_FILE']) {
    assert.equal(Object.hasOwn(capturedEnv, key), false, `${key} must not leak into device login`);
  }
  assert.deepEqual(adapter.startReauthentication(tier), started, 'an active account attempt is reused');
  assert.equal(spawned, 1);

  child.stderr.write('Open https://auth.openai.com/codex/device and enter code ABCD-EF12');
  await new Promise(resolve => setImmediate(resolve));
  const waiting = adapter.getLoginStatus(tier.id);
  assert.equal(waiting.state, 'waiting');
  assert.equal(waiting.userCode, 'ABCD-EF12');
  assert.equal(new URL(waiting.verificationUrl).hostname, 'auth.openai.com');

  authProfile(capturedEnv.CODEX_HOME, 'secondary@example.com');
  child.emit('close', 0);
  const complete = adapter.getLoginStatus(tier.id);
  assert.equal(complete.state, 'connected');
  assert.match(complete.message, /secondary@example\.com/);
  assert.equal(complete.userCode, '', 'one-time code is removed after completion');
  assert.equal(complete.verificationUrl, '', 'verification URL is removed after completion');
});

test('reauth rejects non-Codex identities before spawning', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-reauth-reject-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const command = path.join(root, 'codex');
  fs.writeFileSync(command, 'fixture');
  let spawned = false;
  const adapter = new CodexCliAdapter({ dataDir: path.join(root, 'data'), command,
    spawn: () => { spawned = true; throw new Error('must not spawn'); } });
  assert.throws(() => adapter.startReauthentication({ id: 'other', provider: 'antigravity-cli' }), /Codex 계정을 찾을 수 없습니다/);
  assert.equal(spawned, false);
});
