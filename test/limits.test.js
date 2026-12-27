import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { makeQueue } from '../lib/auth.js';
import { openStore } from '../lib/clients.js';
import { zipName } from '../lib/export.js';
import { boot, Client, PASSWORD, PNG } from './helpers.js';

const wait = ms => new Promise(r => setTimeout(r, ms));
const count = list => list.reduce((n, x) => ({ ...n, [x]: (n[x] ?? 0) + 1 }), {});
/** Sends headers and part of a body, then hands over control. */
const half = (port, c, method, url, body, { sent = 5, headers = {}, length } = {}) => {
  let done;
  const status = new Promise(r => { done = r; });
  const req = http.request({ port, method, path: url, agent: false, headers: { cookie: Object.entries(c.cookies).map(p => p.join('=')).join('; '), 'X-CSRF': c.csrf ?? '', ...(c.slug && { 'X-Client': c.slug }), 'Content-Length': length ?? Buffer.byteLength(body), ...headers } },
    res => { let t = ''; res.on('data', d => { t += d; }).on('end', () => done([res.statusCode, t])).on('error', () => {}); });
  req.on('error', () => done(['cut']));
  req.write(body.slice(0, sent));
  return { status, finish: () => req.end(body.slice(sent)), req };
};

test('the hashing queue: two at a time, a cap per address, and room for others when full', async () => {
  const q = makeQueue({ running: 2, waiting: 5, perKey: 4 });
  let now = 0, most = 0;
  const job = async () => { most = Math.max(most, ++now); await wait(10); now--; };
  const flood = await Promise.allSettled(Array.from({ length: 20 }, () => q('a', job)));
  assert.deepEqual([flood.filter(r => r.status === 'fulfilled').length, most], [4, 2]);
  const many = Array.from({ length: 30 }, (_, i) => q(`k${i}`, job)); // one each: the queue itself is full
  const got = await Promise.allSettled(many);
  assert.equal(got.filter(r => r.status === 'fulfilled').length, 7);
  assert.ok(got.filter(r => r.status === 'rejected').every(r => r.reason.status === 503 && r.reason.code === 'busy' && r.reason.extra.retryAfter));
  const strangers = Array.from({ length: 30 }, (_, i) => q(`s${i}`, job).catch(() => {})), trusted = [1, 2, 3].map(i => q(`t${i}`, job, true)), more = Array.from({ length: 30 }, (_, i) => q(`m${i}`, job).catch(() => {}));
  assert.equal((await Promise.allSettled(trusted)).filter(r => r.status === 'fulfilled').length, 3); // never pushed out
  await Promise.all([...strangers, ...more]);
  await q('a', job); // and it recovers
});

test('H2: a flood on one login link is refused, and everyone else still gets in quickly', async context => {
  const t = await boot(4114, { TRUST_PROXY: '1' });
  context.after(() => t.stop());
  const from = ip => ({ 'X-Forwarded-For': ip });
  const billy = await t.loggedIn(), sam = t.invite('sam@example.com');
  for (const spread of [() => '7.7.7.7', i => `7.7.${i >> 8}.${i & 255}`]) { // from one address, then from hundreds
    const c = t.client(), token = t.invite('evil@example.com');
    await c.get('/api/me'); c.csrf = (await c.get('/api/me')).csrf;
    const flood = Array.from({ length: 400 }, (_, i) => c.raw('POST', '/api/invite', { body: JSON.stringify({ token, password: PASSWORD }), headers: { 'X-CSRF': c.csrf, ...from(spread(i)) } }).then(async r => { await r.arrayBuffer(); return r.status; }));
    await wait(30);
    const at = Date.now();
    assert.equal((await billy.get('/api/form')).status, 200);
    assert.equal((await t.client().post('/api/login', { email: 'billy@example.com', password: PASSWORD }, from('9.9.9.9'))).status, 200);
    assert.ok(Date.now() - at < 5000, `${Date.now() - at} ms`);
    const codes = count(await Promise.all(flood));
    // The first one through uses the link up; a handful wait beside it; the rest never reach the slow hash.
    assert.ok(codes[200] === 1 && codes[200] + (codes[410] ?? 0) + (codes[429] ?? 0) === 400, JSON.stringify(codes));
  }
  assert.equal((await t.client().post('/api/invite', { token: sam, password: PASSWORD }, from('9.9.9.9'))).status, 200);
});

