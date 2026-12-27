import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { boot, PASSWORD, PNG } from './helpers.js';

// Two clients with the same questions, so nothing can be told apart by id: Vape Oasis (A) and Acme (B).
let t, staff, a, b;
const MB = 1048576;
before(async () => {
  t = await boot(4104, { MAX_FILE_MB: '3', MAX_TOTAL_MB: '3' });
  staff = await t.loggedIn('staff@example.com', 'admin');
  staff.slug = null;
  const made = await staff.post('/api/admin/clients', { name: 'Acme Plumbing', welcome: 'Acme', flags: ['premises', 'shop'], locations: [{ name: 'North' }, { name: 'South' }], person: { name: 'Bea', email: 'bea@example.com' } });
  assert.deepEqual([made.status, made.slug], [201, 'acme-plumbing']);
  a = await t.loggedIn('billy@example.com');
  b = t.client();
  await b.post('/api/invite', { token: made.link.split('/').pop(), password: PASSWORD });
});
after(() => t.stop());
const as = (slug, headers = {}) => ({ 'X-Client': slug, ...headers });
const text = async (who, url, headers) => { const r = await who.raw('GET', url, { headers }); return Buffer.from(await r.arrayBuffer()).toString(); };

test('each person gets their own client, and only that one', async () => {
  assert.deepEqual((await a.get('/api/me')).user.client, { slug: 'vape-oasis', name: 'Vape Oasis', welcome: 'the Vape Oasis' });
  assert.deepEqual((await b.get('/api/me')).user.client, { slug: 'acme-plumbing', name: 'Acme Plumbing', welcome: 'Acme' });
  const form = await b.get('/api/form');
  assert.deepEqual([form.client.slug, form.form.client], ['acme-plumbing', 'Acme Plumbing']);
  assert.ok(!JSON.stringify(form.data).includes('Vape Oasis'));
  assert.equal((await staff.get('/api/me')).user.client, null);
});

test('same question ids and file names stay apart: answers, clashes, files, history, exports, zip', async () => {
  assert.equal((await a.patch({ colours: { value: 'A-teal', base: 0 } })).saved.colours, 1);
  // B starts at rev 0 too: A's answer is no clash for B.
  assert.equal((await b.patch({ colours: { value: 'B-blue', base: 0 } })).saved.colours, 1);
  assert.deepEqual((await b.patch({ colours: { value: 'B-red', base: 7 } })).conflicts, { colours: { value: 'B-blue', rev: 1 } });
  await a.patch({ colours: { value: null, base: 1 } });
  await a.patch({ colours: { value: 'A-green', base: 2 } });
  const fa = await a.upload('logo.png', Buffer.concat([PNG, Buffer.from('FILE-OF-A')])), fb = await b.upload('logo.png', Buffer.concat([PNG, Buffer.from('FILE-OF-B')]));
  await a.patch({ 'none:f_other': { value: true } });
  await a.post('/api/submit');

  const seen = await b.get('/api/form');
  assert.deepEqual([seen.answers.colours.value, seen.files.map(f => f.id), seen.none, seen.submittedAt], ['B-blue', [fb.id], {}, null]);
  assert.equal(fs.readdirSync(t.uploads).filter(f => f !== 'tmp').join(), fa.id);

  for (const [slug, mine, other, hist] of [['vape-oasis', 'A', 'B', 1], ['acme-plumbing', 'B', 'A', 0]]) {
    for (const url of ['overview', 'export.md', 'export.csv', 'answers.html', 'files.zip']) {
      const body = await text(staff, `/api/admin/${url}`, as(slug));
      assert.ok(body.includes(`${mine}-`) && !body.includes(`${other}-green`) && !body.includes(`${other}-blue`) && !body.includes(`FILE-OF-${other}`), `${slug} ${url}`);
    }
    const o = await staff.json('GET', '/api/admin/overview', undefined, as(slug));
    assert.ok(o.users.length === 1 && o.client.slug === slug);
    assert.equal((await staff.json('GET', '/api/admin/history?field=colours', undefined, as(slug))).history.length, hist);
  }
});

