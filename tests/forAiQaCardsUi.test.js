const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { render } = require('../src/ui/desktop/forAiQaCards.js');

class Element {
  constructor(tag) { this.tagName = tag; this.children = []; this.textContent = ''; this.className = ''; }
  appendChild(node) { this.children.push(node); return node; }
  replaceChildren(...nodes) { this.children = nodes; }
  get innerText() { return [this.textContent, ...this.children.map(child => child.innerText)].filter(Boolean).join(' '); }
}
const doc = { createElement: tag => new Element(tag) };

test('renders safe per-feedback QA cards and never exposes private payload fields', () => {
  const list = new Element('ul'); const status = new Element('p');
  render(doc, list, status, [{
    reference: 'dbf8a1', taskReference: 'abc123', receiptId: 'secret-receipt', status: 'failed', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z',
    body: 'private feedback body', sessionId: 'private-session', failureReason: 'raw diagnostic secret',
    failureDiagnostic: { automaticRetry: false, manualReviewRequired: true, attempts: [{ category: 'network_unavailable', provider: 'codex', rank: 2, detail: 'private detail' }] }
  }]);
  const output = list.innerText;
  assert.match(output, /연결 작업 · …[0-9a-f]{6}/i);
  assert.match(output, /실패/);
  assert.match(output, /참조 · …dbf8a1/);
  assert.match(output, /네트워크 문제 · Codex · 우선순위 2/);
  assert.match(output, /자동 재시도 안 함 · 수동 확인 필요/);
  assert.match(output, /영향 범위 · 이 For AI 피드백 1건/);
  assert.match(output, /다음 조치 · 연결을 복구한 뒤 상태를 확인하고 수동으로 재시도하세요/);
  assert.doesNotMatch(output, /secret-receipt|private feedback body|private-session|raw diagnostic secret|private detail/);
  const completedList = new Element('ul'); const completedStatus = new Element('p');
  render(doc, completedList, completedStatus, [{ status: 'completed' }]);
  assert.match(completedList.innerText, /완료 상태만으로 코드 변경이나 검증 성공이 증명되지는 않습니다/);
});

test('bounds cards, handles unknown states and announces empty state', () => {
  const list = new Element('ul'); const status = new Element('p');
  render(doc, list, status, Array.from({ length: 12 }, () => ({ status: 'untrusted', receiptId: 'hidden' })));
  assert.equal(list.children.length, 10);
  assert.match(list.innerText, /상태 미확인/);
  assert.doesNotMatch(list.innerText, /hidden|untrusted/);
  render(doc, list, status, []);
  assert.equal(list.children.length, 0);
  assert.match(status.textContent, /없습니다/);
});

test('distinguishes analysis-only receipts from reported implementation', () => {
  const list = new Element('ul'); const status = new Element('p');
  render(doc, list, status, [
    { status: 'completed', analysisOnly: true, implementationCompleted: false },
    { status: 'completed', analysisOnly: false, implementationCompleted: true },
    { status: 'completed', analysisOnly: false, implementationCompleted: false }
  ]);
  const output = list.innerText;
  assert.match(output, /분석만 완료 · 코드 변경은 확인되지 않았습니다/);
  assert.match(output, /구현 완료로 기록됨 · 실제 변경 파일과 검증은 별도 확인해야 합니다/);
  assert.match(output, /구현 완료로 기록되지 않았습니다/);
});

test('unknown failure categories do not invent a next action or expose raw diagnostics', () => {
  const list = new Element('ul'); const status = new Element('p');
  render(doc, list, status, [{
    status: 'failed',
    failureDiagnostic: { attempts: [{ category: 'unknown_private', detail: 'private diagnostic text' }] }
  }]);
  assert.match(list.innerText, /영향 범위 · 이 For AI 피드백 1건/);
  assert.doesNotMatch(list.innerText, /다음 조치|unknown_private|private diagnostic text/);
});

test('For AI settings loads the card module before the renderer', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/ui/desktop/index.html'), 'utf8');
  assert.match(html, /forAiQaCards\.css/);
  assert.match(html, /id="forAiQaCardList"/);
  assert.ok(html.indexOf('forAiQaCards.js') < html.indexOf('app.js'));
});

test('renders manualReviewRequired without automaticRetry flag cleanly', () => {
  const list = new Element('ul'); const status = new Element('p');
  render(doc, list, status, [{
    status: 'failed',
    failureDiagnostic: { manualReviewRequired: true, attempts: [{ category: 'provider_failure', provider: 'codex', rank: 1 }] }
  }]);
  const output = list.innerText;
  assert.match(output, /수동 확인 필요/);
  assert.doesNotMatch(output, /자동 재시도 안 함/);
});