test('H2: one link reaches the slow hash at most six times, one address thirty, and bad links never', async context => {
  const t = await boot(4114);
  context.after(() => t.stop());
  const tally = async calls => count((await Promise.allSettled(calls)).map(r => (r.status === 'fulfilled' ? 200 : r.reason.status)));
  const one = t.invite('one@example.com');
  assert.deepEqual(await tally(Array.from({ length: 50 }, (_, i) => t.app.auth.acceptInvite(one, PASSWORD, `ip${i}`))), { 200: 1, 410: 5, 429: 44 });
  const links = Array.from({ length: 40 }, (_, i) => t.invite(`n${i}@example.com`));
  const same = await tally(links.map(l => t.app.auth.acceptInvite(l, PASSWORD, 'same')));
  assert.ok(same[200] === 10 && same[200] + same[503] + same[429] === 40, JSON.stringify(same)); // ten at a time per address
  assert.equal(await t.app.auth.acceptInvite(links[39], PASSWORD, 'other') > 0, true);
  assert.deepEqual(await tally(Array.from({ length: 200 }, () => t.app.auth.acceptInvite('nope', PASSWORD, 'x'))), { 404: 200 });
});

test('H2: during a login flood from hundreds of addresses, his own browser and a new login link still work', async context => {
  const t = await boot(4114, { TRUST_PROXY: '1' });
  context.after(() => t.stop());
  const billy = await t.loggedIn(), link = t.invite('new@example.com');
  await billy.post('/api/logout'); await billy.get('/api/me');
  let on = true, floods = 0, refused = 0;
  const c = t.client();
  await c.get('/api/me'); c.csrf = (await c.get('/api/me')).csrf;
  const attack = Promise.all(Array.from({ length: 150 }, async (_, i) => {
    for (let n = 0; on; n++) {
      const r = await c.raw('POST', '/api/login', { body: JSON.stringify({ email: `x${i}@example.com`, password: 'guess' }), headers: { 'X-CSRF': c.csrf, 'X-Forwarded-For': `8.${i}.${n >> 8}.${n & 255}` } });
      await r.arrayBuffer(); floods++; if (r.status === 503) { refused++; await wait(20); }
    }
  }));
  await wait(200);
  const ip = { 'X-Forwarded-For': '9.9.9.9' }, login = await billy.post('/api/login', { email: 'billy@example.com', password: PASSWORD }, ip), joined = await t.client().post('/api/invite', { token: link, password: PASSWORD }, ip);
  billy.cookies.dev = billy.cookies.dev.replace(/^\d+/, '999'); // a made-up proof is worth nothing, and doesn't break anything
  await billy.get('/api/me');
  on = false;
  await attack;
  assert.deepEqual([login.status, joined.status], [200, 200]);
  assert.ok(refused > 0 && floods > refused);
});

