'use strict';

const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

class GptNotifier {
  constructor(options = {}) {
    this.configPath = options.configPath || path.join(os.homedir(), '.hermes', 'telegram_config.json');
    this.envPath = options.envPath || path.join(os.homedir(), '.hermes', '.env');
    this.customSender = options.customSender || null;
    this.customMacNotify = options.customMacNotify || null;
  }

  loadCredentials() {
    let botToken = null;
    let chatId = null;

    if (fs.existsSync(this.configPath)) {
      try {
        const raw = fs.readFileSync(this.configPath, 'utf8');
        const parsed = JSON.parse(raw);
        botToken = parsed.bot_token || parsed.token || null;
        chatId = parsed.home_channel || parsed.chat_id || null;
      } catch (_) {}
    }

    if ((!botToken || !chatId) && fs.existsSync(this.envPath)) {
      try {
        const lines = fs.readFileSync(this.envPath, 'utf8').split('\n');
        for (const line of lines) {
          if (line.startsWith('TELEGRAM_BOT_TOKEN=')) {
            botToken = line.slice('TELEGRAM_BOT_TOKEN='.length).trim();
          } else if (line.startsWith('TELEGRAM_CHAT_ID=')) {
            chatId = line.slice('TELEGRAM_CHAT_ID='.length).trim();
          }
        }
      } catch (_) {}
    }

    return { botToken, chatId };
  }

  notifyMac(title, body) {
    if (this.customMacNotify) {
      return this.customMacNotify(title, body);
    }
    if (process.platform !== 'darwin') return Promise.resolve(false);
    return new Promise((resolve) => {
      const escape = val => String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      execFile('/usr/bin/osascript', [
        '-e',
        `display notification "${escape(body)}" with title "${escape(title)}" sound name "Glass"`
      ], { timeout: 5000 }, (error) => {
        resolve(!error);
      });
    });
  }

  async sendTelegram(text) {
    if (this.customSender) {
      return this.customSender(text);
    }
    const { botToken, chatId } = this.loadCredentials();
    if (!botToken || !chatId) {
      return { ok: false, error: 'credentials_missing' };
    }

    const payload = JSON.stringify({
      chat_id: chatId,
      text: text,
      disable_web_page_preview: true
    });

    return new Promise((resolve) => {
      const req = https.request({
        hostname: 'api.telegram.org',
        port: 443,
        path: `/bot${botToken}/sendMessage`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        },
        timeout: 10000
      }, (res) => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            resolve({ ok: Boolean(parsed.ok), result: parsed.result });
          } catch (_) {
            resolve({ ok: false, error: 'invalid_response', raw: data });
          }
        });
      });

      req.on('error', (err) => {
        resolve({ ok: false, error: err.message });
      });

      req.on('timeout', () => {
        req.destroy();
        resolve({ ok: false, error: 'timeout' });
      });

      req.write(payload);
      req.end();
    });
  }

  async sendClarificationAlert({ project, taskId, summary, questions }) {
    const questionList = Array.isArray(questions) && questions.length
      ? questions.map((q, i) => `${i + 1}. ${q}`).join('\n')
      : '• 세부 진행 방식 및 선택지에 대한 확인이 필요합니다.';

    const body = [
      '🔔 [OnlyChat · For AI 작업 알림]',
      '답장이 필요한 질문이 있습니다!',
      '',
      `📌 대상 프로젝트: ${project}`,
      `🆔 작업 ID: ${taskId}`,
      summary ? `📝 요청 요약: ${summary}` : '',
      '',
      '❓ 확인/질문 사항:',
      questionList,
      '',
      '💡 답변해 주시면 작업을 즉시 자동으로 시작합니다.'
    ].filter(Boolean).join('\n');

    const [telegramResult, macResult] = await Promise.all([
      this.sendTelegram(body).catch(e => ({ ok: false, error: e.message })),
      this.notifyMac('OnlyChat For AI 질문 알림', `${project}: 답장이 필요한 질문이 있습니다.`).catch(() => false)
    ]);

    return {
      sentTelegram: Boolean(telegramResult?.ok),
      sentMac: Boolean(macResult),
      telegramResult
    };
  }

  async sendAutoStartNotice({ project, taskId, summary }) {
    const body = [
      '🚀 [OnlyChat · For AI] 작업 자동 시작',
      '명확한 요구사항이 확인되어 질문 없이 작업을 즉시 시작했습니다.',
      '',
      `📌 프로젝트: ${project}`,
      `🆔 작업 ID: ${taskId}`,
      summary ? `📝 작업 내용: ${summary}` : ''
    ].filter(Boolean).join('\n');

    return Promise.all([
      this.sendTelegram(body).catch(e => ({ ok: false, error: e.message })),
      this.notifyMac('OnlyChat For AI 자동 시작', `${project}: 작업을 즉시 시작했습니다.`).catch(() => false)
    ]);
  }
}

module.exports = { GptNotifier };
