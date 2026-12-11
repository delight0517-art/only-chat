'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const { formatHistory } = require('./AntigravityCliAdapter.js');
const { withResponseGuidance } = require('./responseGuidance.js');
const { parseReasoningEffort } = require('../core/ReasoningEffort.js');
const { workspaceBridgeToolsFor } = require('../core/ExecutorToolContract.js');

function tokenEmail(token) {
  if (typeof token !== 'string') return '';
  const parts = token.split('.');
  if (parts.length < 2) return '';
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return String(claims.email || claims['https://api.openai.com/auth']?.email || '').trim().toLowerCase();
  } catch (_) {
    return '';
  }
}

function profileEmail(profileHome) {
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(profileHome, 'auth.json'), 'utf8'));
    const tokens = auth.tokens || auth;
    return [tokenEmail(tokens.id_token), tokenEmail(tokens.access_token)].find(Boolean) || '';
  } catch (_) {
    return '';
  }
}

function failureMessage(text, tier, exitCode) {
  if (/model_not_found|model is not supported/i.test(text)) {
    return `Codex 계정 ${tier.email}에서 ${tier.model} 모델을 사용할 수 없습니다.`;
  }
  if (/failed to create server socket|failed to bind[^\n]*(?:127\.0\.0\.1|localhost)|server socket[^\n]*(?:operation not permitted|permission denied)/i.test(text)) {
    return 'Codex 샌드박스가 Flutter 테스트용 로컬 서버(127.0.0.1) 열기를 차단했습니다. 테스트 코드 오류가 아니라 실행 환경 제한입니다.';
  }
  if (/\b(?:EPERM|EACCES)\b|operation not permitted|permission denied|access denied/i.test(text)) {
    return 'Codex CLI가 필요한 파일 접근을 권한 또는 작업공간 샌드박스에서 차단당했습니다. 허용된 작업공간이나 승인된 캐시 경로를 확인한 뒤 다시 실행해 주세요.';
  }
  if (/\b429\b|rate.?limit|quota|resource.?exhausted/i.test(text)) {
    return `Codex 계정 ${tier.email}의 사용 한도에 도달했습니다.`;
  }
  if (/unauthorized|not logged in|not authenticated|authentication required|login required|logged out|session expired|access token expired/i.test(text)) {
    return `Codex 계정 ${tier.email} 로그인이 필요합니다.`;
  }
  return `Codex ${tier.model || '요청'}이 실패했습니다 (종료 코드 ${exitCode}).`;
}

function flutterCacheFor(workspaceDir, prompt) {
  if (!/\bflutter\s+(?:test|analyze|build|run|pub|get|upgrade)\b/i.test(prompt)
      || !fs.existsSync(path.join(workspaceDir, 'pubspec.yaml'))) return null;
  for (const entry of String(process.env.PATH || '').split(path.delimiter)) {
    const binary = path.join(entry, process.platform === 'win32' ? 'flutter.bat' : 'flutter');
    try {
      if (!fs.statSync(binary).isFile()) continue;
      const sdkRoot = path.dirname(path.dirname(fs.realpathSync(binary)));
      const cache = fs.realpathSync(path.join(sdkRoot, 'bin', 'cache'));
      const relative = path.relative(workspaceDir, cache);
      if (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) continue;
      if (fs.statSync(cache).isDirectory()) return cache;
    } catch (_) {}
  }
  return null;
}

function hasTaskWorkspaceContext(context, workspaceDir) {
  const ownership = context?.taskOwnershipContext;
  return ownership?.origin === 'only-chat-internal'
    && typeof ownership.originHostId === 'string' && typeof ownership.taskKey === 'string'
    && typeof ownership.ownerChatId === 'string' && ownership.repositoryPath === workspaceDir
    && Array.isArray(ownership.allowedPaths) && ownership.allowedPaths.length > 0
    && Array.isArray(context.allowedTools) && context.allowedTools.length > 0;
}

function taskWorkspaceTools(allowedTools = []) {
  return workspaceBridgeToolsFor(allowedTools);
}

class CodexCliAdapter {
  constructor(options = {}) {
    this.dataDir = path.resolve(options.dataDir || path.join(os.homedir(), '.my-codex'));
    this.command = options.command || path.join(this.dataDir, 'runtime/codex-cli/node_modules/.bin/codex');
    this.defaultCodexHome = path.resolve(options.defaultCodexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
    this.profilesDir = path.join(this.dataDir, 'codex-profiles');
    this.agentWorkspacesFile = path.join(this.dataDir, 'agent-workspaces.json');
    this.cuaDriverPath = path.join(os.homedir(), '.local/bin/cua-driver');
    this.projectRoot = path.resolve(options.projectRoot || path.join(__dirname, '../..'));
    this.googleTokenFile = options.googleTokenFile || null;
    this.powerCliPath = path.resolve(options.powerCliPath || process.env.ONLY_CHAT_35CLOSER_CLI || path.join(os.homedir(), 'appDev/devtool/35Closer_App/scripts/35closerctl'));
    this.macScreenBridge = null;
    this.spawn = options.spawn || spawn;
    this.timeoutMs = options.timeoutMs || 120_000;
    this.loginAttempts = new Map();
    this.authenticationFailures = new Map();
  }

  _accountProfile(tier) {
    const email = String(tier?.email || '').trim().toLowerCase();
    if (!email) return null;
    const id = String(tier?.id || '');
    const candidates = [];
    if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) candidates.push(path.join(this.profilesDir, id));
    candidates.push(this.defaultCodexHome);
    const seen = new Set();
    for (const home of candidates) {
      if (seen.has(home)) continue;
      seen.add(home);
      if (profileEmail(home) === email) return home;
    }
    return null;
  }

  getReadiness(tier) {
    const hasCli = fs.existsSync(this.command);
    const email = String(tier?.email || '').trim().toLowerCase();
    const profile = hasCli ? this._accountProfile(tier) : null;
    const authenticationFailure = this.authenticationFailures.get(String(tier?.id || ''));
    const connected = Boolean(profile) && !authenticationFailure;
    return {
      available: hasCli,
      connected,
      authenticationRequired: !connected,
      email,
      message: !hasCli ? 'Only Chat 전용 Codex CLI가 없습니다.'
        : authenticationFailure ? 'Codex 인증이 만료되었거나 거부되었습니다. 이 계정에 다시 로그인해 주세요.'
        : profile ? 'Codex 로그인 계정과 등록 이메일이 일치합니다.'
          : `별도 Codex 로그인 필요 · ${email || '계정 이메일 미등록'}`
    };
  }

