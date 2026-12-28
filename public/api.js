let csrf = '';

export class ApiError extends Error {
  constructor(status, code, message, body) { super(message); this.status = status; this.code = code; this.body = body; }
}
export const token = () => csrf;
let expected = null; // whose page this is
export const expectUser = (email) => { expected = email; };
const theirs = (u) => u && (!expected || (u.email === expected && (u.role === 'admin' || u.client?.slug === openClient)));

// Every call from an open checklist names its client. Staff choose it that way. For a client's
// own person the server allows only theirs, so a login that has since moved can't mix two up.
let openClient = null;
export const slugOk = (slug) => /^[a-z0-9-]{1,60}$/.test(slug);
export const useClient = (slug) => { if (!slugOk(slug)) return false; openClient = slug; return true; };
export const clientHead = () => (openClient ? { 'X-Client': openClient } : {});
export const clientUrl = (path, slug = openClient) => (slug ? `${path}${path.includes('?') ? '&' : '?'}client=${encodeURIComponent(slug)}` : path);

const OFFLINE = "We can't reach the server. Check your signal and try again.";

// A page that was left open keeps running the version it started with. When he comes back to it
// and there is a newer one, load that, but only if nothing on the page would be lost.
let build = null, outdated = false;
const seen = (b) => { if (b) { build ??= b; outdated = b !== build; } };
const typing = () => !!document.querySelector('dialog[open]') || !!document.activeElement?.matches('input,textarea');
export const filledIn = () => [...document.querySelectorAll('input,textarea')].some((i) => !/^(checkbox|radio|hidden)$/.test(i.type) && i.value && !i.readOnly);
export function keepCurrent(calm, before = () => {}) {
  let away = 0, asking = false;
  const back = async (long) => {
    if (asking || !long) return;
    asking = true;
    try { await api('GET', '/api/me'); } catch { /* next time */ } finally { asking = false; }
    if (outdated && !document.hidden && calm() && !typing()) { before(); location.reload(); }
  };
  addEventListener('visibilitychange', () => { if (document.hidden) away = Date.now(); else back(Date.now() - away > 20000); });
  addEventListener('pageshow', (e) => back(e.persisted));
}

export async function me() {
  const r = await api('GET', '/api/me');
  csrf = r.csrf || '';
  return r.user;
}

// Sends one file in small pieces and gives back what the server made of it.
export async function sendBytes(path, name, blob) {
  let { id, offset, chunkBytes } = await api('POST', path, { name, size: blob.size }), tries = 0;
  for (;;) {
    try {
      const r = await api('PUT', `${path}/${encodeURIComponent(id)}?offset=${offset}`, blob.slice(offset, offset + chunkBytes), { timeout: 60000 });
      if (r.file) return r.file;
      offset = r.offset; tries = 0;
    } catch (e) {
      if (Number.isInteger(e.body?.offset) && tries++ < 5) { offset = e.body.offset; continue; }
      if (e.status !== 0 || tries++ > 3) throw e;
      await new Promise((r) => setTimeout(r, 1000 * tries));
      const r = await api('GET', `${path}/${encodeURIComponent(id)}`);
      if (r.file) return r.file;
      offset = r.offset;
    }
  }
}

// The token goes stale after logging in or out in another tab. If someone else is logged in
// now, stop: this person's words must never be saved under their name.
export async function renew(open = false) {
  const r = await api('GET', '/api/me');
  if (!open && !theirs(r.user)) throw new ApiError(401, 'auth', 'Please log in again.');
  csrf = r.csrf || '';
}

export async function api(method, path, body, { keepalive = false, again = true, timeout = 25000, client } = {}) {
  let res, data = null;
  const stop = new AbortController();
  const t = setTimeout(() => stop.abort(), timeout);
  try {
    const headers = client ? { 'X-Client': client } : clientHead();
    if (method !== 'GET') headers['X-CSRF'] = csrf;
    const raw = body instanceof Blob;
    if (body !== undefined) headers['Content-Type'] = raw ? 'application/octet-stream' : 'application/json';
    res = await fetch(path, { method, headers, keepalive, credentials: 'same-origin', signal: stop.signal, body: body === undefined || raw ? body : JSON.stringify(body) });
    seen(res.headers.get('X-Build'));
    if (res.status !== 204) data = await res.json().catch(() => null);
  } catch {
    throw new ApiError(0, 'offline', OFFLINE);
  } finally { clearTimeout(t); }
  if (res.ok) {
    if (data === null && res.status !== 204) throw new ApiError(0, 'bad_reply', OFFLINE);
    return data;
  }
  if (res.status === 403 && again && !keepalive && (method !== 'GET' || (openClient && data?.error === 'not_allowed'))) {
    await renew(/login|invite/.test(path));
    return api(method, path, body, { keepalive, again: false, timeout, client });
  }
  throw new ApiError(res.status, data?.error || 'error', data?.message || 'Something went wrong on our side. Please try again.', data);
}
