'use strict';

async function manageRouterAccount(adapter, input, fetchImpl = globalThis.fetch) {
  if (!adapter || typeof adapter.baseUrl !== 'string') throw Object.assign(new Error('AI Account Router 연결이 필요합니다.'), { status: 503 });
  const base = new URL(adapter.baseUrl);
  if (base.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname) || base.username || base.password || base.pathname !== '/') {
    throw Object.assign(new Error('Invalid local Router address.'), { status: 400 });
  }
  const { action, accountId } = input;
  let endpoint, method = 'POST', body;
  if (input.name !== undefined && (typeof input.name !== 'string' || input.name.length > 80)) throw Object.assign(new Error('계정 이름은 80자 이내로 입력해 주세요.'), { status: 400 });
  if (action === 'add-chatgpt') {
    endpoint = '/api/oauth/chatgpt/start';
    const id = `chatgpt-${require('node:crypto').randomUUID()}`;
    body = { id, name: input.name?.trim() || `ChatGPT ${id.slice(-6)}`, model: 'auto' };
  } else if (action === 'register-api-account') {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    const apiKey = typeof input.apiKey === 'string' ? input.apiKey : '';
    const provider = input.provider;
    const model = typeof input.model === 'string' ? input.model.trim() : '';
    if (!name || name.length > 80 || !apiKey || apiKey.length > 4096 || /[\r\n\0]/.test(apiKey)
      || !['openrouter', 'openai-compatible'].includes(provider) || !model || model.length > 120) {
      throw Object.assign(new Error('계정 정보를 확인해 주세요.'), { status: 400 });
    }
    let baseUrl = 'https://openrouter.ai/api/v1';
    if (provider === 'openai-compatible') {
      try {
        const parsed = new URL(input.baseUrl);
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash || !parsed.hostname || ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) throw new Error();
        baseUrl = parsed.toString().replace(/\/+$/, '');
      } catch { throw Object.assign(new Error('HTTPS 기본 주소를 확인해 주세요.'), { status: 400 }); }
    }
    // Router accepts the generic provider type and infers OpenRouter from the
    // credential while keeping the credential itself in its Keychain store.
    body = { name, provider: 'openai-compatible', model, baseUrl, credential: apiKey };
    endpoint = '/api/accounts';
  } else if (action === 'refresh-antigravity') {
    const chain = await adapter.getChain();
    const current = chain.accounts.filter(account => account.provider === 'antigravity-cli');
    if (current.length > 1) throw Object.assign(new Error('Antigravity 프로필이 여러 개입니다. 제공자 앱에서 실제 계정 연결을 먼저 확인해 주세요.'), { status: 409 });
    endpoint = '/api/antigravity/refresh';
    body = { id: current[0]?.id || 'antigravity-google', name: current[0]?.name || 'Antigravity 현재 로그인' };
  } else if (action === 'refresh-models') {
    if (typeof accountId !== 'string' || !accountId || accountId.length > 128) throw Object.assign(new Error('계정을 선택해 주세요.'), { status: 400 });
    const chain = await adapter.getChain();
    const account = chain.accounts.find(item => item.id === accountId && item.provider !== 'demo');
    if (!account) throw Object.assign(new Error('등록된 계정을 찾을 수 없습니다.'), { status: 404 });
    endpoint = `/api/accounts/${encodeURIComponent(accountId)}/models`;
    method = 'GET';
  } else if (['remove', 'reauth'].includes(action)) {
    if (typeof accountId !== 'string' || !accountId || accountId.length > 128) throw Object.assign(new Error('계정을 선택해 주세요.'), { status: 400 });
    const chain = await adapter.getChain();
    const account = chain.accounts.find(item => item.id === accountId && item.provider !== 'demo');
    if (!account) throw Object.assign(new Error('등록된 계정을 찾을 수 없습니다.'), { status: 404 });
    if (action === 'remove') { method = 'DELETE'; endpoint = `/api/accounts/${encodeURIComponent(accountId)}`; }
    else if (account.provider === 'chatgpt-plan') endpoint = `/api/accounts/${encodeURIComponent(accountId)}/reconnect`;
    else throw Object.assign(new Error('이 계정은 제공자 앱에서 다시 로그인해 주세요. 현재 계정은 유지됩니다.'), { status: 409 });
  } else throw Object.assign(new Error('지원하지 않는 계정 작업입니다.'), { status: 400 });
  let response;
  try { response = await fetchImpl(`${base.origin}${endpoint}`, {
    method, headers: { 'Content-Type': 'application/json', Origin: base.origin },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(25000)
  }); } catch {
    if (action === 'register-api-account') throw Object.assign(new Error('계정을 등록하지 못했습니다. Router 연결을 확인해 주세요.'), { status: 502 });
    throw new Error('계정 작업을 완료하지 못했습니다.');
  }
  let result;
  try { result = await response.json(); } catch { result = null; }
  if (!response.ok) throw Object.assign(new Error(action === 'register-api-account' ? '계정을 등록하지 못했습니다. 입력을 확인하고 다시 시도해 주세요.'
    : action === 'refresh-models' ? '계정 모델 목록을 새로고침하지 못했습니다. Router 연결과 계정 권한을 확인해 주세요.'
      : result?.error?.message || '계정 작업을 완료하지 못했습니다.'), { status: response.status });
  if (action === 'refresh-models') {
    const seen = new Set();
    const models = Array.isArray(result?.models) ? result.models
      .filter(item => item && typeof item.id === 'string' && item.id.trim() && !seen.has(item.id.trim()) && seen.add(item.id.trim()))
      .map(item => ({ id: item.id.trim(), name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : item.id.trim() }))
      .slice(0, 500) : [];
    if (!models.length) throw Object.assign(new Error('Router가 이 계정의 사용 가능한 모델을 반환하지 않았습니다.'), { status: 502 });
    return { ok: true, accountId, models, ...(Number.isSafeInteger(result.revision) ? { revision: result.revision } : {}) };
  }
  if (action === 'register-api-account') {
    const account = result?.account;
    if (!account || typeof account.id !== 'string') throw Object.assign(new Error('Router가 안전한 계정 정보를 반환하지 않았습니다.'), { status: 502 });
    const safeAccount = {
      id: account.id,
      name: typeof account.name === 'string' ? account.name : input.name.trim(),
      ...(typeof account.provider === 'string' ? { provider: account.provider } : {}),
      ...(typeof account.model === 'string' ? { model: account.model } : {}),
      ...(Number.isSafeInteger(account.tier) ? { tier: account.tier } : {}),
      ...(Array.isArray(account.models) ? { models: account.models.filter(item => item && typeof item.id === 'string')
        .map(item => ({ id: item.id, name: typeof item.name === 'string' ? item.name : item.id })) } : {}),
      ...(Array.isArray(account.autoModAllowedModels) ? { autoModAllowedModels: account.autoModAllowedModels.filter(item => typeof item === 'string') } : {})
    };
    return { ok: true, account: safeAccount };
  }
  // OAuth state and credentials stay in Router. Only return the short-lived
  // authorization URL so the user can continue if Router could not open a browser.
  const resultUrl = typeof result?.authorizationUrl === 'string' ? result.authorizationUrl : '';
  let authorizationUrl = '';
  if (resultUrl) {
    try {
      const parsed = new URL(resultUrl);
      if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) authorizationUrl = parsed.toString();
    } catch {}
  }
  return {
    ok: true,
    pending: action === 'add-chatgpt' || action === 'reauth',
    ...(authorizationUrl ? {
      authorizationUrl,
      opened: result.opened !== false,
      openError: typeof result.openError === 'string' ? result.openError.slice(0, 240) : ''
    } : {})
  };
}

module.exports = { manageRouterAccount };
