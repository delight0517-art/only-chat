'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const appSource = fs.readFileSync(path.join(__dirname, '../src/ui/desktop/app.js'), 'utf8');
const serverSource = fs.readFileSync(path.join(__dirname, '../src/ui/desktop/server.js'), 'utf8');
const codexSource = fs.readFileSync(path.join(__dirname, '../src/providers/CodexCliAdapter.js'), 'utf8');
const { createTurnDiagnostics } = require('../src/ui/desktop/server.js');

test('API turn diagnostics retain actionable errors while redacting credentials', () => {
  const diagnostics = createTurnDiagnostics({
    prompt: 'Fix the API tool list', modelSelection: 'auto', reasoningEffort: 'low',
    managerMode: true, managerExecutionAllowed: true, managerCapabilityCount: 3,
    approvalPolicy: 'on-request', requestedFullAccess: false, effectiveFullAccess: false,
    toolProfile: 'file-edit', sandboxPolicy: 'workspace-write', isolated: true,
    stage: 'provider_routing', stopReason: 'tool call rejected',
    error: { category: 'provider_failure', message: 'HTTP 403: missing approval; bearer abc.def; api_key=sk-abcdefghijklmnop' }
  });
  const sections = Object.fromEntries(diagnostics.ordered.map(item => [item.key, item]));
  assert.equal(sections.model_routing.modelType, 'admin-manager');
  assert.equal(sections.admin_mode.executionAllowed, true);
  assert.equal(sections.permissions.toolProfile, 'file-edit');
  assert.equal(sections.blocked.stopReason, 'tool call rejected');
  assert.match(sections.error.message, /HTTP 403: missing approval/);
  assert.doesNotMatch(sections.error.message, /abc\.def|sk-abcdefghijklmnop/);
  assert.match(sections.error.message, /Bearer \[redacted\]/);
  assert.match(sections.error.message, /\[redacted-credential\]/);
});

test('Turbo mode enables whole drive access read and write by default', () => {
  assert.match(serverSource, /const isTurbo = this\.approvalPolicy === 'never';/, 'server identifies Turbo mode by never policy');
  assert.match(serverSource, /effectiveFullAccess = body\.fullAccess === true \|\| \(isTurbo && body\.fullAccess !== false\);/, 'server defaults fullAccess to true in Turbo mode');
  assert.match(codexSource, /\[Full Access \/ Whole Drive Access\]/, 'Codex CLI adapter receives whole drive access instructions');
  assert.match(codexSource, /'--sandbox', !allowWorkspaceWrite \? 'read-only' : fullAccess \? 'danger-full-access'/, 'Codex CLI grants whole-drive access only after the workspace-write gate is satisfied');
});

test('Desktop UI app.js keeps Full Access active in Turbo mode', () => {
  assert.match(appSource, /const isTurbo = activeApprovalPolicy === 'never';/, 'UI identifies Turbo mode');
  assert.match(appSource, /effectiveFullAccess = isTurbo \|\| fullAccessForTurn === true;/, 'UI promotes turn fullAccess in Turbo mode');
  assert.match(appSource, /Turbo Full access · 전체 디스크/, 'UI displays Turbo full drive label');
});
