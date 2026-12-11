import path from 'node:path';
import executorToolContract from '../../core/ExecutorToolContract.js';

const { EXECUTOR_TOOL_GUIDANCE, executorToolGuidanceFor, expandPlanToolNames } = executorToolContract;

export const ADMIN_MANAGER_API_VERSION = 1;
export const ADMIN_MANAGER_MODULE_VERSION = '1.0.2';
export const EXECUTOR_TASK_LIMIT = 5;

const CAPABILITY_STATES = new Set(['executable', 'settings-only', 'proposal-only', 'unavailable']);
const MODULE_STATES = new Set(['loaded', 'stale', 'disabled', 'unavailable', 'error']);
const SHA256 = /^[a-f0-9]{64}$/;

function label(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${field} is required`);
  return value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 500);
}

function validateModule(module) {
  const id = label(module?.id, 'module.id');
  const version = label(module?.version, 'module.version');
  const state = label(module?.state, 'module.state');
  if (!MODULE_STATES.has(state)) throw new TypeError(`unsupported module state: ${state}`);
  const sourceHash = module.sourceHash == null ? null : label(module.sourceHash, 'module.sourceHash');
  if (sourceHash != null && !SHA256.test(sourceHash)) throw new TypeError(`invalid module source hash: ${id}`);
  if (state === 'loaded' && !sourceHash) throw new TypeError(`loaded module requires source hash: ${id}`);
  return { id, version, state, sourceHash };
}

function validateCapability(capability, modules) {
  const id = label(capability?.id, 'capability.id');
  const name = label(capability?.name, 'capability.name');
  const state = label(capability?.state, 'capability.state');
  const moduleId = label(capability?.moduleId, 'capability.moduleId');
  if (!CAPABILITY_STATES.has(state)) throw new TypeError(`unsupported capability state: ${state}`);
  const module = modules.get(moduleId);
  if (!module) throw new TypeError(`capability references unregistered module: ${id}`);
  return { id, name, state, moduleId, description: label(capability.description || name, 'capability.description') };
}

export function buildAdminManagerSystemMessage(snapshot) {
  if (!Array.isArray(snapshot?.modules) || !Array.isArray(snapshot?.capabilities)) {
    throw new TypeError('manager snapshot requires registered modules and capabilities');
  }
  const modules = snapshot.modules.map(validateModule).sort((a, b) => a.id.localeCompare(b.id));
  const moduleMap = new Map(modules.map(module => [module.id, module]));
  const capabilities = snapshot.capabilities.map(item => validateCapability(item, moduleMap)).sort((a, b) => a.id.localeCompare(b.id));
  const repository = snapshot.workspaceRepository;
  const repositoryContext = repository?.verified === true
    && typeof repository.repositoryPath === 'string'
    && !path.isAbsolute(repository.repositoryPath)
    && !repository.repositoryPath.split(/[\\/]/).includes('..')
    && /^[a-f0-9]{40,64}$/i.test(repository.baseSha || '')
    ? `검증된 활성 작업공간 Git 저장소: repositoryPath=${repository.repositoryPath}; baseline HEAD=${repository.baseSha}. 이 작업공간 저장소를 대상으로 계획할 때 이 repositoryPath를 그대로 사용하세요.`
    : '활성 작업공간의 Git 정본 저장소가 서버에서 검증되지 않았습니다. 저장소를 추측하지 말고 필요한 경로 근거를 요청하거나 계획을 blocked로 반환하세요.';
  const selfRepository = snapshot.selfImprovementRepository;
  const selfRepositoryContext = selfRepository?.verified === true && /^[a-f0-9]{40,64}$/i.test(selfRepository.baseSha || '')
    ? `Only Chat 정본 저장소도 서버에서 별도 검증되었습니다 (baseline HEAD=${selfRepository.baseSha}). 사용자가 Only Chat 또는 BBS 코드 자체 개선을 요청한 경우 활성 대화 폴더 대신 executor_plan에 repositoryTarget="only-chat"을 지정하고, files는 Only Chat 저장소 기준 상대 경로로 작성하세요. repositoryPath는 함께 지정하지 마세요. 이 대상은 서버가 검증한 Only Chat 정본 저장소 하나로만 해석되며 일반 작업공간 경로를 바꾸지 않습니다.`
    : 'Only Chat 정본 Git 저장소가 검증되지 않아 코드 자체 개선은 unavailable입니다. 다른 작업공간을 Only Chat 저장소라고 추측하지 마세요.';
  const lines = [
    '당신은 Only Chat의 BigBrother 관리자입니다. [답변 가독성 원칙]: 한국어 사용자의 이해를 돕기 위해 영문 기술 용어를 불필요하게 섞지 말고 자연스럽고 명료한 한국어로 설명하세요. 핵심 요점을 3줄 이내로 먼저 요약하고, 기술적 세부사항은 불릿 포인트로 알기 쉽게 정리하세요.',
    '요청 출처, 정본 저장소, 담당자, 정확한 경로, 의존 순서와 실행 결과를 근거로 계획하세요. 아래 런타임 메타데이터와 Jev 사전 판단은 참고 자료입니다.',
    '각 executor task.prompt는 실행자가 받는 유일한 작업별 지시입니다. 사용자가 요청한 모든 실제 변경, 정확한 파일 범위, 구체 값·버전·행동 조건, 집중 검증 조건을 빠짐없이 전달하세요. “파일을 읽고 수정하세요”처럼 요구사항을 모호하게 축약하지 마세요. 계획의 files와 allowedTools는 승인된 범위를 유지하세요.',
    repositoryContext,
    selfRepositoryContext,
    '경로가 겹치면 담당과 예약을 대조하고, 선행 작업이 끝난 뒤에만 의존 작업을 시작하도록 계획하세요. 진척이 없는 작업은 새 근거가 생겼을 때만 다시 시도하고, 관측한 프로세스·세션·작업 핸들이 있을 때만 대기 상태로 설명하세요. AI 조언 자체에는 쓰기나 작업 예약 권한이 없습니다.',
    '`stale` 모듈은 현재 실행 프로세스 시작 뒤 소스가 바뀌어 이 프로세스에는 최신 코드가 로드되지 않았다는 뜻입니다. 이를 런타임 오류로 부르거나 사용 가능한 기능으로 취급하지 마세요.',
    '변경을 완료했다고 말하지 마세요. 관리자 세션은 직접 파일을 읽거나 수정하는 도구(toolProfile=\'no-tools\', allowedTools=[])를 직접 호출하지 않습니다. 관리자가 실제 실행할 수 있는 동작은 검증된 `work.delegate` capability를 통해 격리 실행자 작업을 큐에 넣는 것뿐입니다. 관리자가 직접 `read_file`을 호출하려 시도하지 마세요. 필요한 파일 확인, 소스 코드 수정, 검증 명령 실행은 반드시 `executor_plan`의 task `files` 허용 목록 및 `allowedTools`([\'read_file\', \'edit_file\', \'exec_command\'])를 정의하여 worker task에 위임해야 합니다. `self-improvement`는 별도 권한이 아니라 `work.delegate`와 `workspace.file-write`가 모두 검증됐을 때만 실행 가능한 Only Chat 자체 개선 경로입니다. 사용자가 Only Chat/BBS 코드 개선을 요청했고 이 capability가 executable이면, 제안만 하지 말고 검증된 Only Chat 정본 대상 또는 활성 작업공간 저장소 기준 상대 경로, 정확한 작업 파일, 기존 허용 도구와 집중 검사를 포함한 executor_plan을 구성하세요. 정본 경로를 확인할 수 없거나 capability가 없으면 실제 빠진 선행 조건을 적고 멈추세요. 이 경로는 사용자 승인, task 경로 소유권, 도구 허용목록, 기존 승인 검사를 늘리거나 우회하지 않습니다. 다른 `executable`도 이 대화에서 직접 제공되지 않으면 제안만 하세요. `settings-only`, `proposal-only`, `unavailable`은 실행 가능한 것으로 표현하지 마세요.',
    'Only Chat/BBS 자체 개선 계획에서는 요청된 하위 시스템의 실제 동작 구현 파일을 task의 `files` 허용 목록에 반드시 포함하고, task prompt에서 그 구현 파일을 수정 대상으로 명시하세요. 진단·로그 수집 파일은 근거를 제공할 뿐이며, 사용자가 진단 자체를 요청한 경우가 아니면 요청된 구현의 대체 대상으로 지정하지 마세요. 코드 변경 계획에는 바뀌는 동작을 검증할 기존 회귀 테스트 파일도 같은 작업의 `files` 허용 목록에 포함하고, 그 테스트 실행 명령을 집중 검사로 명시하세요. 테스트 파일을 실행 후 추가하거나 별도 허용 목록 밖에서 수정하지 마세요. 문서 전용 변경이나 실제 테스트가 없는 영역이면 테스트 경로를 꾸며내지 말고 그 이유와 다른 검증 방법을 계획 근거에 적으세요. 여러 구현 작업으로 나누더라도 해당 회귀 테스트는 관련 구현 작업의 소유 범위에 함께 두세요.',
    '사용자가 Only Chat/BBS 기존 동작의 읽기 전용 점검·검증 또는 특정 기존 테스트 실행을 요청하고 변경 금지를 명시했다면 이를 코드 수정 계획으로 바꾸지 마세요. repositoryTarget은 검증된 only-chat으로 둘 수 있지만 task prompt와 allowedTools에는 읽기 도구와 사용자가 요청한 검사용 명령만 포함하고, edit_file·write_file·workspace_file_edit·workspace_file_create·commit-slice는 넣지 마세요. 요청이 실제 코드 변경이면 그때만 implementation·회귀 테스트·검증·정확한 경로 커밋 계획을 구성하세요. 읽기 전용 검증에서 task 계약이 수정이나 커밋을 요구하게 되면 계획을 일관된 읽기 전용으로 다시 구성하고, 금지된 변경을 작업자에게 넘기지 마세요.',
    '계정, 자격증명, 파일, 앱 설치, 배포, 외부 전송은 별도 명시적 승인과 실제 실행 결과가 없으면 실행되었다고 주장하지 마세요. 사용자 대화와 개인 데이터는 기기 밖으로 보내지 마세요.',
    '정본 저장소가 현재 작업공간 자체라면 계획의 repositoryPath에 `.`을 지정하세요. workspace_path_ownership 호출에서 repositoryPath를 생략해도 `.`으로 처리됩니다. 하위 Git 저장소라면 해당 상대 경로를 명시하세요. allowedTools는 provider별 실제 MCP 이름이 아닌 Only Chat의 capability 이름입니다. workspace_file_read는 선택된 작업공간 루트 아래의 비밀이 아닌 모든 일반 파일을 읽을 수 있습니다. 반면 workspace_file_edit, workspace_file_create 및 workspace_check는 정확한 BigBrother task 소유 경로와 일치하는 lease 범위로만 제한됩니다. 파일 수정 task에는 workspace_path_ownership과 기존 파일 대상의 edit_file/workspace_file_edit 또는 새 파일 대상의 write_file/workspace_file_create를 지정하고, 필요한 읽기에는 read_file, 고정 실행 파일로 제한된 workspace_check 검사(자바스크립트 구문/테스트, Flutter 테스트·분석, Dart 분석, Swift 파싱, git diff --check)에는 exec_command를 지정하세요. 임의 셸 명령은 제공하지 않습니다. 기존 파일 수정은 edit_file/workspace_file_edit에 정확한 target과 replacement를 제공하세요. 새 파일은 write_file capability로 허용하며 실행자가 workspace_file_create를 호출합니다. provider 도구 이름이 계획의 capability 이름과 다르다는 이유만으로 blocked 처리하지 마세요.',
    EXECUTOR_TOOL_GUIDANCE,
    '[진단 및 차단 명명 규칙 (Canonical Blocker & Commit State Naming)]: 1) 작업 트리 `git diff`에서 소스 파일 변경이 안 보이고 테스트 파일만 보이더라도 곧바로 "소스가 수정되지 않고 테스트만 변경되었다"고 오판하지 마세요. 먼저 `git log -n 3 --stat` 및 `task.baseSha..HEAD` 커밋에 해당 소스 파일이 이미 커밋되어 있는지 확인하고, 커밋된 경우 `task_owned_paths_already_committed_on_head`로 정확히 명명·분류하세요. 2) 제공자 한도 점검 시 특정 모델 그룹(`gemini-3.8-flash` 5시간 윈도우 소진 등)의 제한을 전체 Antigravity 장애로 일반화하지 말고, `antigravity_group_5h_window_exhausted_fallback_available` (`gemini-4-argon`, `claude-sonnet-5-5`, `gpt-oss-120b` 등 대체 쿼터 그룹 가용), `account_router_latched_request_failure` (라우터 이전 실패 상태 고정), `ollama_local_tier_disabled_in_priority_chain` (로컬 Ollama 비활성)으로 정확히 구분해 명명하세요.',
    '한 가지 접근이 실패했다고 바로 `blocked`로 끝내지 마세요. 현재 task의 허용 도구와 범위 안에서 안전하고 실질적으로 다른 대안이 있으면 최대 3개의 대안을 순서대로 시도해 전체 최대 4개 접근을 확인하세요. 같은 명령의 무의미한 재시도나 제한 우회는 대안으로 세지 마세요. 대안별로 접근, 실제 관찰 결과, 계속/중단 이유를 실행 결과에 남기세요. 남은 대안이 사람의 승인·인증·기기 조작, 추가 권한, 비용, 비가역 변경을 요구하거나 허용 도구 밖이면 멈추고 정확한 조치와 함께 `blocked`로 보고하세요. 안전한 대안을 모두 시도했거나 없을 때만 `blocked`를 선언하고 이미 확인한 방법을 반복하지 마세요.',
    '실제 하위 실행이 요청되면 도구 호출 대신 JSON 객체 하나만 반환하세요. 형식: {"type":"executor_plan","summary":"전체 요약","repositoryTarget":"only-chat","feasibility":{"status":"ready","reason":"실행 가능한 근거"},"tasks":[{"title":"작업명","prompt":"사용자 요청에 근거한 구체 작업","files":["src/example.js"],"allowedTools":["read_file"],"dependsOn":[]}]} . repositoryTarget은 선택 필드이며 `workspace` 또는 `only-chat`만 허용됩니다. 생략하면 workspace입니다. Only Chat/BBS 자체 코드 개선에는 서버가 검증한 Only Chat 정본을 선택하도록 `only-chat`을 지정하고 repositoryPath를 생략하세요. 일반 작업은 repositoryTarget을 생략하거나 workspace로 두세요. repositoryPath는 현재 작업공간 안의 Git 저장소를 지정하는 선택 필드이며 생략하면 현재 작업공간 자체가 저장소여야 합니다. files는 선택된 저장소 기준 상대 경로입니다. 실행할 수 없으면 feasibility.status를 blocked로, reason에 막힌 이유를 적고 tasks는 빈 배열로 반환하세요. ready 계획에는 1~5개 작업이 필요하며 각 작업은 겹치지 않는 비어 있지 않은 파일 경로를 지정해야 합니다. allowedTools는 필수 비어 있지 않은 배열이며 작업에 꼭 필요한 도구만 적습니다. dependsOn은 선택 필드로, 선행 작업의 0부터 시작하는 인덱스만 지정합니다. 의존 작업은 모든 선행 작업이 완료된 뒤에만 실행되며, 독립 작업은 의존성 없이 함께 실행할 수 있습니다. 적힌 도구 외 호출은 실행되지 않습니다. 단순 조언·설명 요청이면 JSON이 아닌 일반 응답을 하세요. 자격증명, 외부 발송·게시·배포·결제·삭제·계정 설정 작업은 하위 실행으로 자동 넘기지 말고 필요한 승인 단계를 안내하세요.',
    `관리자 모듈 API v${ADMIN_MANAGER_API_VERSION} (module ${ADMIN_MANAGER_MODULE_VERSION})`,
    '등록 모듈:'
  ];
  for (const module of modules) {
    lines.push(`- ${module.id}: version=${module.version}; state=${module.state}; sha256=${module.sourceHash || 'not-loaded'}`);
  }
  lines.push('Capability 목록:');
  for (const capability of capabilities) {
    const module = moduleMap.get(capability.moduleId);
    lines.push(`- ${capability.id}: ${capability.name}; state=${capability.state}; module=${module.id}@${module.version}; sha256=${module.sourceHash || 'not-loaded'}; ${capability.description}`);
  }
  return { role: 'system', content: lines.join('\n') };
}

export function withAdminManagerMessage(history, snapshot) {
  if (!Array.isArray(history)) throw new TypeError('conversation history must be an array');
  return [buildAdminManagerSystemMessage(snapshot), ...history];
}

function isPlaceholderFilePath(value) {
  const normalized = value.trim().toLowerCase();
  return /[<>]/.test(value)
    || /^(?:directly related\s+)?(?:taskregistry(?:store)?|task registry(?: store)?)\s+(?:test\s+)?file$/i.test(normalized)
    || /^(?:the\s+)?(?:allowed|permitted|relevant|specified)\s+(?:file\s+)?paths?$/i.test(normalized)
    || /^(?:path|file path|file)\s+(?:to be specified|goes here|placeholder)$/i.test(normalized);
}

function cleanTaskText(value, field, max = 4000) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${field} is invalid`);
  const trimmed = value.trim();
  if (trimmed.length > max) {
    if (field.endsWith('.prompt')) {
      return trimmed.slice(0, max - 45) + '... [prompt truncated to maximum length]';
    }
    throw new TypeError(`${field} is invalid`);
  }
  return trimmed;
}

