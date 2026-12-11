'use strict';

const SPACE_KEEPER_CHAT_SCHEMA_VERSION = 1;
const MIN_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 300_000;
const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_BODY_BYTES = 512 * 1024;
const MAX_INSTRUCTIONS_CHARS = 32_768;
const MAX_QUESTION_CHARS = 8_192;
const MAX_TURNS = 16;
const MAX_TURN_CHARS = 16_384;

const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MODEL_RE = /^[A-Za-z0-9._+:/-]{1,80}$/;
const ALLOWED_MODES = new Set(['storage', 'drive']);
const ALLOWED_RISKS = new Set(['normal', 'warning', 'critical']);
const ALLOWED_REC_ACTIONS = new Set(['cleanup', 'keep', 'review']);
const ALLOWED_APP_ACTIONS = new Set(['keep', 'review']);
const ALLOWED_FALLBACK_PROVIDER = 'antigravity-cli';
const ALLOWED_FALLBACK_MODEL = 'gemini-3.8-flash-medium';
const FALLBACK_REASONING_EFFORT = 'medium';
const MAX_RECOMMENDATION_ROWS = 100;
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const DISALLOWED_CREDENTIAL_KEYS = new Set([
  'apikey', 'api_key', 'accesstoken', 'access_token', 'refreshtoken', 'refresh_token',
  'authorization', 'token', 'credentials', 'credential', 'secret', 'password'
]);
const PLAN_ROOT_KEYS = Object.freeze([
  'summary',
  'risk',
  'nextStep',
  'supervisoryDirective',
  'recommendations',
  'driveRecommendations',
  'generatedRecommendations',
  'applicationRecommendations'
]);
const REC_KEYS = Object.freeze(['name', 'action', 'reason']);
const DRIVE_REC_KEYS = Object.freeze(['id', 'action', 'reason']);
const GENERATED_REC_KEYS = Object.freeze(['candidateId', 'reason']);
const APP_REC_KEYS = Object.freeze(['appId', 'action', 'reason']);
const MODEL_PATH_KEYS = new Set([
  'path', 'paths', 'filepath', 'file_path', 'targetpath', 'target_path',
  'directory', 'dir', 'folder', 'command', 'commands', 'shell', 'cwd'
]);
const ROUTER_FAILOVER_ERROR_CODES = new Set([
  'provider_auth_failed',
  'authentication_error',
  'invalid_api_key',
  'missing_credential',
  'provider_unconfigured',
  'provider_unavailable',
  'router_unconfigured',
  'router_unavailable'
]);
const UNAVAILABLE_TIER_STATES = new Set([
  'provider-unavailable',
  'provider_unavailable',
  'provider-unconfigured',
  'provider_unconfigured',
  'unavailable',
  'unconfigured',
  'model-unavailable',
  'model_unavailable',
  'network-unavailable',
  'network_unavailable',
  'limit-detected',
  'limit-reported',
  'below-threshold',
  'below_threshold',
  'quota-exhausted',
  'quota_exhausted',
  'quota_rate_limit',
  'rate-limited',
  'rate_limited',
  'throttled',
  'exhausted',
  'disabled',
  'blocked',
  'error',
  'failed',
  'authentication',
  'authentication-error',
  'authentication_error',
  'auth-failed',
  'auth_failed',
  'provider-auth-failed',
  'provider_auth_failed',
  'provider_failure',
  'provider-failure',
  'cooldown'
]);

const SPACE_KEEPER_STORAGE_PLAN_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: [
    'summary',
    'risk',
    'nextStep',
    'supervisoryDirective',
    'recommendations',
    'driveRecommendations',
    'generatedRecommendations',
    'applicationRecommendations'
  ],
  properties: {
    summary: { type: 'string' },
    risk: { type: 'string', enum: ['normal', 'warning', 'critical'] },
    nextStep: { type: 'string' },
    supervisoryDirective: { type: 'string' },
    recommendations: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'action', 'reason'],
        properties: {
          name: { type: 'string' },
          action: { type: 'string', enum: ['cleanup', 'keep', 'review'] },
          reason: { type: 'string' }
        }
      }
    },
    driveRecommendations: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'action', 'reason'],
        properties: {
          id: { type: 'string' },
          action: { type: 'string', enum: ['cleanup', 'keep', 'review'] },
          reason: { type: 'string' }
        }
      }
    },
    generatedRecommendations: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['candidateId', 'reason'],
        properties: {
          candidateId: { type: 'string' },
          reason: { type: 'string' }
        }
      }
    },
    applicationRecommendations: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['appId', 'action', 'reason'],
        properties: {
          appId: { type: 'string' },
          action: { type: 'string', enum: ['keep', 'review'] },
          reason: { type: 'string' }
        }
      }
    }
  }
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isLoopbackRemoteAddress(address) {
  if (!address) return true;
  return LOOPBACK_ADDRESSES.has(String(address).trim().toLowerCase());
}

function isRouterChainConfigured(chain) {
  return chain?.enabled === true
    && Array.isArray(chain.accounts)
    && chain.accounts.some(account =>
      account && account.enabled !== false && account.provider
      && !['demo', 'unconfigured'].includes(account.provider)
      && typeof account.model === 'string'
      && account.model.trim()
      && account.model.trim().toLowerCase() !== 'unconfigured');
}

function sanitizeSafeModel(model) {
  if (typeof model !== 'string') return 'auto';
  const cleaned = model.replace(/[^A-Za-z0-9._+:/ -]/g, '').trim().slice(0, 80);
  return cleaned || 'auto';
}

function sanitizeErrorText(value, fallback) {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  return value
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, '[redacted]')
    .replace(/\b(?:sk|pk|rk|ghp|gho|xox[a-z])-[A-Za-z0-9_-]{8,}\b/gi, '[redacted]')
    .replace(/\b(?:AIza[0-9A-Za-z_-]{16,}|ya29\.[0-9A-Za-z._-]{12,})\b/g, '[redacted]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]')
    .replace(/\/(?:Users|Volumes|private|tmp)\/[^\s'"]+/g, '[local-path]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200) || fallback;
}

