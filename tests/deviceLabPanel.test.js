const test = require('node:test');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');

test('device lab preview action contract tolerates no target', async () => {
  const swift = await readFile('macOS/OnlyChatApp.swift', 'utf8');
  const script = await readFile('src/ui/desktop/app.js', 'utf8');
  assert.match(swift, /case "preview", "listTargets":/);
  assert.match(swift, /미리보기할 다른 앱 창이 현재 화면에 없습니다/);
  assert.match(swift, /SCShareableContent\.excludingDesktopWindows/);
  assert.match(script, /windowPreview/);
});
