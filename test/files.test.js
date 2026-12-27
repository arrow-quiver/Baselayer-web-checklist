import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { toCsv, toMarkdown } from '../lib/export.js';
import { createApp } from '../server.js';
import { boot, PNG } from './helpers.js';

let t, c, a;
before(async () => { t = await boot(4102, { MAX_FILE_MB: '3', MAX_TOTAL_MB: '6' }); c = await t.loggedIn(); a = await t.loggedIn('admin@example.com', 'admin'); });
after(() => t.stop());
const MB = 1048576, CHUNK = 262144;
const onDisk = () => fs.readdirSync(t.uploads).filter(f => f !== 'tmp').length + fs.readdirSync(path.join(t.uploads, 'tmp')).length;
const wipe = async () => { for (const f of (await c.get('/api/form')).files) await c.json('DELETE', `/api/files/${f.id}`); };

const start = (size, who = c) => who.post('/api/uploads', { slot: 'f_logo', name: 'a.zip', size });

test('upload, download, preview, delete', async () => {
  const f = await c.upload('Logo é "1".PNG', PNG);
  assert.equal(f.status, 201);
  assert.deepEqual([f.name, f.size, f.mime, f.previewable, f.slot], ['Logo é "1".PNG', PNG.length, 'image/png', true, 'f_logo']);
  const d = await c.raw('GET', `/api/files/${f.id}`);
  assert.equal(d.headers.get('content-type'), 'application/octet-stream');
  assert.match(d.headers.get('content-disposition'), /^attachment; filename="Logo _ _1_\.PNG"; filename\*=UTF-8''Logo%20%C3%A9%20%221%22\.PNG$/);
  assert.deepEqual(Buffer.from(await d.arrayBuffer()), PNG);
  const p = await c.raw('GET', `/api/files/${f.id}?preview=1`);
  assert.deepEqual([p.headers.get('content-type'), p.headers.get('content-disposition')], ['image/png', 'inline']);
  await p.arrayBuffer();
  assert.equal((await t.client().get(`/api/files/${f.id}`)).status, 401);
  assert.equal((await c.json('DELETE', `/api/files/${f.id}`)).status, 200);
  assert.equal((await c.json('DELETE', `/api/files/${f.id}`)).status, 404);
  assert.equal(onDisk(), 0);
});

test('spoofed images and SVGs never get an inline preview', async () => {
  for (const [name, body] of [['x.png', '<script>alert(1)</script>'], ['x.svg', '<svg onload="alert(1)"/>'], ['x.pdf', PNG]]) {
    const f = await c.upload(name, Buffer.from(body));
    assert.deepEqual([f.status, f.previewable], [201, false], name);
    assert.equal((await c.get(`/api/files/${f.id}?preview=1`)).status, 404);
  }
  await wipe();
});

test('names: traversal is flattened, bad types, slots and empty files are refused', async () => {
  for (const [raw, want] of [['../../etc/passwd.txt', 'passwd.txt'], ['C:\\x\\..\\evil.txt', 'evil.txt'], ['..txt.txt', 'txt.txt'], ['a\u202egnp.txt', 'agnp.txt'], ['a\r\nb.txt', 'a b.txt'], ['x'.repeat(400) + '.txt', 'x'.repeat(150) + '.txt']])
    assert.equal((await c.upload(raw, Buffer.from('x'))).name, want);
  for (const bad of ['a.exe', 'a.html', 'a.png.js', 'png', '.png', '', 'a.png/']) assert.equal((await c.upload(bad, PNG)).status, 415, bad);
  assert.equal((await c.upload('a.png', PNG, 'anything')).status, 400);
  assert.equal((await c.upload('a.png', PNG, '../x')).status, 400);
  assert.equal((await c.upload('a.png', Buffer.alloc(0))).status, 400);
  await wipe();
  assert.equal(onDisk(), 0);
});

test('limits: checked and reserved up front, freed on cancel and delete', async () => {
  assert.equal((await start(3 * MB + 1)).error, 'too_big');
  for (const size of [undefined, -1, 1.5, '5', 1e300]) assert.equal((await start(size)).status, 400, String(size));
  const both = await Promise.all([1, 2, 3].map(() => start(2.5 * MB)));
  assert.deepEqual(both.map(r => r.status).sort(), [201, 201, 413]);
  assert.equal((await start(2 * MB)).error, 'total_full');
  assert.equal((await c.get('/api/form')).limits.usedBytes, 0);
  for (const u of both.filter(r => r.id)) assert.equal((await c.json('DELETE', `/api/uploads/${u.id}`)).status, 200);
  assert.equal((await c.upload('a.zip', Buffer.alloc(3 * MB))).status, 201);
  assert.equal((await c.upload('b.zip', Buffer.alloc(3 * MB))).status, 201);
  assert.equal((await start(1)).error, 'total_full');
  await wipe();
  assert.equal((await c.get('/api/form')).limits.usedBytes, 0);
  assert.equal(onDisk(), 0);
});

