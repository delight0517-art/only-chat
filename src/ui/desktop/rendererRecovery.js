'use strict';

const SOFTWARE_RENDERING_ARG = '--only-chat-software-rendering';
const HEARTBEAT_INTERVAL_MS = 5_000;
const HEARTBEAT_TIMEOUT_MS = 30_000;

function usesSoftwareRendering(platform, argv) {
  return platform === 'win32' && argv.includes(SOFTWARE_RENDERING_ARG);
}

function isRecoverableGpuExit(platform, details) {
  return platform === 'win32' && details?.type === 'GPU' &&
    ['crashed', 'oom'].includes(details.reason);
}

function isHeartbeatStale({ lastHeartbeatAt, now, visible, loading, timeoutMs = HEARTBEAT_TIMEOUT_MS }) {
  return visible && !loading && Number.isFinite(lastHeartbeatAt) &&
    now - lastHeartbeatAt >= timeoutMs;
}

function nextRecoveryAction({ attempts, softwareRendering }) {
  if (attempts <= 0) return 'reload-renderer';
  return softwareRendering ? 'stop-after-fallback-failure' : 'restart-with-software-rendering';
}

function softwareRenderingRelaunchArgs(argv) {
  return [...argv.filter(arg => arg !== SOFTWARE_RENDERING_ARG), SOFTWARE_RENDERING_ARG];
}

module.exports = {
  SOFTWARE_RENDERING_ARG,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  usesSoftwareRendering,
  isRecoverableGpuExit,
  isHeartbeatStale,
  nextRecoveryAction,
  softwareRenderingRelaunchArgs,
};