  async readQuota(tier) {
    const profile = this._accountProfile(tier);
    if (!profile || this.authenticationFailures.has(tier.id)) return null;

    return new Promise((resolve, reject) => {
      const child = this.spawn(this.command, ['app-server', '--listen', 'stdio://'], {
        cwd: this.projectRoot, env: { ...process.env, CODEX_HOME: profile }, stdio: ['pipe', 'pipe', 'ignore']
      });
      const input = readline.createInterface({ input: child.stdout });
      let settled = false;
      const timer = setTimeout(() => finish(new Error('Codex quota lookup timed out.')), 10_000);
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        input.close();
        child.stdin.end();
        child.kill();
        if (error) reject(error); else resolve(value);
      };
      const send = value => child.stdin.write(`${JSON.stringify(value)}\n`);
      child.on('error', () => finish(new Error('Codex quota process could not start.')));
      child.on('close', () => finish(new Error('Codex quota process closed before replying.')));
      child.stdin.on('error', () => finish(new Error('Codex quota process stopped accepting requests.')));
      input.on('line', line => {
        let message;
        try { message = JSON.parse(line); } catch (_) { return; }
        if (message.id === 1 && !message.error) {
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/rateLimits/read' });
        } else if ((message.id === 1 || message.id === 2) && message.error) {
          finish(new Error('Codex quota lookup failed.'));
        } else if (message.id === 2) {
          const limits = message.result?.rateLimitsByLimitId?.codex || message.result?.rateLimits;
          const windows = [limits?.primary, limits?.secondary].filter(window =>
            Number.isFinite(window?.usedPercent) && window.usedPercent >= 0 && window.usedPercent <= 100);
          if (!windows.length) return finish(null, null);
          const usedPercent = Math.max(...windows.map(window => window.usedPercent));
          const resets = windows.filter(window => window.usedPercent === usedPercent &&
            Number.isFinite(window.resetsAt) && window.resetsAt > 0 && window.resetsAt < 8.64e12).map(window => window.resetsAt);
          finish(null, {
            remainingPercent: message.result?.ordinaryUsageAllowed === false ? 0 : 100 - usedPercent,
            nextResetAt: resets.length ? new Date(Math.min(...resets) * 1000).toISOString() : null
          });
        }
      });
      send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'only-chat-quota', version: '1.0.0' } } });
    });
  }

  markAuthenticationFailure(tier, message = '인증이 필요합니다.') {
    const id = String(tier?.id || '');
    if (!id) return;
    this.authenticationFailures.set(id, String(message).slice(0, 500));
  }

  _agentWorkspaceRoute(sessionId) {
    if (typeof sessionId !== 'string' || !/^[A-Za-z0-9._-]{1,200}$/.test(sessionId)) return null;
    try {
      const configStat = fs.lstatSync(this.agentWorkspacesFile);
      if (!configStat.isFile() || configStat.size > 65_536 || (typeof process.getuid === 'function' && configStat.uid !== process.getuid()) || (configStat.mode & 0o077) !== 0) return null;
      const config = JSON.parse(fs.readFileSync(this.agentWorkspacesFile, 'utf8'));
      const assignments = config.onlyChatSessionAssignments?.version === 1
        ? config.onlyChatSessionAssignments.sessions : null;
      let route = null;
      if (assignments && Object.hasOwn(assignments, sessionId)) route = assignments[sessionId];
      else if (config.onlyChatSessionAssignments?.version === 1) route = config.onlyChatSessionAssignments.default || null;
      else if (config.version === 1 && config.sessions && Object.hasOwn(config.sessions, sessionId)) route = config.sessions[sessionId];
      if (!route || typeof route !== 'object') return null;
      if (route.transport === 'vdm' || route.transport === 'spaceo') return { transport: route.transport };
      if (route.transport === 'ssh') {
        const remote = route.ssh;
        if (!remote || typeof remote !== 'object' || Array.isArray(remote)) return null;
        const { host, user, identityFile, knownHostsFile, driverPath } = remote;
        const port = remote.port === undefined ? 22 : remote.port;
        if (typeof host !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(host) || host.includes('..')
            || typeof user !== 'string' || !/^[A-Za-z_][A-Za-z0-9._-]{0,63}$/.test(user)
            || !Number.isSafeInteger(port) || port < 1 || port > 65535
            || typeof identityFile !== 'string' || !path.isAbsolute(identityFile)
            || typeof knownHostsFile !== 'string' || !path.isAbsolute(knownHostsFile)
            || typeof driverPath !== 'string' || !/^\/[A-Za-z0-9/._-]+$/.test(driverPath)
            || driverPath.split('/').includes('..') || identityFile.includes('\n')
            || knownHostsFile.includes('\n')) return null;
        const identityStat = fs.lstatSync(identityFile);
        const knownHostsStat = fs.lstatSync(knownHostsFile);
        const uid = typeof process.getuid === 'function' ? process.getuid() : null;
        if (!identityStat.isFile() || (uid !== null && identityStat.uid !== uid)
            || (identityStat.mode & 0o077) !== 0 || (identityStat.mode & 0o400) === 0
            || !knownHostsStat.isFile() || (uid !== null && knownHostsStat.uid !== uid)
            || (knownHostsStat.mode & 0o022) !== 0 || (knownHostsStat.mode & 0o400) === 0) return null;
        const sshArgs = [
          '-T', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
          '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${knownHostsFile}`,
          '-i', identityFile, '-p', String(port), `${user}@${host}`, driverPath, 'mcp'
        ];
        return { transport: 'ssh', command: '/usr/bin/ssh', args: sshArgs };
      }
      if (route.transport !== undefined && route.transport !== 'socket') return null;
      const socketPath = route.socketPath;
      const socketDir = path.resolve(this.dataDir, 'agent-workspaces');
      const socketDirStat = fs.lstatSync(socketDir);
      if (!socketDirStat.isDirectory() || (typeof process.getuid === 'function' && socketDirStat.uid !== process.getuid()) || (socketDirStat.mode & 0o077) !== 0) return null;
      const socketRoot = socketDir + path.sep;
      const resolvedSocket = path.resolve(String(socketPath || ''));
      if (!resolvedSocket.startsWith(socketRoot)) return null;
      const socketStat = fs.lstatSync(resolvedSocket);
      if (!socketStat.isSocket() || (typeof process.getuid === 'function' && socketStat.uid !== process.getuid())) return null;
      fs.accessSync(this.cuaDriverPath, fs.constants.X_OK);
      let virtualDisplay = null;
      if (route.virtualDisplay !== undefined) {
        const display = route.virtualDisplay;
        const frame = display?.frame;
        if (!Number.isInteger(display?.displayID) || display.displayID < 1
            || !frame || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(frame[key]))
            || frame.width <= 0 || frame.height <= 0
            || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(String(route.agentID || ''))) return null;
        virtualDisplay = { agentID: String(route.agentID), displayID: display.displayID,
          frame: { x: frame.x, y: frame.y, width: frame.width, height: frame.height } };
      }
      return { transport: 'socket', socketPath: resolvedSocket, virtualDisplay,
        cuaSession: virtualDisplay
          ? `${virtualDisplay.agentID}:${crypto.createHash('sha256').update(sessionId).digest('hex').slice(0, 24)}`
          : null };
    } catch (_) {
      return null;
    }
  }

  clearAuthenticationFailure(tier) {
    this.authenticationFailures.delete(String(tier?.id || ''));
  }

  getLoginStatus(tierId) {
    const attempt = this.loginAttempts.get(String(tierId || ''));
    if (!attempt) return { state: 'idle' };
    return {
      state: attempt.state,
      userCode: attempt.userCode || '',
      verificationUrl: attempt.verificationUrl || '',
      message: attempt.message || ''
    };
  }

  startReauthentication(tier) {
    const id = String(tier?.id || '');
    if (!id || tier?.provider !== 'codex') throw new Error('재인증할 Codex 계정을 찾을 수 없습니다.');
    const existing = this.loginAttempts.get(id);
    if (existing?.active) return this.getLoginStatus(id);
    if (!fs.existsSync(this.command)) throw new Error('Only Chat 전용 Codex CLI를 찾을 수 없습니다.');

    const email = String(tier.email || '').trim().toLowerCase();
    const matchingProfile = this._accountProfile(tier);
    const profile = matchingProfile || path.join(this.profilesDir, id);
    fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
    const attempt = { state: 'starting', active: true, userCode: '', verificationUrl: '', message: 'Codex 기기 로그인 시작 중입니다.' };
    this.loginAttempts.set(id, attempt);

    let child;
    try {
      const env = { ...process.env, CODEX_HOME: profile };
      delete env.OPENAI_API_KEY;
      delete env.CODEX_ACCESS_TOKEN;
      delete env.OPENAI_FEDERATION_RULE_ID;
      delete env.OPENAI_IDENTITY_TOKEN_FILE;
      child = this.spawn(this.command, ['login', '--device-auth'], {
        cwd: this.projectRoot,
        env,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (_) {
      attempt.active = false;
      attempt.state = 'failed';
      attempt.message = 'Codex 로그인 절차를 시작하지 못했습니다.';
      return this.getLoginStatus(id);
    }

    attempt.outputTail = '';
    const capture = chunk => {
      attempt.outputTail = (attempt.outputTail + String(chunk || '')).slice(-4000);
      const text = attempt.outputTail;
      const code = text.match(/(?:enter|device|user)?\s*code\s*(?:is|:)?\s*([A-Z0-9]{4}-[A-Z0-9]{4})/i)?.[1]
        || text.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/)?.[1];
      const urlText = text.match(/https:\/\/auth\.openai\.com\/[A-Za-z0-9/_?=&.-]+/i)?.[0] || '';
      if (code) attempt.userCode = code.toUpperCase();
      if (urlText) {
        try {
          const parsed = new URL(urlText.replace(/[),.;]+$/, ''));
          if (parsed.hostname === 'auth.openai.com') attempt.verificationUrl = parsed.toString();
        } catch (_) {}
      }
      if (attempt.userCode || attempt.verificationUrl) {
        attempt.state = 'waiting';
        attempt.message = '로그인 페이지에서 기기 코드를 입력해 인증을 완료해 주세요.';
      }
    };
    child.stdout?.on('data', capture);
    child.stderr?.on('data', capture);
    const timeout = setTimeout(() => {
      if (attempt.state === 'waiting' || attempt.state === 'starting') {
        attempt.state = 'expired';
        attempt.message = '로그인 시간이 초과되었습니다. 다시 시작해 주세요.';
        attempt.userCode = '';
        attempt.verificationUrl = '';
        child.kill?.('SIGTERM');
      }
    }, 10 * 60 * 1000);
    timeout.unref?.();
    child.once?.('error', () => {
      clearTimeout(timeout);
      attempt.active = false;
      attempt.state = 'failed';
      attempt.message = 'Codex 로그인 프로세스를 실행할 수 없습니다.';
    });
    child.once?.('close', code => {
      clearTimeout(timeout);
      attempt.active = false;
      attempt.outputTail = '';
      const actualEmail = profileEmail(profile);
      if (code === 0 && actualEmail && (!email || actualEmail === email)) {
        attempt.state = 'connected';
        attempt.message = `Codex 계정 ${actualEmail} 인증이 완료되었습니다.`;
        this.clearAuthenticationFailure(tier);
      } else if (code === 0 && actualEmail && email && actualEmail !== email) {
        attempt.state = 'wrong-account';
        attempt.message = `다른 계정(${actualEmail})으로 로그인했습니다. ${email} 계정을 선택해 다시 인증해 주세요.`;
      } else if (attempt.state !== 'expired') {
        attempt.state = code === 0 ? 'failed' : 'cancelled';
        attempt.message = code === 0 ? '로그인 계정을 확인하지 못했습니다.' : 'Codex 로그인이 완료되지 않았습니다.';
      }
      attempt.userCode = '';
      attempt.verificationUrl = '';
    });
    return this.getLoginStatus(id);
  }

  async call(tier, history, hooks = {}, context = {}) {
    // Codex CLI executes native command_execution tools inside its subprocess,
    // before Only Chat can observe and validate the resulting event. A scoped
    // dispatcher task that does not explicitly allow exec_command therefore
    // cannot safely use this adapter, even if its other file tools are allowed.
    const contextWorkspace = path.resolve(context.workspaceDir || process.cwd());
    const noTools = context.toolProfile === 'no-tools' || context.allowedTools?.length === 0;
    const fileReadOnly = context.toolProfile === 'file-read' && !Array.isArray(context.allowedTools);
    const restricted = noTools || fileReadOnly;
    if (!noTools && Array.isArray(context.allowedTools) && !context.allowedTools.includes('exec_command')
      && !hasTaskScopedWriteContext(context, contextWorkspace)) {
      const error = new Error('Codex CLI cannot enforce this dispatched task’s tool allowlist before native command execution.');
      error.category = 'executor_tool_policy_unsupported';
      throw error;
    }
    const profile = this._accountProfile(tier);
    if (!profile) throw new Error(this.getReadiness(tier).message);
    const approvalPolicy = restricted ? 'read-only' : context.approvalPolicy || 'on-request';
    const developerInstructions = history.filter(item => item?.role === 'system')
      .map(item => typeof item.content === 'string' ? item.content : JSON.stringify(item.content ?? ''))
      .filter(Boolean).join('\n\n');
    const macPowerInstructions = process.platform === 'darwin' && approvalPolicy !== 'read-only'
      ? 'Mac 전원 안전 규칙: 사용자가 명시적으로 요청한 절전·깨우기 변경은 onlychat_35closer MCP 도구로 35Closer Timer에 승인 요청만 등록하세요. 35Closer 앱에서 사용자가 승인하기 전에는 전원 상태를 변경하지 마세요. 셸 명령, AppleScript 또는 다른 경로로 절전·깨우기를 직접 실행하지 마세요.'
      : '';
    const workspaceCoordinationInstructions = process.platform === 'darwin' && approvalPolicy !== 'read-only'
      ? 'Only Chat 작업공간 파일을 수정하기 전에 onlychat_workspace_coordination의 workspace_lease_status로 현재 작업공간 lease를 확인하고, 정확한 상대 경로만 workspace_lease_claim으로 claim하세요. 겹치는 다른 작업자의 lease가 있으면 편집하지 말고 다른 TODO를 고르세요. 테스트·커밋 확인을 마친 뒤 claim한 lease를 workspace_lease_release로 해제하세요. 이 도구는 조정용 advisory lease이며 파일 쓰기 승인을 대신하거나 범위를 넓히지 않습니다. 작업공간 밖 경로, 저장소 전체 lease, 새 branch/worktree는 사용하지 마세요. 잠금·소유권을 설명하기 전에는 확인한 각 상태를 저장소/체크아웃, 정확한 경로 또는 리소스, 잠금 종류, 소유자, 확인 시각이 포함된 짧은 근거표로 분리하세요. app-integration-guard의 leases_clear:false는 통합 준비가 끝나지 않았다는 표시이지 저장소 전체 파일 편집 잠금의 증거가 아닙니다. 출력에 적힌 정확한 저장소에서 agent-coord 상태와 lease의 종류·경로·task·owner를 확인하고, 현재 편집 경로와 충돌할 때만 해당 편집을 보류하세요. 조회할 수 없거나 결과가 불완전하면 잠금 상태는 unknown으로 두세요. 경로 edit lease, workspace execution lease, 저장소 integration/deploy lease, 실행 중 writer, 앱 runtime 상태를 서로 다른 측정으로 취급하고 하나를 다른 것으로 추론하지 마세요. 다른 저장소나 다른 작업에서 얻은 결과는 대상 저장소 판단에서 명시적으로 제외하세요. 사용자에게 특정 앱 기능의 잠금 해제나 실제 사용 차단을 보고받으면 저장소 편집 lease를 그 기능의 상태 증거로 사용하지 말고, 해당 앱의 기능 설정·실제 동작·화면/로그를 따로 확인하세요. source에 편집 lease가 없다는 사실은 runtime 기능이 정상이라는 뜻이 아니며, runtime 확인 기록이 없다는 사실도 소스 수정이 불필요하다는 뜻이 아닙니다. 사용자가 앞선 잠금 판단이 틀렸다고 지적하면 먼저 내가 섞거나 과장한 측정값과 잘못된 추론을 구체적으로 인정하고, 대상 리소스를 다시 확인해 결론을 정정하세요. 사용자가 “작업이 막힌다”고 하면 대상 작업과 실제 막힌 동작을 먼저 특정하고, 조회 실패·다른 저장소 결과·통합 준비 상태를 그 막힘의 원인으로 바꿔 말하지 마세요. 대상과 범위가 맞는 근거가 없으면 결론은 unknown/unverified로 남기고, 사용자의 관찰을 반박하지 마세요. hot reload 가능 여부와 source 소유권, 실제 runtime 반영 여부도 별도로 확인하세요.'
      : '';
    let trustedDeveloperInstructions = [withResponseGuidance(), developerInstructions, macPowerInstructions, workspaceCoordinationInstructions].filter(Boolean).join('\n\n');
    if (noTools) trustedDeveloperInstructions += '\n\nUse the supplied conversation to prepare your response. Do not use tools or carry out the plan.';
    if (fileReadOnly) trustedDeveloperInstructions += '\n\nFor this request Only Chat read_file is exposed as workspace_file_read on onlychat_workspace. Use only that tool and base the answer on its result.';
    const promptHistory = history.filter(item => item?.role !== 'system');
    const prompt = formatHistory(promptHistory);
    if (!prompt.trim()) throw new Error('Codex에 보낼 대화 내용이 없습니다.');
    const effort = parseReasoningEffort(context.reasoningEffort);
    if (!effort) throw new Error('지원하지 않는 추론 강도입니다.');
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(String(tier.model || ''))) throw new Error('Codex 모델 ID가 올바르지 않습니다.');

    const workspaceDir = path.resolve(context.workspaceDir || process.cwd());
    if (!['on-request', 'never', 'read-only'].includes(approvalPolicy)) throw new Error('지원하지 않는 도구 승인 정책입니다.');
    const allowWorkspaceWrite = !restricted && context.allowWorkspaceWrite !== false;
    const taskWorkspace = !restricted && hasTaskWorkspaceContext(context, workspaceDir);
    if (taskWorkspace) trustedDeveloperInstructions += '\n\nBigBrother task-card execution: use only this task card’s listed capabilities. Use onlychat_workspace for task-scoped file edits, creation and checks; use onlychat_task_tools for other listed Only Chat tools. The task-tool bridge returns every call to Only Chat so its allowlist, approval policy and connected-tool checks apply. Keep the native Codex sandbox read-only; never use shell or native file writes.';
    const fullAccess = allowWorkspaceWrite && context.fullAccess === true;
    if (fullAccess) {
      trustedDeveloperInstructions += '\n\n[Full Access / Whole Drive Access]\n전체 디스크(Whole drive) 읽기 및 쓰기 접근이 활성화되어 있습니다. 초기 작업공간 경로에 한정되지 않고, 전체 파일 시스템의 파일을 읽고 수정 및 생성할 수 있습니다.';
    }
    const exposeSpaceOMaintenance = allowWorkspaceWrite && process.platform === 'darwin' && approvalPolicy === 'on-request'
      && context.toolProfile !== 'no-tools';
    if (fullAccess && approvalPolicy === 'read-only') throw new Error('읽기 전용 승인 정책에서는 Full access를 사용할 수 없습니다.');
    const agentWorkspaceRoute = allowWorkspaceWrite && process.platform === 'darwin' && approvalPolicy !== 'read-only' && context.toolProfile !== 'no-tools'
      ? this._agentWorkspaceRoute(context.sessionId) : null;
    const usesSpaceO = agentWorkspaceRoute?.transport === 'vdm' || agentWorkspaceRoute?.transport === 'spaceo';
    if (usesSpaceO) {
      trustedDeveloperInstructions += '\n\nMac 앱의 화면 조작이 실제로 필요한 경우 VDM(구 SpaceO)을 우선 사용하고, 세션 생성과 격리를 확인한 뒤에만 그 세션에서 조작하세요. VDM을 사용할 수 없으면 화면 조작만 보류하고 CLI·코드·로그로 가능한 작업은 계속하세요. 사용자가 현재 작업에서 메인 모니터 사용을 명시적으로 허용한 경우에만 그 허용 범위에서 대체 경로를 사용할 수 있으며, 이를 격리된 화면이라고 표현하지 마세요. Only Chat 자체 화면은 채팅창이 올바른지 객관적으로 확인할 때만 사용하고, 그 밖의 작업 내역과 모델 응답은 CLI 텍스트 경로로 확인하세요.';
    }
    const screenBridge = !allowWorkspaceWrite || approvalPolicy === 'read-only' || context.toolProfile === 'no-tools' || agentWorkspaceRoute
      ? null : this.macScreenBridge?.();
    const agentWorkspaceSocket = agentWorkspaceRoute?.transport === 'socket' ? agentWorkspaceRoute.socketPath : null;
    if (approvalPolicy === 'on-request' && allowWorkspaceWrite) {
      const approve = context.requestWorkspaceWriteApproval;
      if (typeof approve !== 'function') {
        const error = new Error(fullAccess ? 'Codex Full access 확인을 요청할 수 없습니다.' : 'Codex 작업공간 쓰기 승인을 요청할 수 없습니다.');
        error.category = 'approval_required';
        throw error;
      }
      let approved = false;
      try {
        let reason = fullAccess
          ? 'Full access: Codex CLI가 작업공간 밖의 파일과 시스템 경로에도 접근하고 셸 명령을 실행할 수 있습니다.'
          : 'Codex CLI는 이 요청 중 셸 명령을 실행하고 작업공간 파일을 수정할 수 있습니다.';
        if (process.platform === 'darwin') {
          reason += ' Only Chat의 35Closer 도구로 대기 중 전원 요청을 등록하거나 취소할 수 있으며, 실제 절전·깨우기는 35Closer 앱에서 별도 승인이 필요합니다.';
        }
        if (exposeSpaceOMaintenance) reason += ' 사용자가 요청한 SpaceO 데몬 재시작을 세션 종료 후 실행할 수 있습니다.';
        if (screenBridge?.enabled === true) reason += ' 사용자가 켠 Mac 화면 제어로 화면을 읽거나 조작할 수도 있습니다.';
        if (agentWorkspaceRoute) reason += ' 이 Only Chat 대화에 배정된 워크스테이션의 앱을 읽고 조작할 수 있습니다.';
        approved = await approve({
          directory: workspaceDir,
          reason
        });
      } catch (_) {}
      if (approved !== true) {
        const error = new Error(fullAccess ? 'Codex Full access가 승인되지 않았습니다.' : 'Codex 작업공간 쓰기 승인이 거부되었습니다.');
        error.category = 'approval_denied';
        throw error;
      }
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-codex-'));
    const outputFile = path.join(tempDir, 'answer.txt');
    try {
      const args = [
        'exec', '--ignore-user-config', '--model', tier.model,
        '--sandbox', !allowWorkspaceWrite ? 'read-only' : fullAccess ? 'danger-full-access' : approvalPolicy === 'read-only' ? 'read-only' : 'workspace-write', '--ephemeral', '--json', '--skip-git-repo-check',
        '--cd', workspaceDir,
        '--output-last-message', outputFile,
        ...(restricted ? ['--disable', 'shell_tool', '--disable', 'unified_exec'] : [
          '-c', 'mcp_servers.onlychat_google.enabled=true',
          '-c', `mcp_servers.onlychat_google.command=${JSON.stringify(process.execPath)}`,
          '-c', `mcp_servers.onlychat_google.args=${JSON.stringify([path.join(this.projectRoot, 'src/connectors/GoogleWorkspaceMcpServer.js')])}`
        ]),
        // Codex CLI is non-interactive here. Only Chat owns approvals, so prevent
        // the child from silently escalating or waiting on an inaccessible prompt.
        '-c', 'approval_policy="never"',
        '-c', `model_reasoning_effort="${effort}"`, '-'
      ];
      if (trustedDeveloperInstructions) args.splice(args.length - 3, 0, '-c', `developer_instructions=${JSON.stringify(trustedDeveloperInstructions)}`);
      if (taskWorkspace || fileReadOnly) {
        const workspaceServer = path.join(this.projectRoot, 'src/connectors/OnlyChatWorkspaceMcpServer.js');
        const enabledTools = taskWorkspaceTools(fileReadOnly ? ['read_file'] : context.allowedTools);
        if (enabledTools.length) args.splice(args.length - 3, 0,
          '-c', 'mcp_servers.onlychat_workspace.enabled=true',
          '-c', 'mcp_servers.onlychat_workspace.required=true',
          '-c', `mcp_servers.onlychat_workspace.command=${JSON.stringify(process.execPath)}`,
          '-c', `mcp_servers.onlychat_workspace.args=${JSON.stringify([workspaceServer])}`,
          '-c', `mcp_servers.onlychat_workspace.enabled_tools=${JSON.stringify(enabledTools)}`,
          '-c', `mcp_servers.onlychat_workspace.env_vars=${JSON.stringify(['ONLY_CHAT_WORKSPACE_DIR', 'ONLY_CHAT_SESSION_ID', 'ONLY_CHAT_DATA_DIR', 'ONLY_CHAT_WRITE_APPROVED', 'ONLY_CHAT_TASK_OWNERSHIP_CONTEXT'])}`);
      }
      if (taskWorkspace && context.taskToolBridge?.url && context.taskToolBridge?.token) {
        const taskToolServer = path.join(this.projectRoot, 'src/core/TaskToolProxyBridge.js');
        const enabledTools = context.taskToolBridge.tools.map(tool => tool.name);
        args.splice(args.length - 3, 0,
          '-c', 'mcp_servers.onlychat_task_tools.enabled=true',
          '-c', 'mcp_servers.onlychat_task_tools.required=true',
          '-c', `mcp_servers.onlychat_task_tools.command=${JSON.stringify(process.execPath)}`,
          '-c', `mcp_servers.onlychat_task_tools.args=${JSON.stringify([taskToolServer])}`,
          '-c', `mcp_servers.onlychat_task_tools.enabled_tools=${JSON.stringify(enabledTools)}`,
          '-c', `mcp_servers.onlychat_task_tools.env_vars=${JSON.stringify(['ONLY_CHAT_TASK_TOOL_URL', 'ONLY_CHAT_TASK_TOOL_TOKEN'])}`);
      }
      if (agentWorkspaceRoute) {
        args.splice(args.length - 3, 0, '-c', 'mcp_servers.onlychat_agent_workspace.required=true');
        if (Array.isArray(context.allowedTools)) {
          const guestTools = context.allowedTools
            .filter(name => /^guest_[a-z][a-z0-9_]{0,57}$/.test(name))
            .map(name => name.slice('guest_'.length));
          args.splice(args.length - 3, 0,
            '-c', `mcp_servers.onlychat_agent_workspace.enabled_tools=${JSON.stringify(guestTools)}`);
        }
      }
      if (usesSpaceO) {
        const vdmBin = path.join(os.homedir(), '.local', 'bin', 'vdm');
        const spaceO = fs.existsSync(vdmBin) ? vdmBin : path.join(os.homedir(), '.local', 'bin', 'spaceo');
        args.splice(args.length - 3, 0,
          '-c', 'mcp_servers.onlychat_agent_workspace.enabled=true',
          '-c', `mcp_servers.onlychat_agent_workspace.command=${JSON.stringify(spaceO)}`,
          '-c', 'mcp_servers.onlychat_agent_workspace.args=["mcp","--cleanup-on-eof"]');
      }
      if (agentWorkspaceSocket) {
        args.splice(args.length - 3, 0,
          '-c', 'mcp_servers.onlychat_agent_workspace.enabled=true',
          '-c', `mcp_servers.onlychat_agent_workspace.command=${JSON.stringify(this.cuaDriverPath)}`,
          '-c', `mcp_servers.onlychat_agent_workspace.args=${JSON.stringify(['mcp', '--socket', agentWorkspaceSocket])}`);
      }
      if (agentWorkspaceRoute?.transport === 'ssh') {
        args.splice(args.length - 3, 0,
          '-c', 'mcp_servers.onlychat_agent_workspace.enabled=true',
          '-c', `mcp_servers.onlychat_agent_workspace.command=${JSON.stringify(agentWorkspaceRoute.command)}`,
          '-c', `mcp_servers.onlychat_agent_workspace.args=${JSON.stringify(agentWorkspaceRoute.args)}`);
      }
      if (agentWorkspaceRoute?.virtualDisplay) {
        const display = agentWorkspaceRoute.virtualDisplay;
        const serverPath = path.join(this.projectRoot, 'src/connectors/OnlyChatAgentDisplayInfoMcpServer.js');
        args.splice(args.length - 3, 0,
          '-c', 'mcp_servers.onlychat_assigned_display.enabled=true',
          '-c', `mcp_servers.onlychat_assigned_display.command=${JSON.stringify(process.execPath)}`,
          '-c', `mcp_servers.onlychat_assigned_display.args=${JSON.stringify([serverPath,
            '--agent-id', display.agentID, '--display-id', String(display.displayID),
            '--cua-session', agentWorkspaceRoute.cuaSession,
            '--x', String(display.frame.x), '--y', String(display.frame.y),
            '--width', String(display.frame.width), '--height', String(display.frame.height)])}`);
      }
      if (process.platform === 'darwin' && approvalPolicy !== 'read-only') {
        const coordinationServer = path.join(this.projectRoot, 'src/connectors/WorkspaceCoordinationMcpServer.js');
        args.splice(args.length - 3, 0,
          '-c', 'mcp_servers.onlychat_workspace_coordination.enabled=true',
          '-c', `mcp_servers.onlychat_workspace_coordination.command=${JSON.stringify(process.execPath)}`,
          '-c', `mcp_servers.onlychat_workspace_coordination.args=${JSON.stringify([coordinationServer])}`,
          '-c', `mcp_servers.onlychat_workspace_coordination.env.ONLY_CHAT_WORKSPACE_DIR=${JSON.stringify(workspaceDir)}`,
          '-c', `mcp_servers.onlychat_workspace_coordination.env.ONLY_CHAT_SESSION_ID=${JSON.stringify(String(context.sessionId || ''))}`);
        args.splice(args.length - 3, 0,
          '-c', 'mcp_servers.onlychat_35closer.enabled=true',
          '-c', `mcp_servers.onlychat_35closer.command=${JSON.stringify(process.execPath)}`,
          '-c', `mcp_servers.onlychat_35closer.args=${JSON.stringify([path.join(this.projectRoot, 'src/connectors/OnlyChat35CloserMcpServer.js')])}`);
      }
      if (exposeSpaceOMaintenance) {
        const maintenance = path.join(this.projectRoot, 'src/connectors/OnlyChatSpaceOMaintenanceMcpServer.js');
        args.splice(args.length - 3, 0,
          '-c', 'mcp_servers.onlychat_spaceo_maintenance.enabled=true',
          '-c', `mcp_servers.onlychat_spaceo_maintenance.command=${JSON.stringify(process.execPath)}`,
          '-c', `mcp_servers.onlychat_spaceo_maintenance.args=${JSON.stringify([maintenance])}`);
      }
      const flutterCache = fullAccess || restricted ? null : flutterCacheFor(workspaceDir, prompt);
      if (flutterCache) {
        if (context.approvalPolicy === 'read-only') {
          const error = new Error('읽기 전용 정책에서는 Flutter SDK 캐시 쓰기를 허용할 수 없습니다.');
          error.category = 'sandbox_permission_blocked';
          throw error;
        }
        const approve = context.requestWorkspaceWriteApproval;
        const approved = typeof approve === 'function' && await approve({
          directory: flutterCache,
          reason: 'Flutter 테스트·빌드는 SDK 캐시에 잠금 및 도구 파일을 쓸 수 있습니다.'
        });
        if (approved !== true) {
          const error = new Error(typeof approve === 'function'
            ? 'Flutter SDK 캐시 쓰기 승인이 거부되었습니다.'
            : 'Flutter SDK 캐시 쓰기 승인을 요청할 수 없습니다.');
          error.category = typeof approve === 'function' ? 'approval_denied' : 'approval_required';
          throw error;
        }
        args.splice(args.indexOf('--ephemeral'), 0, '--add-dir', flutterCache);
      }
      if (screenBridge?.enabled === true && Number.isInteger(screenBridge.port) && screenBridge.port > 0 && screenBridge.token) {
        const serverPath = path.join(this.projectRoot, 'src/connectors/MacScreenControlMcpServer.js');
        args.splice(args.length - 3, 0,
          '-c', 'mcp_servers.onlychat_mac_screen.enabled=true',
          '-c', `mcp_servers.onlychat_mac_screen.command=${JSON.stringify(process.execPath)}`,
          '-c', `mcp_servers.onlychat_mac_screen.args=${JSON.stringify([serverPath])}`);
      }
      const response = await this._run(args, prompt, profile, workspaceDir, tier, hooks, screenBridge, context.sessionId, taskWorkspace ? context.taskOwnershipContext : null, noTools, context.signal, context.taskToolBridge);
      if (!response.trim()) throw new Error(`Codex 계정 ${tier.email}에서 빈 응답을 받았습니다.`);
      hooks.onMessageDelta?.(response);
      return { content: response, toolCalls: [] };
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  _run(args, prompt, profile, cwd, tier, hooks, screenBridge = null, sessionId = '', taskOwnershipContext = null, noTools = false, signal = null, taskToolBridge = null) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('Codex request cancelled.'));
      let child;
      try {
        child = this.spawn(this.command, args, {
          cwd,
          env: { ...process.env, CODEX_HOME: profile, ONLY_CHAT_DATA_DIR: this.dataDir, ONLY_CHAT_GOOGLE_TOKEN_FILE: this.googleTokenFile || '',
            ONLY_CHAT_35CLOSER_CLI: this.powerCliPath,
            ONLY_CHAT_SESSION_PROTECTED: '1',
            ONLY_CHAT_ISOLATED_EXECUTION: '1',
            ONLY_CHAT_WORKSPACE_DIR: cwd,
            ONLY_CHAT_SESSION_ID: String(sessionId || ''),
            ONLY_CHAT_WRITE_APPROVED: taskOwnershipContext ? '1' : '0',
            ONLY_CHAT_TASK_OWNERSHIP_CONTEXT: taskOwnershipContext ? JSON.stringify(taskOwnershipContext) : '',
            ONLY_CHAT_TASK_TOOL_URL: taskToolBridge?.url || '',
            ONLY_CHAT_TASK_TOOL_TOKEN: taskToolBridge?.token || '',
            ONLY_CHAT_MAC_SCREEN_PORT: screenBridge?.enabled === true ? String(screenBridge.port) : '',
            ONLY_CHAT_MAC_SCREEN_TOKEN: screenBridge?.enabled === true ? screenBridge.token : '' },
          stdio: ['pipe', 'pipe', 'pipe']
        });
      } catch (_) {
        reject(new Error('Only Chat 전용 Codex CLI를 시작할 수 없습니다.'));
        return;
      }
      let stdoutBuffer = '';
      let stdoutTail = '';
      let stderr = '';
      const activeTools = new Map();
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        if (error) {
          for (const call of activeTools.values()) hooks.onToolEnd?.({ call, result: { error: error.message } });
          activeTools.clear();
          reject(error);
        } else resolve(value);
      };
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        finish(new Error(`Codex 계정 ${tier.email} 응답 시간이 초과됐습니다.`));
      }, this.timeoutMs);
      const cancel = () => {
        child.kill('SIGTERM');
        finish(new Error('Codex request cancelled.'));
      };
      signal?.addEventListener('abort', cancel, { once: true });
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        stdoutTail = (stdoutTail + chunk).slice(-12_000);
        stdoutBuffer += chunk;
        if (stdoutBuffer.length > 2 * 1024 * 1024) {
          child.kill('SIGTERM');
          finish(new Error('Codex 응답 크기가 제한을 넘었습니다.'));
          return;
        }
        let newline;
        while ((newline = stdoutBuffer.indexOf('\n')) !== -1) {
          const line = stdoutBuffer.slice(0, newline).trim();
          stdoutBuffer = stdoutBuffer.slice(newline + 1);
          if (line) this._handleEventLine(line, hooks, activeTools);
        }
      });
      child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-12_000); });
      child.on('error', () => finish(new Error('Only Chat 전용 Codex CLI를 실행할 수 없습니다.')));
      child.on('close', code => {
        if (settled) return;
        if (stdoutBuffer.trim()) this._handleEventLine(stdoutBuffer.trim(), hooks, activeTools);
        if (code !== 0) {
          finish(new Error(failureMessage(`${stdoutTail}\n${stderr}`, tier, code)));
          return;
        }
        try {
          const outputPath = args[args.indexOf('--output-last-message') + 1];
          const response = fs.readFileSync(outputPath, 'utf8').trim();
          finish(null, response);
        } catch (_) {
          finish(new Error('Codex 응답을 읽을 수 없습니다.'));
        }
      });
      child.stdin.end(noTools ? prompt : [
        'Only Chat의 GPT-6 Luna 코딩 에이전트입니다. 사용자의 요청을 이 작업공간에서 실제로 수행하고, 필요한 경우 Codex 도구로 코드를 읽고 수정하거나 명령을 실행하세요.',
        '작업공간 밖의 파일·서비스·계정에는 접근하지 마세요. 전체 권한 우회 옵션을 사용하지 말고, 빌드·설치·다운로드는 프로젝트 지침의 안전 가드를 따르세요.',
        '앱 수정·복구 시 소스 편집만으로 끝내지 말고, 허용된 범위에서 빌드·설치/적용·실행 확인까지 일괄 진행하며 실제 앱 반영을 확인하기 전에는 완료라고 표현하지 마세요.',
        '실행 파이프라인에서는 사용자 세션 데이터 보호와 검증된 격리 실행 경로를 우선 적용하고, 안전한 적용 경로가 없으면 준비된 변경 내역과 구체적 차단 원인을 보고하세요.',
        '파일이나 코드를 바꿔 달라는 요청에서 대상 경로가 분명하지 않으면 먼저 경로를 물어보세요. 실제 도구 실행의 성공 결과가 확인된 경우에만 변경을 완료했다고 말하고, 확인되지 않았으면 완료 여부를 모른다고 설명하세요.',
        '답변은 사용자가 바로 이해할 수 있는 쉬운 한국어로 간단히 쓰고, 실제 작업 시간은 Only Chat이 표시하므로 답변에서 시간을 추측하지 마세요.',
        '',
        prompt
      ].join('\n'));
    });
  }

  _handleEventLine(line, hooks, activeTools) {
    let event;
    try { event = JSON.parse(line); } catch (_) { return; }
    const item = event.item;
    if (!item || !['item.started', 'item.completed'].includes(event.type)) return;

    if (item.type === 'command_execution') {
      const id = String(item.id || item.command || `command-${activeTools.size}`);
      let call = activeTools.get(id);
      if (event.type === 'item.started') {
        if (call) return;
        call = { id, name: 'exec_command', args: { command: item.command || '' } };
        activeTools.set(id, call);
        hooks.onToolStart?.(call);
        return;
      }
      call ||= { id, name: 'exec_command', args: { command: item.command || '' } };
      const stdout = typeof item.stdout === 'string' ? item.stdout : '';
      const stderr = typeof item.stderr === 'string' ? item.stderr : '';
      const aggregatedOutput = typeof item.aggregated_output === 'string' ? item.aggregated_output : '';
      const output = [stdout, stderr].filter(Boolean).join('\n') || aggregatedOutput;
      if (output) hooks.onToolOutput?.({ type: stderr ? 'stderr' : 'stdout', text: output.slice(-8000) });
      hooks.onToolEnd?.({ call, result: { exitCode: Number.isInteger(item.exit_code) ? item.exit_code : null, stdout, stderr } });
      activeTools.delete(id);
      return;
    }

    if (item.type === 'mcp_tool_call') {
      const id = String(item.id || `${item.server || 'mcp'}:${item.tool || 'tool'}`);
      const workspaceRead = ['onlychat_workspace', 'onlychat-workspace'].includes(item.server) && item.tool === 'workspace_file_read';
      if (workspaceRead) {
        const args = item.arguments && typeof item.arguments === 'object' ? item.arguments : {};
        const call = activeTools.get(id) || { id, name: 'read_file', args };
        if (event.type === 'item.started') {
          if (activeTools.has(id)) return;
          activeTools.set(id, call);
          hooks.onToolStart?.(call);
          return;
        }
        let result = item.result?.structured_content ?? item.result?.structuredContent;
        if (!result && item.result?.content?.[0]?.type === 'text') {
          try { result = JSON.parse(item.result.content[0].text); } catch (_) {}
        }
        const failed = item.status === 'failed' || Boolean(item.error || item.result?.is_error || item.result?.isError);
        const hasRead = !failed && typeof result?.path === 'string' && typeof result?.content === 'string';
        hooks.onToolEnd?.({ call: { ...call, args: hasRead ? { ...call.args, path: result.path } : call.args }, result: hasRead
          ? { path: result.path, content: result.content }
          : { error: 'Only Chat workspace read did not return file content.' } });
        activeTools.delete(id);
        return;
      }
      const name = ['onlychat-workspace', 'onlychat_agent_workspace', 'onlychat_task_tools'].includes(item.server)
        && /^[a-z][a-z0-9_]{0,57}$/.test(item.tool || '')
        ? item.tool : `MCP · ${item.server || '도구'}/${item.tool || '호출'}`;
      let call = activeTools.get(id);
      if (event.type === 'item.started') {
        if (call) return;
        call = { id, name, args: item.arguments && typeof item.arguments === 'object' ? item.arguments : {} };
        activeTools.set(id, call);
        hooks.onToolStart?.(call);
        return;
      }
      call ||= { id, name, args: {} };
      let structured = item.result?.structured_content ?? item.result?.structuredContent;
      if (!structured && Array.isArray(item.result?.content)) {
        const text = item.result.content.filter(part => typeof part?.text === 'string').map(part => part.text).join('\n');
        try { structured = JSON.parse(text); } catch (_) { structured = text ? { text } : null; }
      }
      const failed = item.status === 'failed' || Boolean(item.error) || item.result?.is_error === true || item.result?.isError === true
        || structured?.blocked === true || Boolean(structured?.error);
      const resultText = Array.isArray(item.result?.content)
        ? item.result.content.filter(part => typeof part?.text === 'string').map(part => part.text).join('\n') : '';
      hooks.onToolEnd?.({ call, result: failed
        ? { ...(structured && typeof structured === 'object' ? structured : {}), error: resultText.slice(0, 4000) || structured?.error || 'MCP tool call failed', blocked: structured?.blocked === true }
        : structured && typeof structured === 'object' ? structured : { completed: true } });
      activeTools.delete(id);
      return;
    }

    if (item.type === 'file_change' && event.type === 'item.completed') {
      for (const change of Array.isArray(item.changes) ? item.changes : []) {
        const filePath = String(change?.path || '');
        if (!filePath) continue;
        const call = { id: `${item.id || 'file'}:${filePath}`, name: 'file_change', args: { path: filePath, change: change.kind?.type || 'updated' } };
        hooks.onToolStart?.(call);
        hooks.onToolEnd?.({ call, result: { path: filePath, change: change.kind?.type || 'updated' } });
      }
    }
  }
}

module.exports = { CodexCliAdapter, flutterCacheFor, profileEmail };