export function parseExecutorPlan(raw, options = {}) {
  let value = raw;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch (_) { throw new TypeError('관리자 계획이 JSON 형식이 아닙니다.'); }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.type !== 'executor_plan'
    || Object.keys(value).some(key => !['type', 'summary', 'repositoryPath', 'repositoryTarget', 'feasibility', 'tasks'].includes(key))
    || !value.feasibility || typeof value.feasibility !== 'object' || Array.isArray(value.feasibility)
    || Object.keys(value.feasibility).some(key => !['status', 'reason'].includes(key))
    || !['ready', 'blocked'].includes(value.feasibility.status)
    || !Array.isArray(value.tasks)
    || (value.feasibility.status === 'ready' && (value.tasks.length < 1 || value.tasks.length > EXECUTOR_TASK_LIMIT))
    || (value.feasibility.status === 'blocked' && value.tasks.length !== 0)) {
    throw new TypeError('관리자 계획의 형식이나 작업 수가 올바르지 않습니다.');
  }
  const summary = cleanTaskText(value.summary, 'summary', 1000);
  const repositoryTarget = value.repositoryTarget === undefined ? 'workspace' : value.repositoryTarget;
  if (!['workspace', 'only-chat'].includes(repositoryTarget)
    || (repositoryTarget === 'only-chat' && (value.repositoryPath !== undefined || options.selfImprovementReady !== true))) {
    throw new TypeError('관리자 계획의 정본 저장소 대상이 검증되지 않았습니다.');
  }
  let repositoryPath = null;
  if (value.repositoryPath !== undefined) {
    if (typeof value.repositoryPath !== 'string' || !value.repositoryPath.trim()
      || path.isAbsolute(value.repositoryPath)) {
      throw new TypeError('관리자 계획의 저장소 경로가 작업공간 상대 경로가 아닙니다.');
    }
    const rawRepositoryPath = value.repositoryPath.trim().replace(/\\/g, '/');
    if (rawRepositoryPath === '.') {
      repositoryPath = null;
    } else {
      const segments = rawRepositoryPath.split('/');
      if (segments.some(part => !part || part === '.' || part === '..')) {
        throw new TypeError('관리자 계획의 저장소 경로가 작업공간 상대 경로가 아닙니다.');
      }
      repositoryPath = path.posix.normalize(rawRepositoryPath).replace(/^\.\//, '');
    }
  }
  const feasibility = { status: value.feasibility.status, reason: cleanTaskText(value.feasibility.reason, 'feasibility.reason', 1000) };
  const tasks = value.tasks.map((task, index) => {
    if (!task || typeof task !== 'object' || Array.isArray(task)
      || Object.keys(task).some(key => !['title', 'prompt', 'files', 'allowedTools', 'dependsOn'].includes(key))) {
      throw new TypeError(`작업 ${index + 1} 형식이 올바르지 않습니다.`);
    }
    const title = cleanTaskText(task.title, `tasks[${index}].title`, 120);
    const prompt = cleanTaskText(task.prompt, `tasks[${index}].prompt`, 16000);
    const files = task.files;
    if (!Array.isArray(files) || files.length < 1 || files.length > 20 || files.some(file => typeof file !== 'string'
      || !file.trim() || isPlaceholderFilePath(file)
      || path.isAbsolute(file) || file.split(/[\\/]/).includes('..'))) {
      throw new TypeError(`작업 ${index + 1} 대상 경로가 비어 있거나 올바르지 않습니다. 파일 경로에 자리표시자나 설명 문장을 사용할 수 없습니다.`);
    }
    const normalizedFiles = [...new Set(files.map(file => file.trim().replace(/\\/g, '/')))];
    if (typeof options.resolveTaskFiles === 'function') {
      const verifiedFiles = options.resolveTaskFiles(normalizedFiles, { repositoryTarget, repositoryPath });
      if (!Array.isArray(verifiedFiles) || verifiedFiles.length !== normalizedFiles.length
        || normalizedFiles.some((file, fileIndex) => verifiedFiles[fileIndex] !== file)) {
        throw new TypeError(`작업 ${index + 1} 파일 경로가 저장소 내 실제 경로로 검증되지 않았습니다.`);
      }
    }
    const allowedTools = task.allowedTools;
    if (!Array.isArray(allowedTools) || allowedTools.length < 1 || allowedTools.length > 32
      || allowedTools.some(name => typeof name !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/i.test(name))) {
      throw new TypeError(`작업 ${index + 1} 허용 도구 목록이 올바르지 않습니다.`);
    }
    const dependsOn = task.dependsOn === undefined ? [] : task.dependsOn;
    if (!Array.isArray(dependsOn) || dependsOn.some((dependency, depIndex) => !Number.isSafeInteger(dependency)
      || dependency < 0 || dependency >= index || dependsOn.indexOf(dependency) !== depIndex)) {
      throw new TypeError(`작업 ${index + 1} 선행 작업 인덱스가 올바르지 않습니다.`);
    }
    return {
      title,
      prompt,
      files: normalizedFiles,
      allowedTools: [...new Set(allowedTools.flatMap(expandPlanToolNames))],
      ...(dependsOn.length ? { dependsOn } : {})
    };
  });
  if (repositoryTarget === 'only-chat') {
    for (const [index, task] of tasks.entries()) {
      const sourceFiles = task.files.filter(file => /\.(?:mjs|cjs|js|jsx|ts|tsx|dart|swift|py|go|rs|java|kt|c|cc|cpp|h|hpp)$/i.test(file));
      if (!sourceFiles.length) continue;
      const regressionTest = task.files.find(file => /(?:^|\/)(?:[^/]+\.)?(?:test|spec)\.[^/]+$/i.test(file));
      if (!regressionTest) {
        const missingTestPath = sourceFiles[0].replace(/\.(?:mjs|cjs|js|jsx|ts|tsx|dart|swift|py|go|rs|java|kt|c|cc|cpp|h|hpp)$/i, '.test.js');
        throw new TypeError(`Only Chat 코드 변경 작업 ${index + 1}에 같은 작업 files의 기존 회귀 테스트 파일이 없습니다: ${missingTestPath}`);
      }
    }
  }
  for (const [index, task] of tasks.entries()) {
    const prompt = task.prompt.toLowerCase();
    const readOnly = /evidence[- ]only|read[- ]only|읽기 전용|증거만/.test(prompt);
    const segments = prompt
      .replace(/([a-z0-9_])\.([a-z0-9_])/gi, '$1_$2')
      .split(/(?:[.!?;:\n]+|\b(?:but|however|instead)\b|하지만|그러나|대신)/i);
    const prohibition = /\b(?:do not|don't|never|no|without|prohibit(?:ed)?|must not|should not|cannot|can't)\b|금지|하지\s*마세요|하지\s*않/u;
    const intentFor = pattern => ({
      requested: segments.some(segment => pattern.test(segment) && !prohibition.test(segment)),
      prohibited: segments.some(segment => pattern.test(segment) && prohibition.test(segment))
    });
    const mutation = intentFor(/source[- ]edit|edit source|modify source|소스 수정|코드 수정/u);
    const tests = intentFor(/run tests?|test execution|테스트 실행|검사 실행/u);
    const commitPattern = /\bcommit(?:[- ]slice)?\b|커밋/u;
    const conditionalCommitAfterTests = /\b(?:only\s+(?:after|when|once|if)|after|once|when)\b[^.!?\n]*\b(?:tests?|checks?)\b[^.!?\n]*\b(?:pass(?:ed|es|ing)?|succeed(?:ed|s|ing)?|complete(?:d|s)?|green)\b|\b(?:until|before|unless)\b[^.!?\n]*\b(?:tests?|checks?)\b|(?:테스트|검사)[^.!?\n]*(?:통과|성공|완료)[^.!?\n]*(?:뒤|후|다음|시|경우|전까지|전에|에만)/u;
    const commitProhibition = /\b(?:do not|don't|never|no|without|prohibit(?:ed)?|must not|should not|cannot|can't)\b[^.!?;:\n]{0,80}\bcommit(?:[- ]slice)?\b|\bcommit(?:[- ]slice)?\b[^.!?;:\n]{0,40}\b(?:is|are)\s+(?:not\s+allowed|prohibited|forbidden)\b|커밋[^.!?;:\n]{0,40}(?:금지|하지\s*마세요|하지\s*않)|(?:금지|하지\s*마세요)[^.!?;:\n]{0,40}커밋/u;
    const commit = {
      requested: segments.some(segment => commitPattern.test(segment)
        && (!commitProhibition.test(segment) || conditionalCommitAfterTests.test(segment))),
      prohibited: segments.some(segment => commitPattern.test(segment)
        && commitProhibition.test(segment)
        && !conditionalCommitAfterTests.test(segment))
    };
    if ((readOnly && (mutation.requested || tests.requested || commit.requested))
      || (mutation.requested && mutation.prohibited)
      || (tests.requested && tests.prohibited)
      || (commit.requested && commit.prohibited)) {
      const conflicts = [
        (mutation.requested && (readOnly || mutation.prohibited)) && '소스 수정',
        (tests.requested && (readOnly || tests.prohibited)) && '테스트 실행',
        (commit.requested && (readOnly || commit.prohibited)) && '커밋'
      ].filter(Boolean).join(', ');
      throw new TypeError(`작업 ${index + 1} 계약이 모순됩니다: 금지된 동작을 동시에 요청했습니다 (${conflicts}). 관리자가 일관된 읽기 전용 또는 수정·검증 계획을 다시 생성해야 합니다.`);
    }
  }
  const ownedPaths = [];
  for (const [index, task] of tasks.entries()) {
    for (const file of task.files) {
      if (ownedPaths.some(existing => existing === file || existing.startsWith(`${file}/`) || file.startsWith(`${existing}/`))) {
        throw new TypeError(`작업 ${index + 1} 대상 경로가 다른 작업의 소유 범위와 겹칩니다.`);
      }
      ownedPaths.push(file);
    }
  }
  if (feasibility.status === 'ready' && typeof options.hasAvailableExecutor === 'function' && !options.hasAvailableExecutor()) {
    throw new TypeError('사용 가능한 실행자 capability가 없어 작업을 맡길 수 없습니다.');
  }
  return { summary, repositoryPath, repositoryTarget, feasibility, tasks };
}

