'use strict';

const { ipcRenderer } = require('electron');
const HEARTBEAT_CHANNEL = 'only-chat:renderer-heartbeat';
const HEARTBEAT_INTERVAL_MS = 5_000;

function sendRendererHeartbeat() {
  if (typeof document === 'undefined' || document.visibilityState === 'visible') {
    ipcRenderer.send(HEARTBEAT_CHANNEL);
  }
}

sendRendererHeartbeat();
setInterval(sendRendererHeartbeat, HEARTBEAT_INTERVAL_MS);
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', sendRendererHeartbeat);
}
