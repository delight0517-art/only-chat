(function attachForAiQaCards(root) {
  const STATUS = Object.freeze({
    queued: ['대기 중', 'Only Chat이 아직 처리하지 않았습니다.'],
    running: ['처리 중', '처리가 시작됐습니다. 결과를 확인한 뒤 QA를 기록하세요.'],
    completed: ['처리 완료', 'Only Chat 세션에 결과가 있습니다. 완료 상태만으로 코드 변경이나 검증 성공이 증명되지는 않습니다.'],
    needs_clarification: ['확인 필요', '질문에 답한 뒤 피드백 처리를 이어가세요.'],
    blocked: ['차단됨', '표시된 안전한 실패 분류를 확인하고 원인을 해결하세요.'],
    failed: ['실패', '실패 분류와 시도 정보를 확인하고 원인을 해결하세요.'],
    interrupted: ['중단됨', '마지막 상태를 확인한 뒤 필요한 경우 다시 진행하세요.'],
    unavailable: ['상태 미확인', '새로고침으로 로컬 상태를 다시 확인하세요.']
  });
  const CATEGORIES = Object.freeze({
    approval_required: '승인 필요', approval_denied: '승인 거부', authentication: '인증 문제',
    model_unavailable: '모델 사용 불가', network_unavailable: '네트워크 문제',
    provider_failure: '제공자 오류', quota_rate_limit: '사용량 제한',
    sandbox_permission_blocked: '샌드박스 권한 차단'
  });
  const PROVIDERS = Object.freeze({
    'account-router': 'Account Router', 'antigravity-cli': 'Antigravity', codex: 'Codex',
    'local-openai-compatible': '로컬 호환 제공자', ollama: 'Ollama', synthetic: '내부 처리'
  });
  const NEXT_ACTIONS = Object.freeze({
    approval_required: '필요한 승인을 확인한 뒤 작업을 다시 이어가세요.',
    approval_denied: '승인 결과와 요청 범위를 확인한 뒤 다시 시도하세요.',
    authentication: '연결 계정의 인증 상태를 확인한 뒤 다시 시도하세요.',
    model_unavailable: '사용 가능한 모델 상태를 확인하고 다시 실행하세요.',
    network_unavailable: '연결을 복구한 뒤 상태를 확인하고 수동으로 재시도하세요.',
    provider_failure: '제공자 상태를 확인하고 같은 오류가 계속되면 작업을 검토하세요.',
    quota_rate_limit: '사용량 제한이 해제된 뒤 수동으로 재시도하세요.',
    sandbox_permission_blocked: '대상 경로 권한을 확인한 뒤 다시 실행하세요.'
  });

  function safeDate(value) {
    const time = Date.parse(typeof value === 'string' ? value : '');
    return Number.isFinite(time) ? new Date(time).toLocaleString() : '시간 정보 없음';
  }
  function text(document, parent, tag, className, value) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.textContent = value;
    parent.appendChild(node);
    return node;
  }
  function render(document, list, status, entries) {
    if (!list || !status) return;
    list.replaceChildren();
    if (!Array.isArray(entries) || entries.length === 0) {
      status.textContent = '최근 수신한 For AI 피드백이 없습니다.';
      return;
    }
    const cards = entries.slice(0, 10);
    status.textContent = `최근 피드백 ${cards.length}건의 QA 상태`;
    for (const entry of cards) {
      const [label, guidance] = STATUS[entry?.status] || STATUS.unavailable;
      const item = document.createElement('li');
      item.className = 'for-ai-qa-card-item';
      const card = document.createElement('article');
      card.className = `for-ai-qa-card status-${STATUS[entry?.status] ? entry.status : 'unavailable'}`;
      item.appendChild(card);
      if (typeof entry?.reference === 'string' && /^[0-9a-f]{6}$/i.test(entry.reference)) {
        text(document, card, 'p', 'for-ai-qa-card-reference', `참조 · …${entry.reference}`);
      }
      if (typeof entry?.taskReference === 'string' && /^[0-9a-f]{6}$/i.test(entry.taskReference)) {
        text(document, card, 'p', 'for-ai-qa-card-task-reference', `연결 작업 · …${entry.taskReference}`);
      }
      text(document, card, 'h5', 'for-ai-qa-card-title', label);
      text(document, card, 'p', 'for-ai-qa-card-guidance', guidance);
      text(document, card, 'p', 'for-ai-qa-card-time', `최근 변경: ${safeDate(entry?.updatedAt || entry?.createdAt)}`);
      if (entry?.implementationCompleted === true) {
        text(document, card, 'p', 'for-ai-qa-card-implementation', 'Only Chat에서 구현 완료로 기록됨 · 실제 변경 파일과 검증은 별도 확인해야 합니다.');
      } else if (entry?.analysisOnly === true) {
        text(document, card, 'p', 'for-ai-qa-card-implementation', '분석만 완료 · 코드 변경은 확인되지 않았습니다.');
      } else if (entry?.analysisOnly === false || entry?.implementationCompleted === false) {
        text(document, card, 'p', 'for-ai-qa-card-implementation', '구현 완료로 기록되지 않았습니다.');
      }
      const diagnostic = entry?.failureDiagnostic;
      if (diagnostic?.manualReviewRequired === true || diagnostic?.automaticRetry === false) {
        const actions = [];
        if (diagnostic.automaticRetry === false) actions.push('자동 재시도 안 함');
        if (diagnostic.manualReviewRequired === true) actions.push('수동 확인 필요');
        text(document, card, 'p', 'for-ai-qa-card-action', actions.join(' · '));
      }
      const attempts = Array.isArray(diagnostic?.attempts) ? diagnostic.attempts.slice(-4) : [];
      if (entry?.status === 'failed') {
        text(document, card, 'p', 'for-ai-qa-card-impact', '영향 범위 · 이 For AI 피드백 1건');
        const nextAction = NEXT_ACTIONS[attempts.at(-1)?.category];
        if (nextAction) text(document, card, 'p', 'for-ai-qa-card-next-action', `다음 조치 · ${nextAction}`);
      }
      for (const attempt of attempts) {
        const pieces = [];
        if (CATEGORIES[attempt?.category]) pieces.push(CATEGORIES[attempt.category]);
        if (PROVIDERS[attempt?.provider]) pieces.push(PROVIDERS[attempt.provider]);
        if (Number.isInteger(attempt?.rank) && attempt.rank >= 1 && attempt.rank <= 100) pieces.push(`우선순위 ${attempt.rank}`);
        if (pieces.length) text(document, card, 'p', 'for-ai-qa-card-diagnostic', pieces.join(' · '));
      }
      list.appendChild(item);
    }
  }

  const api = Object.freeze({ render });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ForAiQaCards = api;
})(typeof window !== 'undefined' ? window : globalThis);
