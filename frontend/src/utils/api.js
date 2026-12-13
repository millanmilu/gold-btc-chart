/**
 * Lightweight zero-dependency fetch client replacing axios.
 * Supports api.get(url, { params, timeout }) and returns { data, status }.
 */

export const getApiBase = () => {
  if (import.meta.env.VITE_API_URL) return import.meta.env.VITE_API_URL;
  return '';
};

export const getWsUrl = () => {
  if (import.meta.env.VITE_WS_URL) return import.meta.env.VITE_WS_URL;
  if (typeof window !== 'undefined') {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${window.location.host}/ws/prices`;
  }
  return 'ws://localhost:8001/ws/prices';
};

async function request(method, path, { params, timeout = 30000 } = {}) {
  const base = getApiBase();
  let url = `${base}${path}`;
  if (params && typeof params === 'object') {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) qs.set(k, String(v));
    }
    const query = qs.toString();
    if (query) url += (url.includes('?') ? '&' : '?') + query;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, { method, signal: controller.signal });
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    if (!res.ok) {
      const err = new Error(data?.detail || `HTTP ${res.status}`);
      err.response = { status: res.status, data };
      throw err;
    }
    return { data, status: res.status };
  } finally {
    clearTimeout(timer);
  }
}

const api = {
  get: (path, opts) => request('GET', path, opts),
};

export default api;
