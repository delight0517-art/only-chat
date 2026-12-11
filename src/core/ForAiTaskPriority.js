'use strict';

const taskPriorityFromMessage = (message, currentPriority = 0) => Math.max(
  Number.isInteger(currentPriority) ? Math.max(0, Math.min(100, currentPriority)) : 0,
  /\[(?:긴급|최우선|1순위|emergency|urgent|critical|p0)\]/iu.test(String(message || '')) ? 100 : 0
);

module.exports = { taskPriorityFromMessage };