function hasPathSyntax(value) {
  return typeof value !== 'string' || value.includes('/') || value.includes('\\') || value.includes('..');
}

function checkExactObjectKeys(obj, expectedKeys) {
  const keys = Object.keys(obj);
  const expectedSet = new Set(expectedKeys);
  for (const key of keys) {
    if (!expectedSet.has(key)) {
      if (MODEL_PATH_KEYS.has(key.toLowerCase())) return { ok: false, reason: 'model_supplied_path' };
      return { ok: false, reason: 'unexpected_fields' };
    }
  }
  if (keys.length !== expectedKeys.length) return { ok: false, reason: 'missing_required_fields' };
  return { ok: true };
}

function extractAllowedCandidateIds(context) {
  const allowed = new Set();
  const list = Array.isArray(context?.generatedCandidates) ? context.generatedCandidates : [];
  for (const item of list) {
    const id = typeof item?.candidateId === 'string' ? item.candidateId : '';
    if (!id || id !== id.trim() || hasPathSyntax(id)) continue;
    allowed.add(id);
  }
  return allowed;
}

function parseTimestampMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'string' && value.trim()) return Date.parse(value);
  return NaN;
}

function isAllowedFallbackTier(tier) {
  return isPlainObject(tier)
    && typeof tier.id === 'string'
    && tier.id.trim().length > 0
    && tier.enabled === true
    && tier.provider === ALLOWED_FALLBACK_PROVIDER
    && typeof tier.model === 'string'
    && tier.model.trim().toLowerCase() === ALLOWED_FALLBACK_MODEL;
}

function getTierHealthRecord(priorityChain, tierId) {
  if (!priorityChain || typeof tierId !== 'string' || !tierId) return null;
  const tierHealth = priorityChain.tierHealth;
  if (!tierHealth) return null;
  if (typeof tierHealth.get === 'function') {
    const record = tierHealth.get(tierId);
    return isPlainObject(record) ? record : null;
  }
  if (isPlainObject(tierHealth) && Object.prototype.hasOwnProperty.call(tierHealth, tierId)) {
    const record = tierHealth[tierId];
    return isPlainObject(record) ? record : null;
  }
  return null;
}

function isFallbackTierHealthEligible(health, priorityChain, now = Date.now()) {
  if (!isPlainObject(health)) return false;
  if (health.isThrottled !== false) return false;
  if (health.throttled === true || health.inCooldown === true) return false;
  if (health.available === false || health.unavailable === true || health.eligible === false) return false;
  if (health.belowThreshold === true) return false;
  if (health.cooldownUntil !== undefined && health.cooldownUntil !== null && health.cooldownUntil !== '') {
    const cooldownUntil = parseTimestampMs(health.cooldownUntil);
    if (!Number.isFinite(cooldownUntil) || cooldownUntil > now) return false;
  }
  if (typeof priorityChain?._isBelowQuotaThreshold === 'function') {
    try {
      if (priorityChain._isBelowQuotaThreshold(health)) return false;
    } catch (_) {
      return false;
    }
  }
  const totalThreshold = Number.isFinite(priorityChain?.thresholdPercent)
    ? priorityChain.thresholdPercent
    : Number.isFinite(priorityChain?.chain?.thresholds?.totalRemainingPercent)
      ? priorityChain.chain.thresholds.totalRemainingPercent
      : 10;
  const fiveHourThreshold = Number.isFinite(priorityChain?.chain?.thresholds?.fiveHourRemainingPercent)
    ? priorityChain.chain.thresholds.fiveHourRemainingPercent
    : totalThreshold;
  if (Number.isFinite(health.totalRemainingPercent) && health.totalRemainingPercent < totalThreshold) {
    return false;
  }
  if (Number.isFinite(health.fiveHourRemainingPercent) && health.fiveHourRemainingPercent < fiveHourThreshold) {
    return false;
  }
  if (Number.isFinite(health.remainingPercent) && health.remainingPercent < totalThreshold) {
    return false;
  }
  for (const stateValue of [health.quotaState, health.status, health.state, health.availability]) {
    if (typeof stateValue !== 'string') continue;
    const normalized = stateValue.trim().toLowerCase();
    if (normalized && UNAVAILABLE_TIER_STATES.has(normalized)) return false;
  }
  const throttledReason = typeof health.throttledReason === 'string' ? health.throttledReason.trim() : '';
  if (throttledReason) return false;
  return true;
}

function resolveFallbackCaller(server) {
  if (typeof server?.antigravityAdapter?.call === 'function') {
    return (tier, messages, hooks, context) => server.antigravityAdapter.call(tier, messages, hooks, context);
  }
  if (typeof server?.engine?.providerAdapter === 'function') {
    return (tier, messages, hooks, context) => server.engine.providerAdapter(tier, messages, hooks, context);
  }
  return null;
}

function resolveConfiguredGeminiFallback(server) {
  const call = resolveFallbackCaller(server);
  if (!call) return null;
  const priorityChain = server?.engine?.priorityChain;
  const chain = priorityChain?.chain;
  if (!isPlainObject(chain) || chain.enabled !== true) return null;
  if (typeof priorityChain.isTierReady !== 'function') return null;
  const tiers = chain.tiers;
  if (!Array.isArray(tiers)) return null;

  const rawManualTierId = chain.manualTierId;
  let manualTierId = null;
  if (rawManualTierId !== undefined && rawManualTierId !== null) {
    if (typeof rawManualTierId !== 'string') return null;
    const trimmed = rawManualTierId.trim();
    if (trimmed) manualTierId = trimmed;
  }

  let candidates;
  if (manualTierId !== null) {
    const manualTier = tiers.find(tier => isPlainObject(tier) && tier.id === manualTierId);
    if (!isAllowedFallbackTier(manualTier)) return null;
    candidates = [manualTier];
  } else {
    candidates = tiers
      .filter(isAllowedFallbackTier)
      .sort((a, b) => (Number(a.tier) || Infinity) - (Number(b.tier) || Infinity));
  }

  const now = Date.now();
  for (const tier of candidates) {
    let ready = false;
    try {
      ready = priorityChain.isTierReady(tier) === true;
    } catch (_) {
      ready = false;
    }
    if (!ready) continue;
    const health = getTierHealthRecord(priorityChain, tier.id);
    if (!isFallbackTierHealthEligible(health, priorityChain, now)) continue;
    return { tier, call };
  }
  return null;
}

