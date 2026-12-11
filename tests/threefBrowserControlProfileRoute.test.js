'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DesktopServer } = require('../src/ui/desktop/server.js');

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-3f-profile-'));
  fs.mkdirSync(path.join(dataDir, 'workspace'));
  const app = new DesktopServer({
    port: 0,
    isolated: true,
    dataDir,
    workspaceDir: path.join(dataDir, 'workspace'),
    enableQuotaRefresh: false,
    isTierReady: () => true
  });
  let receivedProfile = null;
  app.engine.executeTurn = async (_prompt, options) => { receivedProfile = options.toolProfile; };
  try {
    app.engine.priorityChain.setTiers([{ tier: 1, id: 'synthetic', name: 'Synthetic', provider: 'synthetic',
      model: 'test-model', account: 'synthetic', enabled: true }]);
    const session = app.engine.initSession({ title: '3F profile HTTP test', workspaceDir: path.join(dataDir, 'workspace') });
    const { url } = await app.start();
    const response = await fetch(`${url}/api/turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.sessionId,
        prompt: 'Verify the safe 3F browser control profile.',
        reasoningEffort: 'low',
        fullAccess: false,
        toolProfile: 'threef-browser-control'
      })
    });
    const raw = await response.text();
    const events = raw.split(/\n\n/).flatMap(frame => frame.split('\n')
      .filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6))));
    assert.equal(response.status, 200, raw.slice(0, 500));
    assert.ok(receivedProfile === 'threef-browser-control', raw.slice(0, 500));
    assert.equal(receivedProfile, 'threef-browser-control');
    console.log('3F Browser control profile HTTP route passed.');
  } finally {
    app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(dataDir), false, 'temporary isolated profile must be removed');
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
