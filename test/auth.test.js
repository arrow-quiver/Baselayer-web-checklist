import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readConfig } from '../lib/util.js';
import { boot, PASSWORD } from './helpers.js';

let t;
before(async () => { t = await boot(4100, { TRUST_PROXY: '1', ADMIN_EMAIL: 'boss@example.com' }); });
after(() => t.stop());
const from = ip => ({ 'X-Forwarded-For': `6.6.6.6, ${ip}` });

test('invite: shows who it is for, works once, sets a session', async () => {
  const c = t.client(), token = t.invite('one@example.com');
  assert.deepEqual((await c.get(`/api/invite/${token}`)).data, { name: 'Billy', email: 'one@example.com', client: { name: 'Vape Oasis' } });
  assert.equal((await c.post('/api/invite', { token, password: 'short' })).status, 400);
  const r = await c.post('/api/invite', { token, password: PASSWORD });
  assert.equal(r.status, 200);
  assert.match(r.headers.getSetCookie()[0], /^sid=.*HttpOnly; SameSite=Lax/);
  assert.equal((await c.get('/api/me')).user.email, 'one@example.com');
  assert.equal((await c.get('/api/form')).status, 200);
  assert.equal((await c.get(`/api/invite/${token}`)).status, 410);
  assert.equal((await t.client().post('/api/invite', { token, password: PASSWORD })).status, 410);
});

test('invite: two people racing for one link, only one wins', async () => {
  const token = t.invite('race@example.com');
  const got = await Promise.all([1, 2, 3].map(() => t.client().post('/api/invite', { token, password: PASSWORD })));
  assert.deepEqual(got.map(r => r.status).sort(), [200, 410, 410]);
});

test('invite: unknown, expired and replaced links fail; only hashes are stored', async () => {
  const c = t.client();
  assert.equal((await c.get('/api/invite/nope')).status, 404);
  const old = t.invite('two@example.com'), token = t.invite('two@example.com');
  assert.equal((await c.get(`/api/invite/${old}`)).status, 410);
  assert.ok(!JSON.stringify(t.app.db.all('SELECT * FROM invites')).includes(token));
  t.app.db.run('UPDATE invites SET expires=1 WHERE used_at IS NULL');
  assert.equal((await c.get(`/api/invite/${token}`)).error, 'link_expired');
});

test('accepting a new link resets the password and ends old sessions', async () => {
  const c = await t.loggedIn('reset@example.com');
  await t.loggedIn('reset@example.com');
  assert.equal((await c.get('/api/form')).status, 401);
});

test('login: right password works, all failures look the same', async () => {
  await t.loggedIn('login@example.com');
  const c = t.client();
  const wrong = await c.post('/api/login', { email: 'login@example.com', password: 'nope' }, from('1.1.1.1'));
  const unknown = await c.post('/api/login', { email: 'ghost@example.com', password: 'nope' }, from('1.1.1.1'));
  assert.equal(wrong.status, 401);
  assert.deepEqual(wrong.data, unknown.data);
  assert.equal((await c.post('/api/login', { email: { $ne: 1 }, password: ['x'] }, from('1.1.1.1'))).status, 401);
  const before = c.cookies.sid;
  assert.equal((await c.post('/api/login', { email: ' LOGIN@example.com ', password: PASSWORD }, from('1.1.1.1'))).status, 200);
  assert.notEqual(c.cookies.sid, before);
  assert.equal((await c.post('/api/logout')).status, 200);
  assert.equal((await c.get('/api/me')).user, null);
});

test('throttle: an attacker is stopped but the owner elsewhere still gets in', async () => {
  await t.loggedIn('victim@example.com');
  const c = t.client();
  await c.get('/api/me'); c.csrf = (await c.get('/api/me')).csrf;
  const tries = await Promise.all(Array.from({ length: 12 }, () => c.post('/api/login', { email: 'victim@example.com', password: 'guess' }, from('2.2.2.2'))));
  assert.equal(tries.filter(r => r.status === 401).length, 8);
  const blocked = tries.find(r => r.status === 429);
  assert.ok(blocked.retryAfter <= 600 && blocked.headers.get('retry-after'));
  assert.equal((await t.client().post('/api/login', { email: 'victim@example.com', password: PASSWORD }, from('3.3.3.3'))).status, 200);
});

