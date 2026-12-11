'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const MAX_PATHS = 10;
const COMMAND_TIMEOUT_MS = 2500;

function inside(root, candidate) {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

function resolveTargetPath(repoRoot, relativePath) {
  if (typeof relativePath !== 'string' || !relativePath.trim() || relativePath.length > 512
    || path.isAbsolute(relativePath) || relativePath.includes('\\') || /[\0\r\n]/u.test(relativePath)
    || relativePath.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('invalid_relative_path');
  }

  const candidate = path.resolve(repoRoot, relativePath);
  if (!inside(repoRoot, candidate)) throw new Error('path_outside_repository');

  let probe = candidate;
  const missing = [];
  for (;;) {
    try {
      fs.lstatSync(probe);
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(probe);
      if (parent === probe) throw error;
      missing.unshift(path.basename(probe));
      probe = parent;
    }
  }

  const realAncestor = fs.realpathSync(probe);
  if (!inside(repoRoot, realAncestor)) throw new Error('path_outside_repository');
  const resolved = path.join(realAncestor, ...missing);
  if (!inside(repoRoot, resolved) || resolved === repoRoot) throw new Error('path_outside_repository');
  return resolved;
}

function pathOverlaps(left, right) {
  return left === right || left.startsWith(`${right}${path.sep}`) || right.startsWith(`${left}${path.sep}`);
}

function parseLsof(output, requestedPaths) {
  const byPath = new Map(requestedPaths.map(target => [target, []]));
  let pid = null;
  let command = '';
  let descriptorMode = '';
  for (const field of String(output || '').split('\n')) {
    if (field.startsWith('p')) {
      pid = /^p\d+$/u.test(field) ? Number(field.slice(1)) : null;
      command = '';
      descriptorMode = '';
    } else if (field.startsWith('c')) {
      command = field.slice(1).slice(0, 80);
    } else if (field.startsWith('f')) {
      const descriptor = field.slice(1);
      descriptorMode = /[rwu]$/u.test(descriptor) ? descriptor.at(-1) : '';
    } else if (field.startsWith('n')) {
      let name = path.resolve(field.slice(1));
      try { name = fs.realpathSync(name); } catch (_) {}
      const target = byPath.get(name);
      if (target && Number.isSafeInteger(pid) && (descriptorMode === 'w' || descriptorMode === 'u')) {
        target.push({ pid, processName: command || 'unknown', access: descriptorMode === 'w' ? 'write' : 'readwrite' });
      }
      descriptorMode = '';
    }
  }
  return byPath;
}

function run(executor, file, args, options = {}) {
  return executor(file, args, {
    encoding: 'utf8',
    timeout: COMMAND_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options
  });
}

function leaseTouchesPath(lease, target, repoRoot) {
  if (!Array.isArray(lease.paths) || lease.paths.length === 0) return true;
  return lease.paths.some(leasedPath => {
    if (typeof leasedPath !== 'string' || !leasedPath) return false;
    let resolved = path.resolve(lease.workspace || repoRoot, leasedPath);
    try { resolved = fs.realpathSync(resolved); } catch (_) {}
    return pathOverlaps(resolved, target);
  });
}

function readWorkspacePathOwnership(workspaceDir, args = {}, options = {}) {
  const executor = options.execFileSync || execFileSync;
  const platform = options.platform || process.platform;
  const readAt = (options.now || (() => new Date()))().toISOString();
  try {
    const workspaceRoot = fs.realpathSync(path.resolve(workspaceDir));
    const repositoryPath = args.repositoryPath === undefined ? '.' : args.repositoryPath;
    if (typeof repositoryPath !== 'string' || !repositoryPath.trim() || repositoryPath.length > 2048) {
      return { ok: false, error: 'invalid_repository_path', readAt };
    }
    const requestedRepo = path.resolve(workspaceRoot, repositoryPath);
    const repoRoot = fs.realpathSync(requestedRepo);
    if (!inside(workspaceRoot, repoRoot)) return { ok: false, error: 'repository_outside_workspace', readAt };
    if (options.allowedRepositoryPath) {
      const allowedRoot = fs.realpathSync(options.allowedRepositoryPath);
      if (allowedRoot !== repoRoot) return { ok: false, error: 'repository_outside_task_scope', readAt };
    }
    if (!Array.isArray(args.paths) || args.paths.length < 1 || args.paths.length > MAX_PATHS) {
      return { ok: false, error: 'paths_must_contain_1_to_10_items', readAt };
    }
    if (Array.isArray(options.allowedPaths) && args.paths.some(relativePath => !options.allowedPaths.includes(relativePath))) {
      return { ok: false, error: 'path_outside_task_scope', readAt };
    }

    const gitRoot = run(executor, 'git', ['-C', repoRoot, 'rev-parse', '--show-toplevel']).trim();
    if (fs.realpathSync(gitRoot) !== repoRoot) return { ok: false, error: 'repository_root_mismatch', readAt };

    const targets = args.paths.map(relativePath => ({
      relativePath,
      absolutePath: resolveTargetPath(repoRoot, relativePath)
    }));
    if (new Set(targets.map(target => target.absolutePath)).size !== targets.length) {
      return { ok: false, error: 'duplicate_paths', readAt };
    }

    const git = targets.map(target => {
      try {
        const status = run(executor, 'git', ['-C', repoRoot, 'status', '--porcelain=v1', '--untracked-files=all', '--', target.relativePath]);
        return { path: target.relativePath, state: status.trim() ? 'modified_or_untracked' : 'clean' };
      } catch (_) {
        return { path: target.relativePath, state: 'unknown' };
      }
    });

    let leases = null;
    let leaseRead = 'unknown';
    try {
      const coordPath = path.join(options.homeDir || os.homedir(), '.codex', 'bin', 'agent-coord');
      const raw = run(executor, coordPath, ['status', '--repo', repoRoot, '--json']);
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed.active_leases)) throw new Error('invalid_lease_response');
      leases = parsed.active_leases;
      leaseRead = 'available';
    } catch (_) {}

    let openWriteHandles = null;
    let processRead = platform === 'darwin' ? 'unknown' : 'unsupported';
    if (platform === 'darwin') {
      try {
        const output = run(executor, '/usr/sbin/lsof', ['-nP', '-Fpcfn', ...targets.map(target => target.absolutePath)]);
        openWriteHandles = parseLsof(output, targets.map(target => target.absolutePath));
        processRead = 'available';
      } catch (error) {
        if (error.status === 1 && !error.stdout) {
          openWriteHandles = new Map(targets.map(target => [target.absolutePath, []]));
          processRead = 'available';
        }
      }
    }

    const pathStates = targets.map((target, index) => {
      const matchingLeases = leases === null ? null : leases.filter(lease => leaseTouchesPath(lease, target.absolutePath, repoRoot));
      const processes = openWriteHandles?.get(target.absolutePath) || null;
      return {
        path: target.relativePath,
        git: git[index].state,
        coordinationLease: matchingLeases === null ? { state: 'unknown', leases: [] }
          : { state: matchingLeases.length ? 'held' : 'none_observed', leases: matchingLeases.map(lease => ({
              mode: typeof lease.mode === 'string' ? lease.mode : 'unknown',
              owner: typeof lease.owner === 'string' ? lease.owner : 'unknown',
              expiresAt: typeof lease.expires_at === 'string' ? lease.expires_at : null
            })) },
        openForWrite: processes === null ? { state: processRead, processes: [] }
          : { state: processes.length ? 'open' : 'none_observed', processes }
      };
    });

    return {
      ok: true,
      scope: { repository: repoRoot, workspace: workspaceRoot, readAt },
      note: 'coordinationLease is the local agent-coord path lease; openForWrite lists OS file descriptors open for write, not proof of active writes. agent-coord status performs its standard verified stale-lease cleanup.',
      pathStates
    };
  } catch (error) {
    return { ok: false, error: error.message === 'invalid_relative_path' || error.message === 'path_outside_repository'
      ? error.message : 'ownership_evidence_unavailable', readAt };
  }
}

module.exports = { readWorkspacePathOwnership };
