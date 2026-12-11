'use strict';

const { app, BrowserWindow, dialog, ipcMain, session, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DesktopServer } = require('./server.js');
const { EmbeddedBrowser } = require('../../browser/EmbeddedBrowser.js');
const { FocusFencePolicy } = require('../../browser/FocusFencePolicy.js');
const {
  HEARTBEAT_CHANNEL,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  isHeartbeatStale,
  isRecoverableGpuExit,
  nextRecoveryAction,
  softwareRenderingRelaunchArgs,
  usesSoftwareRendering,
} = require('./rendererRecovery.js');

let server;
let window;
let serverUrl = null;
let windowCreationPromise = null;
let lastRendererHeartbeatAt = 0;
let rendererHealthySinceAt = 0;
let rendererRecoveryAttempts = 0;
let softwareRestartRequested = false;
let heartbeatTimer = null;
const softwareRenderingEnabled = usesSoftwareRendering(process.platform, process.argv);
const isolatedProfileDir = process.env.ONLY_CHAT_ISOLATED_PROFILE || null;
if (softwareRenderingEnabled) app.commandLine.appendSwitch('disable-gpu');

function restartWithSoftwareRendering(reason) {
  if (softwareRenderingEnabled || softwareRestartRequested) return false;
  softwareRestartRequested = true;
  console.error(`Only Chat renderer recovery: restarting with software rendering (${reason}).`);
  app.relaunch({ args: softwareRenderingRelaunchArgs(process.argv.slice(1)) });
  app.quit();
  return true;
}

function recoverUnresponsiveRenderer() {
  const current = window;
  if (!current || current.isDestroyed() || !current.isVisible()) return;
  const contents = current.webContents;
  if (isHeartbeatStale({
    lastHeartbeatAt: lastRendererHeartbeatAt,
    now: Date.now(),
    visible: true,
    loading: contents.isLoadingMainFrame(),
  })) {
    const action = nextRecoveryAction({
      attempts: rendererRecoveryAttempts,
      softwareRendering: softwareRenderingEnabled,
    });
    rendererRecoveryAttempts += 1;
    lastRendererHeartbeatAt = Date.now();
    if (action === 'reload-renderer') {
      console.error('Only Chat renderer heartbeat timed out; reloading once.');
      contents.reload();
    } else if (action === 'restart-with-software-rendering') {
      restartWithSoftwareRendering('renderer-heartbeat-timeout');
    } else {
      console.error('Only Chat renderer heartbeat remains missing after software fallback; automatic retries stopped.');
    }
  }
}

ipcMain.on(HEARTBEAT_CHANNEL, event => {
  if (!window || window.isDestroyed() || event.sender.id !== window.webContents.id) return;
  const now = Date.now();
  lastRendererHeartbeatAt = now;
  if (!rendererHealthySinceAt) rendererHealthySinceAt = now;
  else if (now - rendererHealthySinceAt >= HEARTBEAT_TIMEOUT_MS * 2) {
    rendererRecoveryAttempts = 0;
  }
});

app.on('child-process-gone', (_event, details) => {
  if (isRecoverableGpuExit(process.platform, details)) {
    restartWithSoftwareRendering(`GPU-${details.reason}`);
  }
});
const isolated = process.env.ONLY_CHAT_TEST_MODE === '1' || !!isolatedProfileDir;
if (isolated) {
  if (!isolatedProfileDir || !path.isAbsolute(isolatedProfileDir)) throw new Error('Set ONLY_CHAT_ISOLATED_PROFILE to an absolute temporary directory.');
  const resolvedProfile = path.resolve(isolatedProfileDir);
  const tempRoot = path.resolve(os.tmpdir());
  const lexicalRelative = path.relative(tempRoot, resolvedProfile);
  if (!lexicalRelative || lexicalRelative === '..' || lexicalRelative.startsWith(`..${path.sep}`) || path.isAbsolute(lexicalRelative)) throw new Error('ONLY_CHAT_ISOLATED_PROFILE must be a dedicated directory inside the system temporary folder.');
  let ancestor = resolvedProfile;
  while (!fs.existsSync(ancestor) && ancestor !== path.dirname(ancestor)) ancestor = path.dirname(ancestor);
  const realAncestorRelative = path.relative(fs.realpathSync(tempRoot), fs.realpathSync(ancestor));
  if (realAncestorRelative === '..' || realAncestorRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realAncestorRelative)) throw new Error('ONLY_CHAT_ISOLATED_PROFILE resolves outside the system temporary folder.');
  fs.mkdirSync(resolvedProfile, { recursive: true });
  const realRelative = path.relative(fs.realpathSync(tempRoot), fs.realpathSync(resolvedProfile));
  if (!realRelative || realRelative === '..' || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) throw new Error('ONLY_CHAT_ISOLATED_PROFILE must resolve to a dedicated directory inside the system temporary folder.');
  app.setPath('userData', path.join(isolatedProfileDir, 'electron-profile'));
  app.setPath('sessionData', path.join(isolatedProfileDir, 'electron-profile', 'session-data'));
}

