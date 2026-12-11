'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const css = fs.readFileSync(path.join(__dirname, '../src/ui/desktop/app.css'), 'utf8');

test('desktop chat layout lets the conversation shrink and keeps the composer anchored across zoom scales', () => {
  const htmlRule = css.match(/(?:^|\n)html\s*\{([^}]+)\}/)?.[1] || '';
  const bodyRule = css.match(/(?:^|\n)body\s*\{([^}]+)\}/)?.[1] || '';
  const titlebar = css.match(/\.mac-titlebar\s*\{([^}]+)\}/)?.[1] || '';
  const appLayout = css.match(/\.app-layout\s*\{([^}]+)\}/)?.[1] || '';
  const timeline = css.match(/\.timeline\s*\{([^}]+)\}/)?.[1] || '';
  const settingsStage = [...css.matchAll(/\.settings-stage\s*\{([^}]+)\}/g)].map(m => m[1]).join('\n');
  const modalBackdrop = css.match(/\.modal-backdrop\s*\{([^}]+)\}/)?.[1] || '';
  const composer = css.match(/\.composer-floating-wrapper\s*\{([^}]+)\}/)?.[1] || '';
  const composerInput = css.match(/\.composer-input\s*\{([^}]+)\}/)?.[1] || '';
  const modelPillAccount = css.match(/\.model-pill-account\s*\{([^}]+)\}/)?.[1] || '';
  assert.match(htmlRule, /height:\s*100%/);
  assert.match(htmlRule, /overflow:\s*hidden/);
  assert.match(bodyRule, /height:\s*100%/);
  assert.doesNotMatch(bodyRule, /height:\s*100vh/);
  assert.match(titlebar, /flex-shrink:\s*0/);
  assert.match(appLayout, /min-height:\s*0/);
  assert.doesNotMatch(appLayout, /height:\s*calc\(100vh/);
  assert.match(timeline, /min-height:\s*0/);
  assert.match(timeline, /overflow-y:\s*auto/);
  assert.match(settingsStage, /min-height:\s*0/);
  assert.doesNotMatch(settingsStage, /100vh/);
  assert.match(modalBackdrop, /inset:\s*0/);
  assert.doesNotMatch(modalBackdrop, /100v[hw]/);
  assert.match(composer, /flex:\s*0\s+0\s+auto/);
  assert.match(composerInput, /min-height:\s*44px/);
  assert.match(modelPillAccount, /white-space:\s*nowrap/);
  assert.match(modelPillAccount, /text-overflow:\s*ellipsis/);

  const messageRow = css.match(/(?:^|\n)\.message-row\s*\{([^}]+)\}/)?.[1] || '';
  const userBubble = css.match(/(?:^|\n)\.message-row\.user \.bubble\s*\{([^}]+)\}/)?.[1] || '';
  const assistantBubble = css.match(/(?:^|\n)\.message-row\.assistant \.bubble\s*\{([^}]+)\}/)?.[1] || '';
  const composerCard = css.match(/(?:^|\n)\.composer-card\s*\{([^}]+)\}/)?.[1] || '';

  assert.match(messageRow, /max-width:\s*960px/);
  assert.match(messageRow, /min-width:\s*0/);
  assert.match(userBubble, /max-width:\s*85%/);
  assert.match(userBubble, /overflow-wrap:\s*anywhere/);
  assert.match(userBubble, /word-break:\s*keep-all/);
  assert.match(assistantBubble, /width:\s*100%/);
  assert.match(assistantBubble, /overflow-wrap:\s*anywhere/);
  assert.match(assistantBubble, /word-break:\s*keep-all/);
  assert.match(composerCard, /max-width:\s*960px/);
  assert.match(composerCard, /min-width:\s*0/);
  assert.match(composerCard, /box-sizing:\s*border-box/);
  assert.match(composerInput, /width:\s*100%/);
});