test('throttle: per address, a whole IPv6 /64 counts as one', async () => {
  const c = t.client();
  const codes = [];
  for (let i = 0; i < 42; i++) codes.push((await c.post('/api/login', { email: `u${i}@example.com`, password: 'guess' }, from(`2001:db8::${i.toString(16)}`))).status);
  assert.equal(codes.filter(s => s === 401).length, 40);
  assert.equal(codes.at(-1), 429);
});

test('CSRF: token and origin are both checked', async () => {
  const c = await t.loggedIn('csrf@example.com');
  const send = headers => c.raw('POST', '/api/submit', { headers }).then(r => r.status);
  assert.equal(await send({}), 403);
  assert.equal(await send({ 'X-CSRF': 'x'.repeat(43) }), 403);
  assert.equal(await send({ 'X-CSRF': (await t.loggedIn('other@example.com')).csrf }), 403);
  assert.equal(await send({ 'X-CSRF': c.csrf, Origin: 'https://evil.example' }), 403);
  assert.equal(await send({ 'X-CSRF': c.csrf, Origin: 'null' }), 403);
  assert.equal(await send({ 'X-CSRF': c.csrf, Origin: t.base }), 200);
  assert.equal((await t.client().raw('POST', '/api/login', { body: '{}' })).status, 403);
});

test('sessions expire, slide forward, and unauthenticated calls get 401', async () => {
  const c = await t.loggedIn('slide@example.com');
  t.app.db.run('UPDATE sessions SET expires=?', Date.now() + 86400e3);
  assert.match((await c.raw('GET', '/api/form')).headers.getSetCookie()[0], /Max-Age=2592000/);
  assert.ok(t.app.db.get('SELECT MAX(expires) e FROM sessions').e > Date.now() + 29 * 86400e3);
  t.app.db.run('UPDATE sessions SET expires=1');
  assert.equal((await c.post('/api/submit')).error, 'login_required');
  assert.equal((await t.client().get('/api/form')).status, 401);
});

test('admin isolation: clients get 403, guests 401, on every admin route', async () => {
  const c = await t.loggedIn('plain@example.com');
  for (const [m, url] of [['GET', 'overview'], ['GET', 'export.md'], ['GET', 'answers.html'], ['GET', 'export.csv'], ['GET', 'files.zip'], ['GET', 'history?field=about'], ['POST', 'invites'], ['GET', 'clients'], ['GET', 'flags'], ['POST', 'clients'], ['PATCH', 'clients/vape-oasis'], ['GET', 'staff'], ['POST', 'staff'], ['POST', 'users/1/disable']]) {
    assert.equal((await c.json(m, `/api/admin/${url}`)).status, 403, url);
    assert.equal((await t.client().json(m, `/api/admin/${url}`)).status, 401, url);
  }
});

test('admin: invites, role mismatch, disabling', async () => {
  const a = await t.loggedIn('admin@example.com', 'admin');
  const inv = await a.post('/api/admin/invites', { name: 'Sam', email: 'sam@example.com', role: 'client' });
  assert.equal(inv.status, 201);
  assert.ok(inv.link.startsWith(`${t.base}/invite/`));
  const c = t.client();
  await c.post('/api/invite', { token: inv.link.split('/').pop(), password: PASSWORD });
  assert.equal((await a.post('/api/admin/staff', { name: 'Sam', email: 'sam@example.com' })).error, 'role_mismatch');
  assert.equal((await a.post('/api/admin/invites', { name: 'Sam', email: 'not-an-email' })).status, 400);
  const { users } = await a.get('/api/admin/overview');
  assert.ok(!JSON.stringify(users).includes('"pass"'));
  const { staff } = await a.get('/api/admin/staff');
  assert.ok(users.every(u => u.role === 'client') && staff.every(u => u.role === 'admin') && !JSON.stringify(staff).includes('"pass"'));
  const id = email => [...users, ...staff].find(u => u.email === email).id;
  const pending = t.invite('sam@example.com');
  assert.equal((await a.post(`/api/admin/users/${id('sam@example.com')}/disable`)).status, 200);
  assert.equal((await c.get('/api/form')).status, 401);
  assert.equal((await t.client().get(`/api/invite/${pending}`)).status, 410);
  assert.equal((await t.client().post('/api/login', { email: 'sam@example.com', password: PASSWORD }, from('4.4.4.4'))).status, 401);
  assert.equal((await a.post(`/api/admin/users/${id('admin@example.com')}/disable`)).status, 400);
});

