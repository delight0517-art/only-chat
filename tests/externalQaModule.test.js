'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

test('external-qa supports macOS (darwin) and rejects Windows (win32)', async () => {
  const qa = await import('../src/features/qa/v1.mjs');
  assert.equal(qa.EXTERNAL_QA_MODULE_VERSION, '1.0.0');
  assert.equal(qa.isExternalQaSupported('darwin'), true);
  assert.equal(qa.isExternalQaSupported('win32'), false);
  assert.deepEqual(qa.getExternalQaStatus('darwin'), {
    version: '1.0.0',
    platform: 'darwin',
    supported: true,
    capabilities: ['app.capture']
  });
  assert.deepEqual(qa.getExternalQaStatus('win32').capabilities, []);
});

test('buildCaptureArgs validates outputPath and optional windowId', async () => {
  const { buildCaptureArgs } = await import('../src/features/qa/v1.mjs');
  assert.deepEqual(buildCaptureArgs('/tmp/app-preview.png'), ['-x', '/tmp/app-preview.png']);
  assert.deepEqual(buildCaptureArgs('/tmp/app-win.png', 12345), ['-x', '-l', '12345', '/tmp/app-win.png']);
  assert.throws(() => buildCaptureArgs(''), /outputPath/);
  assert.throws(() => buildCaptureArgs('/tmp/bad.jpg'), /\.png/);
  assert.throws(() => buildCaptureArgs('/tmp/bad\0.png'), /null bytes/);
  assert.throws(() => buildCaptureArgs('/tmp/app.png', -1), /windowId/);
});
