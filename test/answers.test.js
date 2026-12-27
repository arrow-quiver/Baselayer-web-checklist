import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { openDb } from '../lib/db.js';
import { makeForm } from '../lib/form.js';
import { boot } from './helpers.js';

let t, c;
before(async () => { t = await boot(4101); c = await t.loggedIn(); });
after(() => t.stop());
const one = async (id, value) => (await c.patch({ [id]: { value, base: 99 } }));

test('every question type accepts good values and refuses bad ones', async () => {
  const store = { name: 'A', address: '', phone: '', email: '', whatsapp: '', weekday: '', saturday: '', sunday: '', confirmed: '' };
  const cases = [
    ['colours', ['Teal'], ['x'.repeat(301), 5, ['a'], {}]],
    ['anything', ['a\nb'], ['x'.repeat(3001)]],
    ['launch', ['No rush', ''], ['Tomorrow', { other: 'x' }]],
    ['brand_name', ['Vape Oasis', { other: 'Oasis' }], [{ other: 5 }, { other: 'x', more: 1 }, 'Else']],
    ['home_sections', [['Specials', 'About us'], []], [['Specials', 'Specials'], ['Nope'], 'Specials']],
    ['stores', [[store], [{ ...store, confirmed: 'yes' }], []], [[{ ...store, confirmed: 'maybe' }], [{ ...store, evil: 1 }], Array(11).fill(store), [null], [{ name: 5 }], { 0: store }]],
    ['slides', [[{ headline: 'Hi', link: '', dates: '' }]], [Array(6).fill({ headline: 'x' }), [{ headline: 'x'.repeat(301) }]]],
    ['none:f_logo', [true, false], ['yes', 1]],
  ];
  for (const [id, good, bad] of cases) {
    for (const v of good) { t.list.db.run('DELETE FROM answers'); assert.equal((await one(id, v)).status, 200, `${id} ${JSON.stringify(v)}`); }
    for (const v of bad) { const r = await one(id, v); assert.equal(r.status, 400, `${id} ${JSON.stringify(v).slice(0, 60)}`); assert.ok(r.invalid[id]); }
  }
});

test('a question can limit how many options are picked', () => {
  const form = makeForm({ steps: [{ fields: [{ id: 'm', type: 'multi', max: 2, options: ['a', 'b', 'c'] }] }] });
  assert.deepEqual(form.validate('m', ['a', 'b']), ['a', 'b']);
  assert.throws(() => form.validate('m', ['a', 'b', 'c']), /up to 2/);
});

test('unknown ids and malformed bodies are refused', async () => {
  for (const id of ['nope', 'f_logo', 'none:nope', 'none:anything', 'constructor', 'toString']) assert.equal((await one(id, 'x')).status, 400, id);
  const send = body => c.raw('PATCH', '/api/answers', { body, headers: { 'X-CSRF': c.csrf } }).then(r => r.status);
  assert.equal(await send('{"changes":{"__proto__":{"value":"x","base":0}}}'), 400);
  for (const body of ['', 'null', '[]', '{bad', '{"changes":[]}', '{"changes":null}', '{"changes":{"anything":null}}']) assert.equal(await send(body), 400, body);
  assert.equal(await send(JSON.stringify({ changes: { anything: { value: 'x'.repeat(600000) } } })), 413);
});

test('one bad change does not hold back the good ones', async () => {
  t.list.db.run('DELETE FROM answers');
  const r = await c.patch({ anything: { value: 'hi', base: 0 }, launch: { value: 'Never', base: 0 } });
  assert.equal(r.status, 200);
  assert.deepEqual([r.saved, Object.keys(r.invalid)], [{ anything: 1 }, ['launch']]);
});

