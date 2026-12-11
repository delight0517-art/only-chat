'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAX_COMMAND_LENGTH = 2048;
const MAX_COMMAND_PATHS = 10;

function scopedFilePath(repoRoot, allowedPaths, value, requireExisting = true) {
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || path.isAbsolute(value) || value.startsWith('-')
    || value.includes('\\') || value.split('/').some(part => !part || part === '.' || part === '..')
    || !allowedPaths.has(value)) throw new Error('작업 소유권 셸 검증 실패: 파일 경로가 허용 범위에 없습니다.');
  const resolved = path.resolve(repoRoot, value);
  const relative = path.relative(repoRoot, resolved);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('작업 소유권 셸 검증 실패: 파일 경로가 저장소 밖입니다.');
  }
  if (requireExisting) {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink() || !stat.isFile() || fs.realpathSync(resolved) !== resolved) {
      throw new Error('작업 소유권 셸 검증 실패: 일반 파일만 검사할 수 있습니다.');
    }
  }
  return value;
}

function validateScopedTaskCommand({ command, cwd, workspaceDir, taskOwnershipContext } = {}) {
  if (taskOwnershipContext?.origin !== 'only-chat-internal'
    || typeof taskOwnershipContext.repositoryPath !== 'string'
    || !Array.isArray(taskOwnershipContext.allowedPaths)
    || taskOwnershipContext.allowedPaths.length < 1
    || taskOwnershipContext.allowedPaths.length > MAX_COMMAND_PATHS) {
    throw new Error('셸의 변경 경로를 검증할 수 없어 셸 명령을 차단했습니다.');
  }
  if (typeof command !== 'string' || !command.trim() || command.length > MAX_COMMAND_LENGTH
    || /[\r\n;|&<>`$*?\[\]{}()'"\\]/u.test(command)) {
    throw new Error('작업 소유권 셸에서는 단일 허용 명령만 실행할 수 있습니다.');
  }

  let repoRoot;
  let workspaceRoot;
  try {
    repoRoot = fs.realpathSync(taskOwnershipContext.repositoryPath);
    workspaceRoot = fs.realpathSync(workspaceDir);
  } catch (_) {
    throw new Error('작업 소유권 셸 저장소 경로를 확인할 수 없습니다.');
  }
  if (repoRoot !== workspaceRoot) throw new Error('작업 소유권 셸 저장소와 작업 폴더가 일치하지 않습니다.');
  if (cwd !== undefined) {
    let resolvedCwd;
    try { resolvedCwd = fs.realpathSync(cwd); } catch (_) { /* handled below */ }
    if (typeof cwd !== 'string' || resolvedCwd !== repoRoot) {
      throw new Error('작업 소유권 셸은 지정된 정본 저장소에서만 실행할 수 있습니다.');
    }
  }

  const tokens = command.trim().split(/\s+/u);
  if (tokens.some(token => !/^[A-Za-z0-9_./:=+-]+$/u.test(token))) {
    throw new Error('작업 소유권 셸 명령 인자가 올바르지 않습니다.');
  }
  const allowedPaths = new Set(taskOwnershipContext.allowedPaths);
  const validatePathList = (paths, requireExisting) => {
    if (!paths.length || paths.length > MAX_COMMAND_PATHS) throw new Error('작업 소유권 셸 경로 수가 올바르지 않습니다.');
    return paths.map(value => scopedFilePath(repoRoot, allowedPaths, value, requireExisting));
  };

  const exact = expected => tokens.length === expected.length && tokens.every((token, index) => token === expected[index]);
  if (exact(['git', 'rev-parse', '--show-toplevel']) || exact(['git', 'rev-parse', 'HEAD'])
    || exact(['git', 'branch', '--show-current'])) return repoRoot;

  const gitPathCommands = [
    ['git', 'diff', '--'],
    ['git', 'status', '--short', '--untracked-files=all', '--'],
    ['git', 'diff', '--check', '--'],
    ['git', 'diff', '--name-only', '--']
  ];
  const gitPrefix = gitPathCommands.find(prefix => prefix.every((token, index) => tokens[index] === token));
  if (gitPrefix) {
    validatePathList(tokens.slice(gitPrefix.length), false);
    return repoRoot;
  }

  if (tokens[0] === 'agent-coord' && tokens[1] === 'commit-slice' && tokens[2] === '--repo'
    && tokens[3] === '.' && tokens[4] === '--paths') {
    const messageIndex = tokens.indexOf('-m', 5);
    if (messageIndex < 0 || messageIndex !== tokens.length - 2
      || !/^[A-Za-z0-9_.+-]+$/u.test(tokens[tokens.length - 1])) {
      throw new Error('작업 소유권 셸 커밋 형식이 올바르지 않습니다.');
    }
    const paths = tokens.slice(5, messageIndex);
    if (paths.length < 1) throw new Error('작업 소유권 셸 커밋 경로가 비어 있습니다.');
    validatePathList(paths, true);
    return repoRoot;
  }

  if (tokens[0] === 'node' && tokens[1] === '--check' && tokens.length === 3) {
    validatePathList(tokens.slice(2), true);
    return repoRoot;
  }
  if (tokens[0] === 'node' && tokens[1] === '--test' && tokens.length >= 3) {
    validatePathList(tokens.slice(2), true);
    return repoRoot;
  }
  if (tokens[0] === 'flutter' && tokens[1] === 'test' && tokens.length === 3
    && tokens[2].endsWith('_test.dart')) {
    validatePathList([tokens[2]], true);
    return repoRoot;
  }
  throw new Error('작업 소유권 셸은 정본 경로의 제한된 Git 점검·Node 구문검사·지정 Node/Flutter 테스트만 허용합니다.');
}

function validateScopedTaskCommandDetails(options = {}) {
  const cwd = validateScopedTaskCommand(options);
  const tokens = options.command.trim().split(/\s+/u);
  const commitSlice = tokens[0] === 'agent-coord' && tokens[1] === 'commit-slice';
  const pathsIndex = commitSlice ? tokens.indexOf('--paths') : -1;
  const messageIndex = commitSlice ? tokens.indexOf('-m', pathsIndex + 1) : -1;
  const commitPaths = commitSlice && pathsIndex >= 0 && messageIndex > pathsIndex + 1
    ? tokens.slice(pathsIndex + 1, messageIndex)
    : [];
  const testPaths = (tokens[0] === 'node' && tokens[1] === '--test') || (tokens[0] === 'flutter' && tokens[1] === 'test')
    ? tokens.slice(2) : [];
  const type = testPaths.length || (tokens[0] === 'node' && tokens[1] === '--check') ? 'check'
    : commitPaths.length ? 'commit' : 'inspect';
  return { cwd, commitPaths, testPaths, type };
}

module.exports = { validateScopedTaskCommand, validateScopedTaskCommandDetails };
