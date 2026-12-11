'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { DesktopServer } = require('../src/ui/desktop/server.js');
const { MacWindowsDevelopment } = require('../src/core/MacWindowsDevelopment.js');
const { TaskRegistryStore } = require('../src/core/TaskRegistryStore.js');

function request(port, pathname, method = 'GET', data = undefined) {
  const body = data === undefined ? '' : JSON.stringify(data);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method,
      headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, 'Sec-Fetch-Site': 'same-origin', ...(body ? { 'Content-Type': 'application/json' } : {}) } }, res => {
      let content = ''; res.setEncoding('utf8'); res.on('data', part => content += part);
      res.on('end', () => resolve({ status: res.statusCode, body: content ? JSON.parse(content) : null }));
    });
    req.on('error', reject); req.end(body);
  });
}
function git(cwd, ...args) { return execFileSync('git', args, { cwd, encoding: 'utf8' }); }

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-joint-dev-api-'));
  let server;
  try {
    const repo = path.join(root, 'repo'); fs.mkdirSync(repo);
    git(repo, 'init', '--quiet', '--initial-branch=main'); git(repo, 'config', 'user.email', 'joint-server@example.invalid'); git(repo, 'config', 'user.name', 'Joint Server');
    fs.writeFileSync(path.join(repo, 'README.md'), 'base\n'); git(repo, 'add', 'README.md'); git(repo, 'commit', '--quiet', '-m', 'base');
    const base = git(repo, 'rev-parse', 'HEAD').trim();
    const app = Object.create(DesktopServer.prototype);
    app.port = 0; app.isolated = false; app.macWindowsDevelopment = new MacWindowsDevelopment({ dataDir: path.join(root, 'data'), platform: 'darwin' });
    const driveFiles = new Map();
    let readbackUnavailable = false;
    app.engine = { tools: { google: {
      async driveCreateFile(name, mimeType, content) { const id = `file-${driveFiles.size + 1}`; driveFiles.set(id, { name, mimeType, content }); return { id }; },
      async driveReadFile(id) { const item = driveFiles.get(id); return !readbackUnavailable && item ? { content: item.content } : null; },
      async driveListFiles() { return { files: [...driveFiles].map(([id, item]) => ({ id, name: item.name, mimeType: item.mimeType })) }; }
    } } };
    server = http.createServer((req, res) => app._handleRequest(req, res));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); app.port = server.address().port;
    const contract = { taskKey: 'sample-app-task', contractVersion: 2, title: 'sample', app: 'Sample', goal: 'coordinate',
      sharedContract: 'Both platforms follow one API and persistence contract.', acceptanceCriteria: ['Shared behavior matches on both platforms.'], integrationBase: base,
      mac: { owner: 'mac', source: repo, baseCommit: base, paths: ['src/mac.swift'] },
      windows: { owner: 'windows', source: 'C:/repo', baseCommit: base, paths: ['windows/file.cs'] } };
    const created = await request(app.port, '/api/joint-development/tasks', 'POST', contract);
    assert.equal(created.status, 201);
    assert.equal(created.body.task.contractVersion, 2);
    assert.equal(created.body.task.sharedContract, contract.sharedContract);
    assert.deepEqual(created.body.task.acceptanceCriteria, contract.acceptanceCriteria);
    assert.equal((await request(app.port, '/api/joint-development/tasks')).body.tasks.length, 1);
    const publishRoute = '/api/joint-development/tasks/sample-app-task/publish';
    readbackUnavailable = true;
    const pendingContract = await request(app.port, publishRoute, 'POST', {});
    assert.equal(pendingContract.status, 502);
    assert.equal(pendingContract.body.drive.readback, 'mismatch');
    app.macWindowsDevelopment = new MacWindowsDevelopment({ dataDir: path.join(root, 'data'), platform: 'darwin' });
    readbackUnavailable = false;
    const published = await request(app.port, publishRoute, 'POST', {});
    assert.equal(published.status, 200); assert.equal(published.body.drive.readback, 'verified');
    assert.equal(published.body.drive.fileId, pendingContract.body.drive.fileId);
    assert.equal((await request(app.port, publishRoute, 'POST', {})).status, 409);
    const inbox = await request(app.port, '/api/joint-development/drive-inbox');
    assert.equal(inbox.body.files.length, 1);
    app.macWindowsDevelopment = new MacWindowsDevelopment({ dataDir: path.join(root, 'receiver') });
    const received = await request(app.port, '/api/joint-development/receive', 'POST', { fileId: inbox.body.files[0].id });
    assert.equal(received.status, 200); assert.equal(received.body.drive.receiverRead, 'verified');
    assert.equal(received.body.task.contractVersion, 2);
    assert.equal(received.body.task.sharedContract, contract.sharedContract);
    assert.deepEqual(received.body.task.acceptanceCriteria, contract.acceptanceCriteria);
    assert.equal((await request(app.port, '/api/joint-development/receive', 'POST', { fileId: inbox.body.files[0].id })).body.task.revision,
      received.body.task.revision, 'the same contract readback leaves its task revision unchanged');
    const overlap = await request(app.port, '/api/joint-development/tasks', 'POST', { ...contract, taskKey: 'overlap', windows: { ...contract.windows, paths: ['SRC/MAC.SWIFT'] } });
    assert.equal(overlap.status, 400);
    const missingV2 = await request(app.port, '/api/joint-development/tasks', 'POST', { ...contract, taskKey: 'missing-v2-fields', sharedContract: '', acceptanceCriteria: [] });
    assert.equal(missingV2.status, 400);
    const badState = await request(app.port, '/api/joint-development/tasks/sample-app-task/windows', 'POST', { state: 'integrated' });
    assert.equal(badState.status, 400, 'stages cannot be skipped to falsely record integration');

    const exportStore = new MacWindowsDevelopment({ dataDir: path.join(root, 'export-sender'), platform: 'darwin' });
    const exportTask = { ...contract, taskKey: 'patch-readback', mac: { ...contract.mac, paths: ['README.md'] } };
    exportStore.create(exportTask);
    exportStore.updateSide(exportTask.taskKey, 'mac', { state: 'active' });
    app.macWindowsDevelopment = exportStore;
    app.taskRegistryStore = new TaskRegistryStore({ dataDir: path.join(root, 'export-registry') });
    fs.writeFileSync(path.join(repo, 'README.md'), 'Patch readback fixture\n');
    const exportRoute = '/api/joint-development/tasks/patch-readback/export';
    readbackUnavailable = true;
    const pendingPatch = await request(app.port, exportRoute, 'POST', {});
    assert.equal(pendingPatch.status, 502);
    assert.equal(pendingPatch.body.packet.readback, 'mismatch');
    const patchFileCount = driveFiles.size;
    fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
    app.activeTurns = 1;
    readbackUnavailable = false;
    const confirmedPatch = await request(app.port, exportRoute, 'POST', {});
    app.activeTurns = 0;
    assert.equal(confirmedPatch.status, 200);
    assert.equal(confirmedPatch.body.packet.fileId, pendingPatch.body.packet.fileId);
    assert.equal(confirmedPatch.body.packet.readback, 'verified');
    assert.equal(confirmedPatch.body.task.mac.state, 'ready-to-share');
    assert.equal(driveFiles.size, patchFileCount);

    const senderStore = new MacWindowsDevelopment({ dataDir: path.join(root, 'ack-sender'), platform: 'win32' });
    const patchContract = { ...contract, taskKey: 'ack-fixture', windows: { ...contract.windows, source: repo, paths: ['README.md'] } };
    senderStore.create(patchContract);
    senderStore.updateSide(patchContract.taskKey, 'windows', { state: 'active' });
    fs.writeFileSync(path.join(repo, 'README.md'), 'Windows patch\n');
    const patch = senderStore.createPatch(patchContract.taskKey);
    const digest = value => require('node:crypto').createHash('sha256').update(value).digest('hex');
    const payloadSha256 = digest(JSON.stringify(patch));
    senderStore.recordPatch(patchContract.taskKey, 'windows', { fileId: 'patch-ack-fixture', patchSha256: patch.patchSha256,
      payloadSha256, filePaths: patch.filePaths, readback: true });
    fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
    const receiverStore = new MacWindowsDevelopment({ dataDir: path.join(root, 'ack-receiver'), platform: 'darwin' });
    receiverStore.receivePatch(patch, 'patch-ack-fixture', payloadSha256);
    receiverStore.applyPatch(patchContract.taskKey, 'patch-ack-fixture');
    app.macWindowsDevelopment = receiverStore;
    const google = app.engine.tools.google;
    const readDrive = google.driveReadFile;
    google.driveReadFile = async () => null;
    const ackRoute = '/api/joint-development/tasks/ack-fixture/ack';
    const ack = await request(app.port, ackRoute, 'POST', { fileId: 'patch-ack-fixture' });
    assert.equal(ack.status, 502);
    assert.equal(receiverStore.get('ack-fixture').publishedReceipts[0].readback, 'not-checked');
    const count = driveFiles.size;
    google.driveReadFile = readDrive;
    const retry = await request(app.port, ackRoute, 'POST', { fileId: 'patch-ack-fixture' });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.receipt.fileId, ack.body.receipt.fileId);
    assert.equal(retry.body.receipt.readback, 'verified');
    assert.equal(driveFiles.size, count);
    assert.equal((await request(app.port, ackRoute, 'POST', { fileId: 'patch-ack-fixture' })).body.task.revision, retry.body.task.revision);
    app.macWindowsDevelopment = senderStore;
    const ackReceived = await request(app.port, '/api/joint-development/receive', 'POST', { fileId: retry.body.receipt.fileId });
    assert.equal(ackReceived.status, 200);
    assert.equal(ackReceived.body.task.remoteReceipts[0].fromPlatform, 'mac');
    assert.equal(ackReceived.body.task.remoteReceipts[0].state, 'applied');

    app.taskRegistryStore = new TaskRegistryStore({ dataDir: path.join(root, 'registry') });
    app.activeTurns = 0;
    app.macWindowsDevelopment = {
      localPlatform: () => 'mac',
      withLock: (_owner, operation) => operation(),
      get: () => ({ taskKey: 'incoming-patch', title: 'Only Chat parity', mac: { source: repo }, incomingPatches: [
        { fileId: 'patch-1', filePaths: ['README.md'], state: 'receiver-read' }
      ] }),
      applyPatch: () => { fs.writeFileSync(path.join(repo, 'README.md'), 'patched\n'); return { applied: true }; }
    };
    const applied = await request(app.port, '/api/joint-development/tasks/incoming-patch/apply', 'POST', { fileId: 'patch-1' });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    const bigBrotherTask = app.taskRegistryStore.getTask(applied.body.bigBrotherTaskKey);
    assert.equal(bigBrotherTask.status, 'blocked', 'applied patch remains pending review in the BigBrother card');
    assert.equal(bigBrotherTask.ownership.events.at(-1).action, 'authorized_write');
    assert.deepEqual(bigBrotherTask.ownership.events.at(-1).paths, ['README.md']);
    assert.equal(bigBrotherTask.ownership.scopes[0].expected.exists, true);
    assert.equal(bigBrotherTask.ownership.scopes[0].expected.byteCount, Buffer.byteLength('patched\n'));
  } finally {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log('macWindowsDevelopmentServer.test.js: passed');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