test('chunks: resume, wrong offsets, bad sizes, and a safe retry of the last one', async () => {
  const body = crypto.randomBytes(2 * CHUNK + 10), u = await start(body.length);
  assert.equal(u.chunkBytes, CHUNK);
  assert.equal((await c.put(u.id, 5, Buffer.from('x'))).offset, 0);
  assert.equal((await c.put(u.id, 0, Buffer.alloc(CHUNK + 1))).status, 413);
  assert.equal((await c.put(u.id, 0, Buffer.alloc(0))).status, 400);
  assert.equal((await c.json('PUT', `/api/uploads/${u.id}`, Buffer.from('x'))).status, 400);
  assert.equal((await c.put(u.id, 0, body.subarray(0, CHUNK))).offset, CHUNK);
  const again = await c.put(u.id, 0, body.subarray(0, CHUNK));
  assert.deepEqual([again.status, again.error, again.offset], [409, 'offset', CHUNK]);
  assert.deepEqual((await c.get(`/api/uploads/${u.id}`)).data, { offset: CHUNK, size: body.length });
  await c.put(u.id, CHUNK, body.subarray(CHUNK, 2 * CHUNK));
  assert.equal((await c.put(u.id, 2 * CHUNK, Buffer.alloc(11))).status, 400);
  const last = await Promise.all([1, 2, 3].map(() => c.put(u.id, 2 * CHUNK, body.subarray(2 * CHUNK))));
  last.push(await c.put(u.id, 2 * CHUNK, body.subarray(2 * CHUNK)));
  for (const r of last) assert.deepEqual([r.status, r.offset, r.file.id], [200, body.length, last[0].file.id]);
  assert.equal((await c.get('/api/form')).files.length, 1);
  assert.deepEqual(Buffer.from(await (await c.raw('GET', `/api/files/${last[0].file.id}`)).arrayBuffer()), body);
  assert.equal((await c.json('DELETE', `/api/uploads/${u.id}`)).error, 'already_done');
  await wipe();
  assert.equal((await c.put(u.id, 2 * CHUNK, body.subarray(2 * CHUNK))).status, 404);
});

test('chunks: the same piece sent in parallel lands once', async () => {
  const body = crypto.randomBytes(CHUNK + 500), u = await start(body.length);
  const r = await Promise.all([1, 2, 3, 4].map(() => c.put(u.id, 0, body.subarray(0, CHUNK))));
  assert.deepEqual(r.map(x => x.status).sort(), [200, 409, 409, 409]);
  const { file } = await c.put(u.id, CHUNK, body.subarray(CHUNK));
  assert.deepEqual(Buffer.from(await (await c.raw('GET', `/api/files/${file.id}`)).arrayBuffer()), body);
  await wipe();
});

test('weak signal: a chunk cut off midway keeps the bytes that arrived', async () => {
  const body = crypto.randomBytes(1000), u = await start(1000);
  await new Promise(resolve => {
    const req = http.request({ port: 4102, method: 'PUT', path: `/api/uploads/${u.id}?offset=0`, headers: { cookie: `sid=${c.cookies.sid}`, 'X-CSRF': c.csrf, 'Content-Length': 1000 } });
    req.on('error', resolve);
    req.write(body.subarray(0, 600));
    setTimeout(() => req.destroy(new Error('cut')), 100);
  });
  assert.equal((await c.get(`/api/uploads/${u.id}`)).offset, 600);
  assert.equal((await c.put(u.id, 0, body)).offset, 600); // 409, resync
  const { file } = await c.put(u.id, 600, body.subarray(600));
  assert.deepEqual(Buffer.from(await (await c.raw('GET', `/api/files/${file.id}`)).arrayBuffer()), body);
  await wipe();
});

