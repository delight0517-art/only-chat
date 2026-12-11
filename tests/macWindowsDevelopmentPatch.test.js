'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { MacWindowsDevelopment } = require('../src/core/MacWindowsDevelopment.js');

function git(cwd, ...args) { return execFileSync('git', args, { cwd, encoding: 'utf8' }); }
function initRepo(repo, fileContent = 'base\n') {
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '--quiet', '--initial-branch=main');
  git(repo, 'config', 'user.email', 'joint-dev-test@example.invalid');
  git(repo, 'config', 'user.name', 'Joint Dev Test');
  fs.writeFileSync(path.join(repo, 'shared.txt'), fileContent);
  git(repo, 'add', 'shared.txt'); git(repo, 'commit', '--quiet', '-m', 'base');
  return git(repo, 'rev-parse', 'HEAD').trim();
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-joint-patch-'));
try {
  const macRepo = path.join(root, 'mac-repo');
  const windowsRepo = path.join(root, 'windows-repo');
  const conflictRepo = path.join(root, 'windows-conflict-repo');
  const sequentialWindowsRepo = path.join(root, 'sequential-windows-repo');
  const sequentialMacRepo = path.join(root, 'sequential-mac-repo');
  const base = initRepo(macRepo);
  git(root, 'clone', '--quiet', '--no-local', macRepo, windowsRepo);
  git(root, 'clone', '--quiet', '--no-local', macRepo, conflictRepo);
  git(root, 'clone', '--quiet', '--no-local', macRepo, sequentialWindowsRepo);
  git(root, 'clone', '--quiet', '--no-local', macRepo, sequentialMacRepo);
  for (const repo of [windowsRepo, conflictRepo, sequentialWindowsRepo, sequentialMacRepo]) { git(repo, 'config', 'user.email', 'joint-dev-test@example.invalid'); git(repo, 'config', 'user.name', 'Joint Dev Test'); }
  fs.writeFileSync(path.join(macRepo, 'shared.txt'), 'Mac change\n');
  const macStore = new MacWindowsDevelopment({ dataDir: path.join(root, 'mac-data'), platform: 'darwin' });
  const contract = { taskKey: 'shared-patch', contractVersion: 2, title: 'patch', app: 'Sample', goal: 'transfer scoped source change',
    sharedContract: 'Mac and Windows implement the same persisted behavior.', acceptanceCriteria: ['Both sides use the shared API contract.'], integrationBase: base,
    mac: { owner: 'Mac', source: macRepo, baseCommit: base, paths: ['shared.txt'] },
    windows: { owner: 'Windows', source: windowsRepo, baseCommit: base, paths: ['windows-only/'] } };
  macStore.create(contract);
  macStore.updateSide('shared-patch', 'mac', { state: 'active' });
  const packet = macStore.createPatch('shared-patch');
  assert.deepEqual(packet.filePaths, ['shared.txt']);
  assert.equal(packet.contract.contractVersion, 2);
  assert.equal(packet.contract.sharedContract, contract.sharedContract);
  assert.deepEqual(packet.contract.acceptanceCriteria, contract.acceptanceCriteria);
  macStore.recordPatch('shared-patch', 'mac', { fileId: 'drive-patch-1', patchSha256: packet.patchSha256,
    payloadSha256: crypto.createHash('sha256').update(JSON.stringify(packet)).digest('hex'), filePaths: packet.filePaths, readback: true });

  const receiver = new MacWindowsDevelopment({ dataDir: path.join(root, 'windows-data'), platform: 'win32' });
  const hashPacket = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
  for (const [invalid, error] of [
    [{ ...packet, baseCommit: 'f'.repeat(40) }, /outside the sender contract/],
    [{ ...packet, patch: packet.patch.replaceAll('shared.txt', 'unlisted.txt') }, /checksum/],
    [{ ...packet, patch: packet.patch.replaceAll('shared.txt', 'unlisted.txt'),
      patchSha256: crypto.createHash('sha256').update(packet.patch.replaceAll('shared.txt', 'unlisted.txt')).digest('hex') }, /patch content paths differ/]
  ]) {
    assert.throws(() => receiver.receivePatch(invalid, 'drive-patch-1', hashPacket(invalid)), error);
    assert.equal(receiver.get('shared-patch'), null, 'rejected input must not leave a task or receipt');
  }
  const payloadHash = hashPacket(packet);
  const received = receiver.receivePatch(packet, 'drive-patch-1', payloadHash);
  const reopenedReceiver = new MacWindowsDevelopment({ dataDir: path.join(root, 'windows-data'), platform: 'win32' });
  assert.equal(received.drive.receiverRead, 'verified');
  assert.deepEqual(reopenedReceiver.receivePatch(packet, 'drive-patch-1', payloadHash), received);
  const changed = { ...packet, exportedAt: '2026-11-14T00:00:00Z' };
  assert.throws(() => reopenedReceiver.receivePatch(changed, 'drive-patch-1', hashPacket(changed)), /Drive file content changed/);
  assert.deepEqual(reopenedReceiver.get('shared-patch'), received);
  assert.equal(receiver.list()[0].incomingPatches[0].patch, undefined, 'ordinary task list does not stream source diffs');
  assert.match(receiver.readIncomingPatch('shared-patch', 'drive-patch-1').patch, /Mac change/);
  const applied = receiver.applyPatch('shared-patch', 'drive-patch-1');
  assert.equal(applied.incomingPatches[0].state, 'applied');
  assert.equal(fs.readFileSync(path.join(windowsRepo, 'shared.txt'), 'utf8'), 'Mac change\n');

  fs.writeFileSync(path.join(sequentialWindowsRepo, 'windows-only.txt'), 'Windows baseline\n');
  git(sequentialWindowsRepo, 'add', 'windows-only.txt'); git(sequentialWindowsRepo, 'commit', '--quiet', '-m', 'Windows-only baseline');
  const windowsBase = git(sequentialWindowsRepo, 'rev-parse', 'HEAD').trim();
  assert.notEqual(windowsBase, base, 'the platform source repositories must have independent bases');
  fs.writeFileSync(path.join(sequentialWindowsRepo, 'shared.txt'), 'Windows sequential change\n');
  const sequentialContract = { ...contract, taskKey: 'sequential-patch', contractVersion: 3,
    mac: { ...contract.mac, source: sequentialMacRepo, paths: ['shared.txt'] },
    windows: { ...contract.windows, source: sequentialWindowsRepo, baseCommit: windowsBase, paths: ['shared.txt'] } };
  const windowsStore = new MacWindowsDevelopment({ dataDir: path.join(root, 'windows-sender-data'), platform: 'win32' });
  windowsStore.create(sequentialContract);
  windowsStore.updateSide('sequential-patch', 'windows', { state: 'active' });
  const sequentialPacket = windowsStore.createPatch('sequential-patch');
  assert.equal(sequentialPacket.contract.contractVersion, 3);
  assert.equal(sequentialPacket.baseCommit, windowsBase);
  const sequentialReceiver = new MacWindowsDevelopment({ dataDir: path.join(root, 'mac-sequential-data'), platform: 'darwin' });
  sequentialReceiver.create(sequentialContract);
  const sequentialHash = crypto.createHash('sha256').update(JSON.stringify(sequentialPacket)).digest('hex');
  sequentialReceiver.receivePatch(sequentialPacket, 'drive-sequential-1', sequentialHash);
  assert.equal(sequentialReceiver.applyPatch('sequential-patch', 'drive-sequential-1').incomingPatches[0].state, 'applied');
  assert.equal(fs.readFileSync(path.join(sequentialMacRepo, 'shared.txt'), 'utf8'), 'Windows sequential change\n');

  const versionMismatchReceiver = new MacWindowsDevelopment({ dataDir: path.join(root, 'mac-version-mismatch-data'), platform: 'darwin' });
  versionMismatchReceiver.create(sequentialContract);
  const versionMismatchPacket = { ...sequentialPacket, contract: { ...sequentialPacket.contract, contractVersion: 2,
    windows: { ...sequentialPacket.contract.windows, paths: ['windows-only.txt'], baseCommit: base } } };
  const versionMismatchHash = crypto.createHash('sha256').update(JSON.stringify(versionMismatchPacket)).digest('hex');
  assert.throws(() => versionMismatchReceiver.receivePatch(versionMismatchPacket, 'drive-version-mismatch', versionMismatchHash), /patch contract conflicts with the registered task/);
  const baseMismatchPacket = { ...sequentialPacket, contract: { ...sequentialPacket.contract,
    mac: { ...sequentialPacket.contract.mac, baseCommit: 'f'.repeat(40) } } };
  assert.throws(() => versionMismatchReceiver.receivePatch(baseMismatchPacket, 'drive-base-mismatch', hashPacket(baseMismatchPacket)), /patch contract conflicts/);

  const mismatchContract = { ...contract, taskKey: 'shared-patch-contract-mismatch' };
  macStore.create(mismatchContract);
  macStore.updateSide(mismatchContract.taskKey, 'mac', { state: 'active' });
  const mismatchPacket = macStore.createPatch(mismatchContract.taskKey);
  const mismatchedReceiver = new MacWindowsDevelopment({ dataDir: path.join(root, 'windows-mismatch-data'), platform: 'win32' });
  mismatchedReceiver.create({ ...mismatchContract, sharedContract: 'Receiver silently changed the agreed API.' });
  const alteredPacket = { ...mismatchPacket, contract: { ...mismatchPacket.contract, sharedContract: 'Tampered API contract.' } };
  const alteredPayloadHash = crypto.createHash('sha256').update(JSON.stringify(alteredPacket)).digest('hex');
  assert.throws(() => mismatchedReceiver.receivePatch(alteredPacket, 'drive-patch-tampered', alteredPayloadHash), /patch contract conflicts with the registered task/);
  const receipt = receiver.createAppliedReceipt('shared-patch', 'drive-patch-1');
  const hashReceipt = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const receiptHash = hashReceipt(receipt);
  for (const wrong of [
    { ...receipt, fromPlatform: 'mac' },
    { ...receipt, sourceBaseCommit: 'f'.repeat(40) },
    { ...receipt, filePaths: ['windows-only/file.cs'] },
    { ...receipt, filePaths: ['shared.txt', 'shared.txt'] }
  ]) assert.throws(() => macStore.recordRemoteReceipt(wrong, 'drive-ack-invalid', hashReceipt(wrong)), /misaddressed|base commit or paths/);
  const sender = macStore.recordRemoteReceipt(receipt, 'drive-ack-1', receiptHash);
  assert.equal(sender.remoteReceipts[0].state, 'applied');
  const reopened = new MacWindowsDevelopment({ dataDir: path.join(root, 'mac-data'), platform: 'darwin' });
  assert.deepEqual(reopened.recordRemoteReceipt(receipt, 'drive-ack-1', receiptHash), sender);
  const alteredReceipt = { ...receipt, state: 'integrated' };
  assert.throws(() => reopened.recordRemoteReceipt(alteredReceipt, 'drive-ack-1', hashReceipt(alteredReceipt)), /ACK file content changed/);
  assert.deepEqual(reopened.get('shared-patch'), sender);

  const conflictContract = { ...contract, taskKey: 'shared-patch-conflict', windows: { ...contract.windows, source: conflictRepo } };
  macStore.create(conflictContract);
  macStore.updateSide('shared-patch-conflict', 'mac', { state: 'active' });
  const conflictPacket = macStore.createPatch('shared-patch-conflict');
  const conflictReceiver = new MacWindowsDevelopment({ dataDir: path.join(root, 'windows-conflict-data'), platform: 'win32' });
  const conflictHash = crypto.createHash('sha256').update(JSON.stringify(conflictPacket)).digest('hex');
  conflictReceiver.receivePatch(conflictPacket, 'drive-patch-2', conflictHash);
  fs.writeFileSync(path.join(conflictRepo, 'shared.txt'), 'Windows local change\n');
  assert.throws(() => conflictReceiver.applyPatch('shared-patch-conflict', 'drive-patch-2'), /local changes overlap/);
  assert.equal(fs.readFileSync(path.join(conflictRepo, 'shared.txt'), 'utf8'), 'Windows local change\n');
  assert.throws(() => macStore.create({ ...contract, taskKey: 'private-path', mac: { ...contract.mac, paths: ['.env'] } }), /cannot be shared/);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log('macWindowsDevelopmentPatch.test.js: passed');
