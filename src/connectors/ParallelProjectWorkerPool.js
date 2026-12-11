'use strict';

const { EventEmitter } = require('node:events');
const { CompletedWorkJournal } = require('./CompletedWorkJournal');

/**
 * ⚡ ProjectWorkerLane
 * 
 * 단일 프로젝트를 전담하는 독립 신체 개조 작업 레인.
 * 다른 프로젝트와 완전히 격리되어 독립적으로 실행 큐를 처리합니다.
 */
class ProjectWorkerLane extends EventEmitter {
  constructor({ project, projectPath, maxConcurrency = 2, journal } = {}) {
    super();
    this.project = project;
    this.projectPath = projectPath;
    this.maxConcurrency = maxConcurrency;
    this.journal = journal;
    this.queue = [];
    this.runningTasks = new Map();
  }

  enqueue(task) {
    this.queue.push(task);
    this.emit('task_enqueued', { project: this.project, taskId: task.id, queueLength: this.queue.length });
    this._processNext();
  }

  _processNext() {
    if (this.runningTasks.size >= this.maxConcurrency || this.queue.length === 0) {
      return;
    }

    const task = this.queue.shift();
    this.runningTasks.set(task.id, task);

    this.emit('task_started', {
      project: this.project,
      taskId: task.id,
      activeCount: this.runningTasks.size
    });

    // 비동기 작업 실행 시뮬레이션 및 완료 핸들링
    const execute = task.executor || (() => Promise.resolve({ success: true }));
    Promise.resolve()
      .then(() => execute(task))
      .then(result => {
        this.runningTasks.delete(task.id);
        if (this.journal && task.title) {
          this.journal.recordCompletion(this.project, task.title, {
            taskId: task.id,
            result: 'success'
          });
        }
        this.emit('task_completed', { project: this.project, taskId: task.id, result });
        this._processNext();
      })
      .catch(error => {
        this.runningTasks.delete(task.id);
        this.emit('task_failed', { project: this.project, taskId: task.id, error });
        this._processNext();
      });
  }

  get activeCount() {
    return this.runningTasks.size;
  }

  get queueLength() {
    return this.queue.length;
  }
}

/**
 * 🚀 ParallelProjectWorkerPool (병렬 신체 개조 시스템)
 * 
 * OnlyChat의 프로젝트별 독립 에이전트 인스턴스 풀:
 * 1. For AI, Detox, Errand Radar, Auto Pomodoro 등 프로젝트별 전용 워커 레인을 가동합니다.
 * 2. 특정 프로젝트의 작업이 진행되는 동안 다른 프로젝트는 전혀 블로킹되지 않고 완전 병렬 실행됩니다.
 * 3. 완료 저널(CompletedWorkJournal)과 긴밀히 연동되어 중복 작업을 자동 스킵합니다.
 */
class ParallelProjectWorkerPool extends EventEmitter {
  constructor({ projects = {}, dataDir = null, journal = null } = {}) {
    super();
    this.projects = projects;
    this.journal = journal || (dataDir ? new CompletedWorkJournal({ dataDir }) : null);
    this.lanes = new Map();

    for (const [name, pPath] of Object.entries(projects)) {
      this._registerLane(name, pPath);
    }
  }

  _registerLane(project, projectPath) {
    const lane = new ProjectWorkerLane({
      project,
      projectPath,
      journal: this.journal
    });

    lane.on('task_started', e => this.emit('lane_task_started', e));
    lane.on('task_completed', e => this.emit('lane_task_completed', e));
    lane.on('task_failed', e => this.emit('lane_task_failed', e));

    this.lanes.set(project, lane);
    return lane;
  }

  /**
   * 프로젝트 레인으로 작업 디스패치 (병렬 분배)
   */
  dispatchTask(task) {
    const project = task.forAiProject || task.project || 'for_ai';
    let lane = this.lanes.get(project);

    if (!lane) {
      const pPath = this.projects[project] || process.cwd();
      lane = this._registerLane(project, pPath);
    }

    // 중복 체크: 이미 완료된 작업이면 스킵
    if (this.journal && task.title && this.journal.isCompleted(project, task.title)) {
      this.emit('task_skipped_duplicate', { project, taskId: task.id, title: task.title });
      return { status: 'skipped_duplicate', taskId: task.id };
    }

    lane.enqueue(task);
    return { status: 'enqueued_in_lane', project, taskId: task.id };
  }

  /**
   * 풀 전체의 실시간 병렬 상태 보고
   */
  getPoolStatus() {
    const status = {};
    for (const [name, lane] of this.lanes.entries()) {
      status[name] = {
        activeCount: lane.activeCount,
        queueLength: lane.queueLength,
        isIdle: lane.activeCount === 0 && lane.queueLength === 0
      };
    }
    return status;
  }
}

module.exports = { ParallelProjectWorkerPool, ProjectWorkerLane };
