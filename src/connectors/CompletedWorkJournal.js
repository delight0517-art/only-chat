'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/**
 * 🛡️ CompletedWorkJournal
 * 
 * 중복 작업 원천 차단(Anti-Duplication) 불변식 저널:
 * 이미 완료되거나 수정된 작업을 서명(Signature)과 해시로 영구 기록하여,
 * 동일한 작업이 다시 큐에 들어오거나 재수정되는 것을 원천 방지합니다.
 */
class CompletedWorkJournal {
  constructor({ dataDir } = {}) {
    if (!dataDir) throw new TypeError('dataDir is required for CompletedWorkJournal');
    this.dataDir = dataDir;
    this.journalFile = path.join(dataDir, 'completed-work-journal.json');
    this.records = this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(this.journalFile)) return {};
      const raw = fs.readFileSync(this.journalFile, 'utf8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  _save() {
    fs.mkdirSync(path.dirname(this.journalFile), { recursive: true, mode: 0o700 });
    const tmp = `${this.journalFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.records, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.journalFile);
  }

  /**
   * 작업 고유 서명 생성 (프로젝트 + 작업 내용 정규화 해시)
   */
  static generateSignature(project, taskText) {
    if (!project || !taskText) return '';
    const clean = String(taskText)
      .trim()
      .replace(/^-\s*\[[ xX]\]\s*/, '') // 체크박스 제거
      .replace(/\s+/g, ' ')
      .toLowerCase();
    return crypto.createHash('sha256').update(`${project}\0${clean}`).digest('hex').slice(0, 32);
  }

  /**
   * 이미 완료된 작업인지 조회
   */
  isCompleted(project, taskText) {
    const signature = CompletedWorkJournal.generateSignature(project, taskText);
    const projRecords = this.records[project] || {};
    return Boolean(projRecords[signature]);
  }

  /**
   * 완료 기록 저장
   */
  recordCompletion(project, taskText, { taskId = null, result = 'success', changedFiles = [] } = {}) {
    const signature = CompletedWorkJournal.generateSignature(project, taskText);
    if (!signature) return;

    if (!this.records[project]) {
      this.records[project] = {};
    }

    const clean = String(taskText).trim().replace(/^-\s*\[[ xX]\]\s*/, '');
    this.records[project][signature] = {
      signature,
      taskSummary: clean.length > 80 ? `${clean.slice(0, 80)}…` : clean,
      taskId,
      result,
      changedFiles: Array.isArray(changedFiles) ? changedFiles : [],
      completedAt: new Date().toISOString()
    };

    this._save();
    return this.records[project][signature];
  }

  /**
   * 목록 중 이미 완료된 작업을 제외하고 신규 작업만 필터링
   */
  filterPendingTasks(project, taskList) {
    if (!Array.isArray(taskList)) return [];
    const pending = [];
    const skipped = [];

    for (const item of taskList) {
      const rawText = typeof item === 'string' ? item : item.text || item.title || '';
      // 이미 '- [x]'로 표시되어 있거나 저널에 완료 기록이 있는 경우 스킵
      const isMarkedDone = /^\s*-\s*\[[xX]\]/.test(rawText);
      const isRecorded = this.isCompleted(project, rawText);

      if (isMarkedDone || isRecorded) {
        skipped.push({ text: rawText, reason: isRecorded ? 'already_in_journal' : 'checkbox_checked' });
      } else {
        pending.push(item);
      }
    }

    return { pending, skipped };
  }

  /**
   * 특정 프로젝트의 완료 이력 조회
   */
  getProjectHistory(project) {
    return Object.values(this.records[project] || {});
  }
}

module.exports = { CompletedWorkJournal };
