'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile, execFileSync, spawn } = require('node:child_process');

const PMSET_PATH = '/usr/bin/pmset';
const PYTHON3_PATH = '/usr/bin/python3';
const SWIFTC_PATH = '/usr/bin/swiftc';
const DEFAULT_POLL_INTERVAL_MS = 3000;
const APPLICATION_SERVICES_PATH = '/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices';
const SETTING_KEYS = ['enabled', 'windowNavigator', 'capsLockLanguageSwitch'];

const PYTHON_GET_AUTOHIDE_SCRIPT = [
  'import ctypes, sys',
  `lib = ctypes.CDLL(${JSON.stringify(APPLICATION_SERVICES_PATH)})`,
  'lib.CoreDockGetAutoHideEnabled.argtypes = []',
  'lib.CoreDockGetAutoHideEnabled.restype = ctypes.c_bool',
  'sys.stdout.write("1" if lib.CoreDockGetAutoHideEnabled() else "0")'
].join('\n');

const PYTHON_SET_AUTOHIDE_SCRIPT = [
  'import ctypes, sys',
  `lib = ctypes.CDLL(${JSON.stringify(APPLICATION_SERVICES_PATH)})`,
  'lib.CoreDockSetAutoHideEnabled.argtypes = [ctypes.c_bool]',
  'lib.CoreDockSetAutoHideEnabled.restype = None',
  'target = sys.argv[1] == "1"',
  'lib.CoreDockSetAutoHideEnabled(target)'
].join('\n');

function readPrivateJsonFile(filePath, fallback) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    return null;
  }
  if (!stat.isFile()
    || (typeof process.getuid === 'function' && stat.uid !== process.getuid())
    || (stat.mode & 0o077) !== 0
    || stat.size > 4096) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return null;
  }
}

function writePrivateJsonFile(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(value));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, filePath);
    fs.chmodSync(filePath, 0o600);
  } finally {
    try { fs.unlinkSync(temporary); } catch (_) {}
  }
}

function isStarDeskRemoteControlActive(assertionsText) {
  if (typeof assertionsText !== 'string' || !assertionsText) return false;
  return /\bpid\s+\d+\(StarDesk[^)]*\):[^\n]*StarDesk Disable Display Sleep/i.test(assertionsText)
    || /\bpid\s+\d+\(StarDeskServer\):[^\n]*PreventUserIdleDisplaySleep/i.test(assertionsText);
}

