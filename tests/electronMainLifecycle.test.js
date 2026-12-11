'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const sourcePath = require.resolve('../src/ui/desktop/electron-main.js');
const source = fs.readFileSync(sourcePath, 'utf8');

async function boot(platform = 'darwin') {
  const listeners = new Map();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-electron-lifecycle-'));
  let readyPromise;
  let quitCount = 0;
  let serverStartCount = 0;
  let recoveryCount = 0;
  class FakeWindow {
    static windows = [];
    static getAllWindows() { return this.windows.filter(item => !item.isDestroyed()); }
    constructor(options) {
      this.options = options;
      this.destroyed = false;
      this.showCount = 0;
      this.focusCount = 0;
      this.handlers = new Map();
      this.webContents = { setWindowOpenHandler: handler => { this.openHandler = handler; } };
      FakeWindow.windows.push(this);
    }
    on(name, handler) { this.handlers.set(name, handler); }
    async loadURL(url) { this.url = url; }
    isDestroyed() { return this.destroyed; }
    show() { this.showCount += 1; }
    focus() { this.focusCount += 1; }
    close() {
      this.destroyed = true;
      FakeWindow.windows = FakeWindow.windows.filter(item => item !== this);
      this.handlers.get('closed')?.();
    }
  }
  class FakeServer {
    constructor() {}
    async start() { serverStartCount += 1; return { url: 'http://127.0.0.1:8899/' }; }
    async resumeInterruptedTurn() { recoveryCount += 1; }
    stop() {}
  }
  const app = {
    whenReady() {
      return {
        then(onFulfilled, onRejected) {
          readyPromise = Promise.resolve().then(onFulfilled).catch(onRejected);
          return readyPromise;
        }
      };
    },
    on(name, handler) { listeners.set(name, handler); },
    getPath(name) { return name === 'documents' ? profileDir : profileDir; },
    setPath() {},
    quit() { quitCount += 1; }
  };
  const fakeRequire = request => {
    if (request === 'electron') return { app, BrowserWindow: FakeWindow, session: { fromPartition: () => ({}) }, shell: { openExternal: async () => {} } };
    if (request === './server.js') return { DesktopServer: FakeServer };
    if (request === '../../browser/EmbeddedBrowser.js') return { EmbeddedBrowser: class {} };
    if (request === '../../browser/FocusFencePolicy.js') return { FocusFencePolicy: class {} };
    return require(request);
  };
  const sandbox = {
    require: fakeRequire,
    process: { env: {}, platform },
    console,
    __dirname: path.dirname(sourcePath),
    __filename: sourcePath
  };
  vm.runInNewContext(source, sandbox, { filename: sourcePath });
  await readyPromise;
  await new Promise(resolve => setImmediate(resolve));
  return { app, listeners, FakeWindow, profileDir, get serverStartCount() { return serverStartCount; }, get recoveryCount() { return recoveryCount; }, get quitCount() { return quitCount; } };
}

async function main() {
  const mac = await boot('darwin');
  try {
    assert.equal(mac.FakeWindow.getAllWindows().length, 1, 'startup creates one main window');
    assert.equal(mac.serverStartCount, 1, 'startup creates the Only Chat server once');
    assert.equal(mac.recoveryCount, 1, 'restart recovery runs once at startup');
    const first = mac.FakeWindow.getAllWindows()[0];
    await mac.listeners.get('activate')();
    assert.equal(first.showCount, 1, 'activating an app with an existing window shows it');
    assert.equal(first.focusCount, 1, 'activating an app with an existing window focuses it');
    assert.equal(mac.FakeWindow.getAllWindows().length, 1, 'activation does not create a duplicate window');
    first.close();
    mac.listeners.get('window-all-closed')?.();
    assert.equal(mac.quitCount, 0, 'closing the last macOS window keeps the app alive for reactivation');
    assert.equal(typeof mac.listeners.get('activate'), 'function', 'macOS app activation is handled');
    await mac.listeners.get('activate')();
    assert.equal(mac.FakeWindow.getAllWindows().length, 1, 'activating a windowless app recreates its main window');
    assert.equal(mac.serverStartCount, 1, 'reopening a window does not start a duplicate server');
    assert.equal(mac.recoveryCount, 1, 'reopening a window does not replay restart recovery');
  } finally {
    fs.rmSync(mac.profileDir, { recursive: true, force: true });
  }

  const win = await boot('win32');
  try {
    win.listeners.get('window-all-closed')?.();
    assert.equal(win.quitCount, 1, 'non-macOS retains the normal quit-on-last-window behavior');
  } finally {
    fs.rmSync(win.profileDir, { recursive: true, force: true });
  }
  console.log('electronMainLifecycle passed');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
