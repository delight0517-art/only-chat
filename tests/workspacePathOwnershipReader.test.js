'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readWorkspacePathOwnership } = require('../src/core/WorkspacePathOwnershipReader.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-ownership-'));
try {
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'file.js'), 'content');

  const calls = [];
  const runner = (file, args) => {
    calls.push({ file, args });
    if (file === 'git' && args.at(-1) === '--show-toplevel') return repo;
    if (file === 'git' && args.includes('status')) return '';
    if (file.endsWith('/agent-coord')) return JSON.stringify({ active_leases: [
      { owner: 'thread-a', mode: 'edit', paths: [path.join(repo, 'src', 'file.js')], expires_at: '2030-01-01T00:00:00Z' },
      { owner: 'other-file', mode: 'edit', paths: [path.join(repo, 'src', 'else.js')], expires_at: '2030-01-01T00:00:00Z' }
    ] });
    if (file === '/usr/sbin/lsof') return [
      'p123', 'cnode', 'f12u', `n${path.join(repo, 'src', 'file.js')}`, ''
    ].join('\n');
    throw new Error(`unexpected command ${file}`);
  };

  const result = readWorkspacePathOwnership(root, { repositoryPath: repo, paths: ['src/file.js'] }, {
    execFileSync: runner, platform: 'darwin', homeDir: root, now: () => new Date('2026-11-12T00:00:00Z')
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.pathStates[0].coordinationLease, {
    state: 'held', leases: [{ mode: 'edit', owner: 'thread-a', expiresAt: '2030-01-01T00:00:00Z' }]
  });
  assert.deepEqual(result.pathStates[0].openForWrite, {
    state: 'open', processes: [{ pid: 123, processName: 'node', access: 'readwrite' }]
  });
  assert.equal(result.pathStates[0].git, 'clean');
  assert.ok(calls.some(call => call.file === '/usr/sbin/lsof'));

  const workspaceRepo = readWorkspacePathOwnership(repo, { paths: ['src/file.js'] }, {
    execFileSync: runner, platform: 'linux', now: () => new Date('2026-11-12T00:00:00Z')
  });
  assert.equal(workspaceRepo.ok, true, 'omitted repositoryPath defaults to the workspace Git root');
  assert.equal(workspaceRepo.scope.repository, fs.realpathSync(repo));

  assert.equal(readWorkspacePathOwnership(root, { repositoryPath: path.join(root, '..'), paths: ['src/file.js'] }, { execFileSync: runner }).error,
    'repository_outside_workspace');
  assert.equal(readWorkspacePathOwnership(root, { repositoryPath: repo, paths: ['../outside.js'] }, { execFileSync: runner }).error,
    'invalid_relative_path');
  assert.equal(readWorkspacePathOwnership(root, { repositoryPath: repo, paths: ['src/other.js'] }, {
    execFileSync: runner, allowedRepositoryPath: repo, allowedPaths: ['src/file.js']
  }).error, 'path_outside_task_scope');
  assert.equal(readWorkspacePathOwnership(root, { repositoryPath: repo, paths: ['src/file.js'] }, {
    execFileSync: runner, allowedRepositoryPath: path.join(root, '..'), allowedPaths: ['src/file.js']
  }).error, 'repository_outside_task_scope');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log('Workspace path ownership reader tests passed.');
