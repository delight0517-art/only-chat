'use strict';

const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SAFETY_BOUNDARY_ERROR_CODES = new Set(['EISOLATED_PROFILE', 'EACCES', 'EPERM', 'EROFS']);

const PROTECTED_SESSION_ENV_KEYS = Object.freeze([
  'ONLY_CHAT_DATA_DIR',
  'ONLY_CHAT_SESSION_DIR',
  'ONLY_CHAT_STATE_DIR',
  'ONLY_CHAT_PROFILE_DIR',
  'ONLY_CHAT_HOME',
  'ONLY_CHAT_USER_DATA_DIR',
  'ONLY_CHAT_APP_DATA_DIR'
]);

function isSameOrSubPath(parentDir, targetPath) {
  if (!parentDir || !targetPath) return false;
  const rel = path.relative(parentDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isInsideTempRoot(targetPath) {
  if (!targetPath || !path.isAbsolute(targetPath)) return false;
  try {
    const tempRoot = fs.realpathSync(path.resolve(os.tmpdir()));
    const resolved = path.resolve(targetPath);
    const candidate = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
    const rel = path.relative(tempRoot, candidate);
    return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  } catch (_) {
    return false;
  }
}

function getProtectedSessionDirs(extraDirs = []) {
  const homeDir = path.resolve(os.homedir());
  return [
    ...extraDirs,
    process.env.ONLY_CHAT_DATA_DIR,
    process.env.CODEX_HOME,
    path.join(homeDir, '.my-codex'),
    path.join(homeDir, '.only-chat'),
    path.join(homeDir, '.codex'),
    path.join(homeDir, 'Library', 'Application Support', 'Only Chat'),
    path.join(homeDir, 'Library', 'Application Support', 'only-chat')
  ]
    .filter(dir => typeof dir === 'string' && dir.trim())
    .map(dir => path.resolve(dir.trim()));
}

function overlapsAnyDir(targetPath, dirs = []) {
  const resolved = path.resolve(targetPath);
  let candidate = resolved;
  try {
    if (fs.existsSync(resolved)) candidate = fs.realpathSync(resolved);
  } catch (_) {}
  return dirs.some(dir => {
    let realDir = dir;
    try {
      if (fs.existsSync(dir)) realDir = fs.realpathSync(dir);
    } catch (_) {}
    return isSameOrSubPath(realDir, candidate) || isSameOrSubPath(candidate, realDir);
  });
}

function prepareIsolatedEnv({ baseEnv = process.env, protectedDirs = getProtectedSessionDirs() } = {}) {
  const env = {
    ...baseEnv,
    ONLY_CHAT_SESSION_PROTECTED: '1',
    ONLY_CHAT_ISOLATED_EXECUTION: '1'
  };
  for (const key of PROTECTED_SESSION_ENV_KEYS) {
    if (env[key] && (overlapsAnyDir(env[key], protectedDirs) || !isInsideTempRoot(env[key]))) {
      delete env[key];
    }
  }
  const isSafeIsolatedProfile = targetPath => {
    if (!isInsideTempRoot(targetPath)) return false;
    if (overlapsAnyDir(targetPath, protectedDirs)) return false;
    try {
      const resolved = path.resolve(targetPath);
      if (!fs.existsSync(resolved)) return false;
      const candidate = fs.realpathSync(resolved);
      if (!fs.statSync(candidate).isDirectory()) return false;
      fs.accessSync(candidate, fs.constants.W_OK);
      return true;
    } catch (_) {
      return false;
    }
  };
  let createdProfileDir = null;
  if (!isSafeIsolatedProfile(env.ONLY_CHAT_ISOLATED_PROFILE)) {
    delete env.ONLY_CHAT_ISOLATED_PROFILE;
    try {
      createdProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-isolated-'));
      env.ONLY_CHAT_ISOLATED_PROFILE = createdProfileDir;
    } catch (_) {
      createdProfileDir = null;
    }
  }
  const isolatedReady = isSafeIsolatedProfile(env.ONLY_CHAT_ISOLATED_PROFILE);
  return { env, createdProfileDir, isolatedReady };
}

function validateExecutionBoundary(projectRoot, { protectedDirs = getProtectedSessionDirs(), checkTempRoot = true } = {}) {
  const resolved = path.resolve(String(projectRoot || ''));
  const homeDir = path.resolve(os.homedir());
  const tempDir = path.resolve(os.tmpdir());
  const fsRoot = path.parse(resolved).root;
  if (!resolved || resolved === homeDir || resolved === fsRoot || resolved === tempDir) {
    return {
      ok: false,
      errorCode: 'EPERM',
      reason: `안전한 격리 실행 경로가 없어 적용을 중단했습니다: 허용되지 않은 작업공간 경로(${resolved || 'empty'})입니다.`
    };
  }
  if (protectedDirs.some(dir => isSameOrSubPath(dir, resolved) || isSameOrSubPath(resolved, dir))) {
    return {
      ok: false,
      errorCode: 'EPERM',
      reason: `안전한 격리 실행 경로가 없어 적용을 중단했습니다: 사용자 세션 데이터 저장소(${resolved})는 실행 작업공간으로 사용할 수 없습니다.`
    };
  }
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      return {
        ok: false,
        errorCode: 'ENOTDIR',
        reason: `안전한 격리 실행 경로가 없어 적용을 중단했습니다: 작업공간(${resolved})이 디렉터리가 아닙니다.`
      };
    }
    const realResolved = fs.realpathSync(resolved);
    const realHome = fs.existsSync(homeDir) ? fs.realpathSync(homeDir) : homeDir;
    const realTemp = fs.existsSync(tempDir) ? fs.realpathSync(tempDir) : tempDir;
    const realProtectedDirs = protectedDirs.map(dir => (fs.existsSync(dir) ? fs.realpathSync(dir) : dir));
    if (realResolved === realHome || realResolved === path.parse(realResolved).root || realResolved === realTemp) {
      return {
        ok: false,
        errorCode: 'EPERM',
        reason: `안전한 격리 실행 경로가 없어 적용을 중단했습니다: 허용되지 않은 실제 작업공간 경로(${realResolved})입니다.`
      };
    }
    if (realProtectedDirs.some(dir => isSameOrSubPath(dir, realResolved) || isSameOrSubPath(realResolved, dir))) {
      return {
        ok: false,
        errorCode: 'EPERM',
        reason: `안전한 격리 실행 경로가 없어 적용을 중단했습니다: 사용자 세션 데이터 저장소(${realResolved})는 실행 작업공간으로 사용할 수 없습니다.`
      };
    }
    if (checkTempRoot && !isInsideTempRoot(process.env.ONLY_CHAT_ISOLATED_PROFILE)) {
      fs.accessSync(realTemp, fs.constants.W_OK);
    }
    fs.accessSync(realResolved, fs.constants.W_OK);
    return { ok: true, resolved: realResolved };
  } catch (error) {
    return {
      ok: false,
      errorCode: error?.code || 'EACCES',
      reason: `안전한 격리 실행 경로가 없어 적용을 중단했습니다: 작업공간(${resolved}) 또는 격리 경로 접근 불가 (${error?.code || error?.message || 'unknown'})`
    };
  }
}

function readPreparedChanges(projectRoot, { execFileSync = childProcess.execFileSync, limit = 20 } = {}) {
  if (!projectRoot || typeof projectRoot !== 'string') return [];
  try {
    const out = execFileSync('git', ['-C', projectRoot, 'status', '--porcelain'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    return String(out || '')
      .split(/\r?\n/)
      .filter(line => /^[ MARCUD?!]{2} .+/.test(line))
      .slice(0, limit)
      .map(line => line.trimEnd());
  } catch (_) {
    return [];
  }
}

module.exports = {
  SAFETY_BOUNDARY_ERROR_CODES,
  PROTECTED_SESSION_ENV_KEYS,
  isSameOrSubPath,
  isInsideTempRoot,
  getProtectedSessionDirs,
  overlapsAnyDir,
  prepareIsolatedEnv,
  validateExecutionBoundary,
  readPreparedChanges
};