function isTimeoutError(error, timedOut = false) {
  return timedOut
    || error?.name === 'TimeoutError'
    || /timed out|시간이 초과/i.test(String(error?.message || ''));
}

function shouldFailoverFromRouterError(error, { aborted = false, timedOut = false } = {}) {
  if (aborted || timedOut || !error) return false;
  // The router adapter has its own 120-second request cap. Keep the outer
  // Space Keeper request alive for one configured read-only fallback attempt.
  if (isTimeoutError(error)) return true;
  const code = typeof error.code === 'string' ? error.code.trim().toLowerCase() : '';
  if (ROUTER_FAILOVER_ERROR_CODES.has(code)) return true;
  const category = typeof error.category === 'string' ? error.category.trim().toLowerCase() : '';
  if (category === 'authentication' || category === 'network_unavailable') return true;
  const status = Number(error.status ?? error.statusCode);
  if (status === 401 || status === 403 || status === 503) return true;
  const message = String(error.message || '');
  return /\bprovider_auth_failed\b|is unavailable at\b|\b(?:econnrefused|ehostunreach|enotfound|fetch failed)\b|unauthori[sz]ed|authentication required|invalid credential|missing_credential|\b401\b/i.test(message);
}

function stableJsonStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableJsonStringify).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${stableJsonStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function readBoundedJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise(resolve => {
    const chunks = [];
    let size = 0;
    let exceeded = false;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        exceeded = true;
        chunks.length = 0;
        return;
      }
      if (!exceeded) chunks.push(chunk);
    });
    req.on('end', () => {
      if (exceeded) return resolve({ ok: false, status: 413, code: 'payload_too_large', message: '요청 본문이 허용 크기(512 KiB)를 초과했습니다.' });
      const raw = Buffer.concat(chunks, size).toString('utf8');
      if (!raw.trim()) return resolve({ ok: false, status: 400, code: 'invalid_json', message: '유효한 JSON 요청 본문이 필요합니다.' });
      try {
        resolve({ ok: true, body: JSON.parse(raw), bytes: size });
      } catch (_) {
        resolve({ ok: false, status: 400, code: 'invalid_json', message: '요청 본문이 올바른 JSON 형식이 아닙니다.' });
      }
    });
    req.on('error', () => resolve({ ok: false, status: 400, code: 'read_error', message: '요청 본문을 읽지 못했습니다.' }));
  });
}

function validateSpaceKeeperChatRequest(body) {
  if (!isPlainObject(body)) {
    return { ok: false, code: 'invalid_request', message: '요청은 JSON 객체여야 합니다.' };
  }
  for (const key of Object.keys(body)) {
    if (DISALLOWED_CREDENTIAL_KEYS.has(key.toLowerCase())) {
      return { ok: false, code: 'credentials_disallowed', message: '제공자 자격 증명은 이 로컬 라우트로 전달할 수 없습니다.' };
    }
  }
  if (body.schemaVersion !== SPACE_KEEPER_CHAT_SCHEMA_VERSION) {
    return { ok: false, code: 'unsupported_schema_version', message: '지원하지 않는 Space Keeper 채팅 요청 스키마 버전입니다.' };
  }
  const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : '';
  if (!TASK_ID_RE.test(taskId)) {
    return { ok: false, code: 'invalid_task_id', message: '유효한 taskId 상관관계 식별자가 필요합니다.' };
  }
  const mode = body.mode === undefined ? 'storage' : body.mode;
  if (typeof mode !== 'string' || !ALLOWED_MODES.has(mode)) {
    return { ok: false, taskId, code: 'invalid_mode', message: 'mode는 storage 또는 drive여야 합니다.' };
  }
  const model = body.model === undefined || body.model === '' ? 'auto' : body.model;
  if (typeof model !== 'string' || !MODEL_RE.test(model)) {
    return { ok: false, taskId, code: 'invalid_model', message: '모델 식별자 형식이 올바르지 않습니다.' };
  }
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (body.timeoutMs !== undefined) {
    if (!Number.isInteger(body.timeoutMs) || body.timeoutMs <= 0) {
      return { ok: false, taskId, code: 'invalid_timeout', message: 'timeoutMs는 양의 정수여야 합니다.' };
    }
    timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, body.timeoutMs));
  }
  if (typeof body.instructions !== 'string' || !body.instructions.trim() || body.instructions.length > MAX_INSTRUCTIONS_CHARS) {
    return { ok: false, taskId, code: 'invalid_instructions', message: '유효한 instructions 문자열이 필요합니다.' };
  }
  if (typeof body.question !== 'string' || !body.question.trim() || body.question.length > MAX_QUESTION_CHARS) {
    return { ok: false, taskId, code: 'invalid_question', message: '유효한 question 문자열이 필요합니다.' };
  }
  if (!isPlainObject(body.context)) {
    return { ok: false, taskId, code: 'invalid_context', message: 'context는 JSON 객체여야 합니다.' };
  }
  const rawTurns = body.turns === undefined ? [] : body.turns;
  if (!Array.isArray(rawTurns) || rawTurns.length > MAX_TURNS) {
    return { ok: false, taskId, code: 'invalid_turns', message: 'turns는 최대 16개 항목의 배열이어야 합니다.' };
  }
  const turns = [];
  for (const item of rawTurns) {
    if (!isPlainObject(item) || !['user', 'assistant'].includes(item.role)
      || typeof item.content !== 'string' || item.content.length > MAX_TURN_CHARS) {
      return { ok: false, taskId, code: 'invalid_turns', message: 'turns 항목 형식이 올바르지 않습니다.' };
    }
    turns.push({ role: item.role, content: item.content });
  }
  return {
    ok: true,
    value: {
      schemaVersion: SPACE_KEEPER_CHAT_SCHEMA_VERSION,
      taskId,
      mode,
      model,
      timeoutMs,
      instructions: body.instructions,
      question: body.question,
      turns,
      context: body.context
    }
  };
}