test('staff: added by link, can switch each other off, but never the last one', async () => {
  const a = await t.loggedIn('admin@example.com', 'admin');
  a.slug = null;
  const { link } = await a.post('/api/admin/staff', { name: 'Kim', email: 'kim@example.com' });
  const kim = t.client();
  assert.equal((await kim.get(`/api/invite/${link.split('/').pop()}`)).client, null);
  assert.deepEqual((await kim.post('/api/invite', { token: link.split('/').pop(), password: PASSWORD })).user, { name: 'Kim', email: 'kim@example.com', role: 'admin', client: null });
  const id = async email => (await a.get('/api/admin/staff')).staff.find(u => u.email === email).id;
  const kimId = await id('kim@example.com'), ownId = await id('admin@example.com');
  assert.equal((await a.post(`/api/admin/users/${kimId}/disable`)).status, 200);
  assert.equal((await kim.get('/api/admin/clients')).status, 401);
  assert.throws(() => t.app.auth.disable(ownId), /last staff account/);
  assert.equal((await a.get('/api/admin/clients')).status, 200);
});

test('first boot prints an admin link only while there is no admin', async () => {
  t.app.db.run("UPDATE users SET disabled=1 WHERE role='admin'");
  const [{ link }] = t.app.firstLinks();
  await t.client().post('/api/invite', { token: link.split('/').pop(), password: PASSWORD });
  assert.deepEqual(t.app.firstLinks(), []);
});

test('STAFF: accounts and one link each, once; ADMIN_EMAIL still works beside it', async context => {
  const s = await boot(4119, { STAFF: ' Jason <Jason@Example.com>, Calvin B <calvin@example.com>,', ADMIN_EMAIL: 'boss@example.com', ADMIN_NAME: 'Boss' });
  context.after(() => s.stop());
  const links = s.app.firstLinks();
  assert.deepEqual(links.map(p => [p.name, p.email]), [['Jason', 'jason@example.com'], ['Calvin B', 'calvin@example.com'], ['Boss', 'boss@example.com']]);
  assert.deepEqual(s.app.firstLinks().map(p => p.name), ['Boss']); // a restart leaves the links already sent alone
  const users = await Promise.all(links.slice(0, 2).map(async p => (await s.client().post('/api/invite', { token: p.link.split('/').pop(), password: PASSWORD })).user));
  assert.deepEqual(users.map(u => [u.name, u.role]), [['Jason', 'admin'], ['Calvin B', 'admin']]);
  assert.deepEqual(s.app.firstLinks(), []);
  for (const STAFF of ['jason@example.com', 'Jason', '<a@b.co>', 'A <nope>', 'A <a@b.co>, B <A@b.co>']) assert.throws(() => readConfig({ STAFF }), /STAFF/, STAFF);
});

test('STAFF: the same person in ADMIN_EMAIL gets one link that works', async context => {
  const s = await boot(4119, { STAFF: 'Jason <jason@example.com>', ADMIN_EMAIL: 'Jason@example.com' });
  context.after(() => s.stop());
  const links = s.app.firstLinks();
  assert.equal(links.length, 1);
  assert.equal((await s.client().post('/api/invite', { token: links[0].link.split('/').pop(), password: PASSWORD })).status, 200);
});