test('no id of another client works, on any route, for people or for staff looking at the wrong client', async () => {
  const f = (await a.get('/api/form')).files[0], u = await a.post('/api/uploads', { slot: 'f_logo', name: 'x.png', size: 10 });
  const staffAt = Object.assign(Object.create(Object.getPrototypeOf(staff)), staff, { slug: 'acme-plumbing' });
  for (const who of [b, staffAt]) {
    for (const [m, url, body] of [['GET', `/api/files/${f.id}`], ['GET', `/api/files/${f.id}?preview=1`], ['DELETE', `/api/files/${f.id}`],
      ['GET', `/api/uploads/${u.id}`], ['PUT', `/api/uploads/${u.id}?offset=0`, Buffer.alloc(10)], ['DELETE', `/api/uploads/${u.id}`]])
      assert.equal((await who.json(m, url, body)).status, 404, `${m} ${url}`);
  }
  assert.equal((await a.get(`/api/uploads/${u.id}`)).offset, 0);
  assert.equal((await a.raw('GET', `/api/files/${f.id}`)).status, 200);
  await a.json('DELETE', `/api/uploads/${u.id}`);
  const { users } = await staff.json('GET', '/api/admin/overview', undefined, as('vape-oasis'));
  assert.equal((await staffAt.post(`/api/admin/users/${users[0].id}/disable`)).status, 404);
  assert.equal((await a.get('/api/form')).status, 200);
});

const SCOPED = [['GET', '/api/form'], ['PATCH', '/api/answers', { changes: { colours: { value: 'hacked', base: 1 } } }], ['POST', '/api/uploads', { slot: 'f_logo', name: 'x.png', size: 5 }],
  ['GET', '/api/uploads/x'], ['PUT', '/api/uploads/x?offset=0', Buffer.from('x')], ['DELETE', '/api/uploads/x'], ['GET', '/api/files/x'], ['DELETE', '/api/files/x'], ['POST', '/api/submit']];
const STAFF_SCOPED = [['GET', '/api/admin/overview'], ['GET', '/api/admin/history?field=colours'], ['GET', '/api/admin/export.md'], ['GET', '/api/admin/export.csv'], ['GET', '/api/admin/answers.html'], ['GET', '/api/admin/files.zip'],
  ['POST', '/api/admin/invites', { name: 'X', email: 'x@example.com' }]];

test('a client user naming another client is refused everywhere, by header or address', async () => {
  for (const [m, url, body] of SCOPED) {
    for (const slug of ['vape-oasis', 'no-such-client', '', 'acme-plumbing, vape-oasis']) assert.equal((await b.json(m, url, body, as(slug))).status, 403, `${m} ${url} "${slug}"`);
    assert.equal((await b.json(m, `${url}${url.includes('?') ? '&' : '?'}client=vape-oasis`, body)).status, 403, `${m} ${url} by address`);
  }
  assert.equal((await b.json('GET', '/api/form', undefined, as('acme-plumbing'))).status, 200);
  assert.equal((await b.get('/api/form')).answers.colours.value, 'B-blue');
  for (const [m, url, body] of STAFF_SCOPED) for (const slug of ['vape-oasis', 'acme-plumbing']) assert.equal((await b.json(m, url, body, as(slug))).status, 403, url);
});

test('staff must say which client, and the address only counts for downloads', async () => {
  for (const [m, url, body] of [...SCOPED, ...STAFF_SCOPED]) {
    assert.equal((await staff.json(m, url, body)).error, 'client_required', `${m} ${url}`);
    assert.equal((await staff.json(m, url, body, as('nope'))).status, 404, `${m} ${url}`);
  }
  const f = (await b.get('/api/form')).files[0];
  for (const url of [`/api/files/${f.id}?`, `/api/files/${f.id}?preview=1&`, '/api/admin/export.md?', '/api/admin/export.csv?', '/api/admin/answers.html?', '/api/admin/files.zip?']) {
    assert.equal((await staff.raw('GET', `${url}client=acme-plumbing`)).status, 200, url);
    assert.equal((await staff.raw('GET', `${url}client=vape-oasis`, { headers: as('acme-plumbing') })).status, 400, url);
  }
  for (const url of ['/api/form', '/api/admin/overview', '/api/admin/history?field=colours']) assert.equal((await staff.get(`${url}${url.includes('?') ? '&' : '?'}client=acme-plumbing`)).error, 'client_required', url);
  assert.equal((await staff.json('GET', '/api/form', undefined, as('acme-plumbing'))).answers.colours.value, 'B-blue');
});

test('space is counted per client', async () => {
  const big = await a.post('/api/uploads', { slot: 'f_logo', name: 'x.zip', size: 2.9 * MB | 0 });
  assert.equal(big.status, 201);
  assert.equal((await a.post('/api/uploads', { slot: 'f_logo', name: 'x.zip', size: MB })).error, 'total_full');
  const other = await b.post('/api/uploads', { slot: 'f_logo', name: 'x.zip', size: 2.9 * MB | 0 });
  assert.equal(other.status, 201);
  await a.json('DELETE', `/api/uploads/${big.id}`);
  await b.json('DELETE', `/api/uploads/${other.id}`);
});