test('uploads belong to their owner and need login and CSRF', async () => {
  const u = await start(10), url = `/api/uploads/${u.id}`;
  assert.equal((await a.get(url)).status, 404);
  assert.equal((await a.put(u.id, 0, Buffer.alloc(10))).status, 404);
  assert.equal((await a.json('DELETE', url)).status, 404);
  assert.equal((await t.client().put(u.id, 0, Buffer.alloc(10))).status, 401);
  for (const [m, p] of [['POST', '/api/uploads'], ['PUT', `${url}?offset=0`], ['DELETE', url]]) assert.equal((await c.raw(m, p, { body: '{}' })).status, 403);
  assert.equal((await c.json('POST', '/api/files?slot=f_logo&name=a.zip', Buffer.from('x'))).status, 404);
  assert.equal((await c.json('DELETE', url)).status, 200);
  assert.equal((await c.get(url)).status, 404);
  assert.equal(onDisk(), 0);
});

test('unfinished uploads: capped, idle ones give way, old ones are swept', async context => {
  const ids = [];
  for (let i = 0; i < 10; i++) ids.push((await start(10)).id);
  assert.equal((await start(10)).status, 429);
  const real = Date.now;
  let ahead = 31e3;
  context.mock.method(Date, 'now', () => real() + ahead);
  await c.put(ids[0], 0, Buffer.from('x')); // still moving, so the next oldest goes instead
  assert.equal((await start(10)).status, 201);
  const left = await Promise.all(ids.map(id => c.get(`/api/uploads/${id}`).then(r => r.status)));
  assert.deepEqual(left, [200, 404, ...Array(8).fill(200)]);
  await t.app.sweep();
  assert.equal(onDisk(), 10);
  ahead += 24 * 3600e3;
  await t.app.sweep();
  assert.equal(onDisk(), 0);
});

