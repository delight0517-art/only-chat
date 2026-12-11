'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { transcribeAudio } = require('../src/audio/WhisperTranscriber.js');

function harness(outcomes) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-whisper-test-'));
  const devices = [];
  const execFileImpl = (_command, args, options, callback) => {
    const device = args[args.indexOf('--device') + 1];
    devices.push(device);
    const outcome = outcomes.shift();
    if (outcome?.error) return callback(outcome.error);
    fs.writeFileSync(path.join(options.cwd, 'voice-memo.json'), JSON.stringify(outcome?.result || { text: '', language: 'en' }));
    callback(null, '', '');
  };
  const fsImpl = Object.create(fs);
  fsImpl.mkdtempSync = prefix => fs.mkdtempSync(prefix, { dir: root });
  return { root, devices, execFileImpl, fsImpl };
}

async function runScenario(outcomes) {
  const h = harness(outcomes);
  try {
    const result = await transcribeAudio({ audioBytes: Buffer.alloc(256), extension: '.wav', whisper: '/whisper',
      platform: 'darwin', arch: 'arm64', execFileImpl: h.execFileImpl, fsImpl: h.fsImpl, osImpl: { tmpdir: () => h.root } });
    return { ...h, result };
  } catch (error) {
    return { ...h, error };
  }
}

test('retries empty MPS output once on CPU and removes temporary audio', async t => {
  const { devices, result, root } = await runScenario([{ result: { text: '  ', language: 'en' } }, { result: { text: 'hello', language: 'en' } }]);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(devices, ['mps', 'cpu']);
  assert.deepEqual(result, { transcript: 'hello', language: 'en' });
  assert.deepEqual(fs.readdirSync(root), []);
});

test('keeps non-empty MPS output on the fast path', async t => {
  const { devices, result, root } = await runScenario([{ result: { text: '안녕하세요', language: 'ko' } }]);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(devices, ['mps']);
  assert.equal(result.transcript, '안녕하세요');
  assert.deepEqual(fs.readdirSync(root), []);
});

test('retries an MPS execution error on CPU', async t => {
  const { devices, result, root } = await runScenario([{ error: new Error('MPS failed') }, { result: { text: 'hello', language: 'en' } }]);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(devices, ['mps', 'cpu']);
  assert.equal(result.transcript, 'hello');
  assert.deepEqual(fs.readdirSync(root), []);
});

test('propagates CPU failure and still removes temporary audio', async t => {
  const { devices, error, root } = await runScenario([{ result: { text: '', language: 'en' } }, { error: new Error('CPU failed') }]);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(devices, ['mps', 'cpu']);
  assert.equal(error?.message, 'CPU failed');
  assert.deepEqual(fs.readdirSync(root), []);
});
