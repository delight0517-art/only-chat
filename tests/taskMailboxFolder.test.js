'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { TaskMailboxFolder, FOLDER_ID } = require('../src/core/TaskMailboxFolder.js');
const { TaskMailboxDriveAdapter } = require('../src/core/TaskMailboxDriveAdapter.js');
const { TaskRegistryStore } = require('../src/core/TaskRegistryStore.js');

test('discover a registered Windows peer without selecting it or opening message transport', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-mailbox-peer-')));
  const mac = '85b3b54b-ec3a-472e-8bfa-617d2ddd987b';
  const win = '8f31782a-a26d-4720-9b5e-edf3f0bbfbbc';
  try {
    const folder = new TaskMailboxFolder(root);
    assert.deepEqual(folder.listPeers(mac), []);
    folder.registerPeer(mac, 'darwin');
    folder.registerPeer(win, 'win32');
    folder.registerPeer(win, 'win32');
    assert.equal(fs.readdirSync(folder.directory).length, 2);
    fs.writeFileSync(path.join(folder.directory, 'onlychat-bbs-peer-55379300-2ec8-4aa4-923b-c4f8797ff01a.json'),
      JSON.stringify({ schemaVersion: 1, hostId: win, platform: 'win32' }));
    assert.deepEqual(new TaskMailboxFolder(root).listPeers(mac), [{ hostId: win, platform: 'win32' }]);
    assert.throws(() => folder.registerPeer('../invalid'), /Invalid Only Chat device identity/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('two independent BBS stores exchange messages and acknowledgements through a shared folder', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'onlychat-mailbox-folder-')));
  try {
    const sender = new TaskRegistryStore({ dataDir: path.join(root, 'sender') });
    const receiver = new TaskRegistryStore({ dataDir: path.join(root, 'receiver') });
    const relay = path.join(root, 'relay');
    fs.mkdirSync(relay);
    const senderFolder = new TaskMailboxFolder(relay);
    const receiverFolder = new TaskMailboxFolder(relay);
    const connect = async (connector, store, peerHostId) => new TaskMailboxDriveAdapter({
      connector, store, peerHostId, folderId: FOLDER_ID,
      expectedAccountIdentityHash: await connector.driveGetAccountIdentityHash(), pageSize: 1
    });
    const senderAdapter = await connect(senderFolder, sender, receiver.hostId);
    const receiverAdapter = await connect(receiverFolder, receiver, sender.hostId);
    const taskKey = 'desktop-sync-qa';
    await sender.createTask({ taskKey, creatorChatId: 'sender', repositoryPath: root,
      title: 'Verify shared folder', baseSha: 'a'.repeat(40), paths: ['fixture.txt'],
      nextAction: 'Receive fixture', idempotencyKey: 'create' });
    const sent = await sender.sendMessage({ taskKey, senderChatId: 'sender', recipientHostId: receiver.hostId,
      text: 'Fixture', idempotencyKey: 'send' });
    await senderAdapter.publishTask(taskKey);
    await senderAdapter.publishMessage(sent.message);
    assert.equal((await senderAdapter.publishMessage(sent.message)).replayed, true);
    assert.deepEqual(await receiverAdapter.syncIncoming(), { tasksImported: 1, messagesImported: 1, replayed: 0, ignored: 0 });
    const ack = await receiver.sendMessage({ taskKey, senderChatId: 'receiver', type: 'ack',
      inReplyToMessageId: sent.message.messageId, text: 'Received', idempotencyKey: 'ack' });
    await receiverAdapter.publishMessage(ack.message);
    assert.equal((await senderAdapter.syncIncoming()).messagesImported, 1);
    assert.equal(sender.listMessages({ taskKey, viewerChatId: 'sender' }).at(-1).inReplyToMessageId, sent.message.messageId);
    await assert.rejects(senderFolder.driveReadFile('../fixture.txt'), /Invalid mailbox filename/);
    fs.renameSync(senderFolder.directory, path.join(root, 'moved'));
    fs.symlinkSync(path.join(root, 'moved'), senderFolder.directory, 'dir');
    assert.equal(senderFolder.isConnected(), false);
    await assert.rejects(senderAdapter.syncIncoming(), /must be a directory/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