test('zip: valid for python, unique safe names, right contents, notes missing files', async () => {
  for (const [name, body] of [['Logo.png', 'one'], ['logo.PNG', 'two'], ['logo.png', 'three'], ['con.txt', 'four'], ['a:b?.txt', 'five'], ['café.txt', 'six']]) await c.upload(name, Buffer.from(body));
  const lost = await c.upload('lost.txt', Buffer.from('gone'));
  fs.rmSync(path.join(t.uploads, lost.id));
  const res = await a.raw('GET', '/api/admin/files.zip');
  const file = path.join(t.dataDir, 'out.zip');
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  const out = JSON.parse(execFileSync('python3', ['-I', '-c', `
import zipfile, json, sys
z = zipfile.ZipFile(sys.argv[1])
assert z.testzip() is None
print(json.dumps({n: z.read(n).decode() for n in z.namelist()}))`, file]));
  assert.match(out['answers.md'], /^# Vape Oasis/);
  assert.match(out['MISSING.txt'], /lost\.txt/);
  delete out['answers.md']; delete out['MISSING.txt'];
  assert.deepEqual(out, { 'f_logo/Logo.png': 'one', 'f_logo/logo (2).PNG': 'two', 'f_logo/logo (3).png': 'three', 'f_logo/_con.txt': 'four', 'f_logo/a_b_.txt': 'five', 'f_logo/café.txt': 'six' });
  await wipe();
});

test('space held by his own abandoned uploads comes back after 30 s, others keep theirs', async context => {
  const mine = await start(3 * MB), theirs = await start(3 * MB, a);
  assert.equal((await start(10)).error, 'total_full');
  const real = Date.now;
  context.mock.method(Date, 'now', () => real() + 31e3);
  const next = await start(10);
  assert.equal(next.status, 201);
  assert.equal((await c.get(`/api/uploads/${mine.id}`)).status, 404);
  assert.equal((await a.get(`/api/uploads/${theirs.id}`)).status, 200);
  await c.json('DELETE', `/api/uploads/${next.id}`);
  await a.json('DELETE', `/api/uploads/${theirs.id}`);
});

test('CorelDRAW logos are accepted, download only', async () => {
  const f = await c.upload('logo.cdr', PNG);
  assert.deepEqual([f.status, f.previewable], [201, false]);
  await wipe();
});

test('a restart clears unfinished uploads', async () => {
  const other = await boot(4103);
  const who = await other.loggedIn();
  await start(10, who);
  assert.equal(fs.readdirSync(path.join(other.uploads, 'tmp')).length, 1);
  await other.app.close(200);
  const again = createApp({ dataDir: other.dataDir, env: { PORT: '4103' } });
  again.checklist('vape-oasis');
  assert.equal(fs.readdirSync(path.join(other.uploads, 'tmp')).length, 0);
  await again.close(0);
  fs.rmSync(other.dataDir, { recursive: true, force: true });
});

test('exports: markdown and CSV cannot be broken out of', async () => {
  await c.patch({ colours: { value: '=HYPERLINK("http://evil","x")' }, anything: { value: '# Fake\n<img src=x>\n1. [a](javascript:x)' }, launch: { value: 'No rush' }, 'none:f_photos': { value: true } });
  const md = await (await a.raw('GET', '/api/admin/export.md')).text();
  assert.ok(md.includes('> \\# Fake  \n> \\<img src=x\\>  \n> 1\\. \\[a\\](javascript:x)'), md);
  assert.ok(md.includes("- Doesn't have it") && md.includes('_Skipped_'));
  const csv = path.join(t.dataDir, 'out.csv');
  fs.writeFileSync(csv, Buffer.from(await (await a.raw('GET', '/api/admin/export.csv')).arrayBuffer()));
  const read = () => JSON.parse(execFileSync('python3', ['-I', '-c', 'import csv,json,sys; print(json.dumps(list(csv.reader(open(sys.argv[1],encoding="utf-8-sig",newline="")))))', csv]));
  const rows = read();
  const cell = q => rows.find(r => r[1] === q)[2];
  assert.equal(cell('Colours to use or avoid'), '\'=HYPERLINK("http://evil","x")');
  assert.ok(rows.every(r => r.length === 5));
  await c.patch({ colours: { value: '+27 82', base: 1 } });
  fs.writeFileSync(csv, Buffer.from(await (await a.raw('GET', '/api/admin/export.csv')).arrayBuffer()));
  assert.equal(read().find(r => r[1] === 'Colours to use or avoid')[2], "'+27 82");
});

test('admin overview counts progress', async () => {
  const o = await a.get('/api/admin/overview');
  assert.equal(o.progress.total, o.form.steps.flatMap(s => s.fields).length);
  assert.equal(o.progress.done, 4); // three answers and one "don't have it"
  assert.equal(o.answers.anything.updatedBy, 'Billy');
  assert.equal(toMarkdown(o).split('\n### ').length - 1, o.progress.total);
  assert.equal(toCsv(o).includes('undefined'), false);
});

test('stores: confirmed or edited, with hours, before they count; exports say which', async () => {
  const o = await a.get('/api/admin/overview');
  const base = o.form.steps.flatMap(s => s.fields).find(f => f.id === 'stores').default;
  const hours = { weekday: '09:00 to 18:00', saturday: '09:00 to 15:00', sunday: 'Closed' };
  let rev = 0;
  const save = async value => { rev = (await c.patch({ stores: { value, base: rev } })).saved.stores; const s = await a.get('/api/admin/overview'); return [s.stores.map(x => x.status), s.progress.done - o.progress.done, s.stores[2]?.missingHours]; };
  const all = ['weekday', 'saturday', 'sunday'];
  assert.deepEqual(o.stores.map(s => [s.status, s.missingHours]), Array(3).fill(['unconfirmed', all]));
  assert.deepEqual(await save(base.map(s => ({ ...s, confirmed: 'yes' }))), [Array(3).fill('confirmed'), 0, all]);
  assert.deepEqual(await save(base.map(s => ({ ...s, ...hours }))), [Array(3).fill('unconfirmed'), 0, []]);
  assert.deepEqual(await save([{ ...base[0], phone: '1', ...hours }, { ...base[1], ...hours, confirmed: 'yes' }, { ...base[2], ...hours, confirmed: 'yes', sunday: ' ' }]), [['edited', 'confirmed', 'confirmed'], 0, ['sunday']]);
  const md = await (await a.raw('GET', '/api/admin/export.md')).text();
  assert.match(md, /Phone 1 .*Changed by the client\n/);
  assert.match(md, /Confirmed by the client · Hours missing: Sunday and public holidays/);
  assert.deepEqual(await save([{ ...base[0], phone: '1', ...hours }, { ...base[1], ...hours, confirmed: 'yes' }]), [['edited', 'confirmed'], 1, undefined]);
  assert.deepEqual((await save([])).slice(0, 2), [[], 0]);
  await save(null);
  for (const url of ['export.md', 'export.csv']) {
    const text = await (await a.raw('GET', `/api/admin/${url}`)).text();
    assert.equal(text.split('Not confirmed yet').length, 4, url);
    assert.ok(text.includes('Ask before launch') && text.includes('Device warranty period'), url);
  }
});

test('"later" is for staff only', async () => {
  assert.ok((await a.get('/api/admin/overview')).later.includes('Device warranty period'));
  assert.ok(!JSON.stringify((await c.get('/api/form')).data).includes('Device warranty period'));
});
