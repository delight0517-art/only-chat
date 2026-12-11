'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ToolRegistry } = require('../src/tools/ToolRegistry.js');

test('an explicitly selected workspace root confines file reads and search', async () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-workspace-root-'));
  try {
    const workspace = path.join(temporary, '3f-browser');
    const outside = path.join(temporary, 'outside');
    fs.mkdirSync(workspace);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(workspace, 'TODO.md'), '- [ ] exact 3F item\n', 'utf8');
    fs.writeFileSync(path.join(workspace, 'literal-query.txt'), 'A literal [ query survives regex parsing.\n', 'utf8');
    const literalFallbackPath = path.join(workspace, 'literal-fallback-fixture.txt');
    const exactLiteralQuery = 'assert.match(duplicateEdit.result.structuredContent.error, /Target string must occur exactly once/);';
    fs.writeFileSync(literalFallbackPath, exactLiteralQuery, 'utf8');
    fs.mkdirSync(path.join(workspace, 'work', 'profile', 'home', 'Library', 'Caches'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'work', 'evidence.md'), 'needle in task evidence\n', 'utf8');
    fs.writeFileSync(path.join(workspace, 'work', 'profile', 'home', 'Library', 'Caches', 'bundle.js'), 'needle in generated cache\n', 'utf8');
    fs.writeFileSync(path.join(workspace, 'work', 'minified.js'), `const needle = true;${'x'.repeat(2000)}\n`, 'utf8');
    fs.writeFileSync(path.join(outside, 'private.txt'), 'outside the selected root', 'utf8');
    fs.symlinkSync(outside, path.join(workspace, 'escape'), 'dir');

    const registry = new ToolRegistry({ workspaceDir: process.cwd(), browserEnabled: false, providerConnectionsEnabled: false });
    registry.setWorkspace(workspace, { sandboxRoot: workspace });

    assert.equal(await registry.readFile('TODO.md'), '- [ ] exact 3F item\n');
    const results = await registry.searchFiles('exact 3F item');
    assert.equal(results.path, '.');
    assert.match(results.matches[0], /TODO\.md:1:- \[ \] exact 3F item/);
    const targetedSearch = await registry.searchFiles('needle');
    assert.ok(targetedSearch.matches.some(match => match.includes('work/evidence.md')));
    assert.ok(targetedSearch.matches.some(match => match.includes('work/minified.js')));
    assert.ok(targetedSearch.matches.every(match => !match.includes('Library/Caches')));
    assert.ok(targetedSearch.matches.every(match => match.length < 1000), 'minified cache-like lines must be bounded');
    const literalFallback = await registry.searchFiles(exactLiteralQuery, literalFallbackPath);
    assert.equal(literalFallback.searchMode, 'literal-fallback');
    assert.ok(literalFallback.path.endsWith('literal-fallback-fixture.txt'));
    assert.ok(literalFallback.matches.some(match => match.includes(exactLiteralQuery)));
    const malformedPatternRecovery = await registry.searchFiles('[');
    assert.equal(malformedPatternRecovery.searchMode, 'literal-fallback');
    assert.ok(malformedPatternRecovery.matches.some(match => match.includes('literal-query.txt')));
    await assert.rejects(registry.readFile('../outside/private.txt'), /outside the isolated profile/);
    await assert.rejects(registry.readFile('escape/private.txt'), /resolves outside the isolated profile/);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});