async function start() {
  const workspaceDir = isolated ? path.join(isolatedProfileDir, 'workspace') : path.join(app.getPath('documents'), 'Only Chat');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const browser = isolated ? null : new EmbeddedBrowser({ BrowserWindow, session: session.fromPartition('persist:onlychat-browser'), policy: new FocusFencePolicy() });
  server = new DesktopServer({
    port: Number(process.env.PORT) || 8899,
    workspaceDir,
    browser,
    isolated,
    dataDir: isolatedProfileDir,
    openExternal: target => shell.openExternal(target),
    focusWindow: async () => {
      if (process.platform === 'darwin' && app.dock && typeof app.dock.show === 'function') {
        await app.dock.show();
      }
      const win = await createMainWindow();
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore();
        win.show();
        if (typeof win.moveTop === 'function') win.moveTop();
        win.focus();
      }
      if (typeof app.focus === 'function') {
        app.focus({ steal: true });
      }
      return true;
    },
    chooseWorkspace: async () => {
      if (!window || window.isDestroyed()) return null;
      const result = await dialog.showOpenDialog(window, { properties: ['openDirectory'] });
      return result.canceled ? null : result.filePaths?.[0] || null;
    }
  });
  ({ url: serverUrl } = await server.start());
  heartbeatTimer = setInterval(recoverUnresponsiveRenderer, HEARTBEAT_INTERVAL_MS);
  await createMainWindow();
  void server.resumeInterruptedTurn().catch(error => {
    console.error('Only Chat restart recovery failed:', error?.message || error);
  });
}

async function createMainWindow() {
  if (window && !window.isDestroyed()) {
    window.show();
    window.focus();
    return window;
  }
  if (!serverUrl) throw new Error('Only Chat server is not ready to create its window.');
  if (windowCreationPromise) return windowCreationPromise;
  const createdWindow = new BrowserWindow({
    width: 1280,
    height: 850,
    minWidth: 900,
    minHeight: 620,
    title: 'Only Chat',
    webPreferences: {
      preload: path.join(__dirname, 'electron-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    }
  });
  window = createdWindow;
  lastRendererHeartbeatAt = Date.now();
  rendererHealthySinceAt = 0;
  createdWindow.webContents.on('did-finish-load', () => {
    lastRendererHeartbeatAt = Date.now();
    rendererHealthySinceAt = 0;
  });
  createdWindow.on('show', () => {
    lastRendererHeartbeatAt = Date.now();
    rendererHealthySinceAt = 0;
  });
  createdWindow.webContents.on('render-process-gone', (_event, details) => {
    if (!['crashed', 'oom'].includes(details?.reason)) return;
    const action = nextRecoveryAction({
      attempts: rendererRecoveryAttempts,
      softwareRendering: softwareRenderingEnabled,
    });
    rendererRecoveryAttempts += 1;
    if (action === 'reload-renderer') {
      console.error(`Only Chat renderer exited (${details.reason}); reloading once.`);
      createdWindow.webContents.reload();
    } else if (action === 'restart-with-software-rendering') {
      restartWithSoftwareRendering(`renderer-${details.reason}`);
    } else {
      console.error(`Only Chat renderer exited again after software fallback (${details.reason}); automatic retries stopped.`);
    }
  });
  createdWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:\/\//i.test(target)) shell.openExternal(target);
    return { action: 'deny' };
  });
  createdWindow.on('closed', () => {
    if (window === createdWindow) window = null;
  });
  windowCreationPromise = createdWindow.loadURL(serverUrl).then(() => createdWindow).catch(error => {
    if (window === createdWindow) window = null;
    throw error;
  }).finally(() => { windowCreationPromise = null; });
  return windowCreationPromise;
}

app.whenReady().then(start).catch(error => {
  console.error('Only Chat failed to start:', error);
  app.quit();
});

app.on('activate', () => {
  if (!serverUrl) return;
  void createMainWindow().catch(error => {
    console.error('Only Chat window re-open failed:', error?.message || error);
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('before-quit', () => server?.stop());
app.on('before-quit', () => {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
});