test('nearly full disk: uploads are refused, answers still save', async context => {
  const small = await boot(4105, { MIN_FREE_MB: '900000000' });
  context.after(() => small.stop());
  const c = await small.loggedIn();
  const r = await c.post('/api/uploads', { slot: 'f_logo', name: 'x.png', size: 5 });
  assert.deepEqual([r.status, r.error], [507, 'disk_full']);
  assert.equal((await c.patch({ colours: { value: 'x', base: 0 } })).status, 200);
});

test('invites stay inside a client; an email belongs to one client only', async () => {
  const invite = (slug, email, name = 'P') => staff.json('POST', '/api/admin/invites', { name, email }, as(slug));
  assert.equal((await invite('acme-plumbing', 'billy@example.com')).error, 'other_client');
  assert.equal((await staff.json('POST', '/api/admin/invites', { name: 'P', email: 'p@example.com', role: 'admin' }, as('acme-plumbing'))).status, 400);
  // Invited to the wrong client and never used: the next invite moves them, and the first link is dead.
  const first = await invite('vape-oasis', 'pat@example.com'), second = await invite('acme-plumbing', 'pat@example.com');
  const token = l => l.link.split('/').pop();
  assert.equal((await t.client().get(`/api/invite/${token(first)}`)).status, 410);
  const pat = t.client();
  assert.deepEqual((await pat.get(`/api/invite/${token(second)}`)).client, { name: 'Acme Plumbing' });
  assert.equal((await pat.post('/api/invite', { token: token(second), password: PASSWORD })).user.client.slug, 'acme-plumbing');
});