test('conflicts are reported, never overwritten', async () => {
  t.list.db.run('DELETE FROM answers');
  const save = async (value, base) => { const r = await c.patch({ anything: { value, base } }); return [r.saved, r.conflicts]; };
  assert.deepEqual(await save('one', 0), [{ anything: 1 }, {}]);
  assert.deepEqual(await save('two', 1), [{ anything: 2 }, {}]);
  assert.deepEqual(await save('stale', 1), [{}, { anything: { value: 'two', rev: 2 } }]);
  assert.deepEqual(await save('two', 0), [{ anything: 2 }, {}]);
  assert.deepEqual(await save(null, 2), [{ anything: 3 }, {}]);
  assert.equal((await c.get('/api/form')).answers.anything.value, null);
});

test('closing save: his own unheard-of save is not a clash, anyone else\'s is', async () => {
  t.list.db.run('DELETE FROM answers');
  const other = await t.loggedIn('sam@example.com');
  const save = async (who, value, base, prev) => (await who.patch({ colours: { value, base, prev } }));
  await save(c, 'teal', 0);
  assert.ok((await save(c, 'teal, avoid red', 0)).conflicts.colours);
  assert.ok((await save(c, 'teal, avoid red', 0, ['something else'])).conflicts.colours);
  assert.equal((await save(c, 'teal, avoid red', 0, ['te', 'teal'])).saved.colours, 2);
  await save(other, 'teal', 2);
  assert.ok((await save(c, 'mine', 2, ['teal'])).conflicts.colours); // same text, but Sam wrote it
  for (const prev of ['teal', Array(6).fill('teal'), {}]) assert.equal((await save(c, 'mine', 2, prev)).status, 400);
  assert.equal((await save(c, 'mine', 2, [null, 5, {}])).status, 200); // odd entries just don't match
});

test('history: one entry per burst of autosaves, plus clears and other people; staff only, last 200', async context => {
  t.list.db.run('DELETE FROM answers'); t.list.db.run('DELETE FROM answers_history');
  const admin = await t.loggedIn('admin@example.com', 'admin'), sam = await t.loggedIn('sam2@example.com');
  const real = Date.now;
  let rev = 0, ahead = 0;
  context.mock.method(Date, 'now', () => real() + ahead);
  const save = async (value, who = c) => { rev = (await who.patch({ anything: { value, base: rev } })).saved.anything; };
  const kept = async () => (await admin.get('/api/admin/history?field=anything')).history;
  for (const v of ['a', 'ab', 'abc']) await save(v);
  assert.equal((await kept()).length, 0);
  for (const v of ['s', 'sa', 'sam']) await save(v, sam); // someone else: keep what was there before
  ahead = 6 * 60e3;
  for (const v of ['samx', 'samxy']) await save(v, sam); // a new burst after a pause
  await save(null, sam); // a wipe
  await save('again', sam);
  const list = await kept();
  assert.deepEqual(list.map(h => [h.value, h.rev]), [['samxy', 8], ['sam', 6], ['abc', 3]]);
  assert.ok(Date.parse(list[0].at));
  for (let i = 0; i < 205; i++) { ahead += 6 * 60e3; await save(`v${i}`); }
  const full = await kept();
  assert.deepEqual([full.length, full[0].value, full.at(-1).value], [200, 'v203', 'v4']);
  assert.equal((await admin.get('/api/admin/history?field=nope')).status, 400);
  assert.equal((await c.get('/api/admin/history?field=anything')).status, 403);
  const dest = path.join(t.dataDir, 'backup');
  execFileSync(process.execPath, ['cli.js', 'backup', dest], { cwd: path.join(import.meta.dirname, '..'), env: { ...process.env, DATA_DIR: t.dataDir } });
  const copy = openDb(path.join(dest, 'clients', t.app.store.bySlug('vape-oasis').id, 'checklist.db'));
  assert.equal(copy.get('SELECT COUNT(*) n FROM answers_history').n, 200);
  copy.close();
});

test('none flags: last write wins and an upload clears them', async () => {
  await c.patch({ 'none:f_logo': { value: true } });
  await c.patch({ 'none:f_photos': { value: true } });
  assert.deepEqual((await c.get('/api/form')).none, { f_logo: true, f_photos: true });
  await c.patch({ 'none:f_photos': { value: false, base: 0 } });
  await c.upload('a.txt', Buffer.from('x'));
  assert.deepEqual((await c.get('/api/form')).none, {});
});

