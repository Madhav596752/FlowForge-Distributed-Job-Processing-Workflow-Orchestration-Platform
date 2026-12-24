const STORAGE_PROFILES_KEY = 'flowforge.tenant_profiles';
const STORAGE_ACTIVE_KEY = 'flowforge.active_profile_id';

/**
 * @typedef {Object} TenantProfile
 * @property {string} id
 * @property {string} label
 * @property {string} apiKey
 */

/**
 * Load saved tenant/API-key profiles from localStorage.
 * @returns {TenantProfile[]}
 */
export function loadTenantProfiles() {
  try {
    const raw = localStorage.getItem(STORAGE_PROFILES_KEY);
    if (!raw) return [{ id: 'default', label: 'default', apiKey: '' }];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : [{ id: 'default', label: 'default', apiKey: '' }];
  } catch {
    return [{ id: 'default', label: 'default', apiKey: '' }];
  }
}

/**
 * @param {TenantProfile[]} profiles
 */
export function saveTenantProfiles(profiles) {
  localStorage.setItem(STORAGE_PROFILES_KEY, JSON.stringify(profiles));
}

/**
 * @returns {string}
 */
export function loadActiveProfileId() {
  return localStorage.getItem(STORAGE_ACTIVE_KEY) || 'default';
}

/**
 * @param {string} id
 */
export function saveActiveProfileId(id) {
  localStorage.setItem(STORAGE_ACTIVE_KEY, id);
}

/**
 * Fetch JSON from the proxied `/api/*` backend with optional `X-API-Key`.
 * @param {string} path
 * @param {{ apiKey?: string, method?: string, body?: unknown }} [options]
 */
export async function apiFetch(path, options = {}) {
  const headers = { Accept: 'application/json' };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.apiKey) headers['X-API-Key'] = options.apiKey;

  const res = await fetch(`/api${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  if (res.status === 204) return null;

  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const message = data?.error?.message || `HTTP ${res.status}`;
    const code = data?.error?.code || 'REQUEST_FAILED';
    const err = new Error(message);
    err.code = code;
    err.status = res.status;
    throw err;
  }
  return data;
}
