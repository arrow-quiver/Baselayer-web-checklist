import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { makeAuth } from './lib/auth.js';
import { openChecklist } from './lib/checklist.js';
import { openStore } from './lib/clients.js';
import { makePool } from './lib/db.js';
import { PAGE_CSP, toCsv, toHtml, toMarkdown, zipEntries, zipStream } from './lib/export.js';
import { makeSamples } from './lib/samples.js';
import { HttpError, dropRoot, iso, randomToken, readConfig } from './lib/util.js';

const MB = 1048576;
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json' };
const SECURITY = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; font-src 'self'; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()', 'X-Robots-Tag': 'noindex, nofollow',
};
const notFound = () => new HttpError(404, 'not_found', "We couldn't find that.");
const attachment = name => `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\%]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))}`;

function send(res, status, body, type = 'application/json; charset=utf-8', headers = {}) {
  const buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': buf.length, ...headers });
  res.end(res.req.method === 'HEAD' ? undefined : buf);
}

/**
 * Text bodies are held in memory until complete, so they get a budget: in bytes and in number, per person (or address,
 * before login) and in total. A stalled one is cut off. File chunks don't come through here: they go straight to disk.
 */
export function makeBodyReader({ each = 4 * MB, all = 48 * MB, many = 50, idle = 30e3, longest = 180e3 } = {}) {
  const held = new Map(); // key -> {bytes, n}
  let total = 0;
  const busy = () => new HttpError(503, 'busy', "It's very busy right now. Please try again in a few seconds.", { retryAfter: 3 });
  return async function readJson(req, key, max) {
    const mine = held.get(key) ?? held.set(key, { bytes: 0, n: 0 }).get(key);
    let size = 0, timer;
    const cut = () => req.destroy(new Error('stalled'));
    const deadline = setTimeout(cut, longest), chunks = [];
    mine.n++;
    try {
      if (mine.n > many) throw busy();
      timer = setTimeout(cut, idle);
      // destroyOnReturn:false keeps the socket alive so a refusal can still be sent.
      for await (const c of req.iterator({ destroyOnReturn: false })) {
        size += c.length; mine.bytes += c.length; total += c.length;
        if (size > max) throw new HttpError(413, 'too_big', 'That is too much text to send at once.');
        if (mine.bytes > each || total > all) throw busy();
        chunks.push(c);
        timer.refresh();
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* handled below */ }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'invalid', "We couldn't read that request.");
      return body;
    } finally {
      clearTimeout(timer); clearTimeout(deadline);
      mine.bytes -= size; total -= size;
      if (!--mine.n) held.delete(key);
    }
  };
}