test('a moved user sees the new client at once; a body in flight can no longer land in the old one', async () => {
  const c = await t.loggedIn('mover@example.com');
  await c.get('/api/form'); await c.patch({ anything: { value: 'at A', base: 0 } });
  const move = slug => t.app.db.run('UPDATE users SET client_id=? WHERE email=?', t.app.store.bySlug(slug).id, 'mover@example.com');
  const body = JSON.stringify({ changes: { anything: { value: 'late', base: 1 } } });
  const status = await new Promise((resolve, reject) => {
    const req = http.request({ port: 4104, method: 'PATCH', path: '/api/answers', headers: { cookie: `sid=${c.cookies.sid}`, 'X-CSRF': c.csrf, 'Content-Length': body.length } }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.write(body.slice(0, 20));
    setTimeout(() => { move('acme-plumbing'); req.end(body.slice(20)); }, 150);
  });
  assert.equal(status, 401);
  assert.equal((await a.get('/api/form')).answers.anything.value, 'at A');
  const form = await c.get('/api/form');
  assert.deepEqual([form.client.slug, form.answers.anything], ['acme-plumbing', undefined]);
  assert.equal((await c.json('GET', '/api/form', undefined, as('vape-oasis'))).status, 403);
  t.app.auth.disable(t.app.db.get("SELECT id FROM users WHERE email='mover@example.com'").id);
  assert.equal((await c.get('/api/form')).status, 401);
});

test('archived: people are out, staff can read but not write, restoring brings it back', async () => {
  const pending = t.invite('late@example.com', 'client', 'Late', 'acme-plumbing');
  const u = await b.post('/api/uploads', { slot: 'f_logo', name: 'x.png', size: 4 });
  const patch = body => staff.json('PATCH', '/api/admin/clients/acme-plumbing', body);
  assert.ok((await patch({ archived: true })).client.archivedAt);
  assert.equal((await b.get('/api/form')).status, 401);
  assert.equal((await b.put(u.id, 0, Buffer.from('abcd'))).status, 401);
  const login = () => t.client().post('/api/login', { email: 'bea@example.com', password: PASSWORD });
  assert.equal((await login()).error, 'bad_login');
  assert.equal((await t.client().get(`/api/invite/${pending}`)).error, 'link_expired');
  assert.equal((await t.client().post('/api/invite', { token: pending, password: PASSWORD })).status, 410);
  for (const [m, url, body] of [...SCOPED, ...STAFF_SCOPED]) {
    const r = await staff.raw(m, url, { headers: as('acme-plumbing', { 'X-CSRF': staff.csrf }), body: body && (Buffer.isBuffer(body) ? body : JSON.stringify(body)) });
    if (m !== 'GET') assert.equal((await r.json()).error, 'archived', `${m} ${url}`); else assert.equal(r.status, url.endsWith('/x') ? 404 : 200, url);
  }
  assert.equal((await a.get('/api/form')).status, 200);
  assert.equal((await patch({ archived: false })).client.archivedAt, null);
  assert.equal((await b.get('/api/form')).status, 401); // old sessions stay ended
  const again = await login();
  assert.equal(again.status, 200);
  assert.equal((await t.client().get(`/api/invite/${pending}`)).status, 200);
});

test('clients: list, status, rename, and refusals that leave nothing behind', async () => {
  const add = body => staff.post('/api/admin/clients', body);
  const count = () => t.app.store.all().length, folders = () => fs.readdirSync(path.join(t.dataDir, 'clients')).length;
  const before = count();
  for (const body of [{}, { name: ' ' }, { name: 5 }, { name: 'x'.repeat(101) }, { name: 'New', flags: ['nope'] }, { name: 'New', flags: 'shop' }, { name: 'New', welcome: 'x'.repeat(101) },
    { name: 'New', flags: ['premises'], locations: [{ name: 'A' }, { name: 'a' }] }, { name: 'New', flags: ['premises'], locations: [{ address: 'x' }] }, { name: 'New', flags: ['premises'], locations: Array.from({ length: 11 }, (_, i) => ({ name: `L${i}` })) },
    { name: 'New', person: { name: 'X', email: 'nope' } }, { name: 'New', person: { name: '', email: 'x@example.com' } }]) assert.equal((await add(body)).status, 400, JSON.stringify(body).slice(0, 80));
  assert.equal((await add({ name: 'New', person: { name: 'B', email: 'billy@example.com' } })).error, 'other_client');
  assert.equal((await add({ name: 'acme PLUMBING' })).error, 'name_taken');
  assert.equal(count(), before);

  assert.deepEqual((await Promise.all([1, 2].map(() => add({ name: 'Café Noir', person: { name: '', email: '' } })))).map(r => r.status).sort(), [201, 409]); // double tap
  assert.match((await add({ name: 'Cafe Noir!' })).slug, /^cafe-noir-[0-9a-f]{4}$/); // no "-2", which would tell them there is another
  assert.equal((await add({ name: '越南咖啡' })).slug, 'client');
  const list = async slug => (await staff.get('/api/admin/clients')).clients.find(c => c.slug === slug);
  const fresh = await list('cafe-noir');
  assert.deepEqual([fresh.status, fresh.lastActivity, fresh.finishedAt, fresh.files, fresh.users, fresh.progress.done, fresh.welcome], ['not_started', null, null, 0, 0, 0, 'Café Noir']);

  const c = await t.loggedIn('noir@example.com', 'client', 'cafe-noir');
  await c.patch({ colours: { value: 'black', base: 0 } });
  assert.equal((await list('cafe-noir')).status, 'in_progress');
  await c.post('/api/submit');
  const done = await list('cafe-noir');
  assert.deepEqual([done.status, done.users, done.progress.done], ['finished', 1, 1]);
  assert.ok(done.finishedAt && done.lastActivity);
  await c.patch({ colours: { value: 'white', base: 1 } });
  assert.equal((await list('cafe-noir')).status, 'changed');

  const patch = (slug, body) => staff.json('PATCH', `/api/admin/clients/${slug}`, body);
  const renamed = (await patch('cafe-noir', { name: 'Noir & Co', welcome: 'Noir' })).client;
  assert.deepEqual([renamed.slug, renamed.name, renamed.welcome], ['cafe-noir', 'Noir & Co', 'Noir']);
  const saved = await staff.raw('GET', '/api/admin/export.csv?client=cafe-noir');
  assert.match(saved.headers.get('content-disposition'), /filename="Noir & Co answers.csv"/);
  await saved.arrayBuffer();
  const form = await c.get('/api/form');
  assert.deepEqual([form.form.client, form.answers.colours.value], ['Noir & Co', 'white']);
  assert.equal((await patch('cafe-noir', { name: 'Vape Oasis' })).status, 409);
  for (const body of [{ name: '' }, { welcome: '' }, { archived: 'yes' }]) assert.equal((await patch('cafe-noir', body)).status, 400);
  assert.equal((await patch('nope', { name: 'X' })).status, 404);
  assert.equal(folders(), count());
});

test('one damaged client folder does not hide the others', async context => {
  context.mock.method(console, 'error', () => {});
  t.app.store.create({ name: 'Lost folder' });
  fs.rmSync(t.app.store.dirOf(t.app.store.bySlug('lost-folder').id), { recursive: true });
  const { status, clients } = await staff.get('/api/admin/clients');
  assert.equal(status, 200);
  assert.deepEqual(clients.filter(c => c.broken).map(c => c.slug), ['lost-folder']);
  t.app.store.remove(t.app.store.bySlug('lost-folder'));
});
