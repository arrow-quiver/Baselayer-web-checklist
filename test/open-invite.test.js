import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { boot, PASSWORD } from './helpers.js';
let t; before(async () => { t = await boot(8971); }); after(() => t.stop());
const tok = r => r.link.split('/').pop();

test('someone invited by name fills in their own email', async () => {
  const staff = await t.loggedIn('jabu@example.com', 'admin');
  const made = await staff.post('/api/admin/invites', { name: 'Billy' });
  assert.equal(made.status, 201); assert.equal(made.user.email, null);
  const people = async () => (await staff.get('/api/admin/overview')).users;
  assert.deepEqual((await people()).map(u => [u.name, u.email, u.invitePending]), [['Billy', null, true]]);
  const c = t.client();
  assert.deepEqual((await c.get(`/api/invite/${tok(made)}`)).data, { name: 'Billy', email: null, client: { name: 'Vape Oasis' } });
  for (const email of [undefined, '', 'nope', 'open:abc', 'a b@x.co', 7]) assert.equal((await c.post('/api/invite', { token: tok(made), password: PASSWORD, email })).status, 400, String(email));
  const taken = await c.post('/api/invite', { token: tok(made), password: PASSWORD, email: 'JABU@example.com ' });
  assert.deepEqual([taken.status, taken.error], [409, 'email_taken']);
  const r = await c.post('/api/invite', { token: tok(made), password: PASSWORD, email: ' Billy@Shop.co.za ' });
  assert.deepEqual([r.status, r.user.email, r.user.client.slug, r.user.role], [200, 'billy@shop.co.za', 'vape-oasis', 'client']);
  assert.equal((await t.client().post('/api/invite', { token: tok(made), password: PASSWORD, email: 'x@y.co' })).status, 410);
  assert.equal((await t.client().post('/api/login', { email: 'billy@shop.co.za', password: PASSWORD })).status, 200);
  assert.equal((await people()).length, 1);
});

test('two people opening one link at once: one account', async () => {
  const token = t.app.auth.createInvite({ name: 'Race', clientId: t.app.store.bySlug('vape-oasis').id }).token;
  const got = await Promise.all(['r1@x.co', 'r2@x.co'].map(email => t.client().post('/api/invite', { token, password: PASSWORD, email })));
  assert.deepEqual(got.map(r => r.status).sort(), [200, 410]);
});

test('a new link replaces the old one, for the same person only', async () => {
  const staff = await t.loggedIn('kim@example.com', 'admin');
  const a = await staff.post('/api/admin/invites', { name: 'Ann' }), b = await staff.post('/api/admin/invites', { name: 'Ann', user: a.user.id });
  assert.equal(b.user.id, a.user.id);
  assert.equal((await t.client().get(`/api/invite/${tok(a)}`)).status, 410);
  assert.equal((await t.client().get(`/api/invite/${tok(b)}`)).status, 200);
  const staffId = t.app.auth.listUsers(null)[0].id, used = t.app.auth.listUsers(t.app.store.bySlug('vape-oasis').id).find(u => u.active).id;
  for (const user of [staffId, used, 9999, 'x', {}]) assert.equal((await staff.post('/api/admin/invites', { name: 'Eve', user })).status, 409);
});

test('an emailed invite keeps its address, and staff always need one', async () => {
  const c = t.client(), r = await c.post('/api/invite', { token: t.invite('set@example.com'), password: PASSWORD, email: 'other@example.com' });
  assert.equal(r.user.email, 'set@example.com');
  const staff = await t.loggedIn('lee@example.com', 'admin');
  assert.equal((await staff.post('/api/admin/staff', { name: 'Zed' })).status, 400);
  const made = await staff.post('/api/admin/clients', { name: 'Blue Door', flags: [], person: { name: 'Pat' } });
  assert.equal(made.status, 201);
  assert.equal((await t.client().get(`/api/invite/${tok(made)}`)).email, null);
});
