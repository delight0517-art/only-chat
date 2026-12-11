'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const {
  StarDeskDockVisibility,
  StarDeskDockVisibilitySettings,
  isStarDeskRemoteControlActive
} = require('../src/core/StarDeskDockVisibility.js');
const { DesktopServer } = require('../src/ui/desktop/server.js');

const ACTIVE_PMSET_SAMPLE = `2026-12-06 10:51:43 +0900
Assertion status system-wide:
   PreventUserIdleDisplaySleep    1
Listed by owning process:
   pid 54418(StarDeskServer): [0x0003e13700058ed9] 00:12:37 PreventUserIdleDisplaySleep named: "StarDesk Disable Display Sleep"
   pid 422(WindowServer): [0x0003e13f00098f03] 00:00:02 UserIsActive named: "com.apple.iohideventsystem.queue.tickle.nxevent service:IOHIDSystem pid:54418 process:StarDeskServer"
`;

const IDLE_PMSET_SAMPLE = `2026-12-06 11:10:00 +0900
Assertion status system-wide:
   PreventUserIdleDisplaySleep    0
Listed by owning process:
   pid 363(powerd): [0x0001650200019638] 45:27:09 PreventUserIdleSystemSleep named: "Powerd - Prevent sleep while display is on"
`;

test('isStarDeskRemoteControlActive detects StarDeskServer session assertions only', () => {
  assert.equal(isStarDeskRemoteControlActive(''), false);
  assert.equal(isStarDeskRemoteControlActive(IDLE_PMSET_SAMPLE), false);
  assert.equal(isStarDeskRemoteControlActive(ACTIVE_PMSET_SAMPLE), true);
  assert.equal(
    isStarDeskRemoteControlActive('pid 999(StarDesk): [0x1] 00:00:10 PreventUserIdleSystemSleep named: "Idle"'),
    false
  );
});