test('M1: someone switched off, or no longer staff, while their request is on its way can change nothing', async context => {
  const t = await boot(4115);
  context.after(() => t.stop());
  const db = t.app.db, sample = async who => { // two finished uploads, ready to become a sample
    const ids = [];
    for (let n = 0; n < 2; n++) { const u = await who.post('/api/admin/samples/uploads', { name: 'a.png', size: 33 }); const b = Buffer.alloc(33); Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(b); b.writeUInt32BE(9, 16); b.writeUInt32BE(9, 20); await who.json('PUT', `/api/admin/samples/uploads/${u.id}?offset=0`, b); ids.push(u.id); }
    return ids;
  };
  await t.loggedIn('boss@example.com', 'admin');
  const all = () => JSON.stringify([db.all('SELECT id,email,role FROM users ORDER BY id'), db.all('SELECT hash,used_at FROM invites WHERE used_at IS NULL'), db.all('SELECT slug,name,archived_at FROM clients'), db.all('SELECT * FROM samples'), t.list.db.all('SELECT * FROM answers'), db.all('SELECT id FROM files')]);
  const idOf = email => db.get('SELECT id FROM users WHERE email=?', email).id;
  const ways = { disabled: id => t.app.auth.disable(id), demoted: id => db.run("UPDATE users SET role='client',client_id=(SELECT id FROM clients LIMIT 1) WHERE id=?", id) };
  for (const [way, revoke] of Object.entries(ways)) {
    const ex = await t.loggedIn(`${way}@example.com`, 'admin'), [image, thumb] = await sample(ex);
    const waiting = [['POST', '/api/admin/staff', { name: 'Evil', email: 'evil@example.com' }], ['POST', '/api/admin/clients', { name: 'Evil' }], ['PATCH', '/api/admin/clients/vape-oasis', { archived: true }],
      ['POST', '/api/admin/invites', { name: 'Evil', email: 'evil@example.com' }], ['POST', '/api/admin/samples', { image, thumb, name: 'Evil', style: 'x', tag: 'any' }], ['PATCH', '/api/admin/samples/shelf', { hidden: true }],
      ['POST', '/api/admin/samples/uploads', { name: 'a.png', size: 5 }], ...(way === 'disabled' ? [['PATCH', '/api/answers', { changes: { colours: { value: 'evil', base: 0 } } }], ['POST', '/api/uploads', { slot: 'f_logo', name: 'a.png', size: 5 }]] : [])]
      .map(([m, url, body]) => [`${m} ${url}`, half(4115, ex, m, url, JSON.stringify(body))]);
    await wait(100);
    revoke(idOf(`${way}@example.com`));
    const before = all();
    for (const [what, r] of waiting) { r.finish(); assert.equal((await r.status)[0], 401, `${way}: ${what}`); }
    assert.equal(all(), before, way);
  }
  const c = await t.loggedIn('gone@example.com'), late = half(4115, c, 'PATCH', '/api/answers', JSON.stringify({ changes: { colours: { value: 'late', base: 0 } } }));
  const u = await c.post('/api/uploads', { slot: 'f_logo', name: 'a.png', size: PNG.length }), chunk = half(4115, c, 'PUT', `/api/uploads/${u.id}?offset=0`, PNG);
  await wait(100);
  t.app.auth.disable(idOf('gone@example.com'));
  for (const r of [late, chunk]) { r.finish(); assert.equal((await r.status)[0], 401); }
  assert.equal(t.list.db.all('SELECT * FROM answers').length + t.list.files.list().length, 0);
});

test('M1: switched off while the last piece is being written to disk: the file does not land', async context => {
  const t = await boot(4115);
  context.after(() => t.stop());
  const c = await t.loggedIn(), u = await c.post('/api/uploads', { slot: 'f_logo', name: 'a.png', size: PNG.length });
  let checks = 0;
  const real = t.app.auth.session;
  context.mock.method(t.app.auth, 'session', sid => { if (++checks === 3) t.app.auth.disable(t.app.db.get("SELECT id FROM users WHERE email='billy@example.com'").id); return real(sid); });
  assert.equal((await c.put(u.id, 0, PNG)).status, 401); // 1: request, 2: piece, 3: just before the insert
  assert.equal(checks, 3);
  assert.deepEqual([t.list.files.list(), fs.readdirSync(t.uploads)], [[], ['tmp']]);
});

