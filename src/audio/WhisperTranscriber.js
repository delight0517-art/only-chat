'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

function runWhisper(execFileImpl, whisper, audioPath, outputDir, device) {
  return new Promise((resolve, reject) => {
    execFileImpl(whisper, [audioPath, '--model', 'base', '--device', device, '--output_dir', outputDir,
      '--output_format', 'json', '--verbose', 'False'], {
      cwd: outputDir, timeout: 600000, maxBuffer: 2 * 1024 * 1024
    }, error => error ? reject(error) : resolve());
  });
}

async function transcribeAudio({ audioBytes, extension, whisper, platform = process.platform,
  arch = process.arch, execFileImpl = execFile, fsImpl = fs, osImpl = os, pathImpl = path }) {
  const tempDir = fsImpl.mkdtempSync(pathImpl.join(osImpl.tmpdir(), 'onlychat-voice-'));
  const audioPath = pathImpl.join(tempDir, `voice-memo${extension}`);
  try {
    fsImpl.writeFileSync(audioPath, audioBytes, { mode: 0o600, flag: 'wx' });
    const preferredDevice = platform === 'darwin' && arch === 'arm64' ? 'mps' : 'cpu';
    const transcribe = async device => {
      await runWhisper(execFileImpl, whisper, audioPath, tempDir, device);
      const result = JSON.parse(fsImpl.readFileSync(pathImpl.join(tempDir, 'voice-memo.json'), 'utf8'));
      return { transcript: String(result.text || '').trim(), language: String(result.language || '자동 감지') };
    };

    if (preferredDevice !== 'mps') return await transcribe('cpu');
    try {
      const result = await transcribe('mps');
      if (result.transcript) return result;
    } catch (_) {
      // Retry once on CPU below; the existing route maps a CPU failure to HTTP 503.
    }
    return await transcribe('cpu');
  } finally {
    try { fsImpl.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
  }
}

module.exports = { transcribeAudio };