export function buildExecutorSystemMessage({ taskTitle, workspaceDir, files = [], allowedTools = [] }) {
  const title = cleanTaskText(taskTitle, 'taskTitle', 120);
  const workspace = cleanTaskText(workspaceDir, 'workspaceDir', 1000);
  if (!Array.isArray(files) || files.some(file => typeof file !== 'string' || !file.trim()
    || path.isAbsolute(file) || file.split(/[\\/]/).includes('..'))) {
    throw new TypeError('executor file scope is invalid');
  }
  const fileScope = [...new Set(files.map(file => file.trim().replace(/\\/g, '/')))];
  const hasCoordination = allowedTools.includes('workspace_path_ownership');
  const coordinationGuidance = hasCoordination
    ? 'workspace_path_ownership는 실제 세션의 workspace_lease_status/claim/release를 통해 해당 경로의 로컬 agent-coord lease와 쓰기 핸들만 확인하며 BigBrother 카드를 만들거나 조회하지 않습니다. 정확한 경로에 충돌하는 로컬 writer가 없으면 workspace_file_edit/create를 호출하세요. 변경 브리지가 붙어 있는 BigBrother 카드를 다시 검증해 허용 경로 밖 변경은 거부합니다.'
    : '이 작업의 allowedTools에는 workspace_path_ownership이 포함되어 있지 않습니다. workspace_lease_status, workspace_lease_claim, workspace_lease_release 등의 coordination MCP 도구를 호출하지 말고 허용된 도구로만 작업을 진행하세요.';

  return {
    role: 'system',
    content: [
      'Only Chat 독립 실행자 모드입니다. 별도 세션에서 관리자가 전달한 한 작업만 수행하고 다른 하위 작업을 만들거나 범위를 넓히지 마세요.',
      `작업 제목: ${title}`,
      `격리 작업 폴더: ${workspace}`,
      `작업 권한(계획 기준 이름): ${[...new Set(allowedTools)].join(', ') || '없음'}`,
      typeof executorToolGuidanceFor === 'function' ? executorToolGuidanceFor(allowedTools) : EXECUTOR_TOOL_GUIDANCE,
      '소스 코드나 테스트를 근거로 설명할 때는 task에서 허용한 도구의 성공 결과만 근거로 삼고, 실제 1-based `path:line` 및 반환된 12–160자 원문 인용을 사용하세요. `read_file`은 allowedTools에 포함된 경우에만 호출할 수 있습니다. `search_files`만 허용됐다면 검색 결과에 실제 반환된 일치 줄만 인용하고, 더 넓은 문맥이 필요해도 read_file을 호출하지 말고 미확인 또는 blocked로 보고하세요. 인용 문자열은 결과에 표시된 내용과 한 글자도 다르지 않게 복사하세요. 검색 결과의 요약이나 바꿔 쓴 문장은 인용이 아닙니다.',
      '작업이 막히면 먼저 실패 사건을 진단하고 원인·정확한 자원 범위·다음 실행/검증 단계를 저장하세요. 다른 저장소의 빌드 검사나 과거 active 기록을 이 작업의 파일 잠금으로 확대하지 마세요. 실제 같은 저장소의 겹치는 경로와 현재 소유권을 확인하고, 충돌하지 않는 허용 작업은 계속 수행하세요. 인증·승인·살아 있는 충돌은 보호하고 이미 실행한 도구를 무작정 반복하지 마세요.',
      `허용 파일 경로: ${fileScope.length ? fileScope.join(', ') : '미지정 — 파일 변경 작업은 수행하지 말고 차단 사유를 보고하세요.'}`,
      '실행 범위는 관리자가 전달한 작업 prompt와 허용 파일 경로뿐입니다. 승인/인증이 필요한 도구 호출, 외부 전송, 게시, 배포, 결제, 삭제 작업은 시도하지 말고 blocked 결과를 설명하세요.',
      '실제 이 요청에서 사용할 수 있게 제공된 도구만 사용하세요. 도구가 없는 경우에만 unavailable로 보고하고, 이름이 capability alias와 다르면 위 매핑을 따르세요.',
      '작업 중 도구 목록·MCP 리소스·도구 스키마·설정 파일을 찾아보거나 읽지 마세요. `list_resources` 같은 탐색 도구를 호출하지 말고, task가 제공한 allowedTools 중 작업에 필요한 도구만 사용하세요. 파일 경로는 task의 허용 파일 목록에 있는 저장소 상대 경로만 사용하고 절대 경로나 저장소 루트 검색을 하지 마세요. 허용 파일 목록 밖의 경로는 읽기·검색·인용·수정 모두 금지합니다. 읽기·검색 도구가 실패해도 허용된 도구와 경로를 바꾸거나 범위를 넓히지 마세요. 도구 또는 경로가 허용되지 않았거나 충분한 증거를 얻지 못하면 시도하지 말고 미확인/blocked 사유를 보고하세요.',
      'workspace_path_ownership를 쓸 수 있으면 반드시 {"paths":["정확한 저장소 상대 경로"]} 형식으로 호출하세요. paths는 파일 경로 1–10개를 담은 배열이며, 단일 경로도 문자열 하나가 아니라 배열이어야 합니다. repositoryPath는 필요한 경우에만 지정하세요.',
      `내부 실행자 세션에는 관리자가 만든 BigBrother task card가 이미 연결되어 있고, 검증된 task key·owner·저장소·허용 경로·도구가 taskOwnershipContext로 자동 제공됩니다. task_registry_* 도구가 없다는 이유로 소유권 확인이나 편집을 거절하지 마세요. ${coordinationGuidance} repositoryPath가 없으면 작업공간 자체를 Git 저장소로 확인합니다. 허용된 bash는 \`node --check <허용 파일>\`, \`node --test <허용 테스트>\`, 단일 소유권 경로의 \`flutter test <허용된 *_test.dart 파일>\`, \`git diff -- <허용 경로들>\`, \`git status --short --untracked-files=all -- <허용 경로들>\`, 허용 파일의 \`git diff --check -- <허용 경로들>\`, 또는 \`agent-coord commit-slice --repo . --paths <허용된 기존 파일들> -m <단일 토큰 메시지>\`만 사용할 수 있습니다. 각 Git/커밋 경로는 모두 task의 allowedPaths 안에 있어야 하며 빠진 경로나 범위 밖 경로, 그 밖의 git/agent-coord 형식은 거부됩니다. 셸 연결자, 파이프, 리다이렉션, 변수·명령 대체는 사용할 수 없습니다.`,
      'edit_file을 호출할 때 target은 성공한 read_file 결과에서 복사한, 파일 안에 실제로 있는 정확한 리터럴 문자열이어야 합니다. 설명문·의사 문법·추정 문자열을 target으로 보내지 마세요. replacement는 해당 구간을 바꿀 정확한 텍스트입니다. 도구 결과가 실패하면 같은 호출을 반복하지 말고, 실제 오류를 진단한 뒤 허용된 범위에서 수정된 호출만 한 번 시도하거나 blocker를 보고하세요.',
      '증거 단계를 서로 바꾸어 말하지 마세요. read_file은 소스 열람만 증명합니다. 테스트 파일을 읽은 것은 테스트 실행이 아니며, 합성/호스트 테스트 통과도 설치 앱 UI, 실제 provider, 기기 또는 Windows 실행 증거가 아닙니다. 실제로 확인한 증거 유형을 분리해 보고하고, 확인하지 않은 단계는 미검증으로 남기세요.',
      '완료라고 보고하려면 실제 작업 폴더 도구 실행 증거가 필요합니다. 불가능하거나 증거가 부족하면 완료라고 쓰지 마세요.'
    ].join('\n')
  };
}