test('M2: half-sent bodies have a budget per person and in total, and stalled ones are cut', async context => {
  const t = await boot(4116, {}, { bodies: { each: 2_000_000, all: 3_000_000, many: 20, idle: 600, longest: 2500 } });
  context.after(() => t.stop());
  const [greedy, second, billy] = [await t.loggedIn('g@example.com'), await t.loggedIn('s@example.com'), await t.loggedIn()];
  for (const c of [greedy, second, billy]) await c.patch({ colours: { value: 'x', base: 0 } });
  const pad = 'x'.repeat(500_000), hold = (c, n, port = 4116) => Array.from({ length: n }, () => half(port, c, 'PATCH', '/api/answers', pad, { sent: 499_000 }));
  const mine = hold(greedy, 10);
  await wait(250);
  assert.equal((await billy.patch({ colours: { value: 'y', base: 1 } })).status, 200); // others don't notice
  const more = hold(second, 10);
  const codes = count((await Promise.all([...mine, ...more].map(r => r.status))).map(r => r[0]));
  assert.ok(codes[503] >= 13 && codes.cut >= 1 && codes[503] + codes.cut === 20, JSON.stringify(codes)); // refused, or stalled and cut
  const small = Array.from({ length: 30 }, () => half(4116, greedy, 'PATCH', '/api/answers', '{"changes":{}}', { sent: 2 }));
  const n = count((await Promise.all(small.map(r => r.status))).map(r => r[0]));
  assert.deepEqual(n, { 503: 10, cut: 20 });
  assert.equal((await greedy.patch({ colours: { value: 'z', base: 1 } })).status, 200); // all given back

  // Weak signal: slower than the idle limit in total, but always moving. A body, and a file chunk with long silences.
  const body = JSON.stringify({ changes: { anything: { value: 'slow but sure', base: 0 } } }), slow = half(4116, billy, 'PATCH', '/api/answers', body, { sent: 1 });
  for (let i = 1; i < body.length - 1; i += 15) { await wait(250); slow.req.write(body.slice(i, Math.min(i + 15, body.length - 1))); }
  slow.req.end(body.slice(-1));
  assert.equal((await slow.status)[0], 200);
  const u = await billy.post('/api/uploads', { slot: 'f_logo', name: 'a.png', size: PNG.length }), piece = half(4116, billy, 'PUT', `/api/uploads/${u.id}?offset=0`, PNG);
  await wait(1500);
  piece.finish();
  assert.equal((await piece.status)[0], 200);
  const drip = half(4116, billy, 'PATCH', '/api/answers', pad, { sent: 1 }), timer = setInterval(() => drip.req.write('x'), 200); // moving, but never done
  assert.equal((await drip.status)[0], 'cut');
  clearInterval(timer);
});

test('M3: a closed database opens itself again, one in a transaction is never closed, uploads carry on', async context => {
  const t = await boot(4116, {}, { databases: 3 });
  context.after(() => t.stop());
  for (let i = 0; i < 12; i++) t.app.store.create({ name: `C${i}` });
  const c = await t.loggedIn(), staff = await t.loggedIn('staff@example.com', 'admin');
  const u = await c.post('/api/uploads', { slot: 'f_logo', name: 'a.png', size: PNG.length });
  await c.put(u.id, 0, PNG.subarray(0, 20));
  assert.equal((await staff.get('/api/admin/clients')).clients.filter(x => x.broken).length, 0);
  assert.ok(t.app.pool.size <= 3);
  t.list.db.tx(() => {
    t.list.db.setMeta('probe', 1);
    for (let i = 0; i < 12; i++) t.app.checklist(`c${i}`).db.meta('dirty');
    t.list.db.setMeta('probe', 2);
  });
  assert.equal(t.list.db.meta('probe'), '2');
  assert.ok((await c.put(u.id, 20, PNG.subarray(20))).file);
  await c.patch({ colours: { value: 'still here', base: 0 } });
  const row = (await staff.get('/api/admin/clients')).clients.find(x => x.slug === 'vape-oasis');
  assert.deepEqual([row.files, row.progress.done, row.status], [1, 2, 'in_progress']);
});