function extractJsonObjectText(rawContent) {
  if (typeof rawContent !== 'string') return null;
  const trimmed = rawContent.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) return trimmed;
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  if (fenced) return fenced[1].trim();
  return null;
}

function parseAndValidateSpaceKeeperPlan(rawContent, options = {}) {
  const jsonText = extractJsonObjectText(rawContent);
  if (!jsonText) return { ok: false, reason: 'non_json_output' };
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch (_) {
    return { ok: false, reason: 'malformed_json' };
  }
  if (!isPlainObject(parsed)) return { ok: false, reason: 'plan_not_object' };
  const rootKeyCheck = checkExactObjectKeys(parsed, PLAN_ROOT_KEYS);
  if (!rootKeyCheck.ok) return rootKeyCheck;
  if (typeof parsed.summary !== 'string'
    || typeof parsed.risk !== 'string' || !ALLOWED_RISKS.has(parsed.risk)
    || typeof parsed.nextStep !== 'string'
    || typeof parsed.supervisoryDirective !== 'string'
    || !Array.isArray(parsed.recommendations) || parsed.recommendations.length > MAX_RECOMMENDATION_ROWS
    || !Array.isArray(parsed.driveRecommendations) || parsed.driveRecommendations.length > MAX_RECOMMENDATION_ROWS
    || !Array.isArray(parsed.generatedRecommendations) || parsed.generatedRecommendations.length > MAX_RECOMMENDATION_ROWS
    || !Array.isArray(parsed.applicationRecommendations) || parsed.applicationRecommendations.length > MAX_RECOMMENDATION_ROWS) {
    return { ok: false, reason: 'missing_required_fields' };
  }

  const recommendations = [];
  for (const row of parsed.recommendations) {
    if (!isPlainObject(row)) return { ok: false, reason: 'invalid_recommendations' };
    const rowKeyCheck = checkExactObjectKeys(row, REC_KEYS);
    if (!rowKeyCheck.ok) return rowKeyCheck;
    if (typeof row.name !== 'string' || !ALLOWED_REC_ACTIONS.has(row.action) || typeof row.reason !== 'string') {
      return { ok: false, reason: 'invalid_recommendations' };
    }
    recommendations.push({ name: row.name, action: row.action, reason: row.reason });
  }

  const driveRecommendations = [];
  for (const row of parsed.driveRecommendations) {
    if (!isPlainObject(row)) return { ok: false, reason: 'invalid_drive_recommendations' };
    const rowKeyCheck = checkExactObjectKeys(row, DRIVE_REC_KEYS);
    if (!rowKeyCheck.ok) return rowKeyCheck;
    if (typeof row.id !== 'string' || !ALLOWED_REC_ACTIONS.has(row.action) || typeof row.reason !== 'string') {
      return { ok: false, reason: 'invalid_drive_recommendations' };
    }
    driveRecommendations.push({ id: row.id, action: row.action, reason: row.reason });
  }

  const allowedCandidateIds = options?.allowedCandidateIds instanceof Set ? options.allowedCandidateIds : null;
  const seenCandidateIds = new Set();
  const generatedRecommendations = [];
  for (const row of parsed.generatedRecommendations) {
    if (!isPlainObject(row)) return { ok: false, reason: 'invalid_generated_recommendations' };
    const rowKeyCheck = checkExactObjectKeys(row, GENERATED_REC_KEYS);
    if (!rowKeyCheck.ok) return rowKeyCheck;
    if (typeof row.candidateId !== 'string' || !row.candidateId || row.candidateId !== row.candidateId.trim()
      || typeof row.reason !== 'string') {
      return { ok: false, reason: 'invalid_generated_recommendations' };
    }
    if (hasPathSyntax(row.candidateId)) {
      return { ok: false, reason: 'model_supplied_path' };
    }
    if (seenCandidateIds.has(row.candidateId)) {
      return { ok: false, reason: 'duplicate_candidate_id' };
    }
    if (allowedCandidateIds && !allowedCandidateIds.has(row.candidateId)) {
      return { ok: false, reason: 'unknown_candidate_id' };
    }
    seenCandidateIds.add(row.candidateId);
    generatedRecommendations.push({ candidateId: row.candidateId, reason: row.reason });
  }

  const applicationRecommendations = [];
  for (const row of parsed.applicationRecommendations) {
    if (!isPlainObject(row)) return { ok: false, reason: 'invalid_application_recommendations' };
    const rowKeyCheck = checkExactObjectKeys(row, APP_REC_KEYS);
    if (!rowKeyCheck.ok) return rowKeyCheck;
    if (typeof row.appId !== 'string' || !ALLOWED_APP_ACTIONS.has(row.action) || typeof row.reason !== 'string') {
      return { ok: false, reason: 'invalid_application_recommendations' };
    }
    applicationRecommendations.push({ appId: row.appId, action: row.action, reason: row.reason });
  }

  return {
    ok: true,
    plan: {
      summary: parsed.summary,
      risk: parsed.risk,
      nextStep: parsed.nextStep,
      supervisoryDirective: parsed.supervisoryDirective,
      recommendations,
      driveRecommendations,
      generatedRecommendations,
      applicationRecommendations
    }
  };
}

function sanitizeUsage(usage) {
  if (!isPlainObject(usage)) return null;
  const result = {};
  for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
    if (Number.isFinite(usage[key]) && usage[key] >= 0) result[key] = usage[key];
  }
  return Object.keys(result).length ? result : null;
}