function execFilePromise(file, args, execFileImpl = execFile, timeout = 4000) {
  return new Promise((resolve, reject) => {
    execFileImpl(file, args, { timeout, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

class StarDeskDockVisibilitySettings {
  constructor(filePath) {
    this.filePath = filePath;
    this.enabled = true;
    this.windowNavigator = true;
    this.capsLockLanguageSwitch = true;
    this._load();
  }

  _load() {
    const defaultValue = { enabled: true, windowNavigator: true, capsLockLanguageSwitch: true };
    const value = readPrivateJsonFile(this.filePath, defaultValue);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      this.enabled = false;
      this.windowNavigator = false;
      this.capsLockLanguageSwitch = false;
      return;
    }
    const keys = Object.keys(value);
    if (keys.length === 0 || keys.some(key => !SETTING_KEYS.includes(key) || typeof value[key] !== 'boolean')) {
      this.enabled = false;
      this.windowNavigator = false;
      this.capsLockLanguageSwitch = false;
      return;
    }
    this.enabled = typeof value.enabled === 'boolean' ? value.enabled : true;
    this.windowNavigator = typeof value.windowNavigator === 'boolean' ? value.windowNavigator : true;
    this.capsLockLanguageSwitch = typeof value.capsLockLanguageSwitch === 'boolean' ? value.capsLockLanguageSwitch : true;
  }

  get() {
    return {
      enabled: this.enabled,
      windowNavigator: this.windowNavigator,
      capsLockLanguageSwitch: this.capsLockLanguageSwitch
    };
  }

  set(next) {
    const patch = typeof next === 'boolean' ? { enabled: next } : next;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new TypeError('settings must be an object or boolean');
    }
    const updated = this.get();
    let changed = false;
    for (const key of SETTING_KEYS) {
      if (patch[key] === undefined) continue;
      if (typeof patch[key] !== 'boolean') {
        throw new TypeError(`${key} must be a boolean`);
      }
      updated[key] = patch[key];
      changed = true;
    }
    if (!changed) {
      throw new TypeError('at least one boolean setting is required');
    }
    writePrivateJsonFile(this.filePath, updated);
    this.enabled = updated.enabled;
    this.windowNavigator = updated.windowNavigator;
    this.capsLockLanguageSwitch = updated.capsLockLanguageSwitch;
    return this.get();
  }
}

class StarDeskDockVisibility {
  constructor(options = {}) {
    this.dataDir = options.dataDir || null;
    this.supported = options.supported ?? (process.platform === 'darwin' && options.isolated !== true);
    this.pollIntervalMs = Number.isFinite(options.pollIntervalMs) && options.pollIntervalMs >= 250
      ? options.pollIntervalMs
      : DEFAULT_POLL_INTERVAL_MS;
    this.settings = options.settings || (this.dataDir
      ? new StarDeskDockVisibilitySettings(path.join(this.dataDir, 'stardesk-dock-visibility.json'))
      : null);
    this.stateFilePath = options.stateFilePath || (this.dataDir
      ? path.join(this.dataDir, 'stardesk-dock-state.json')
      : null);
    this.execFileImpl = options.execFile || execFile;
    this.execFileSyncImpl = options.execFileSync || execFileSync;
    this.spawnImpl = options.spawn || spawn;
    this.projectRoot = options.projectRoot || path.resolve(__dirname, '..', '..');
    this.helperDisabled = options.disableHelper === true || options.helperPath === null || options.helperPath === '';
    this.helperPathOverride = this.helperDisabled ? null : (options.helperPath ?? process.env.ONLY_CHAT_STARDESK_HELPER ?? null);
    this.disableHelperAutoCompile = options.disableHelperAutoCompile === true;

    this._readAssertions = options.readAssertions || (async () => {
      const { stdout } = await execFilePromise(PMSET_PATH, ['-g', 'assertions'], this.execFileImpl, 4000);
      return stdout;
    });
    this._getDockAutohide = options.getDockAutohide || (async () => {
      const { stdout } = await execFilePromise(PYTHON3_PATH, ['-c', PYTHON_GET_AUTOHIDE_SCRIPT], this.execFileImpl, 4000);
      const trimmed = stdout.trim();
      if (trimmed !== '0' && trimmed !== '1') {
        throw new Error(`Unexpected Dock autohide state: ${trimmed || '(empty)'}`);
      }
      return trimmed === '1';
    });
    this._setDockAutohide = options.setDockAutohide || (async enabled => {
      await execFilePromise(PYTHON3_PATH, ['-c', PYTHON_SET_AUTOHIDE_SCRIPT, enabled ? '1' : '0'], this.execFileImpl, 4000);
    });
    this._setDockAutohideSync = options.setDockAutohideSync || (enabled => {
      this.execFileSyncImpl(PYTHON3_PATH, ['-c', PYTHON_SET_AUTOHIDE_SCRIPT, enabled ? '1' : '0'], {
        timeout: 4000,
        encoding: 'utf8'
      });
    });

    this.state = this._loadState();
    this.remoteActive = false;
    this.dockAutohide = null;
    this.lastCheckedAt = null;
    this.lastError = null;
    this._timer = null;
    this._reconcileTail = Promise.resolve();
    this._helperProcess = null;
    this._helperStdoutBuffer = '';
    this.helperStatus = {
      running: false,
      axTrusted: null,
      eventTapActive: false,
      windowNavigatorVisible: false,
      windowCount: 0,
      currentInputSource: null
    };
  }

  _loadState() {
    if (!this.stateFilePath) return { overriding: false, previousAutohide: null, updatedAt: null };
    const value = readPrivateJsonFile(this.stateFilePath, { overriding: false, previousAutohide: null, updatedAt: null });
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { overriding: false, previousAutohide: null, updatedAt: null };
    }
    const overriding = value.overriding === true;
    const previousAutohide = typeof value.previousAutohide === 'boolean' ? value.previousAutohide : null;
    const updatedAt = Number.isFinite(value.updatedAt) ? value.updatedAt : null;
    return {
      overriding: overriding && previousAutohide !== null,
      previousAutohide: overriding && previousAutohide !== null ? previousAutohide : null,
      updatedAt
    };
  }

  _saveState(nextState) {
    this.state = {
      overriding: nextState.overriding === true && typeof nextState.previousAutohide === 'boolean',
      previousAutohide: nextState.overriding === true && typeof nextState.previousAutohide === 'boolean'
        ? nextState.previousAutohide
        : null,
      updatedAt: Number.isFinite(nextState.updatedAt) ? nextState.updatedAt : Date.now()
    };
    if (this.stateFilePath) {
      try {
        writePrivateJsonFile(this.stateFilePath, this.state);
      } catch (error) {
        this.lastError = error.message || 'Dock 상태 파일을 저장하지 못했습니다.';
      }
    }
  }

  _getCurrentSettings() {
    if (this.settings) return this.settings.get();
    return { enabled: true, windowNavigator: true, capsLockLanguageSwitch: true };
  }

  isEnabled() {
    return this.supported && this._getCurrentSettings().enabled === true;
  }

  getStatus() {
    const cfg = this._getCurrentSettings();
    return {
      supported: this.supported,
      enabled: this.supported && cfg.enabled === true,
      windowNavigator: this.supported && cfg.windowNavigator === true,
      capsLockLanguageSwitch: this.supported && cfg.capsLockLanguageSwitch === true,
      remoteActive: this.remoteActive,
      overriding: this.state.overriding,
      previousAutohide: this.state.previousAutohide,
      dockAutohide: this.dockAutohide,
      lastCheckedAt: this.lastCheckedAt,
      lastError: this.lastError,
      helper: { ...this.helperStatus }
    };
  }

  _resolveHelperBinary() {
    if (this.helperDisabled) return null;
    if (this.helperPathOverride) return this.helperPathOverride;
    const packagedCandidate = path.join(path.dirname(process.execPath), '..', 'Resources', 'OnlyChatStarDeskHelper');
    if (fs.existsSync(packagedCandidate)) return packagedCandidate;

    const builtBinary = path.join(this.projectRoot, '.build', 'onlychat-stardesk-helper');
    const sourceFile = path.join(this.projectRoot, 'macOS', 'StarDeskRemoteHelper.swift');
    if (!fs.existsSync(sourceFile)) {
      return fs.existsSync(builtBinary) ? builtBinary : null;
    }
    if (this.disableHelperAutoCompile) {
      return fs.existsSync(builtBinary) ? builtBinary : null;
    }
    let needsBuild = !fs.existsSync(builtBinary);
    if (!needsBuild) {
      try {
        needsBuild = fs.statSync(sourceFile).mtimeMs > fs.statSync(builtBinary).mtimeMs;
      } catch (_) {
        needsBuild = true;
      }
    }
    if (needsBuild && fs.existsSync(SWIFTC_PATH)) {
      try {
        fs.mkdirSync(path.dirname(builtBinary), { recursive: true });
        this.execFileSyncImpl(SWIFTC_PATH, [
          '-parse-as-library', '-swift-version', '5',
          '-framework', 'AppKit',
          '-framework', 'ApplicationServices',
          '-framework', 'Carbon',
          '-framework', 'CoreGraphics',
          '-framework', 'IOKit',
          sourceFile,
          '-o', builtBinary
        ], { timeout: 30_000, encoding: 'utf8' });
      } catch (error) {
        this.lastError = `원격 도우미 빌드 실패: ${error.message || error}`;
        return fs.existsSync(builtBinary) ? builtBinary : null;
      }
    }
    return fs.existsSync(builtBinary) ? builtBinary : null;
  }

  _syncHelperProcess() {
    if (!this.supported) return;
    const cfg = this._getCurrentSettings();
    const shouldRun = this.remoteActive && (cfg.windowNavigator || cfg.capsLockLanguageSwitch);
    if (!shouldRun) {
      this._stopHelperProcess();
      return;
    }
    if (!this._helperProcess) {
      const binary = this._resolveHelperBinary();
      if (!binary) return;
      try {
        const child = this.spawnImpl(binary, [], {
          stdio: ['pipe', 'pipe', 'ignore']
        });
        this._helperProcess = child;
        this._helperStdoutBuffer = '';
        this.helperStatus = { ...this.helperStatus, running: true };
        child.stdout?.on('data', chunk => {
          this._helperStdoutBuffer += String(chunk || '');
          const lines = this._helperStdoutBuffer.split('\n');
          this._helperStdoutBuffer = lines.pop() || '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const message = JSON.parse(trimmed);
              if (message?.type === 'status') {
                this.helperStatus = {
                  running: true,
                  axTrusted: typeof message.axTrusted === 'boolean' ? message.axTrusted : this.helperStatus.axTrusted,
                  eventTapActive: message.eventTapActive === true,
                  windowNavigatorVisible: message.windowNavigatorVisible === true,
                  windowCount: Number.isFinite(message.windowCount) ? message.windowCount : 0,
                  currentInputSource: typeof message.currentInputSource === 'string' ? message.currentInputSource : null
                };
              }
            } catch (_) {}
          }
        });
        child.once('exit', () => {
          if (this._helperProcess === child) {
            this._helperProcess = null;
            this.helperStatus = {
              running: false,
              axTrusted: this.helperStatus.axTrusted,
              eventTapActive: false,
              windowNavigatorVisible: false,
              windowCount: 0,
              currentInputSource: this.helperStatus.currentInputSource
            };
          }
        });
      } catch (error) {
        this.lastError = error.message || 'StarDesk 원격 도우미를 시작하지 못했습니다.';
        return;
      }
    }
    try {
      this._helperProcess?.stdin?.write(JSON.stringify({
        type: 'config',
        remoteActive: this.remoteActive,
        windowNavigator: cfg.windowNavigator,
        capsLockLanguageSwitch: cfg.capsLockLanguageSwitch
      }) + '\n');
    } catch (_) {}
  }

  _stopHelperProcess() {
    const child = this._helperProcess;
    if (!child) {
      this.helperStatus = {
        ...this.helperStatus,
        running: false,
        eventTapActive: false,
        windowNavigatorVisible: false,
        windowCount: 0
      };
      return;
    }
    this._helperProcess = null;
    try {
      child.stdin?.write(JSON.stringify({ type: 'quit' }) + '\n');
      child.stdin?.end();
    } catch (_) {}
    try { child.kill('SIGTERM'); } catch (_) {}
    this.helperStatus = {
      ...this.helperStatus,
      running: false,
      eventTapActive: false,
      windowNavigatorVisible: false,
      windowCount: 0
    };
  }

  start() {
    if (!this.supported || this._timer) return;
    this._timer = setInterval(() => {
      void this.reconcile();
    }, this.pollIntervalMs);
    this._timer.unref?.();
    void this.reconcile();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    this._stopHelperProcess();
    if (!this.supported || this.state.overriding !== true || typeof this.state.previousAutohide !== 'boolean') {
      return;
    }
    const restoreValue = this.state.previousAutohide;
    try {
      this._setDockAutohideSync(restoreValue);
      this.dockAutohide = restoreValue;
      this.lastError = null;
      this._saveState({ overriding: false, previousAutohide: null, updatedAt: Date.now() });
    } catch (error) {
      this.lastError = error.message || '종료 중 Dock 자동 숨김을 복원하지 못했습니다.';
    }
  }

  async setEnabled(enabled) {
    return this.setSettings({ enabled });
  }

  async setSettings(patch) {
    if (this.settings) this.settings.set(patch);
    return this.reconcile();
  }

  reconcile() {
    const run = this._reconcileTail.then(() => this._reconcileOnce());
    this._reconcileTail = run.catch(() => {});
    return run;
  }

  async _reconcileOnce() {
    if (!this.supported) return this.getStatus();

    const cfg = this._getCurrentSettings();
    const anyFeatureEnabled = cfg.enabled || cfg.windowNavigator || cfg.capsLockLanguageSwitch;
    if (!anyFeatureEnabled) {
      this.remoteActive = false;
      this._syncHelperProcess();
      if (this.state.overriding && typeof this.state.previousAutohide === 'boolean') {
        try {
          await this._setDockAutohide(this.state.previousAutohide);
          this.dockAutohide = this.state.previousAutohide;
          this.lastError = null;
          this._saveState({ overriding: false, previousAutohide: null, updatedAt: Date.now() });
        } catch (error) {
          this.lastError = error.message || 'Dock 자동 숨김 설정을 복원하지 못했습니다.';
        }
      }
      this.lastCheckedAt = Date.now();
      return this.getStatus();
    }

    let assertionsText;
    try {
      assertionsText = await this._readAssertions();
    } catch (error) {
      this.lastCheckedAt = Date.now();
      this.lastError = error.message || 'StarDesk 연결 상태를 확인하지 못했습니다.';
      return this.getStatus();
    }

    const active = isStarDeskRemoteControlActive(assertionsText);
    this.remoteActive = active;
    this.lastCheckedAt = Date.now();

    if (!cfg.enabled) {
      if (this.state.overriding && typeof this.state.previousAutohide === 'boolean') {
        try {
          await this._setDockAutohide(this.state.previousAutohide);
          this.dockAutohide = this.state.previousAutohide;
          this.lastError = null;
          this._saveState({ overriding: false, previousAutohide: null, updatedAt: Date.now() });
        } catch (error) {
          this.lastError = error.message || 'Dock 자동 숨김 설정을 복원하지 못했습니다.';
        }
      }
      this._syncHelperProcess();
      return this.getStatus();
    }

    if (active) {
      if (!this.state.overriding) {
        try {
          const currentAutohide = await this._getDockAutohide();
          this.dockAutohide = currentAutohide;
          if (currentAutohide) {
            await this._setDockAutohide(false);
            this.dockAutohide = false;
            this._saveState({ overriding: true, previousAutohide: true, updatedAt: Date.now() });
          }
          this.lastError = null;
        } catch (error) {
          this.lastError = error.message || 'Dock 항상 표시 전환에 실패했습니다.';
        }
      } else {
        this.dockAutohide = false;
        this.lastError = null;
      }
      this._syncHelperProcess();
      return this.getStatus();
    }

    this._syncHelperProcess();
    if (this.state.overriding && typeof this.state.previousAutohide === 'boolean') {
      try {
        await this._setDockAutohide(this.state.previousAutohide);
        this.dockAutohide = this.state.previousAutohide;
        this.lastError = null;
        this._saveState({ overriding: false, previousAutohide: null, updatedAt: Date.now() });
      } catch (error) {
        this.lastError = error.message || 'Dock 자동 숨김 설정을 복원하지 못했습니다.';
      }
      return this.getStatus();
    }

    this.lastError = null;
    return this.getStatus();
  }
}

module.exports = {
  StarDeskDockVisibility,
  StarDeskDockVisibilitySettings,
  isStarDeskRemoteControlActive
};