test('M3: 400 clients with 1024 open files allowed: list, uploads, downloads and backup all work', async context => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-many-')), root = path.join(import.meta.dirname, '..'), env = { ...process.env, DATA_DIR: dir, PORT: '4117', BASE_URL: 'http://localhost:4117', RUN_UID: '' };
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = openStore(dir);
  for (let i = 0; i < 400; i++) store.create({ name: `Client ${i}` });
  store.close();
  const limited = cmd => ['-c', `ulimit -n 1024; exec "$0" --disable-warning=ExperimentalWarning ${cmd}`, process.execPath];
  const token = (...a) => execFileSync(process.execPath, ['cli.js', 'invite', ...a], { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('/').pop();
  const links = [token('boss@example.com', 'Boss', '--staff'), token('last@example.com', 'Last', 'client-399')];
  const srv = spawn('bash', limited('server.js'), { cwd: root, env }), exited = new Promise(r => srv.on('exit', r));
  context.after(() => { srv.kill('SIGKILL'); return exited; });
  let errors = '';
  srv.stderr.on('data', d => { errors += d; });
  await new Promise(r => srv.stdout.once('data', r));
  const [staff, last] = [new Client(env.BASE_URL), new Client(env.BASE_URL)];
  for (const [i, c] of [staff, last].entries()) assert.equal((await c.post('/api/invite', { token: links[i], password: PASSWORD })).status, 200);
  const first = Date.now(), { clients } = await staff.get('/api/admin/clients'), mid = Date.now();
  assert.deepEqual([clients.length, clients.filter(c => c.broken).length], [401, 0]);
  await staff.get('/api/admin/clients');
  context.diagnostic(`list of 401 clients: ${mid - first} ms the first time, then ${Date.now() - mid} ms`);
  for (let i = 0; i < 400; i += 7) assert.equal((await staff.raw('GET', '/api/form', { headers: { 'X-Client': `client-${i}` } })).status, 200);
  const f = await last.upload('logo.png', PNG);
  assert.equal(f.status, 201);
  assert.equal((await last.raw('GET', `/api/files/${f.id}`)).status, 200);
  const fds = fs.readdirSync(`/proc/${srv.pid}/fd`).length;
  assert.ok(fds < 260, `${fds} open files`);
  execFileSync('bash', limited(`cli.js backup ${path.join(dir, 'bk')}`), { cwd: root, env });
  assert.equal(fs.readdirSync(path.join(dir, 'bk/clients')).length, 401);
  assert.equal(errors, '');
});

test('L1: odd types in a request are a 400, never a 500', async context => {
  const t = await boot(4118);
  context.after(() => t.stop());
  const staff = await t.loggedIn('staff@example.com', 'admin'), odd = { toString: 1, valueOf: null };
  for (const [url, body] of [['clients', { name: 'X', flags: [odd] }], ['clients', { name: 'X', flags: [null] }], ['clients', { name: odd }], ['clients', { name: 'X', welcome: odd }], ['clients', { name: 'X', flags: ['premises'], locations: [{ name: odd }] }],
    ['clients', { name: 'X', person: { name: odd, email: odd } }], ['staff', { name: odd, email: 'a@b.co' }], ['staff', { name: 'X', email: odd }], ['invites', { name: 'X', email: odd }], ['samples', { image: odd, thumb: odd, name: 'x', style: 'x', tag: odd }], ['samples', { image: odd, thumb: odd, name: 'x', style: 'x', tag: 'any' }]])
    assert.equal((await staff.post(`/api/admin/${url}`, body)).status, 400, `${url} ${JSON.stringify(body)}`);
  assert.equal((await staff.post('/api/admin/samples/uploads', { name: odd, size: 5 })).status, 415);
  assert.equal((await staff.post('/api/uploads', { slot: 'f_logo', name: odd, size: 5 })).status, 415);
  assert.equal((await staff.post('/api/uploads', { slot: odd, name: 'a.png', size: 5 })).status, 400);
  assert.equal((await t.client().post('/api/login', { email: odd, password: odd })).status, 401);
  assert.equal((await t.client().post('/api/invite', { token: odd, password: odd })).status, 404);
  assert.deepEqual(t.app.store.all().length, 1);
});

test('L2: zip names fit every file system and stay unique', () => {
  const taken = new Set();
  for (const stem of ['\u6f22'.repeat(150), '\u{1f600}'.repeat(75), 'e\u0301'.repeat(75), 'x'.repeat(150)]) for (let n = 0; n < 12; n++) {
    const name = zipName('f_logo', `${stem}.png`, taken).split('/')[1];
    assert.ok(Buffer.byteLength(name) <= 255 && name.endsWith('.png') && name.isWellFormed(), name);
  }
  assert.equal(taken.size, 48);
});

test('L3: names that look the same count as the same', async context => {
  const t = await boot(4118);
  context.after(() => t.stop());
  const { store } = t.app;
  assert.equal(store.create({ name: 'Cafe\u0301 Noir' }).slug, 'cafe-noir');
  assert.equal(store.bySlug('cafe-noir').name, 'Caf\u00e9 Noir');
  for (const name of ['Caf\u00e9 Noir', 'Caf\u00e9\u200b Noir', 'CAF\u00c9\u00a0NOIR', '\ufeffCaf\u00e9 Noir', 'Caf\u00e9 \uff2eoir', 'Ca\u00adf\u00e9 Noir', 'Vape\u2060 Oasis']) assert.throws(() => store.create({ name }), { code: 'name_taken' }, JSON.stringify(name));
  assert.throws(() => store.create({ name: '\u200b\u2060' }), /enter a name/);
  assert.throws(() => store.create({ name: 'X', flags: ['premises'], locations: [{ name: 'North' }, { name: 'No\u200brth' }] }), /different name/);
});
