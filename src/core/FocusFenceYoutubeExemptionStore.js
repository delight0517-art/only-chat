'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');

function normalizeChannel(value) {
  const input = String(value || '').trim();
  let candidate = input;
  if (/^https?:\/\//i.test(input)) {
    const url = new URL(input);
    const host = url.hostname.toLowerCase();
    if (!['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(host)) throw new Error('invalid_channel');
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length === 1 && /^@/.test(parts[0])) candidate = parts[0];
    else if (parts.length === 2 && ['channel', 'c', 'user'].includes(parts[0])) candidate = parts[1];
    else throw new Error('invalid_channel');
  }
  if (/^UC[A-Za-z0-9_-]{22}$/.test(candidate)) return candidate;
  const handle = candidate.replace(/^@/, '');
  if (!/^[A-Za-z0-9._-]{3,30}$/.test(handle)) throw new Error('invalid_channel');
  return `@${handle.toLowerCase()}`;
}

function normalizeDomain(value) {
  const input = String(value || '').trim();
  if (!input || input.length > 512) throw new Error('invalid_domain');
  const candidate = /^[a-z][a-z\d+.-]*:/i.test(input) ? input : `https://${input}`;
  const url = new URL(candidate);
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!['http:', 'https:'].includes(url.protocol) || !host || net.isIP(host) || !host.includes('.')) throw new Error('invalid_domain');
  if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be' || host.endsWith('.youtu.be')) {
    throw new Error('youtube_domain_not_allowed');
  }
  return host;
}

function normalizeInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid_request');
  if (input.kind === 'channel') return { kind: 'channel', value: normalizeChannel(input.value) };
  if (input.kind === 'domain') return { kind: 'domain', value: normalizeDomain(input.value) };
  throw new Error('invalid_kind');
}

class FocusFenceYoutubeExemptionStore {
  constructor(filePath) {
    this.filePath = path.resolve(filePath);
  }

  list() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (parsed?.version !== 1 || !Array.isArray(parsed.exemptions)) throw new Error('invalid_store');
      return parsed.exemptions;
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw new Error('exemption_store_unavailable');
    }
  }

  add(input) {
    const normalized = normalizeInput(input);
    const exemptions = this.list();
    const existing = exemptions.find(item => item.kind === normalized.kind && item.value === normalized.value);
    if (existing) return { exemption: existing, created: false };
    if (exemptions.length >= 500) throw new Error('exemption_limit_reached');
    const now = new Date().toISOString();
    const exemption = { id: crypto.randomUUID(), ...normalized, createdAt: now };
    this._save([...exemptions, exemption]);
    return { exemption, created: true };
  }

  remove(id) {
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error('invalid_id');
    const exemptions = this.list();
    const next = exemptions.filter(item => item.id !== id);
    if (next.length === exemptions.length) return false;
    this._save(next);
    return true;
  }

  _save(exemptions) {
    const directory = path.dirname(this.filePath);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.chmodSync(directory, 0o700);
    const temporary = `${this.filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify({ version: 1, exemptions }, null, 2), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, this.filePath);
      fs.chmodSync(this.filePath, 0o600);
    } finally {
      try { fs.unlinkSync(temporary); } catch (_) {}
    }
  }
}

module.exports = { FocusFenceYoutubeExemptionStore, normalizeInput };