test('StarDeskDockVisibilitySettings defaults to enabled and persists securely', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-stardesk-settings-'));
  try {
    const file = path.join(dir, 'stardesk-dock-visibility.json');
    const settings = new StarDeskDockVisibilitySettings(file);
    assert.deepEqual(settings.get(), { enabled: true, windowNavigator: true, capsLockLanguageSwitch: true });

    assert.deepEqual(settings.set(false), { enabled: false, windowNavigator: true, capsLockLanguageSwitch: true });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(new StarDeskDockVisibilitySettings(file).get(), { enabled: false, windowNavigator: true, capsLockLanguageSwitch: true });

    assert.deepEqual(settings.set({ windowNavigator: false, capsLockLanguageSwitch: false }), {
      enabled: false,
      windowNavigator: false,
      capsLockLanguageSwitch: false
    });
    assert.deepEqual(new StarDeskDockVisibilitySettings(file).get(), {
      enabled: false,
      windowNavigator: false,
      capsLockLanguageSwitch: false
    });

    const malformed = path.join(dir, 'malformed.json');
    fs.writeFileSync(malformed, '{broken');
    assert.deepEqual(new StarDeskDockVisibilitySettings(malformed).get(), {
      enabled: false,
      windowNavigator: false,
      capsLockLanguageSwitch: false
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('StarDeskDockVisibility shows hidden Dock while StarDesk controls and restores on disconnect', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-stardesk-dock-'));
  try {
    let assertions = IDLE_PMSET_SAMPLE;
    let dockAutohide = true;
    const setCalls = [];
    let getCalls = 0;

    const controller = new StarDeskDockVisibility({
      dataDir: dir,
      supported: true,
      disableHelperAutoCompile: true,
      helperPath: '',
      readAssertions: async () => assertions,
      getDockAutohide: async () => {
        getCalls += 1;
        return dockAutohide;
      },
      setDockAutohide: async value => {
        setCalls.push(['async', value]);
        dockAutohide = value;
      },
      setDockAutohideSync: value => {
        setCalls.push(['sync', value]);
        dockAutohide = value;
      }
    });

    // Idle initially: Dock stays hidden untouched.
    let status = await controller.reconcile();
    assert.equal(status.remoteActive, false);
    assert.equal(status.overriding, false);
    assert.equal(dockAutohide, true);
    assert.equal(setCalls.length, 0);

    // StarDesk connects: Dock becomes always visible (autohide = false).
    assertions = ACTIVE_PMSET_SAMPLE;
    status = await controller.reconcile();
    assert.equal(status.remoteActive, true);
    assert.equal(status.overriding, true);
    assert.equal(status.previousAutohide, true);
    assert.equal(dockAutohide, false);
    assert.deepEqual(setCalls, [['async', false]]);

    // Subsequent poll while still connected does not thrash Dock APIs.
    const previousGetCalls = getCalls;
    status = await controller.reconcile();
    assert.equal(getCalls, previousGetCalls);
    assert.deepEqual(setCalls, [['async', false]]);

    // StarDesk disconnects: Dock restores to autohide = true.
    assertions = IDLE_PMSET_SAMPLE;
    status = await controller.reconcile();
    assert.equal(status.remoteActive, false);
    assert.equal(status.overriding, false);
    assert.equal(status.previousAutohide, null);
    assert.equal(dockAutohide, true);
    assert.deepEqual(setCalls, [['async', false], ['async', true]]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('StarDeskDockVisibility leaves already-visible Dock untouched', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-stardesk-visible-'));
  try {
    let assertions = ACTIVE_PMSET_SAMPLE;
    let dockAutohide = false;
    const setCalls = [];

    const controller = new StarDeskDockVisibility({
      dataDir: dir,
      supported: true,
      disableHelperAutoCompile: true,
      helperPath: '',
      readAssertions: async () => assertions,
      getDockAutohide: async () => dockAutohide,
      setDockAutohide: async value => {
        setCalls.push(value);
        dockAutohide = value;
      },
      setDockAutohideSync: value => {
        setCalls.push(value);
        dockAutohide = value;
      }
    });

    let status = await controller.reconcile();
    assert.equal(status.remoteActive, true);
    assert.equal(status.overriding, false);
    assert.equal(dockAutohide, false);
    assert.deepEqual(setCalls, []);

    assertions = IDLE_PMSET_SAMPLE;
    status = await controller.reconcile();
    assert.equal(status.remoteActive, false);
    assert.equal(status.overriding, false);
    assert.equal(dockAutohide, false);
    assert.deepEqual(setCalls, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('StarDeskDockVisibility preserves override on pmset error, recovers persisted override, and restores on disable/stop', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-stardesk-recovery-'));
  try {
    let shouldFailAssertions = false;
    let assertions = ACTIVE_PMSET_SAMPLE;
    let dockAutohide = true;
    const setCalls = [];

    const makeController = () => new StarDeskDockVisibility({
      dataDir: dir,
      supported: true,
      disableHelperAutoCompile: true,
      helperPath: '',
      readAssertions: async () => {
        if (shouldFailAssertions) throw new Error('pmset transient failure');
        return assertions;
      },
      getDockAutohide: async () => dockAutohide,
      setDockAutohide: async value => {
        setCalls.push(['async', value]);
        dockAutohide = value;
      },
      setDockAutohideSync: value => {
        setCalls.push(['sync', value]);
        dockAutohide = value;
      }
    });

    const first = makeController();
    await first.reconcile();
    assert.equal(dockAutohide, false);

    // Transient pmset error must not restore/drop override.
    shouldFailAssertions = true;
    let status = await first.reconcile();
    assert.equal(status.overriding, true);
    assert.match(status.lastError, /pmset transient failure/);
    assert.equal(dockAutohide, false);

    // Simulate process restart while state file still records overriding=true.
    shouldFailAssertions = false;
    assertions = IDLE_PMSET_SAMPLE;
    const restarted = makeController();
    assert.equal(restarted.getStatus().overriding, true);
    status = await restarted.reconcile();
    assert.equal(status.overriding, false);
    assert.equal(dockAutohide, true);

    // Connect again, then disable all features -> immediately restores Dock.
    assertions = ACTIVE_PMSET_SAMPLE;
    await restarted.reconcile();
    assert.equal(dockAutohide, false);
    status = await restarted.setSettings({ enabled: false, windowNavigator: false, capsLockLanguageSwitch: false });
    assert.equal(status.enabled, false);
    assert.equal(status.overriding, false);
    assert.equal(dockAutohide, true);

    // Re-enable while connected, then stop() -> synchronously restores Dock.
    await restarted.setEnabled(true);
    assert.equal(dockAutohide, false);
    restarted.stop();
    assert.equal(dockAutohide, true);
    assert.equal(setCalls.at(-1)[0], 'sync');
    assert.equal(setCalls.at(-1)[1], true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('DesktopServer exposes StarDesk Dock API routes and UI controls exist', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-stardesk-http-'));
  let httpServer;
  try {
    let assertions = IDLE_PMSET_SAMPLE;
    let dockAutohide = true;
    const controller = new StarDeskDockVisibility({
      dataDir: dir,
      supported: true,
      disableHelperAutoCompile: true,
      helperPath: '',
      readAssertions: async () => assertions,
      getDockAutohide: async () => dockAutohide,
      setDockAutohide: async value => { dockAutohide = value; },
      setDockAutohideSync: value => { dockAutohide = value; }
    });

    const server = Object.create(DesktopServer.prototype);
    server.isolated = false;
    server.starDeskDockVisibility = controller;

    const sock = net.createServer();
    await new Promise((resolve, reject) => sock.listen(0, '127.0.0.1', resolve).once('error', reject));
    const { port } = sock.address();
    await new Promise(resolve => sock.close(resolve));
    server.port = port;

    httpServer = http.createServer((req, res) => server._handleRequest(req, res));
    await new Promise((resolve, reject) => httpServer.listen(port, '127.0.0.1', resolve).once('error', reject));

    const request = async (method, route, body) => {
      const response = await fetch(`http://127.0.0.1:${port}${route}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined
      });
      return { status: response.status, json: await response.json() };
    };

    const initial = await request('GET', '/api/stardesk-dock/settings');
    assert.equal(initial.status, 200);
    assert.equal(initial.json.ok, true);
    assert.equal(initial.json.enabled, true);

    assertions = ACTIVE_PMSET_SAMPLE;
    const refreshed = await request('POST', '/api/stardesk-dock/refresh');
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.json.remoteActive, true);
    assert.equal(refreshed.json.overriding, true);
    assert.equal(dockAutohide, false);

    const disabled = await request('POST', '/api/stardesk-dock/settings', { enabled: false });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.json.enabled, false);
    assert.equal(disabled.json.overriding, false);
    assert.equal(dockAutohide, true);

    const featureUpdate = await request('POST', '/api/stardesk-dock/settings', {
      windowNavigator: false,
      capsLockLanguageSwitch: true
    });
    assert.equal(featureUpdate.status, 200);
    assert.equal(featureUpdate.json.windowNavigator, false);
    assert.equal(featureUpdate.json.capsLockLanguageSwitch, true);

    const invalid = await request('POST', '/api/stardesk-dock/settings', { enabled: 'yes' });
    assert.equal(invalid.status, 400);

    const html = fs.readFileSync(require.resolve('../src/ui/desktop/index.html'), 'utf8');
    const appJs = fs.readFileSync(require.resolve('../src/ui/desktop/app.js'), 'utf8');
    assert.match(html, /id="starDeskDockAlwaysVisibleEnabled"/);
    assert.match(html, /id="starDeskWindowNavigatorEnabled"/);
    assert.match(html, /id="starDeskCapsLockSwitchEnabled"/);
    assert.match(html, /id="starDeskDockStatus"/);
    assert.match(html, /id="btnRefreshStarDeskDock"/);
    assert.match(appJs, /\/api\/stardesk-dock\/settings/);
    assert.match(appJs, /\/api\/stardesk-dock\/refresh/);
  } finally {
    if (httpServer) {
      httpServer.closeAllConnections?.();
      await new Promise(resolve => httpServer.close(resolve));
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('StarDeskDockVisibility manages native helper lifecycle and parses helper status', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-stardesk-helper-'));
  try {
    let assertions = IDLE_PMSET_SAMPLE;
    const sentMessages = [];
    const killedSignals = [];
    const spawnCalls = [];

    const controller = new StarDeskDockVisibility({
      dataDir: dir,
      supported: true,
      helperPath: '/tmp/fake-helper',
      disableHelperAutoCompile: true,
      readAssertions: async () => assertions,
      getDockAutohide: async () => false,
      setDockAutohide: async () => {},
      setDockAutohideSync: () => {},
      spawn: bin => {
        spawnCalls.push(bin);
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stdin = {
          write: chunk => sentMessages.push(JSON.parse(String(chunk).trim())),
          end: () => {}
        };
        child.kill = signal => {
          killedSignals.push(signal);
          child.emit('exit', 0, signal);
        };
        setImmediate(() => {
          child.stdout.emit('data', JSON.stringify({
            type: 'status',
            axTrusted: true,
            eventTapActive: true,
            windowNavigatorVisible: true,
            windowCount: 7,
            currentInputSource: 'com.apple.inputmethod.Korean.2SetKorean'
          }) + '\n');
        });
        return child;
      }
    });

    await controller.reconcile();
    assert.equal(spawnCalls.length, 0);

    assertions = ACTIVE_PMSET_SAMPLE;
    await controller.reconcile();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(spawnCalls.length, 1);
    assert.deepEqual(sentMessages[0], {
      type: 'config',
      remoteActive: true,
      windowNavigator: true,
      capsLockLanguageSwitch: true
    });
    const status = controller.getStatus();
    assert.equal(status.helper.running, true);
    assert.equal(status.helper.axTrusted, true);
    assert.equal(status.helper.eventTapActive, true);
    assert.equal(status.helper.windowNavigatorVisible, true);
    assert.equal(status.helper.windowCount, 7);

    assertions = IDLE_PMSET_SAMPLE;
    await controller.reconcile();
    assert.equal(sentMessages.at(-1).type, 'quit');
    assert.deepEqual(killedSignals, ['SIGTERM']);
    assert.equal(controller.getStatus().helper.running, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