function formatRedactedSpaceKeeperLog(entry = {}) {
  return {
    event: typeof entry.event === 'string' ? entry.event.slice(0, 48) : 'spacekeeper_chat',
    taskId: typeof entry.taskId === 'string' && TASK_ID_RE.test(entry.taskId) ? entry.taskId : null,
    mode: ALLOWED_MODES.has(entry.mode) ? entry.mode : null,
    status: typeof entry.status === 'string' ? entry.status.slice(0, 32) : 'unknown',
    errorCode: typeof entry.errorCode === 'string' ? entry.errorCode.slice(0, 48) : null,
    httpStatus: Number.isInteger(entry.httpStatus) ? entry.httpStatus : null,
    elapsedMs: Number.isFinite(entry.elapsedMs) ? Math.max(0, Math.round(entry.elapsedMs)) : 0,
    requestBytes: Number.isInteger(entry.requestBytes) ? entry.requestBytes : 0,
    turnCount: Number.isInteger(entry.turnCount) ? entry.turnCount : 0,
    model: entry.model ? sanitizeSafeModel(entry.model) : null
  };
}

function emitRedactedLog(server, entry) {
  if (typeof server?._logSpaceKeeperChat === 'function') {
    server._logSpaceKeeperChat(formatRedactedSpaceKeeperLog(entry));
  }
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

async function handleSpaceKeeperChatRequest(server, req, res) {
  const startedAt = Date.now();
  const elapsedMs = () => Math.max(0, Date.now() - startedAt);

  if (!isLoopbackRemoteAddress(req.socket?.remoteAddress)) {
    sendJson(res, 403, {
      schemaVersion: SPACE_KEEPER_CHAT_SCHEMA_VERSION,
      ok: false,
      taskId: null,
      error: { code: 'loopback_only', message: '로컬 루프백 요청만 허용됩니다.' },
      elapsedMs: elapsedMs()
    });
    return;
  }

  if (server?.isolated) {
    sendJson(res, 403, {
      schemaVersion: SPACE_KEEPER_CHAT_SCHEMA_VERSION,
      ok: false,
      taskId: null,
      error: { code: 'isolated_mode', message: '격리 모드에서는 Space Keeper 채팅 라우팅을 사용할 수 없습니다.' },
      elapsedMs: elapsedMs()
    });
    return;
  }

  const fetchSite = typeof req.headers?.['sec-fetch-site'] === 'string'
    ? req.headers['sec-fetch-site'].toLowerCase() : '';
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    sendJson(res, 403, {
      schemaVersion: SPACE_KEEPER_CHAT_SCHEMA_VERSION,
      ok: false,
      taskId: null,
      error: { code: 'cross_site_forbidden', message: 'Only Chat 로컬 요청만 허용됩니다.' },
      elapsedMs: elapsedMs()
    });
    return;
  }

  const contentType = String(req.headers?.['content-type'] || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    sendJson(res, 415, {
      schemaVersion: SPACE_KEEPER_CHAT_SCHEMA_VERSION,
      ok: false,
      taskId: null,
      error: { code: 'unsupported_media_type', message: 'Content-Type은 application/json이어야 합니다.' },
      elapsedMs: elapsedMs()
    });
    return;
  }

  const read = await readBoundedJsonBody(req, MAX_BODY_BYTES);
  if (!read.ok) {
    sendJson(res, read.status, {
      schemaVersion: SPACE_KEEPER_CHAT_SCHEMA_VERSION,
      ok: false,
      taskId: null,
      error: { code: read.code, message: read.message },
      elapsedMs: elapsedMs()
    });
    return;
  }

  const validated = validateSpaceKeeperChatRequest(read.body);
  if (!validated.ok) {
    emitRedactedLog(server, {
      event: 'spacekeeper_chat_rejected',
      taskId: validated.taskId || null,
      status: 'invalid_request',
      errorCode: validated.code,
      httpStatus: 400,
      elapsedMs: elapsedMs(),
      requestBytes: read.bytes
    });
    sendJson(res, 400, {
      schemaVersion: SPACE_KEEPER_CHAT_SCHEMA_VERSION,
      ok: false,
      taskId: validated.taskId || null,
      error: { code: validated.code, message: validated.message },
      elapsedMs: elapsedMs()
    });
    return;
  }

  const input = validated.value;
  emitRedactedLog(server, {
    event: 'spacekeeper_chat_start',
    taskId: input.taskId,
    mode: input.mode,
    status: 'started',
    elapsedMs: elapsedMs(),
    requestBytes: read.bytes,
    turnCount: input.turns.length,
    model: input.model
  });

  const contextJson = stableJsonStringify(input.context);
  const schemaInstruction = `${input.instructions}\n\nReturn ONLY a single JSON object (no markdown fences, no prose) matching the exact keys: summary, risk ("normal"|"warning"|"critical"), nextStep, supervisoryDirective, recommendations ([{name,action,reason}]), driveRecommendations ([{id,action,reason}]), generatedRecommendations ([{candidateId,reason}]), applicationRecommendations ([{appId,action,reason}]).`;
  const userMessage = `요청: ${input.question}\n\n현재 Mac에서 새로 측정한 정보(후보 ID는 앱 내부의 안전 후보에만 연결됨):\n${contextJson}`;
  const messages = [
    { role: 'system', content: schemaInstruction },
    ...input.turns.slice(-8),
    { role: 'user', content: userMessage }
  ];

  const controller = new AbortController();
  let timedOut = false;
  let clientCancelled = false;
  let usedFallback = false;
  let selectedFallbackTier = null;
  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('timeout'));
  }, input.timeoutMs);

  const onClientDisconnect = () => {
    if (!res.writableEnded) {
      clientCancelled = true;
      controller.abort(new Error('client_cancelled'));
    }
  };
  req.once('aborted', onClientDisconnect);
  res.once('close', onClientDisconnect);

  try {
    let adapter = null;
    let routerPrecheckFailure = null;
    try {
      if (!server?.engine || typeof server.engine._getAccountRouterAdapter !== 'function') {
        throw new Error('router_unavailable');
      }
      adapter = await server.engine._getAccountRouterAdapter();
      if (!adapter || typeof adapter.call !== 'function') {
        throw new Error('router_unavailable');
      }
    } catch (_) {
      routerPrecheckFailure = {
        status: 503,
        code: 'router_unavailable',
        message: 'Only Chat AI Account Router 어댑터를 불러오지 못했습니다.'
      };
    }

    if (!routerPrecheckFailure && typeof adapter.getChain === 'function') {
      let chain;
      try {
        chain = await adapter.getChain();
      } catch (_) {
        routerPrecheckFailure = {
          status: 503,
          code: 'router_unavailable',
          message: 'Only Chat AI Account Router에 연결할 수 없습니다. Only Chat과 Router가 실행 중인지 확인해 주세요.'
        };
      }
      if (!routerPrecheckFailure && !isRouterChainConfigured(chain)) {
        routerPrecheckFailure = {
          status: 503,
          code: 'router_unconfigured',
          message: 'Only Chat AI Account Router에 사용 가능한 활성 계정이 설정되어 있지 않습니다.'
        };
      }
    }

    if (controller.signal.aborted || clientCancelled || res.writableEnded) {
      if (clientCancelled || res.writableEnded) {
        emitRedactedLog(server, {
          event: 'spacekeeper_chat_cancelled',
          taskId: input.taskId,
          mode: input.mode,
          status: 'cancelled',
          errorCode: 'cancelled',
          elapsedMs: elapsedMs(),
          requestBytes: read.bytes,
          turnCount: input.turns.length
        });
        return;
      }
      throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    }

    let response = null;
    let routerCallError = null;
    const routerTier = { id: 'account-router-local', provider: 'account-router', model: input.model };
    if (!routerPrecheckFailure) {
      const callContext = {
        toolProfile: 'no-tools',
        skipResponseGuidance: true,
        signal: controller.signal,
        timeoutMs: input.timeoutMs,
        maxTokens: 6000
      };
      const responseFormat = {
        type: 'json_schema',
        json_schema: {
          name: 'space_keeper_storage_plan',
          strict: true,
          schema: SPACE_KEEPER_STORAGE_PLAN_SCHEMA
        }
      };

      try {
        try {
          response = await adapter.call(routerTier, messages, {}, { ...callContext, responseFormat });
        } catch (error) {
          const canRetryWithoutResponseFormat = !controller.signal.aborted
            && error?.status === 400
            && (error?.param === 'response_format' || error?.code === 'invalid_request_error');
          if (!canRetryWithoutResponseFormat) throw error;
          response = await adapter.call(routerTier, messages, {}, callContext);
        }
      } catch (error) {
        if (controller.signal.aborted || clientCancelled || res.writableEnded
          || !shouldFailoverFromRouterError(error, { aborted: controller.signal.aborted, timedOut })) {
          throw error;
        }
        routerCallError = error;
      }
    }

    if (!response) {
      const normalizedRequestedModel = input.model.trim().toLowerCase();
      const canUseGeminiFallback = normalizedRequestedModel === 'auto'
        || normalizedRequestedModel === ALLOWED_FALLBACK_MODEL;
      const fallback = canUseGeminiFallback ? resolveConfiguredGeminiFallback(server) : null;
      if (!fallback) {
        if (routerPrecheckFailure) {
          emitRedactedLog(server, {
            event: 'spacekeeper_chat_error',
            taskId: input.taskId,
            mode: input.mode,
            status: 'failed',
            errorCode: routerPrecheckFailure.code,
            httpStatus: routerPrecheckFailure.status,
            elapsedMs: elapsedMs(),
            requestBytes: read.bytes,
            turnCount: input.turns.length
          });
          sendJson(res, routerPrecheckFailure.status, {
            schemaVersion: SPACE_KEEPER_CHAT_SCHEMA_VERSION,
            ok: false,
            taskId: input.taskId,
            error: { code: routerPrecheckFailure.code, message: routerPrecheckFailure.message },
            elapsedMs: elapsedMs()
          });
          return;
        }
        throw routerCallError || new Error('router_unavailable');
      }

      if (controller.signal.aborted || clientCancelled || res.writableEnded) {
        if (clientCancelled || res.writableEnded) {
          emitRedactedLog(server, {
            event: 'spacekeeper_chat_cancelled',
            taskId: input.taskId,
            mode: input.mode,
            status: 'cancelled',
            errorCode: 'cancelled',
            elapsedMs: elapsedMs(),
            requestBytes: read.bytes,
            turnCount: input.turns.length
          });
          return;
        }
        throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
      }

      const remainingTimeoutMs = Math.max(0, startedAt + input.timeoutMs - Date.now());
      if (remainingTimeoutMs <= 0) {
        timedOut = true;
        throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
      }

      usedFallback = true;
      selectedFallbackTier = {
        id: fallback.tier.id,
        tier: fallback.tier.tier,
        provider: ALLOWED_FALLBACK_PROVIDER,
        model: ALLOWED_FALLBACK_MODEL
      };
      const fallbackContext = {
        toolProfile: 'no-tools',
        allowedTools: [],
        approvalPolicy: 'read-only',
        allowWorkspaceWrite: false,
        skipResponseGuidance: true,
        reasoningEffort: FALLBACK_REASONING_EFFORT,
        signal: controller.signal,
        timeoutMs: remainingTimeoutMs,
        maxTokens: 6000
      };
      response = await fallback.call(selectedFallbackTier, messages, {}, fallbackContext);
    }

    if (controller.signal.aborted || clientCancelled || res.writableEnded) {
      if (clientCancelled || res.writableEnded) {
        emitRedactedLog(server, {
          event: 'spacekeeper_chat_cancelled',
          taskId: input.taskId,
          mode: input.mode,
          status: 'cancelled',
          errorCode: 'cancelled',
          elapsedMs: elapsedMs(),
          requestBytes: read.bytes,
          turnCount: input.turns.length
        });
        return;
      }
      throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    }

    if (Array.isArray(response?.toolCalls) && response.toolCalls.length > 0) {
      emitRedactedLog(server, {
        event: 'spacekeeper_chat_error',
        taskId: input.taskId,
        mode: input.mode,
        status: 'failed',
        errorCode: 'tool_calls_disallowed',
        httpStatus: 502,
        elapsedMs: elapsedMs(),
        requestBytes: read.bytes,
        turnCount: input.turns.length
      });
      sendJson(res, 502, {
        schemaVersion: SPACE_KEEPER_CHAT_SCHEMA_VERSION,
        ok: false,
        taskId: input.taskId,
        error: { code: 'tool_calls_disallowed', message: 'Space Keeper 분석 응답에는 도구 호출을 허용하지 않습니다.' },
        elapsedMs: elapsedMs()
      });
      return;
    }

    const allowedCandidateIds = extractAllowedCandidateIds(input.context);
    let parsedPlan = parseAndValidateSpaceKeeperPlan(response?.content, { allowedCandidateIds });
    let autoHealOutcome = null;
    if (!parsedPlan.ok && parsedPlan.reason === 'unknown_candidate_id'
      && allowedCandidateIds.size > 0 && !controller.signal.aborted && !clientCancelled && !res.writableEnded) {
      const repairInstructions = `${schemaInstruction}\n\nOne automatic repair is allowed because a generated candidateId was outside the current safe list. Use only these exact generated candidate IDs: ${JSON.stringify([...allowedCandidateIds])}. If none can be selected exactly, return an empty generatedRecommendations array. Do not add paths or tools.`;
      const repairMessages = [
        { role: 'system', content: repairInstructions },
        ...input.turns.slice(-8),
        { role: 'user', content: userMessage }
      ];
      emitRedactedLog(server, {
        event: 'spacekeeper_chat_candidate_repair_started',
        taskId: input.taskId,
        mode: input.mode,
        status: 'repairing',
        errorCode: 'unknown_candidate_id',
        candidateCount: allowedCandidateIds.size,
        elapsedMs: elapsedMs(),
        requestBytes: read.bytes,
        model: usedFallback ? ALLOWED_FALLBACK_MODEL : null
      });
      try {
        if (usedFallback) {
          const fallback = resolveConfiguredGeminiFallback(server);
          if (!fallback) throw new Error('fallback_unavailable');
          const remainingTimeoutMs = Math.max(1, startedAt + input.timeoutMs - Date.now());
          response = await fallback.call(selectedFallbackTier, repairMessages, {}, {
            toolProfile: 'no-tools',
            allowedTools: [],
            approvalPolicy: 'read-only',
            allowWorkspaceWrite: false,
            skipResponseGuidance: true,
            reasoningEffort: FALLBACK_REASONING_EFFORT,
            signal: controller.signal,
            timeoutMs: remainingTimeoutMs,
            maxTokens: 6000
          });
        } else {
          const remainingTimeoutMs = Math.max(1, startedAt + input.timeoutMs - Date.now());
          const repairContext = { toolProfile: 'no-tools', skipResponseGuidance: true,
            signal: controller.signal, timeoutMs: remainingTimeoutMs, maxTokens: 6000 };
          const repairFormat = { type: 'json_schema', json_schema: {
            name: 'space_keeper_storage_plan', strict: true, schema: SPACE_KEEPER_STORAGE_PLAN_SCHEMA
          } };
          try {
            response = await adapter.call(routerTier, repairMessages, {}, { ...repairContext, responseFormat: repairFormat });
          } catch (error) {
            const canRetryWithoutResponseFormat = !controller.signal.aborted
              && error?.status === 400
              && (error?.param === 'response_format' || error?.code === 'invalid_request_error');
            if (!canRetryWithoutResponseFormat) throw error;
            response = await adapter.call(routerTier, repairMessages, {}, repairContext);
          }
        }
        parsedPlan = Array.isArray(response?.toolCalls) && response.toolCalls.length > 0
          ? { ok: false, reason: 'tool_calls_disallowed' }
          : parseAndValidateSpaceKeeperPlan(response?.content, { allowedCandidateIds });
        if (parsedPlan.ok) autoHealOutcome = 'repair_applied';
      } catch (_) {
        parsedPlan = { ok: false, reason: 'repair_failed' };
      }
      if (!parsedPlan.ok) {
        parsedPlan = { ok: true, plan: {
          summary: 'AI가 현재 후보 목록 밖의 ID를 반환해 추천을 모두 제외했습니다. 이번 요청에서는 아무것도 변경하지 않았습니다.',
          risk: 'warning',
          nextStep: '후보를 새로 확인한 뒤 다시 요청하세요.',
          supervisoryDirective: '검증된 후보 ID가 없으므로 모든 정리 작업을 보류했습니다.',
          recommendations: [],
          driveRecommendations: [],
          generatedRecommendations: [],
          applicationRecommendations: []
        } };
        autoHealOutcome = 'safe_no_action';
      }
      emitRedactedLog(server, {
        event: 'spacekeeper_chat_candidate_repair_complete',
        taskId: input.taskId,
        mode: input.mode,
        status: autoHealOutcome,
        errorCode: 'unknown_candidate_id',
        candidateCount: allowedCandidateIds.size,
        elapsedMs: elapsedMs(),
        requestBytes: read.bytes,
        model: usedFallback ? ALLOWED_FALLBACK_MODEL : null
      });
    }
    if (!parsedPlan.ok) {
      const invalidMessage = parsedPlan.reason === 'model_supplied_path'
        ? 'AI 응답에 모델이 직접 제공한 경로가 포함되어 차단했습니다.'
        : parsedPlan.reason === 'unknown_candidate_id'
          ? 'AI 응답에 현재 안전 후보 목록 밖의 candidateId가 포함되어 차단했습니다.'
          : parsedPlan.reason === 'duplicate_candidate_id'
            ? 'AI 응답에 중복된 candidateId가 포함되어 차단했습니다.'
            : 'AI 응답이 Space Keeper 계획 스키마와 일치하지 않습니다.';
      emitRedactedLog(server, {
        event: 'spacekeeper_chat_error',
        taskId: input.taskId,
        mode: input.mode,
        status: 'failed',
        errorCode: 'invalid_plan',
        httpStatus: 502,
        elapsedMs: elapsedMs(),
        requestBytes: read.bytes,
        turnCount: input.turns.length,
        model: usedFallback ? ALLOWED_FALLBACK_MODEL : null
      });
      sendJson(res, 502, {
        schemaVersion: SPACE_KEEPER_CHAT_SCHEMA_VERSION,
        ok: false,
        taskId: input.taskId,
        error: { code: 'invalid_plan', message: invalidMessage },
        elapsedMs: elapsedMs()
      });
      return;
    }

    if (!usedFallback) {
      const priority = server.engine?.priorityChain;
      try {
        priority?.reportTierSuccess?.(routerTier.id, { startedAt });
        const health = priority?.tierHealth?.get?.(routerTier.id);
        const quotaBlocked = health && typeof priority?._isBelowQuotaThreshold === 'function'
          && priority._isBelowQuotaThreshold(health);
        if (!health || (health.isThrottled !== true
          && health.quotaState !== 'provider-unavailable' && !quotaBlocked)) {
          server.engine.accountRouterReadiness = Object.assign(server.engine.accountRouterReadiness || {}, {
            available: true,
            connected: true,
            verified: true,
            state: 'connected',
            ...(response?.routing ? { lastRoute: response.routing } : {}),
            message: 'AI Account Router 실제 요청 성공'
          });
        }
      } catch (_) {}
    }

    const routeModel = usedFallback
      ? ALLOWED_FALLBACK_MODEL
      : sanitizeSafeModel(response?.routing?.model || input.model);
    const route = usedFallback
      ? {
          via: 'only-chat-priority-tier',
          provider: ALLOWED_FALLBACK_PROVIDER,
          model: routeModel,
          ...(Number.isInteger(selectedFallbackTier?.tier) ? { accountRank: selectedFallbackTier.tier } : {})
        }
      : {
          via: 'only-chat-account-router',
          provider: 'account-router',
          model: routeModel,
          ...(Number.isInteger(response?.routing?.rank) ? { accountRank: response.routing.rank } : {})
        };
    const usage = sanitizeUsage(response?.usage);

    emitRedactedLog(server, {
      event: 'spacekeeper_chat_complete',
      taskId: input.taskId,
      mode: input.mode,
      status: 'ok',
      httpStatus: 200,
      elapsedMs: elapsedMs(),
      requestBytes: read.bytes,
      turnCount: input.turns.length,
      model: routeModel
    });

    sendJson(res, 200, {
      schemaVersion: SPACE_KEEPER_CHAT_SCHEMA_VERSION,
      ok: true,
      taskId: input.taskId,
      route,
      plan: parsedPlan.plan,
      ...(autoHealOutcome ? { autoHealOutcome } : {}),
      ...(usage ? { usage } : {}),
      elapsedMs: elapsedMs()
    });
  } catch (error) {
    if (clientCancelled || res.writableEnded) {
      emitRedactedLog(server, {
        event: 'spacekeeper_chat_cancelled',
        taskId: input.taskId,
        mode: input.mode,
        status: 'cancelled',
        errorCode: 'cancelled',
        elapsedMs: elapsedMs(),
        requestBytes: read.bytes,
        turnCount: input.turns.length,
        model: usedFallback ? ALLOWED_FALLBACK_MODEL : null
      });
      return;
    }
    const isTimeout = isTimeoutError(error, timedOut);
    const errorCode = isTimeout
      ? 'timeout'
      : !usedFallback && error?.code === 'provider_unconfigured'
        ? 'router_unconfigured'
        : 'upstream_error';
    const httpStatus = isTimeout ? 504 : errorCode === 'router_unconfigured' ? 503 : 502;
    const defaultFailureMessage = usedFallback
      ? 'Only Chat Gemini 3.8 Medium 대체 경로 요청이 실패했습니다.'
      : 'Only Chat AI Account Router 요청이 실패했습니다.';
    const message = isTimeout
      ? (usedFallback
        ? 'Only Chat Gemini 3.8 Medium 응답이 제한 시간 안에 완료되지 않았습니다.'
        : 'AI Account Router 응답이 제한 시간 안에 완료되지 않았습니다.')
      : errorCode === 'router_unconfigured'
        ? 'Only Chat AI Account Router에 사용 가능한 활성 계정이 설정되어 있지 않습니다.'
        : sanitizeErrorText(error?.message, defaultFailureMessage);

    emitRedactedLog(server, {
      event: 'spacekeeper_chat_error',
      taskId: input.taskId,
      mode: input.mode,
      status: 'failed',
      errorCode,
      httpStatus,
      elapsedMs: elapsedMs(),
      requestBytes: read.bytes,
      turnCount: input.turns.length,
      model: usedFallback ? ALLOWED_FALLBACK_MODEL : null
    });
    sendJson(res, httpStatus, {
      schemaVersion: SPACE_KEEPER_CHAT_SCHEMA_VERSION,
      ok: false,
      taskId: input.taskId,
      error: { code: errorCode, message },
      elapsedMs: elapsedMs()
    });
  } finally {
    clearTimeout(timeoutTimer);
    req.off('aborted', onClientDisconnect);
    res.off('close', onClientDisconnect);
  }
}

module.exports = {
  SPACE_KEEPER_CHAT_SCHEMA_VERSION,
  SPACE_KEEPER_STORAGE_PLAN_SCHEMA,
  MIN_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  MAX_BODY_BYTES,
  ALLOWED_FALLBACK_PROVIDER,
  ALLOWED_FALLBACK_MODEL,
  validateSpaceKeeperChatRequest,
  parseAndValidateSpaceKeeperPlan,
  resolveConfiguredGeminiFallback,
  shouldFailoverFromRouterError,
  formatRedactedSpaceKeeperLog,
  handleSpaceKeeperChatRequest
};
