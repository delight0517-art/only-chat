'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { TaskMailboxDriveAdapter } = require('../../core/TaskMailboxDriveAdapter.js');
const { TaskMailboxFolder, FOLDER_ID } = require('../../core/TaskMailboxFolder.js');

async function handleTaskMailboxRequest({ req, res, url, store, google, relayRoot, dataDir, readBody, sendJson }) {
  const respond = (response, body, status = 200) => {
    sendJson(response, body, status);
    return true;
  };
  const pathname = url.pathname;
  const connectorFor = id => id === FOLDER_ID ? (relayRoot ? new TaskMailboxFolder(relayRoot) : null) : google;
  const readConfig = () => {
    try {
      const config = JSON.parse(fs.readFileSync(path.join(dataDir, 'task-mailbox.json'), 'utf8'));
      return config?.schemaVersion === 1 ? config : null;
    } catch (_) { return null; }
  };
  const getAdapter = () => {
    const config = readConfig();
    if (!store || !config) return null;
    try { return new TaskMailboxDriveAdapter({ connector: connectorFor(config.folderId), store, folderId: config.folderId,
      expectedAccountIdentityHash: config.expectedAccountIdentityHash, peerHostId: config.peerHostId }); }
    catch (_) { return null; }
  };
  const saveConfig = config => {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const configFile = path.join(dataDir, 'task-mailbox.json');
    const temp = `${configFile}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify({ schemaVersion: 1, ...config }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, configFile);
    } finally { fs.rmSync(temp, { force: true }); }
  };

  if (pathname === '/api/task-registry/mailbox' && req.method === 'GET') {
    const config = readConfig();
    const connector = connectorFor(config?.folderId);
    return respond(res, {
      configured: Boolean(config?.schemaVersion === 1 && config.folderId && config.peerHostId && config.expectedAccountIdentityHash),
      connected: typeof connector?.isConnected === 'function' && connector.isConnected(),
      driveDesktopAvailable: Boolean(relayRoot && connectorFor(FOLDER_ID).isConnected()),
      localHostId: store?.hostId || null,
      peerHostId: config?.peerHostId || null,
      folderId: config?.folderId || null
    });
  }

  if (pathname === '/api/task-registry/mailbox/peers' && ['GET', 'POST'].includes(req.method)) {
    if (!store) return respond(res, { error: 'task_registry_unavailable' }, 503);
    const connector = connectorFor(FOLDER_ID);
    if (!connector?.isConnected()) return respond(res, { error: 'Drive 데스크톱 동기화 폴더를 확인해 주세요.' }, 409);
    try {
      if (req.method === 'POST') connector.registerPeer(store.hostId);
      return respond(res, { peers: connector.listPeers(store.hostId), registered: req.method === 'POST' });
    } catch (_) {
      return respond(res, { error: '공유 폴더의 Only Chat 기기 정보를 읽거나 등록할 수 없습니다.' }, 502);
    }
  }

  if (pathname === '/api/task-registry/mailbox/config' && req.method === 'POST') {
    if (!store) return respond(res, { error: 'task_registry_unavailable' }, 503);
    const body = await readBody(req, 4096);
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || typeof body.folderId !== 'string' || typeof body.peerHostId !== 'string'
      || !body.peerHostId.trim() || body.peerHostId.trim().length > 256
      || body.peerHostId.trim() === store.hostId) {
      return respond(res, { error: 'task_mailbox_config_invalid' }, 400);
    }
    try {
      const connector = connectorFor(body.folderId.trim());
      if (!connector) throw new Error('Configure the Only Chat synced Drive folder first.');
      const expectedAccountIdentityHash = await connector.driveGetAccountIdentityHash();
      const folder = await connector.driveVerifyMailboxFolder(body.folderId.trim());
      if (folder.folderId !== body.folderId.trim() || folder.canListChildren !== true) {
        throw new Error('Google Drive mailbox folder is not verified for reading');
      }
      const config = {
        folderId: folder.folderId,
        expectedAccountIdentityHash,
        peerHostId: body.peerHostId.trim()
      };
      new TaskMailboxDriveAdapter({ connector, store, ...config });
      saveConfig(config);
      return respond(res, { configured: true, folderId: config.folderId, peerHostId: config.peerHostId,
        canAddChildren: folder.canAddChildren === true });
    } catch (error) { return respond(res, { error: error.message || 'task_mailbox_config_failed' }, 400); }
  }

  if (pathname === '/api/task-registry/mailbox/sync' && req.method === 'POST') {
    const adapter = getAdapter();
    if (!adapter) return respond(res, { error: 'task_mailbox_not_configured' }, 409);
    try { return respond(res, { sync: await adapter.syncIncoming() }); }
    catch (error) { return respond(res, { error: error.message || 'task_mailbox_sync_failed' }, 502); }
  }

  const mailboxPublishMatch = /^\/api\/task-registry\/tasks\/([^/]+)\/mailbox-publish$/.exec(pathname);
  if (mailboxPublishMatch && req.method === 'POST') {
    if (!store) return respond(res, { error: 'task_registry_unavailable' }, 503);
    const adapter = getAdapter();
    if (!adapter) return respond(res, { error: 'task_mailbox_not_configured' }, 409);
    let taskKey;
    try { taskKey = decodeURIComponent(mailboxPublishMatch[1]); }
    catch (_) { return respond(res, { error: 'task_key_invalid' }, 400); }
    const body = await readBody(req, 4096);
    if (!body || typeof body.viewerChatId !== 'string' || !body.viewerChatId.trim()) {
      return respond(res, { error: 'task_mailbox_viewer_chat_required' }, 400);
    }
    try {
      const task = store.getTask(taskKey);
      if (!task) return respond(res, { error: 'task_not_found' }, 404);
      const taskReceipt = (task.sourceHostId || store.hostId) === store.hostId
        ? await adapter.publishTask(taskKey)
        : { created: false, replayed: true, importedFromPeer: true };
      const messages = store.listMessages({ taskKey, viewerChatId: body.viewerChatId.trim(),
        afterMessageId: body.afterMessageId || undefined, limit: body.limit === undefined ? 100 : body.limit });
      const messageReceipts = [];
      for (const message of messages) {
        if ((message.senderHostId || store.hostId) !== store.hostId
          || message.recipientHostId !== adapter.peerHostId) continue;
        messageReceipts.push({ messageId: message.messageId, ...(await adapter.publishMessage(message)) });
      }
      return respond(res, { task: taskReceipt, messages: messageReceipts, nextAfterMessageId: messages.at(-1)?.messageId || body.afterMessageId || null });
    } catch (error) { return respond(res, { error: error.message || 'task_mailbox_publish_failed' }, 502); }
  }

  if (pathname === '/api/task-registry/tasks' && req.method === 'GET') {
    if (!store) return respond(res, { error: 'task_registry_unavailable' }, 503);
    const rawLimit = url.searchParams.get('limit');
    const limit = rawLimit === null ? undefined : Number(rawLimit);
    try {
      return respond(res, { tasks: store.listTasks({
        status: url.searchParams.get('status') || undefined,
        ownerChatId: url.searchParams.get('ownerChatId') || undefined,
        limit
      }) });
    } catch (error) { return respond(res, { error: error.message || 'task_registry_query_invalid' }, 400); }
  }

  if (pathname === '/api/task-registry/tasks' && req.method === 'POST') {
    if (!store) return respond(res, { error: 'task_registry_unavailable' }, 503);
    const body = await readBody(req, 64 * 1024);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return respond(res, { error: 'task_registry_body_invalid' }, 400);
    try {
      const result = await store.createTask({
        taskKey: body.taskKey, title: body.title, creatorChatId: body.creatorChatId,
        repositoryPath: body.repositoryPath, baseSha: body.baseSha, paths: body.paths,
        nextAction: body.nextAction, idempotencyKey: body.idempotencyKey
      });
      return respond(res, result, result.created ? 201 : 200);
    } catch (error) {
      const conflict = /already exists|idempotency key was reused/.test(error.message || '');
      return respond(res, { error: error.message || 'task_registry_create_failed' }, conflict ? 409 : 400);
    }
  }

  const match = /^\/api\/task-registry\/tasks\/([^/]+)(?:\/(messages|ack))?$/.exec(pathname);
  if (match) {
    if (!store) return respond(res, { error: 'task_registry_unavailable' }, 503);
    let taskKey;
    try { taskKey = decodeURIComponent(match[1]); }
    catch (_) { return respond(res, { error: 'task_key_invalid' }, 400); }
    const operation = match[2];
    if (!operation && req.method === 'GET') {
      const task = store.getTask(taskKey);
      return task ? respond(res, { task }) : respond(res, { error: 'task_not_found' }, 404);
    }
    if (operation === 'messages' && req.method === 'GET') {
      try {
        return respond(res, { messages: store.listMessages({ taskKey,
          viewerChatId: url.searchParams.get('viewerChatId'), afterMessageId: url.searchParams.get('afterMessageId') || undefined,
          limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined }) });
      } catch (error) { return respond(res, { error: error.message || 'task_message_query_invalid' }, /not found/i.test(error.message || '') ? 404 : 400); }
    }
    if ((operation === 'messages' || operation === 'ack') && req.method === 'POST') {
      const body = await readBody(req, 64 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)) return respond(res, { error: 'task_registry_body_invalid' }, 400);
      try {
        const result = operation === 'messages'
          ? await store.sendMessage({ taskKey, senderChatId: body.senderChatId, recipientChatId: body.recipientChatId,
            recipientHostId: body.recipientHostId, text: body.text, idempotencyKey: body.idempotencyKey })
          : await store.sendMessage({ taskKey, senderChatId: body.senderChatId, type: 'ack',
            inReplyToMessageId: body.messageId, text: body.text, idempotencyKey: body.idempotencyKey });
        return respond(res, result, result.sent ? 200 : 404);
      } catch (error) {
        const conflict = /ACK|recipient|acknowledge/i.test(error.message || '');
        return respond(res, { error: error.message || 'task_message_send_failed' }, conflict ? 409 : 400);
      }
    }
  }
  return false;
}

module.exports = { handleTaskMailboxRequest };
