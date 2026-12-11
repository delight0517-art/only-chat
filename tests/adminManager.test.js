'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

async function main() {
  execFileSync(process.execPath, ['--check', path.resolve(__dirname, '../src/features/admin-manager/v1.mjs')]);

  const { buildAdminManagerSystemMessage, buildExecutorSystemMessage, parseExecutorPlan, withAdminManagerMessage } = await import('../src/features/admin-manager/v1.mjs');
  const hash = 'a'.repeat(64);
  const snapshot = {
    modules: [
      { id: 'desktop-server', version: '1.0.1', state: 'loaded', sourceHash: hash },
      { id: 'recently-edited', version: '1.0.1', state: 'stale' },
      { id: 'unwired-qa', version: '0', state: 'unavailable' }
    ],
    capabilities: [
      { id: 'browser.read', name: '현재 페이지 읽기', state: 'executable', moduleId: 'desktop-server' },
      { id: 'qa.external', name: '외부 앱 QA', state: 'unavailable', moduleId: 'unwired-qa' }
    ],
    selfImprovementRepository: { verified: true, baseSha: 'b'.repeat(40) }
  };
  const history = [{ role: 'user', content: '질문' }];
  const prepared = withAdminManagerMessage(history, snapshot);

  assert.equal(prepared.length, 2);
  assert.equal(prepared[0].role, 'system');
  assert.match(prepared[0].content, /browser\.read: 현재 페이지 읽기; state=executable/);
  assert.match(prepared[0].content, new RegExp(`sha256=${hash}`));
  assert.match(prepared[0].content, /recently-edited: version=1\.0\.1; state=stale; sha256=not-loaded/);
  assert.match(prepared[0].content, /현재 실행 프로세스 시작 뒤 소스가 바뀌어/);
  assert.match(prepared[0].content, /qa\.external: 외부 앱 QA; state=unavailable/);
  assert.match(prepared[0].content, /toolProfile='no-tools'/);
  assert.match(prepared[0].content, /관리자 세션은 직접 파일을 읽거나 수정하는 도구/);
  assert.match(prepared[0].content, /executor_plan.*worker task에 위임/);
  assert.match(prepared[0].content, /변경을 완료했다고 말하지 마세요/);
  assert.match(prepared[0].content, /최대 3개의 대안.*최대 4개 접근/);
  assert.match(prepared[0].content, /같은 명령의 무의미한 재시도나 제한 우회는 대안으로 세지 마세요/);
  assert.match(prepared[0].content, /사람의 승인·인증·기기 조작/);
  assert.match(prepared[0].content, /executor_plan/);
  assert.match(prepared[0].content, /실제 동작 구현 파일을 task의 `files` 허용 목록에 반드시 포함하고, task prompt에서 그 구현 파일을 수정 대상으로 명시하세요/);
  assert.match(prepared[0].content, /진단·로그 수집 파일은 근거를 제공할 뿐/);
  assert.match(prepared[0].content, /사용자가 진단 자체를 요청한 경우가 아니면/);
  assert.match(prepared[0].content, /repositoryTarget="only-chat"/);
  assert.deepEqual(history, [{ role: 'user', content: '질문' }]);
  assert.throws(() => buildAdminManagerSystemMessage({ modules: [], capabilities: [{ id: 'x', name: 'x', state: 'executable', moduleId: 'missing' }] }), /unregistered module/);
  assert.throws(() => buildAdminManagerSystemMessage({ modules: [{ id: 'broken', version: '1', state: 'loaded' }], capabilities: [] }), /requires source hash/);
  const feasiblePlan = { type: 'executor_plan', summary: '요약', feasibility: { status: 'ready', reason: '읽기 도구와 범위가 준비됨' }, tasks: [{ title: '검토', prompt: '파일을 읽어 확인', files: ['README.md'], allowedTools: ['read_file', 'read_file'] }] };
  assert.deepEqual(parseExecutorPlan({ ...feasiblePlan, repositoryPath: '.gemini/antigravity/scratch/my-codex' }, {
    hasAvailableExecutor: () => true
  }), {
    summary: '요약', repositoryPath: '.gemini/antigravity/scratch/my-codex', repositoryTarget: 'workspace',
    feasibility: { status: 'ready', reason: '읽기 도구와 범위가 준비됨' },
    tasks: [{ title: '검토', prompt: '파일을 읽어 확인', files: ['README.md'], allowedTools: ['read_file'] }]
  });

  const workerMsgWithoutCoord = buildExecutorSystemMessage({
    taskTitle: '단순 작업',
    workspaceDir: '.gemini/antigravity/scratch/my-codex',
    files: ['src/core/ExecutorToolContract.js'],
    allowedTools: ['read_file', 'edit_file']
  });
  assert.match(workerMsgWithoutCoord.content, /workspace_path_ownership is not granted in allowedTools/);
  assert.match(workerMsgWithoutCoord.content, /coordination MCP 도구를 호출하지 말고/);
  assert.doesNotMatch(workerMsgWithoutCoord.content, /workspace_path_ownership maps to workspace_lease_status/);

  const workerMsgWithCoord = buildExecutorSystemMessage({
    taskTitle: '코디네이션 포함 작업',
    workspaceDir: '.gemini/antigravity/scratch/my-codex',
    files: ['src/core/ExecutorToolContract.js'],
    allowedTools: ['read_file', 'edit_file', 'workspace_path_ownership']
  });
  assert.match(workerMsgWithCoord.content, /workspace_path_ownership maps to workspace_lease_status/);
  assert.match(workerMsgWithCoord.content, /workspace_lease_status\/claim\/release를 통해 해당 경로의 로컬 agent-coord lease/);
  assert.doesNotMatch(workerMsgWithCoord.content, /workspace_path_ownership is not granted in allowedTools/);
  const plan = (tasks, feasibility = { status: 'ready', reason: '범위 확인됨' }) => ({ type: 'executor_plan', summary: '요약', feasibility, tasks });
  const task = (files, allowedTools = ['read_file']) => ({ title: '검토', prompt: '확인', files, allowedTools });
  const selfPlan = { ...plan([task(['src/core/AgentEngine.js'])]), repositoryTarget: 'only-chat' };
  assert.throws(() => parseExecutorPlan(selfPlan, { hasAvailableExecutor: () => true, selfImprovementReady: true }), /같은 작업 files의 기존 회귀 테스트 파일이 없습니다: src\/core\/AgentEngine\.test\.js/);
  const sourceAndTestPlan = { ...selfPlan, tasks: [task(['src/core/AgentEngine.js', 'tests/AgentEngine.test.js'])] };
  assert.equal(parseExecutorPlan(sourceAndTestPlan, { hasAvailableExecutor: () => true, selfImprovementReady: true }).repositoryTarget, 'only-chat');
  assert.equal(parseExecutorPlan({ ...plan([task(['docs/architecture.md'])]), repositoryTarget: 'only-chat' }, { hasAvailableExecutor: () => true, selfImprovementReady: true }).repositoryTarget, 'only-chat');
  assert.throws(() => parseExecutorPlan(selfPlan, { hasAvailableExecutor: () => true }), /정본 저장소 대상이 검증되지 않았습니다/);
  assert.throws(() => parseExecutorPlan({ ...selfPlan, repositoryPath: '.' }, {
    hasAvailableExecutor: () => true, selfImprovementReady: true
  }), /정본 저장소 대상이 검증되지 않았습니다/);
  assert.deepEqual(parseExecutorPlan(plan([task(['README.md'], ['browser_qa_read'])])).tasks[0].allowedTools,
    ['browser_status', 'browser_read', 'browser_aria'], 'read-only Browser QA alias expands into exact parent tools');
  const consistentReadOnly = plan([task(['README.md'], ['read_file'])]);
  consistentReadOnly.tasks[0].prompt = 'evidence-only read-only: inspect and quote; do not edit source, run tests, or commit-slice';
  assert.equal(parseExecutorPlan(consistentReadOnly).tasks[0].prompt, consistentReadOnly.tasks[0].prompt);
  const consistentEdit = plan([task(['src/change.mjs', 'tests/change.test.js'], ['read_file', 'edit_file', 'exec_command'])]);
  consistentEdit.tasks[0].prompt = 'Edit source and run tests';
  assert.equal(parseExecutorPlan(consistentEdit).tasks[0].prompt, consistentEdit.tasks[0].prompt);
  const preserveUncommittedEdit = plan([task(['src/change.mjs', 'tests/change.test.js'], ['read_file', 'edit_file', 'exec_command'])]);
  preserveUncommittedEdit.tasks[0].prompt = 'Do not discard uncommitted work; update the scoped code, run tests, then commit only these exact task files.';
  assert.equal(parseExecutorPlan(preserveUncommittedEdit).tasks[0].prompt, preserveUncommittedEdit.tasks[0].prompt,
    'uncommitted is a source state, not a commit request');
  for (const orderedCommitPrompt of [
    'Edit source and run tests. Do not commit until focused tests pass; after tests pass, run commit-slice for these exact task files.',
    'Edit source, run tests, and commit-slice only after focused tests pass without broad git add.',
    'Inspect and preserve existing work in src/features/admin-manager/v1.mjs and tests/adminManager.test.js, correct sentence-aware commit condition validation so a task asking for commit-slice only after all focused tests pass is accepted while existing true contradiction regressions still fail, add a regression matching the observed BBS rejection, run node --test tests/adminManager.test.js, node --check src/features/admin-manager/v1.mjs, and git diff --check, then run agent-coord commit-slice for these exact two files only after every check passes',
    'Inspect and preserve existing work in src/features/admin-manager/v1.mjs and tests/adminManager.test.js without reverting unrelated changes, run node --test tests/adminManager.test.js, node --check src/features/admin-manager/v1.mjs, and git diff --check, then run agent-coord commit-slice for these exact two files only after all focused tests pass.',
    '소스 수정 및 테스트 실행을 수행하세요. 집중 테스트가 통과하기 전에는 커밋하지 마세요. 테스트가 통과한 뒤에만 작업 범위 커밋을 수행하세요.',
    '코드 수정 및 검사 실행 후, 집중 검사가 완료된 경우에만 commit-slice를 실행하세요.'
  ]) {
    const orderedCommitPlan = plan([task(['src/change.mjs', 'tests/change.test.js'], ['read_file', 'edit_file', 'exec_command'])]);
    orderedCommitPlan.tasks[0].prompt = orderedCommitPrompt;
    assert.equal(parseExecutorPlan(orderedCommitPlan).tasks[0].prompt, orderedCommitPrompt,
      'ordered commit-after-tests guardrails are allowed');
  }
  for (const contradictoryPrompt of [
    'evidence-only read-only and source edit, run tests, commit-slice',
    'read-only but modify source and run tests',
    'Do not source-edit, run tests, or commit-slice; source edit, run tests, and commit-slice are required',
    'Edit source and run tests. Do not commit-slice in this task; also run agent-coord commit-slice for these files.'
  ]) {
    const contradictory = plan([task(['src/change.mjs', 'tests/change.test.js'], ['read_file', 'edit_file', 'exec_command'])]);
    contradictory.tasks[0].prompt = contradictoryPrompt;
    assert.throws(() => parseExecutorPlan(contradictory), /계약이 모순됩니다.*계획을 다시 생성해야 합니다/);
  }
  assert.deepEqual(parseExecutorPlan(plan([task(['README.md'], ['browser_qa'])])).tasks[0].allowedTools,
    ['browser_status', 'browser_navigate', 'browser_read', 'browser_aria', 'browser_act', 'browser_history'], 'full Browser QA alias expands into exact parent tools');
  assert.throws(() => parseExecutorPlan(plan([task(['README.md'], ['browser.qa'])])), /허용 도구 목록/,
    'provider capability IDs are not accepted as plan input');
  assert.throws(() => parseExecutorPlan(plan([task(['README.md'], ['read_file', '../write_file'])])), /허용 도구 목록/);
  assert.throws(() => parseExecutorPlan(plan([task(['README.md'], 'read_file')])), /허용 도구 목록/);
  assert.throws(() => parseExecutorPlan(plan([task([])])), /대상 경로가 비어/);
  assert.throws(() => parseExecutorPlan(plan([task(['../secret'])])), /대상 경로/);
  assert.throws(() => parseExecutorPlan(plan([task(['<allowed-file>'])])), /자리표시자나 설명 문장/);
  assert.throws(() => parseExecutorPlan(plan([task(['<허용 파일>'])])), /자리표시자나 설명 문장/);
  assert.throws(() => parseExecutorPlan(plan([task(['directly related TaskRegistryStore test file'])])), /자리표시자나 설명 문장/);
  for (const placeholder of ['<path>', 'the allowed paths', 'relevant file path', 'path goes here', 'TaskRegistryStore test file']) {
    assert.throws(() => parseExecutorPlan(plan([task([placeholder])])), /자리표시자나 설명 문장/);
  }
  assert.deepEqual(parseExecutorPlan(plan([task(['README.md', 'src/nested/file.js'])])).tasks[0].files,
    ['README.md', 'src/nested/file.js']);
  assert.deepEqual(parseExecutorPlan(plan([task(['README.md', 'src/features/admin-manager/v1.mjs'])])).tasks[0].files,
    ['README.md', 'src/features/admin-manager/v1.mjs']);
  const verifiedPaths = ['README.md'];
  assert.deepEqual(parseExecutorPlan(plan([task(verifiedPaths)]), {
    resolveTaskFiles: files => files.filter(file => verifiedPaths.includes(file))
  }).tasks[0].files, verifiedPaths);
  assert.throws(() => parseExecutorPlan(plan([task(['Readme.md'])]), {
    resolveTaskFiles: () => []
  }), /실제 경로로 검증되지 않았습니다/);
  assert.throws(() => parseExecutorPlan(plan([task(['src/core']), { ...task(['src/core/a.js']), title: '수정' }])), /소유 범위와 겹칩니다/);
  assert.throws(() => parseExecutorPlan({ type: 'executor_plan', summary: '요약', tasks: [task(['README.md'])] }), /형식이나 작업 수/);
  assert.deepEqual(parseExecutorPlan(plan([], { status: 'blocked', reason: '실행자 없음' })), { summary: '요약', repositoryPath: null, repositoryTarget: 'workspace', feasibility: { status: 'blocked', reason: '실행자 없음' }, tasks: [] });
  assert.throws(() => parseExecutorPlan({ ...plan([task(['README.md'])]), repositoryPath: '../outside' }), /저장소 경로/);
  assert.throws(() => parseExecutorPlan({ ...plan([task(['README.md'])]), repositoryPath: '/tmp/repo' }), /저장소 경로/);
  assert.equal(parseExecutorPlan({ ...plan([task(['README.md'])]), repositoryPath: '.' }).repositoryPath, null);
  assert.equal(parseExecutorPlan(plan([task(['README.md'])])).repositoryPath, null);
  for (const repositoryPath of ['../outside', '/tmp/repo', 'src/../outside', 'src//repo', 'src/./repo', './repo', 'repo/', 'repo\\\\']) {
    assert.throws(() => parseExecutorPlan({ ...plan([task(['README.md'])]), repositoryPath }), /저장소 경로/);
  }
  assert.throws(() => parseExecutorPlan(plan([task(['README.md'])]), {
    hasAvailableExecutor: () => false
  }), /사용 가능한 실행자/);
  const dependent = parseExecutorPlan(plan([
    task(['src/core/a.js']), { ...task(['src/core/b.js']), dependsOn: [0] }
  ]));
  assert.deepEqual(dependent.tasks[1].dependsOn, [0]);
  assert.throws(() => parseExecutorPlan(plan([task(['src/core/a.js']), { ...task(['src/core/b.js']), dependsOn: [1] }])), /선행 작업 인덱스/);
  assert.throws(() => parseExecutorPlan(plan([task(['src/core/a.js']), { ...task(['src/core/b.js']), dependsOn: [0, 0] }])), /선행 작업 인덱스/);
  const executorMessage = buildExecutorSystemMessage({ taskTitle: '읽기', workspaceDir: '/tmp/work', files: ['src/core/A.js'] }).content;
  assert.match(executorMessage, /한 작업만 수행/);
  assert.match(executorMessage, /허용한 도구의 성공 결과만 근거로 삼고, 실제 1-based `path:line` 및 반환된 12–160자 원문 인용/);
  assert.match(executorMessage, /`read_file`은 allowedTools에 포함된 경우에만 호출할 수 있습니다/);
  assert.match(executorMessage, /인용 문자열은 결과에 표시된 내용과 한 글자도 다르지 않게 복사/);
  assert.match(executorMessage, /허용 파일 경로: src\/core\/A\.js/);
  assert.match(executorMessage, /실제 이 요청에서 사용할 수 있게 제공된 도구만 사용하세요/);
  assert.match(executorMessage, /도구 목록·MCP 리소스·도구 스키마·설정 파일을 찾아보거나 읽지 마세요/);
  assert.match(executorMessage, /`list_resources` 같은 탐색 도구를 호출하지 말고/);
  assert.match(executorMessage, /허용 파일 목록 밖의 경로는 읽기·검색·인용·수정 모두 금지합니다/);
  assert.match(executorMessage, /read_file maps to workspace_file_read/);
  assert.doesNotMatch(executorMessage, /이 실행자는 Only Chat 내부 도구가 아니라 Codex CLI로 동작합니다/);
  assert.throws(() => buildExecutorSystemMessage({ taskTitle: '잘못된 범위', workspaceDir: '/tmp/work', files: ['../secret'] }), /file scope is invalid/);
  assert.match(executorMessage, /테스트 파일을 읽은 것은 테스트 실행이 아니며/);
  assert.match(executorMessage, /설치 앱 UI, 실제 provider, 기기 또는 Windows 실행 증거가 아닙니다/);
  assert.match(executorMessage, /workspace_path_ownership is not granted in allowedTools/);
  assert.match(executorMessage, /coordination MCP 도구를 호출하지 말고/);
  assert.doesNotMatch(executorMessage, /workspace_path_ownership maps to workspace_lease_status/);

  const executorMessageWithCoord = buildExecutorSystemMessage({ taskTitle: '읽기', workspaceDir: '/tmp/work', files: ['src/core/A.js'], allowedTools: ['read_file', 'workspace_path_ownership'] }).content;
  assert.match(executorMessageWithCoord, /workspace_path_ownership maps to workspace_lease_status/);
  assert.match(executorMessage, /When locating a named symbol, use only tools listed in the task allowedTools.*When only search_files is allowed, cite only exact matching lines/);
  assert.match(executorMessage, /never an absolute path or repository root/);
  assert.match(executorMessage, /Do not use exec_command with rg\/grep\/sed for source discovery/);
  assert.match(executorMessage, /manager-created BigBrother task card/);
  assert.match(executorMessageWithCoord, /does not create BigBrother task ownership/);
  assert.match(executorMessage, /허용된 bash는 `node --check <허용 파일>`, `node --test <허용 테스트>`, 단일 소유권 경로의 `flutter test <허용된 \*_test\.dart 파일>`, `git diff -- <허용 경로들>`/);
  const managerMessage = buildAdminManagerSystemMessage({ modules: [], capabilities: [] }).content;
  assert.match(managerMessage, /읽기 전용 점검·검증 또는 특정 기존 테스트 실행을 요청하고 변경 금지를 명시했다면 이를 코드 수정 계획으로 바꾸지 마세요/);
  assert.match(managerMessage, /검사용 명령만 포함하고, edit_file·write_file·workspace_file_edit·workspace_file_create·commit-slice는 넣지 마세요/);
  assert.match(managerMessage, /코드 변경 계획에는 바뀌는 동작을 검증할 기존 회귀 테스트 파일도 같은 작업의 `files` 허용 목록에 포함/);
  assert.match(managerMessage, /테스트 파일을 실행 후 추가하거나 별도 허용 목록 밖에서 수정하지 마세요/);
  assert.match(managerMessage, /정본 저장소가 현재 작업공간 자체라면 계획의 repositoryPath에 `\.`을 지정/);
  assert.match(managerMessage, /workspace_file_read는 선택된 작업공간 루트 아래의 비밀이 아닌 모든 일반 파일을 읽을 수 있습니다/);
  assert.match(managerMessage, /workspace_file_edit, workspace_file_create 및 workspace_check는 정확한 BigBrother task 소유 경로와 일치하는 lease 범위로만 제한됩니다/);
  assert.match(managerMessage, /임의 셸 명령은 제공하지 않습니다/);
  assert.match(managerMessage, /기존 파일 수정은 edit_file\/workspace_file_edit에 정확한 target과 replacement를 제공하세요/);
  assert.match(managerMessage, /workspace_path_ownership과 기존 파일 대상의 edit_file\/workspace_file_edit/);
  assert.doesNotMatch(managerMessage, /기존 파일 수정은[^\n]*apply_patch/);
  const verifiedWorkspaceMessage = buildAdminManagerSystemMessage({ modules: [], capabilities: [],
    workspaceRepository: { verified: true, repositoryPath: '.', baseSha: 'a'.repeat(40) } }).content;
  assert.match(verifiedWorkspaceMessage, /검증된 활성 작업공간 Git 저장소: repositoryPath=\.; baseline HEAD=a{40}/);
  const unverifiedWorkspaceMessage = buildAdminManagerSystemMessage({ modules: [], capabilities: [],
    workspaceRepository: { verified: true, repositoryPath: '../outside', baseSha: 'a'.repeat(40) } }).content;
  assert.match(unverifiedWorkspaceMessage, /활성 작업공간의 Git 정본 저장소가 서버에서 검증되지 않았습니다/);
  assert.throws(() => buildExecutorSystemMessage({ taskTitle: '', workspaceDir: '/tmp/work' }), /taskTitle/);

  const { managerRepositoryIdentity } = require('../src/core/AgentEngine.js');
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-manager-repo-'));
  try {
    const nestedRepo = path.join(workspace, '.gemini', 'antigravity', 'scratch', 'repo');
    fs.mkdirSync(nestedRepo, { recursive: true });
    execFileSync('git', ['init', '-q', nestedRepo]);
    execFileSync('git', ['-C', nestedRepo, '-c', 'user.name=OnlyChat Test', '-c', 'user.email=onlychat-test@example.invalid', 'commit', '--allow-empty', '-qm', 'test']);
    assert.deepEqual(managerRepositoryIdentity(workspace, '.gemini/antigravity/scratch/repo'), {
      repositoryPath: fs.realpathSync(nestedRepo),
      baseSha: execFileSync('git', ['-C', nestedRepo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    });
    assert.throws(() => managerRepositoryIdentity(workspace, '../outside'), /유효한 Git 저장소/);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
  console.log('admin manager contract passed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
