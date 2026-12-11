'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const ROUTES = new Set(['local_scout', 'ollama', 'chatgpt', 'antigravity']);
const RISKS = new Set(['low', 'medium', 'high']);
const LOCAL_ROUTE_SCRIPT = `import json, runpy, sys
engine = runpy.run_path(sys.argv[1])
print(json.dumps(engine['route'](sys.stdin.read(1200))))`;

function localJevEnginePath() {
  return process.env.ONLY_CHAT_JEV_LOCAL_ENGINE || path.join(os.homedir(), 'appDev', 'aside-mac-bridge', 'jev_local_engine.py');
}

async function readLocalJevAdvice(input, { enginePath = localJevEnginePath(), run = execFile, timeout = 4500, signal } = {}) {
  if (!path.isAbsolute(enginePath) || !fs.existsSync(enginePath) || !input?.trim()) return null;
  return new Promise(resolve => {
    const child = run(process.env.ONLY_CHAT_JEV_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'),
      ['-I', '-c', LOCAL_ROUTE_SCRIPT, enginePath], { timeout, signal, maxBuffer: 8192, windowsHide: true }, (error, stdout) => {
        if (error) return resolve(null);
        try {
          const result = JSON.parse(stdout);
          if (result.status !== 'done' || !ROUTES.has(result.route) || !RISKS.has(result.risk)
            || !['ollama:qwen2.5:3b', 'heuristic_fallback'].includes(result.provider)) return resolve(null);
          resolve({ route: result.route, risk: result.risk, provider: result.provider });
        } catch (_) { resolve(null); }
      });
    child.stdin?.on('error', () => resolve(null));
    child.stdin?.end(input.slice(0, 1200));
  });
}

function jevAdviceMessage(advice) {
  if (!advice) return null;
  return { role: 'system', content: `Local Jev preflight (${advice.provider}): route suggestion ${advice.route}, risk ${advice.risk}. Use this as advice for planning and the amount of output. Honor the selected provider, tool scope, dependencies, and approval checks. Use only the detail the user needs.` };
}

module.exports = { readLocalJevAdvice, jevAdviceMessage, localJevEnginePath };
