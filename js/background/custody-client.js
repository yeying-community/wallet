/**
 * Key custody HTTP client.
 */

function normalizeEndpoint(endpoint) {
  const trimmed = String(endpoint || '').trim();
  return trimmed ? trimmed.replace(/\/+$/, '') : '';
}

function buildUrl(endpoint, path) {
  const base = normalizeEndpoint(endpoint);
  if (!base) {
    throw new Error('托管服务地址未配置');
  }
  return `${base}/${String(path || '').replace(/^\/+/, '')}`;
}

async function parseJsonResponse(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
}

export class CustodyClient {
  constructor({ endpoint = '', getToken } = {}) {
    this._endpoint = normalizeEndpoint(endpoint);
    this._getToken = typeof getToken === 'function' ? getToken : null;
  }

  setEndpoint(endpoint) {
    this._endpoint = normalizeEndpoint(endpoint);
  }

  async _resolveToken() {
    return this._getToken ? await this._getToken() : '';
  }

  async request(path, { method = 'GET', body, token: explicitToken, signal } = {}) {
    const token = explicitToken || await this._resolveToken();
    const headers = { 'Content-Type': 'application/json' };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const response = await fetch(buildUrl(this._endpoint, path), {
      method,
      signal,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'omit'
    });
    const data = await parseJsonResponse(response);
    if (!response.ok) {
      const error = new Error(data?.message || data?.error || response.statusText || `HTTP ${response.status}`);
      throw Object.assign(error, { status: response.status });
    }
    if (data && typeof data.code === 'number' && Object.prototype.hasOwnProperty.call(data, 'data')) {
      if (data.code !== 0) {
        throw new Error(data.message || '托管服务请求失败');
      }
      return data.data;
    }
    return data;
  }

  async getStatus() {
    return this.request('/api/v1/public/custody/status');
  }

  async listSecrets() {
    return this.request('/api/v1/public/custody/secrets');
  }

  async getSecret(walletId) {
    const id = String(walletId || '').trim();
    if (!id) throw new Error('钱包标识不能为空');
    return this.request(`/api/v1/public/custody/secrets/${encodeURIComponent(id)}`);
  }

  async listRecoverySecrets(token) {
    return this.request('/api/v1/public/custody/recovery/secrets', {
      token, signal: AbortSignal.timeout(15000)
    });
  }

  async getRecoverySecret(walletId, token) {
    const id = String(walletId || '').trim();
    if (!id) throw new Error('钱包标识不能为空');
    return this.request(`/api/v1/public/custody/recovery/secrets/${encodeURIComponent(id)}`, { token });
  }

  async upsertSecret(payload) {
    return this.request('/api/v1/public/custody/secrets', {
      method: 'POST',
      body: payload
    });
  }

  async deleteSecret(walletId, expectedUpdatedAt) {
    const id = String(walletId || '').trim();
    if (!id) throw new Error('钱包标识不能为空');
    if (!String(expectedUpdatedAt || '').trim()) throw new Error('CUSTODY_RECORD_CONFLICT');
    return this.request(`/api/v1/public/custody/secrets/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      body: { expectedUpdatedAt }
    });
  }
}