export function createApp({ dataDir, publicDir = path.join(ROOT, 'public'), env = process.env, samplesFile = path.join(ROOT, 'config/samples.json'), limits = {} }) {
  const cfg = readConfig(env);
  const store = openStore(dataDir), { db } = store;
  const auth = makeAuth(db);
  const readRaw = makeBodyReader(limits.bodies);
  publicDir = fs.realpathSync(publicDir);
  const pages = crypto.createHash('sha256');
  for (const f of fs.readdirSync(publicDir, { recursive: true }).sort()) {
    const full = path.join(publicDir, f);
    if (fs.statSync(full).isFile()) pages.update(`${f}\0`).update(fs.readFileSync(full));
  }
  const build = pages.digest('hex').slice(0, 12);

  // ---- request helpers ----
  const cookieOf = req => Object.fromEntries((req.headers.cookie ?? '').split(';').map(c => c.trim().split('=')).filter(p => p.length === 2));
  const setCookie = (res, name, value, maxAge) =>
    res.appendHeader('Set-Cookie', `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${cfg.secure ? '; Secure' : ''}`);
  const csrfFor = id => crypto.createHmac('sha256', db.meta('secret')).update(id).digest('base64url');

  function clientIp(req) {
    // The last entry is the one our own proxy added; earlier ones can be made up by the caller.
    const fwd = cfg.trustProxy && (req.headers['x-forwarded-for'] ?? '').split(',').pop().trim();
    const ip = (net.isIP(fwd || '') ? fwd : req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
    if (!net.isIPv6(ip)) return ip;
    const [a, b] = ip.split('%')[0].split('::'); // one home or phone owns a whole /64
    const left = a ? a.split(':') : [], right = b ? b.split(':') : [];
    const full = b === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
    return full.slice(0, 4).map(h => parseInt(h, 16).toString(16)).join(':');
  }

  function checkCsrf(ctx) {
    const { origin, host, 'sec-fetch-site': site, 'x-csrf': given } = ctx.req.headers;
    const fail = () => { throw new HttpError(403, 'csrf', 'This page is out of date. Please refresh and try again.'); };
    if (site && site !== 'same-origin') fail();
    if (origin !== undefined) {
      const same = cfg.originSet ? origin === cfg.origin : origin === `http://${host}` || origin === `https://${host}`;
      if (!same && !(origin === 'null' && site === 'same-origin')) fail();
    }
    const bound = ctx.user ? `s:${ctx.cookies.sid}` : ctx.cookies.anon ? `a:${ctx.cookies.anon}` : fail();
    const want = Buffer.from(csrfFor(bound)), got = Buffer.from(String(given ?? ''));
    if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) fail();
  }

  // A browser that has logged in before carries proof of it, so it can go first when strangers flood the login.
  // It opens nothing by itself.
  const deviceOf = ({ dev }) => { const id = dev?.split('.')[0]; return id && dev === `${id}.${csrfFor(`d:${id}`)}` ? id : null; };

  function logIn(ctx, userId) {
    if (ctx.cookies.sid) auth.endSession(ctx.cookies.sid);
    const sid = auth.startSession(userId);
    setCookie(ctx.res, 'sid', sid, 30 * 86400);
    setCookie(ctx.res, 'dev', `${userId}.${csrfFor(`d:${userId}`)}`, 365 * 86400);
    send(ctx.res, 200, { user: publicUser(auth.session(sid).user), csrf: csrfFor(`s:${sid}`) });
  }

  // ---- whose checklist ----
  const disk = { reserved: 0 };
  const samples = makeSamples({ db, dataDir, cfg, disk, file: samplesFile });
  const open = new Map(); // client id -> its opened checklist; one each, as upload limits live in memory
  const pool = makePool(limits.databases ?? 50); // checklists stay, their database files are closed when idle
  const checklistOf = client => open.get(client.id) ?? open.set(client.id, openChecklist(store.dirOf(client.id), client.form, cfg, disk, samples, pool)).get(client.id);

  /**
   * The one place that decides which client a request is about.
   * Client users: always the client on their own user row. Staff: the one they name.
   */
  function pickClient({ req, query, user, byLink }) {
    const header = req.headers['x-client'], link = query.get('client') ?? undefined;
    if (user.role !== 'admin') {
      const own = store.byId(user.client_id);
      if ([header, link].some(s => s !== undefined && s !== own.slug)) throw new HttpError(403, 'not_allowed', "You don't have access to that.");
      return own;
    }
    const slug = header ?? (byLink ? link : undefined);
    if (!slug) throw new HttpError(400, 'client_required', 'Please choose a client first.');
    if (byLink && link !== undefined && link !== slug) throw new HttpError(400, 'invalid', 'The request names two different clients.');
    const client = store.bySlug(slug);
    if (!client) throw new HttpError(404, 'not_found', "We couldn't find that client.");
    return client;
  }
  /** May this person still do this? Sessions, roles and clients can change while a body is on its way. */
  function stillAllowed({ cookies, client, user: before, who }) {
    const { user } = auth.session(cookies.sid);
    if (!user || user.id !== before.id || (who.startsWith('staff') && user.role !== 'admin')) return false;
    if (!client) return true;
    const now = store.byId(client.id);
    return !!now && !now.archived_at && (user.role === 'admin' || user.client_id === client.id);
  }
  /**
   * Every write by a logged-in person goes through here: the check and the change are one transaction on the registry,
   * so nobody, not even the command line, can disable, move or archive them in between.
   */
  const write = (ctx, change) => db.tx(() => {
    if (!stillAllowed(ctx)) throw new HttpError(401, 'login_required', 'Please log in again.');
    return change();
  });
  const readJson = (ctx, max = 16384) => readRaw(ctx.req, ctx.user ? `u${ctx.user.id}` : clientIp(ctx.req), max);
  const fileName = ({ client }, what) => `${client.name.replace(/[<>:"|?*/\\]/g, ' ').replace(/^[. ]+|[. ]+$/g, '') || client.slug} ${what}`;
  const offsetOf = query => {
    const at = query.get('offset') ?? '';
    if (!/^\d{1,15}$/.test(at)) throw new HttpError(400, 'invalid', 'The offset is missing.');
    return Number(at);
  };
  const publicUser = u => {
    const c = u.client_id && store.byId(u.client_id);
    return { name: u.name, email: u.email, role: u.role, client: c ? { slug: c.slug, name: c.name, welcome: c.welcome } : null };
  };
  const overview = ({ client, list }) => ({ ...list.overview(client.name), client: { slug: client.slug, name: client.name, welcome: client.welcome },
    users: auth.listUsers(client.id) });
  const clientRow = c => {
    let sum;
    try { sum = checklistOf(store.byId(c.id)).summary(); } catch (e) { // one damaged folder must not hide the other clients
      console.error(e);
      sum = { progress: { done: 0, total: 0 }, files: 0, finishedAt: null, status: 'not_started', lastActivity: null, broken: true };
    }
    return { slug: c.slug, name: c.name, welcome: c.welcome, createdAt: iso(c.created_at), archivedAt: iso(c.archived_at), ...sum,
      users: Number(db.get('SELECT COUNT(*) n FROM users WHERE client_id=?', c.id).n) };
  };
  const inviteReply = ({ token, expires, user }) => ({ link: `${cfg.origin}/invite/${token}`, expiresAt: iso(expires), user });

  /** How many clients have each sample picked. strict: fail if a client can't be read, as then nobody knows. */
  const pickCounts = strict => {
    const n = new Map();
    for (const c of store.all()) {
      try { for (const id of checklistOf(store.byId(c.id)).picks()) n.set(id, (n.get(id) ?? 0) + 1); } catch (e) {
        if (strict) throw e;
        console.error(e);
      }
    }
    return n;
  };
  const sampleRow = (id, counts = pickCounts()) => samples.staffView(samples.get(id), counts);

  async function sendFile(ctx, files, id, inline = ctx.query.get('preview') === '1') {
    const f = files.get(id);
    const fh = f && await fsp.open(files.pathOf(f.id)).catch(() => null);
    if (!fh) throw notFound();
    if (inline && !f.previewable) { await fh.close(); throw new HttpError(404, 'not_found', 'There is no preview for this file.'); }
    ctx.res.writeHead(200, {
      'Content-Type': inline ? f.mime : 'application/octet-stream', 'Content-Length': f.size,
      'Content-Disposition': inline ? 'inline' : attachment(f.name),
      'Content-Security-Policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
    });
    if (ctx.req.method === 'HEAD') { await fh.close(); return ctx.res.end(); }
    await pipeline(fh.createReadStream(), ctx.res);
  }

  // ---- routes: [method, path, who may call it, handler]. Anything but GET also needs CSRF. ----
  // any: everyone. user: anyone logged in. client: a client user, or staff who named a client; ctx.client and ctx.list are that client's.
  // link: the same, and staff may name the client in the address. staff: no client needed.
  // staff-client, staff-link: staff only, about one client.
  const routes = [
    ['GET', /^\/api\/me$/, 'any', ({ user, cookies, res }) => {
      let id = user ? `s:${cookies.sid}` : cookies.anon && `a:${cookies.anon}`;
      if (!id) { const anon = randomToken(); setCookie(res, 'anon', anon, 30 * 86400); id = `a:${anon}`; }
      send(res, 200, { user: user ? publicUser(user) : null, csrf: csrfFor(id) });
    }],
    ['POST', /^\/api\/login$/, 'any', async ctx => {
      const { email, password } = await readJson(ctx);
      logIn(ctx, await auth.login(email, password, clientIp(ctx.req), deviceOf(ctx.cookies)));
    }],
    ['POST', /^\/api\/logout$/, 'any', ({ cookies, res }) => {
      if (cookies.sid) auth.endSession(cookies.sid);
      setCookie(res, 'sid', '', 0);
      send(res, 200, { ok: true });
    }],
    ['GET', /^\/api\/invite\/([\w-]{1,100})$/, 'any', ({ res, args }) => {
      const { name, email, client_name: client } = auth.findInvite(args[0]);
      send(res, 200, { name, email, client: client ? { name: client } : null });
    }],
    ['POST', /^\/api\/invite$/, 'any', async ctx => {
      const { token, password, email } = await readJson(ctx);
      logIn(ctx, await auth.acceptInvite(token, password, clientIp(ctx.req), email));
    }],

    ['GET', /^\/api\/form$/, 'client', ({ res, client: { slug, name, welcome }, list }) =>
      send(res, 200, { ...list.state(name), client: { slug, name, welcome } })],
    ['PATCH', /^\/api\/answers$/, 'client', async ctx => {
      const { changes } = await readJson(ctx, 512 * 1024);
      send(ctx.res, 200, write(ctx, () => ctx.list.save(changes, ctx.user)));
    }],
    ['POST', /^\/api\/uploads$/, 'client', async ctx => {
      const { slot, name, size } = await readJson(ctx);
      if (!ctx.list.form.isSlot(slot)) throw new HttpError(400, 'invalid', "We don't know where that file belongs.");
      send(ctx.res, 201, await ctx.list.files.start({ slot, name, size, user: ctx.user, stillAllowed: () => stillAllowed(ctx) }));
    }],
    ['PUT', /^\/api\/uploads\/(\w{1,64})$/, 'client', async ctx => {
      const { size, ...result } = await ctx.list.files.append(ctx.args[0], offsetOf(ctx.query), ctx.user, ctx.req, () => stillAllowed(ctx));
      send(ctx.res, 200, result);
    }],
    ['GET', /^\/api\/uploads\/(\w{1,64})$/, 'client', ({ res, args, user, list }) => send(res, 200, list.files.status(args[0], user))],
    ['DELETE', /^\/api\/uploads\/(\w{1,64})$/, 'client', async ({ res, args, user, list }) => {
      await list.files.cancel(args[0], user);
      send(res, 200, { ok: true });
    }],
    ['GET', /^\/api\/files\/(\w{1,64})$/, 'link', ctx => sendFile(ctx, ctx.list.files, ctx.args[0])],
    ['DELETE', /^\/api\/files\/(\w{1,64})$/, 'client', async ctx => {
      const { res, args, list } = ctx;
      if (!await write(ctx, () => list.files.remove(args[0]))) throw notFound();
      list.touch();
      send(res, 200, { ok: true });
    }],
    ['POST', /^\/api\/submit$/, 'client', ctx => send(ctx.res, 200, write(ctx, () => ctx.list.submit()))],

    ['GET', /^\/api\/admin\/clients$/, 'staff', ({ res }) => send(res, 200, { clients: store.all().map(clientRow) })],
    ['GET', /^\/api\/admin\/flags$/, 'staff', ({ res }) => send(res, 200, store.template.flags)],
    ['POST', /^\/api\/admin\/clients$/, 'staff', async ctx => {
      const { name, welcome, flags, locations, person } = await readJson(ctx, 65536);
      const somebody = person?.name || person?.email;
      const { slug, extra } = write(ctx, () => store.create({ name, welcome, flags, locations }, clientId =>
        somebody && inviteReply(auth.createInvite({ name: person.name, email: person.email, role: 'client', clientId }))));
      send(ctx.res, 201, { slug, ...(extra && { link: extra.link, expiresAt: extra.expiresAt }) });
    }],
    ['PATCH', /^\/api\/admin\/clients\/([a-z0-9-]{1,60})$/, 'staff', async ctx => {
      const changes = await readJson(ctx), client = store.bySlug(ctx.args[0]);
      if (!client) throw notFound();
      write(ctx, () => store.update(client, changes));
      send(ctx.res, 200, { client: clientRow(store.byId(client.id)) });
    }],
    ['GET', /^\/api\/admin\/staff$/, 'staff', ({ res }) => send(res, 200, { staff: auth.listUsers(null) })],
    ['POST', /^\/api\/admin\/staff$/, 'staff', async ctx => {
      const { name, email } = await readJson(ctx);
      send(ctx.res, 201, inviteReply(write(ctx, () => auth.createInvite({ name, email, role: 'admin' }))));
    }],
    ['POST', /^\/api\/admin\/users\/(\d{1,9})\/disable$/, 'staff', ctx => {
      const { req, res, args, user } = ctx;
      const id = Number(args[0]), target = db.get('SELECT * FROM users WHERE id=?', id), slug = req.headers['x-client'];
      if (!target || (slug !== undefined && target.role === 'client' && store.bySlug(slug)?.id !== target.client_id)) throw notFound();
      if (id === user.id) throw new HttpError(400, 'invalid', "You can't switch off your own account.");
      write(ctx, () => auth.disable(id));
      send(res, 200, { ok: true });
    }],

    ['GET', /^\/api\/samples\/(\w{1,64})$/, 'user', ctx => {
      const s = samples.get(ctx.args[0]);
      if (!s?.uploaded) throw notFound();
      return sendFile(ctx, samples.files, ctx.query.get('thumb') === '1' ? s.thumb_id : s.id, true);
    }],
    ['GET', /^\/api\/admin\/samples$/, 'staff', ({ res }) => {
      const counts = pickCounts();
      send(res, 200, { samples: samples.all().map(s => samples.staffView(s, counts)) });
    }],
    ['POST', /^\/api\/admin\/samples\/uploads$/, 'staff', async ctx => {
      const { name, size } = await readJson(ctx);
      send(ctx.res, 201, await samples.startUpload({ name, size, user: ctx.user, stillAllowed: () => stillAllowed(ctx) }));
    }],
    ['PUT', /^\/api\/admin\/samples\/uploads\/(\w{1,64})$/, 'staff', async ctx => {
      const { size, ...result } = await samples.files.append(ctx.args[0], offsetOf(ctx.query), ctx.user, ctx.req, () => stillAllowed(ctx));
      send(ctx.res, 200, result);
    }],
    ['GET', /^\/api\/admin\/samples\/uploads\/(\w{1,64})$/, 'staff', ({ res, args, user }) => send(res, 200, samples.files.status(args[0], user))],
    ['DELETE', /^\/api\/admin\/samples\/uploads\/(\w{1,64})$/, 'staff', async ({ res, args, user }) => {
      await samples.files.cancel(args[0], user);
      send(res, 200, { ok: true });
    }],
    ['POST', /^\/api\/admin\/samples$/, 'staff', async ctx => {
      const { id, fresh } = await samples.create(await readJson(ctx), change => write(ctx, change));
      send(ctx.res, fresh ? 201 : 200, { sample: sampleRow(id) });
    }],
    ['PATCH', /^\/api\/admin\/samples\/([\w-]{1,64})$/, 'staff', async ctx => {
      const changes = await readJson(ctx), [id] = ctx.args;
      if (!samples.get(id)) throw notFound();
      write(ctx, () => samples.update(id, changes));
      send(ctx.res, 200, { sample: sampleRow(id) });
    }],
    ['DELETE', /^\/api\/admin\/samples\/([\w-]{1,64})$/, 'staff', async ctx => {
      const { res, args } = ctx, s = samples.get(args[0]);
      if (!s) throw notFound();
      if (!s.uploaded) throw new HttpError(400, 'invalid', "Built-in samples can't be deleted. Hide it instead.");
      const picked = pickCounts(true).get(s.id) ?? 0;
      if (picked) throw new HttpError(409, 'in_use', `${picked === 1 ? 'A client has' : `${picked} clients have`} picked this one. Hide it instead.`, { picked });
      await write(ctx, () => samples.remove(s)); // the row goes before the first wait, so nobody can pick it in between
      send(res, 200, { ok: true });
    }],

    ['GET', /^\/api\/admin\/overview$/, 'staff-client', ctx => send(ctx.res, 200, overview(ctx))],
    ['GET', /^\/api\/admin\/history$/, 'staff-client', ({ res, query, list }) => send(res, 200, list.history(query.get('field') ?? ''))],
    ['POST', /^\/api\/admin\/invites$/, 'staff-client', async ctx => {
      const { name, email, user, role = 'client' } = await readJson(ctx);
      if (role !== 'client') throw new HttpError(400, 'invalid', 'Staff are added under Staff accounts.');
      send(ctx.res, 201, inviteReply(write(ctx, () => auth.createInvite({ name, email, role, userId: user, clientId: ctx.client.id }))));
    }],
    ['GET', /^\/api\/admin\/answers\.html$/, 'staff-link', ctx =>
      send(ctx.res, 200, toHtml(overview(ctx)), 'text/html; charset=utf-8', { 'Content-Security-Policy': PAGE_CSP })],
    ['GET', /^\/api\/admin\/export\.md$/, 'staff-link', ctx =>
      send(ctx.res, 200, toMarkdown(overview(ctx)), 'text/markdown; charset=utf-8', { 'Content-Disposition': attachment(fileName(ctx, 'answers.md')) })],
    ['GET', /^\/api\/admin\/export\.csv$/, 'staff-link', ctx =>
      send(ctx.res, 200, toCsv(overview(ctx)), 'text/csv; charset=utf-8', { 'Content-Disposition': attachment(fileName(ctx, 'answers.csv')) })],
    ['GET', /^\/api\/admin\/files\.zip$/, 'staff-link', async ctx => {
      ctx.res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': attachment(fileName(ctx, 'files.zip')) });
      if (ctx.req.method === 'HEAD') return ctx.res.end();
      await pipeline(Readable.from(zipStream(zipEntries(overview(ctx), ctx.list.files)), { objectMode: false }), ctx.res);
    }],
  ];

  async function api(ctx) {
    const method = ctx.req.method === 'HEAD' ? 'GET' : ctx.req.method;
    const route = routes.find(([m, re]) => m === method && re.test(ctx.path));
    if (!route) throw notFound();
    const [, re, who, handler] = route;
    ctx.who = who;
    ctx.args = re.exec(ctx.path).slice(1);
    ctx.cookies = cookieOf(ctx.req);
    const { user, renewed } = auth.session(ctx.cookies.sid);
    ctx.user = user;
    if (renewed) setCookie(ctx.res, 'sid', ctx.cookies.sid, 30 * 86400);
    if (who !== 'any' && !user) throw new HttpError(401, 'login_required', 'Please log in again.');
    if (method !== 'GET') checkCsrf(ctx);
    if (who.startsWith('staff') && user.role !== 'admin') throw new HttpError(403, 'not_allowed', "You don't have access to that.");
    if (!['any', 'user', 'staff'].includes(who)) {
      ctx.byLink = who.endsWith('link');
      ctx.client = pickClient(ctx);
      if (method !== 'GET' && ctx.client.archived_at) throw new HttpError(409, 'archived', 'This client is archived. Restore it to make changes.');
      ctx.list = checklistOf(ctx.client);
    }
    await handler(ctx);
  }

  async function serveStatic({ req, res, path: urlPath }) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw notFound();
    let name;
    try { name = decodeURIComponent(urlPath); } catch { throw notFound(); }
    if (/[\0\\]/.test(name) || name.split('/').some(p => p.startsWith('.'))) throw notFound();
    if (/^\/admin\/?$/.test(name)) name = '/admin.html';
    else if (!path.extname(name) || name.startsWith('/invite/')) name = '/index.html';
    const type = MIME[path.extname(name).toLowerCase()];
    const file = type && await fsp.realpath(path.join(publicDir, name)).catch(() => null);
    if (!file?.startsWith(publicDir + path.sep)) throw notFound();
    const fh = await fsp.open(file).catch(() => { throw notFound(); });
    try {
      const st = await fh.stat();
      if (!st.isFile()) throw notFound();
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size });
      if (req.method === 'HEAD') return res.end();
      await pipeline(fh.createReadStream({ autoClose: false }), res);
    } finally { await fh.close(); }
  }

  const server = http.createServer({ requestTimeout: 300e3, headersTimeout: 30e3 }, async (req, res) => {
    for (const [k, v] of Object.entries(SECURITY)) res.setHeader(k, v);
    if (cfg.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    res.setHeader('Cache-Control', 'no-store'); // browsers keep no copy of anything, so every visit gets the newest
    res.setHeader('X-Build', build); // lets a page that was left open see that it is old
    const [urlPath, qs = ''] = req.url.split(/\?(.*)/s);
    const ctx = { req, res, path: urlPath, query: new URLSearchParams(qs) };
    try {
      if (urlPath === '/healthz') { db.get('SELECT 1'); return send(res, 200, 'ok', 'text/plain'); }
      await (urlPath.startsWith('/api/') || urlPath === '/api' ? api(ctx) : serveStatic(ctx));
    } catch (e) {
      const known = e instanceof HttpError;
      if (!known && !req.destroyed && !res.destroyed) console.error(req.method, urlPath.replace(/invite\/.*/, 'invite/...'), e);
      if (res.headersSent || res.destroyed) return res.destroy();
      if (!known) e = new HttpError(500, 'server', 'Something went wrong on our side. Please try again.');
      const unread = !req.complete;
      send(res, e.status, { error: e.code, message: e.message, ...e.extra }, undefined,
        { ...(e.extra.retryAfter && { 'Retry-After': e.extra.retryAfter }), ...(unread && { Connection: 'close' }) });
      // Discard the rest of a refused body for a moment, so the browser gets to read the reply.
      if (unread) { req.on('error', () => {}).resume(); setTimeout(() => req.socket.destroy(), 10e3).unref(); }
    }
  });
  server.timeout = 120e3; // idle connections
  /** Lets go of clients removed from the command line: an open file would keep its data on the disk. */
  const letGo = () => { for (const [id, list] of open) if (!store.byId(id)) { open.delete(id); list.close(); } };
  const sweep = async () => {
    letGo();
    await samples.sweep();
    for (const list of [...open.values()]) await list.files.sweep();
  };
  const letGoTimer = setInterval(() => { try { letGo(); } catch (e) { console.error(e); } }, 15e3).unref();
  const sweeper = setInterval(() => sweep().catch(console.error), 3600e3).unref();

  return {
    server, store, db, auth, cfg, sweep, letGo, pool,
    checklist: slug => checklistOf(store.bySlug(slug)),
    /**
     * Login links to print at startup: [{name, email, link}]. STAFF: once, while there are no staff accounts at all.
     * ADMIN_EMAIL: a fresh one at every start until somebody on the staff has set a password.
     */
    firstLinks() {
      const list = [], add = (name, email) => list.push({ name, email, link: inviteReply(auth.createInvite({ name, email, role: 'admin', force: true })).link });
      db.tx(() => {
        if (!db.get("SELECT 1 FROM users WHERE role='admin'")) cfg.staff.forEach(p => add(p.name, p.email));
        const { ADMIN_EMAIL: email, ADMIN_NAME: name } = env;
        if (email && !list.some(p => p.email === email.trim().toLowerCase()) && !db.get("SELECT 1 FROM users WHERE role='admin' AND pass IS NOT NULL AND disabled=0")) add(name || 'Admin', email);
      });
      return list;
    },
    close: (graceMs = 8000) => new Promise(resolve => {
      clearInterval(sweeper); clearInterval(letGoTimer);
      const force = setTimeout(() => server.closeAllConnections(), graceMs);
      server.close(() => { clearTimeout(force); setTimeout(() => { for (const list of open.values()) list.close(); db.close(); resolve(); }, 100); });
      server.closeIdleConnections();
    }),
  };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dataDir = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
  let app;
  try {
    dropRoot(process.env, dataDir);
    app = createApp({ dataDir });
  } catch (e) {
    console.error(`Could not start: ${e.message}`);
    process.exit(1);
  }
  app.server.listen(app.cfg.port, () => {
    console.log(`BaseLayer website checklist running on port ${app.cfg.port}, for ${app.cfg.origin}`);
    if (app.cfg.trustProxy) console.log('TRUST_PROXY=1: only safe behind exactly one proxy that appends X-Forwarded-For. '
      + 'Never publish this port directly, or login limits can be dodged.');
    const links = app.firstLinks();
    if (links.length) console.log(`No staff yet. Each person sets a password with their own link (works once, for 7 days):\n${links.map(p => `${p.name} <${p.email}>\n${p.link}`).join('\n')}`);
  });
  let stopping = false;
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    await app.close();
    process.exit(0);
  });
}
