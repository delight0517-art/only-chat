'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const FOLDER_ID = 'drive-desktop';
const NAME = /^onlychat-mailbox-v1-(?:task-[a-f0-9]{24}-[a-f0-9]{24}|message-[a-f0-9]{24}-[a-f0-9]{32})\.json$/;
const MAX_BYTES = 64 * 1024;
const HOST_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const PEER_NAME = /^onlychat-bbs-peer-([a-f0-9-]{36})\.json$/;
const PLATFORMS = new Set(['darwin', 'win32', 'linux']);

class TaskMailboxFolder {
  constructor(relayRoot) {
    if (!path.isAbsolute(relayRoot)) throw new Error('The configured Drive sync folder is unavailable.');
    this.root = path.resolve(relayRoot);
    this.directory = path.join(this.root, 'bbs-mailbox');
    this.identity = crypto.createHash('sha256').update('onlychat-drive-desktop\0' + this.root).digest('hex');
  }

  _checkRoot() {
    if (!fs.lstatSync(this.root).isDirectory() || fs.realpathSync(this.root) !== this.root) {
      throw new Error('The configured Drive sync folder changed.');
    }
    try {
      if (!fs.lstatSync(this.directory).isDirectory()) throw new Error('The BBS mailbox must be a directory.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  isConnected() {
    try { this._checkRoot(); return true; } catch (_) { return false; }
  }

  async driveGetAccountIdentityHash() {
    this._checkRoot();
    return this.identity;
  }

  async driveVerifyMailboxFolder(id) {
    this._checkRoot();
    if (id !== FOLDER_ID) throw new Error('Unknown Drive Desktop mailbox.');
    const existing = fs.existsSync(this.directory) ? this.directory : this.root;
    let canAddChildren = false;
    try { fs.accessSync(existing, fs.constants.W_OK); canAddChildren = true; } catch (_) {}
    return { folderId: FOLDER_ID, canListChildren: true, canAddChildren };
  }

  async driveListFiles({ q, pageSize, pageToken }) {
    this._checkRoot();
    const exact = / name = '([^']+)'$/.exec(q)?.[1];
    if (exact && !NAME.test(exact)) throw new Error('Invalid mailbox filename.');
    let entries;
    try { entries = fs.readdirSync(this.directory, { withFileTypes: true }); }
    catch (error) {
      if (error.code === 'ENOENT') return { files: [] };
      throw error;
    }
    const names = entries.filter(entry => entry.isFile() && NAME.test(entry.name)
      && (!exact || exact === entry.name)).map(entry => entry.name).sort();
    const start = pageToken ? Number(pageToken) : 0;
    if (!Number.isSafeInteger(start) || start < 0) throw new Error('Invalid mailbox cursor.');
    const end = start + pageSize;
    return { files: names.slice(start, end).map(name => ({ id: name, name })),
      ...(end < names.length ? { nextPageToken: String(end) } : {}) };
  }

  async driveReadFile(id) {
    this._checkRoot();
    if (!NAME.test(id)) throw new Error('Invalid mailbox filename.');
    return { content: this._readFile(id, MAX_BYTES) };
  }

  _readFile(name, maxBytes) {
    const file = path.join(this.directory, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('Invalid mailbox file.');
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev) throw new Error('Mailbox file changed during read.');
      const bytes = Buffer.alloc(maxBytes + 1);
      const count = fs.readSync(fd, bytes);
      if (count > maxBytes) throw new Error('Mailbox file exceeds the size limit.');
      return bytes.toString('utf8', 0, count);
    } finally { fs.closeSync(fd); }
  }

  registerPeer(hostId, platform = process.platform) {
    if (typeof hostId !== 'string' || !HOST_ID.test(hostId) || !PLATFORMS.has(platform)) {
      throw new Error('Invalid Only Chat device identity.');
    }
    this._ensureDirectory();
    const peer = { schemaVersion: 1, hostId: hostId.toLowerCase(), platform };
    const name = 'onlychat-bbs-peer-' + peer.hostId + '.json';
    const target = path.join(this.directory, name);
    const content = JSON.stringify(peer);
    if (fs.existsSync(target) && this._readFile(name, 512) === content) return peer;
    const temp = path.join(this.directory, '.' + crypto.randomUUID() + '.tmp');
    try {
      fs.writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, target);
    } finally { fs.rmSync(temp, { force: true }); }
    return peer;
  }

  listPeers(localHostId) {
    this._checkRoot();
    if (!fs.existsSync(this.directory)) return [];
    const peers = [];
    for (const entry of fs.readdirSync(this.directory, { withFileTypes: true })) {
      const hostId = PEER_NAME.exec(entry.name)?.[1];
      if (!entry.isFile() || !hostId || !HOST_ID.test(hostId) || hostId === localHostId?.toLowerCase()) continue;
      try {
        const peer = JSON.parse(this._readFile(entry.name, 512));
        if (peer?.schemaVersion !== 1 || peer.hostId !== hostId || !PLATFORMS.has(peer.platform)) continue;
        peers.push({ hostId, platform: peer.platform });
        if (peers.length === 32) break;
      } catch (_) {}
    }
    return peers;
  }

  _ensureDirectory() {
    this._checkRoot();
    try { fs.mkdirSync(this.directory, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    this._checkRoot();
  }

  async driveCreateFile(name, mimeType, content, id) {
    this._checkRoot();
    if (!NAME.test(name) || mimeType !== 'application/json' || id !== FOLDER_ID
      || Buffer.byteLength(content, 'utf8') > MAX_BYTES) throw new Error('Invalid mailbox envelope.');
    this._ensureDirectory();
    const target = path.join(this.directory, name);
    const temp = path.join(this.directory, '.' + crypto.randomUUID() + '.tmp');
    try {
      fs.writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
      if (fs.existsSync(target)) {
        if ((await this.driveReadFile(name)).content !== content) throw new Error('Mailbox filename is already bound to different content.');
      } else {
        // Drive Desktop observes atomic renames. Filesystem hard links can be
        // readable locally without producing a cloud file.
        fs.renameSync(temp, target);
      }
      return { id: name };
    } finally { fs.rmSync(temp, { force: true }); }
  }
}

module.exports = { TaskMailboxFolder, FOLDER_ID };
