'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DesktopServer } = require('../src/ui/desktop/server.js');
const { FocusFenceYoutubeExemptionStore, normalizeInput } = require('../src/core/FocusFenceYoutubeExemptionStore.js');

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-focusfence-exemptions-'));
  const app = new DesktopServer({
    port: 0,
    isolated: true,
    dataDir: root,
    workspaceDir: path.join(root, 'workspace'),
    enableSchedules: false,
    enableQuotaRefresh: false
  });
  try {
    assert.deepEqual(normalizeInput({ kind: 'channel', value: 'https://www.youtube.com/@SomeChannel' }), {
      kind: 'channel', value: '@somechannel'
    });
    assert.deepEqual(normalizeInput({ kind: 'domain', value: 'https://Blog.Naver.com/post?id=1' }), {
      kind: 'domain', value: 'blog.naver.com'
    });
    assert.throws(() => normalizeInput({ kind: 'domain', value: 'youtube.com' }), /youtube_domain_not_allowed/);
    assert.throws(() => normalizeInput({ kind: 'domain', value: '127.0.0.1' }), /invalid_domain/);
    const corruptStore = path.join(root, 'corrupt.json');
    fs.writeFileSync(corruptStore, '{"version":2,"exemptions":[]}');
    assert.throws(() => new FocusFenceYoutubeExemptionStore(corruptStore).list(), /exemption_store_unavailable/,
      'an unknown on-disk schema is preserved and reported instead of appearing empty');

    const { url } = await app.start();
    const endpoint = `${url}/api/focusfence/youtube-exemptions`;
    const localHeaders = { Origin: url, 'Sec-Fetch-Site': 'same-origin' };
    const denied = await fetch(endpoint);
    assert.equal(denied.status, 403, 'untrusted loopback callers cannot read exemption settings');

    const empty = await fetch(endpoint, { headers: localHeaders });
    assert.equal(empty.status, 200);
    assert.deepEqual((await empty.json()).exemptions, []);

    const add = await fetch(endpoint, {
      method: 'POST', headers: { ...localHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'domain', value: 'https://Blog.Naver.com/article' })
    });
    assert.equal(add.status, 201);
    const created = await add.json();
    assert.equal(created.exemption.value, 'blog.naver.com');

    const duplicate = await fetch(endpoint, {
      method: 'POST', headers: { ...localHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'domain', value: 'blog.naver.com' })
    });
    assert.equal(duplicate.status, 200);
    assert.equal((await duplicate.json()).created, false);

    const addChannel = await fetch(endpoint, {
      method: 'POST', headers: { ...localHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'channel', value: 'https://youtube.com/@SomeChannel' })
    });
    assert.equal(addChannel.status, 201);
    const channel = await addChannel.json();

    const stored = path.join(root, 'focusfence', 'youtube-exemptions.json');
    assert.equal(fs.statSync(stored).mode & 0o777, 0o600);
    const reloaded = new FocusFenceYoutubeExemptionStore(stored);
    assert.equal(reloaded.list().length, 2, 'settings survive daemon/store recreation');

    const remove = await fetch(endpoint, {
      method: 'DELETE', headers: { ...localHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: channel.exemption.id })
    });
    assert.equal(remove.status, 200);
    assert.equal((await remove.json()).removed, true);
    assert.deepEqual(reloaded.list().map(item => item.value), ['blog.naver.com']);

    const invalid = await fetch(endpoint, {
      method: 'POST', headers: { ...localHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'domain', value: 'youtube.com' })
    });
    assert.equal(invalid.status, 400);
    console.log('Only Chat Focus Fence YouTube exemption API and persistence checks passed.');
  } finally {
    app.stop();
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false, 'temporary isolated profile is removed');
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
