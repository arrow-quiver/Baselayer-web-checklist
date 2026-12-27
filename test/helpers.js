import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server.js';

export const PASSWORD = 'correct horse battery';
export const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(50, 7)]);

/** Boots a fresh app in a temp folder. Each test file uses its own port. */
export async function boot(port, env = {}, limits) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-test-'));
  const publicDir = path.join(dataDir, 'public');
  fs.mkdirSync(publicDir);
  fs.writeFileSync(path.join(publicDir, 'index.html'), 'INDEX');
  fs.writeFileSync(path.join(publicDir, 'admin.html'), 'ADMIN');
  fs.writeFileSync(path.join(publicDir, 'app.js'), '1');
  fs.symlinkSync('/etc/hostname', path.join(publicDir, 'leak.txt'));
  const base = `http://localhost:${port}`;
  const app = createApp({ dataDir, publicDir, limits, samplesFile: path.join(import.meta.dirname, 'samples.fixture.json'), env: { PORT: String(port), BASE_URL: base, ...env } });
  await new Promise(r => app.server.listen(port, r));
  const t = {
    app, base, dataDir, list: app.checklist('vape-oasis'), uploads: path.join(app.store.dirOf(app.store.bySlug('vape-oasis').id), 'uploads'),
    client: () => new Client(base),
    invite: (email, role = 'client', name = 'Billy', slug = 'vape-oasis') =>
      app.auth.createInvite({ email, name, role, clientId: role === 'client' ? app.store.bySlug(slug).id : null }).token,
    /** Staff look at Vape Oasis unless .slug is changed. */
    async loggedIn(email = 'billy@example.com', role = 'client', slug = 'vape-oasis') {
      const c = t.client();
      const r = await c.post('/api/invite', { token: t.invite(email, role, 'Billy', slug), password: PASSWORD });
      if (r.status !== 200) throw new Error(`login failed: ${JSON.stringify(r)}`);
      if (role === 'admin') c.slug = slug;
      return c;
    },
    async stop() { await app.close(200); fs.rmSync(dataDir, { recursive: true, force: true }); },
  };
  return t;
}

export class Client {
  constructor(base) { this.base = base; this.slug = null; this.cookies = {}; this.csrf = null; }
  async raw(method, url, { body, headers = {}, ...opts } = {}) {
    const res = await fetch(this.base + url, { method, body, redirect: 'manual', ...opts,
      headers: { cookie: Object.entries(this.cookies).map(p => p.join('=')).join('; '), ...(this.slug && { 'X-Client': this.slug }), ...headers } });
    for (const c of res.headers.getSetCookie()) { const [, k, v] = /^(\w+)=([^;]*)/.exec(c); this.cookies[k] = v; }
    return res;
  }
  async json(method, url, body, headers = {}) {
    if (method !== 'GET' && !this.csrf) this.csrf = (await (await this.raw('GET', '/api/me')).json()).csrf;
    const isBytes = Buffer.isBuffer(body);
    const res = await this.raw(method, url, { body: body === undefined || isBytes ? body : JSON.stringify(body), headers: { 'X-CSRF': this.csrf, ...headers } });
    const data = await res.json();
    if (data.csrf) this.csrf = data.csrf;
    return { status: res.status, headers: res.headers, ...data, data };
  }
  get(url) { return this.json('GET', url); }
  post(url, body, headers) { return this.json('POST', url, body, headers); }
  patch(changes) { return this.json('PATCH', '/api/answers', { changes }); }
  put(id, offset, body) { return this.json('PUT', `/api/uploads/${id}?offset=${offset}`, body); }
  /** Whole upload, chunk by chunk. Returns the file with status 201, or the first refusal. */
  async upload(name, body, slot = 'f_logo') {
    const u = await this.post('/api/uploads', { slot, name, size: body.length });
    if (u.status !== 201) return u;
    for (let at = 0; ;) {
      const r = await this.put(u.id, at, body.subarray(at, at + u.chunkBytes));
      if (r.status !== 200) return r;
      if (r.file) return { status: 201, ...r.file };
      at = r.offset;
    }
  }
}