test('submit, then change, then send again', async () => {
  assert.equal((await c.get('/api/form')).submittedAt, null);
  assert.ok((await c.post('/api/submit')).submittedAt);
  const { rev, value } = (await c.get('/api/form')).answers.anything;
  await c.patch({ anything: { value, base: rev } });
  assert.equal((await c.get('/api/form')).changedSinceSubmit, false);
  await c.patch({ anything: { value: 'new', base: rev } });
  assert.equal((await c.get('/api/form')).changedSinceSubmit, true);
  await c.post('/api/submit');
  assert.equal((await c.get('/api/form')).changedSinceSubmit, false);
});

test('pages: client routes, admin, strict paths, headers', async () => {
  const get = (path, method = 'GET') => new Promise((ok, no) => http.request({ port: 4101, path, method }, res => {
    let body = ''; res.on('data', d => { body += d; }).on('end', () => ok({ status: res.statusCode, headers: res.headers, body }));
  }).on('error', no).end());
  for (const p of ['/', '/invite/abc', '/invite/a.b', '/review']) assert.equal((await get(p)).body, 'INDEX', p);
  assert.equal((await get('/admin')).body, 'ADMIN');
  assert.equal((await get('/app.js')).headers['content-type'], 'text/javascript; charset=utf-8');
  for (const p of ['/../portal.db', '/..%2fportal.db', '/%2e%2e/portal.db', '/..%5cportal.db', '/leak.txt', '/%00.js', '/%E0%A4%A', '/.env', '/portal.db', '/missing.js', '/api', '/api/nope', '//etc/passwd.txt'])
    assert.equal((await get(p)).status, 404, p);
  const { headers } = await get('/');
  assert.match(headers['content-security-policy'], /script-src 'self'; style-src 'self'.*frame-ancestors 'none'/);
  assert.equal(headers['referrer-policy'], 'no-referrer');
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal((await get('/api/me')).headers['cache-control'], 'no-store');
  assert.equal((await get('/healthz')).body, 'ok');
});

test('answers and files for removed or changed questions never break anything', async () => {
  const admin = await t.loggedIn('admin2@example.com', 'admin');
  const db = t.list.db, old = (id, value) => db.run('INSERT OR REPLACE INTO answers(id,value,rev,updated_at,updated_by) VALUES(?,?,1,1,?)', id, JSON.stringify(value), 'Billy');
  db.run('DELETE FROM answers');
  const f = await c.upload('old.txt', Buffer.from('x'));
  db.run("UPDATE files SET slot='f_gone' WHERE id=?", f.id);
  const odd = ['text', { other: 'x' }, { a: 1 }, ['a', null, { b: 2 }], 5, true, null, []];
  odd.forEach((v, i) => old(`gone${i}`, v));
  old('approver', 'Billy <082>'); old('none:gone', true);
  for (const v of odd) { // same values under questions whose type has changed since
    for (const id of ['stores', 'slides', 'home_sections', 'launch', 'anything', 'styles']) old(id, v);
    const form = await c.get('/api/form');
    assert.equal(form.status, 200);
    assert.ok(!('approver' in form.answers) && !('retired' in form.data));
    const o = await admin.get('/api/admin/overview');
    assert.equal(o.status, 200, JSON.stringify(v));
    assert.equal(o.retired.find(r => r.id === 'approver').value, 'Billy <082>');
    for (const url of ['export.md', 'export.csv', 'answers.html', 'files.zip']) {
      const res = await admin.raw('GET', `/api/admin/${url}`);
      const text = Buffer.from(await res.arrayBuffer()).toString();
      assert.equal(res.status, 200, `${url} ${JSON.stringify(v)}`);
      assert.ok(text.includes('Questions we no longer ask') && text.includes('approver') && text.includes('old.txt'), url);
    }
  }
  assert.equal((await c.patch({ stores: { value: [], base: 1 } })).status, 200);
  assert.equal((await c.patch({ approver: { value: 'x', base: 1 } })).status, 400);
});
