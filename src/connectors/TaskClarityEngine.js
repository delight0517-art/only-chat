'use strict';

function stripAutoForAiFooter(message) {
  const lines = String(message || '').replace(/\r\n/g, '\n').split('\n');
  const kept = [];
  let inFooter = false;
  for (const raw of lines) {
    const t = raw.trim();
    if (t.startsWith('─── 🤖 Auto FOR AI') || t.startsWith('--- 🤖 Auto FOR AI')) {
      inFooter = true;
      continue;
    }
    if (inFooter) {
      if (t.startsWith('───') || t === '---') inFooter = false;
      continue;
    }
    if (t.startsWith('[Auto FOR AI 상태]')) continue;
    kept.push(raw);
  }
  return kept.join('\n').trim();
}

const ACTIONABLE_PATTERN = /(-\s*\[\s*\]|수정|구현|고쳐|추가|만들어|차단|연동|자동|복구|개선|적용|삭제|정리|테스트|검증|반영|업데이트|체크|ㄱㄱ|fix\b|add\b|implement\b|update\b|check\b|remove\b|build\b)/i;

class TaskClarityEngine {
  /**
   * Evaluates if a request message is clear and actionable, or needs clarification/user reply.
   */
  static evaluate(message, project = 'for_ai') {
    const cleanedMessage = stripAutoForAiFooter(message);
    if (!cleanedMessage) {
      return {
        isClear: false,
        needsClarification: true,
        questions: ['어떤 작업을 수행할지 내용을 입력해 주세요.'],
        summary: ''
      };
    }

    const lines = cleanedMessage.split('\n').map(l => l.trim()).filter(Boolean);
    const summary = lines[0]?.slice(0, 80) || '';
    const text = cleanedMessage.toLowerCase();

    const explicitClarificationTag = /\[(질문|확인요청|confirm_needed)\]/i.test(cleanedMessage);
    const explicitRequestAsk = [
      '물어봐', '질문해',
      '먼저 물어봐', '작업 전 물어봐', '컨펌 필요', '확인받고 진행', '답장 필요',
      '의견 필요', 'a or b', 'a 또는 b'
    ].some(kw => text.includes(kw));

    const explicitQuestions = [];
    for (const line of lines) {
      if (/^(\?|Q:|질문:|확인:)/i.test(line)) {
        explicitQuestions.push(line.replace(/^[?Q:질문:확인:\s]+/i, '').trim());
      } else if (line.endsWith('?') && (line.includes('할까') || line.includes('어떤') || line.includes('어떻게')) && !ACTIONABLE_PATTERN.test(line)) {
        explicitQuestions.push(line);
      }
    }

    const hasConcreteAction = ACTIONABLE_PATTERN.test(cleanedMessage);

    if (explicitClarificationTag || explicitRequestAsk || (!hasConcreteAction && explicitQuestions.length > 0)) {
      const questions = explicitQuestions.length > 0
        ? explicitQuestions
        : [
            '구체적인 구현 방향이나 선호하는 디자인/방식이 있으신가요?',
            '기존 동작을 유지할까요, 아니면 새 방식으로 전면 개편할까요?'
          ];
      return {
        isClear: false,
        needsClarification: true,
        questions,
        summary
      };
    }

    return {
      isClear: true,
      needsClarification: false,
      questions: [],
      summary
    };
  }
}

module.exports = { TaskClarityEngine, stripAutoForAiFooter };
