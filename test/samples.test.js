import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { openDb } from '../lib/db.js';
import { linkOf } from '../lib/form.js';
import { createApp } from '../server.js';
import { boot, Client, PASSWORD } from './helpers.js';

let t, c, staff, acme;
before(async () => {
  t = await boot(4112);
  c = await t.loggedIn(); staff = await t.loggedIn('staff@example.com', 'admin');
  await staff.post('/api/admin/clients', { name: 'Acme', flags: [] });
  acme = await t.loggedIn('acme@example.com', 'client', 'acme');
});
after(() => t.stop());

// Headers are all the server reads, so these are pictures as far as it is concerned.
const png = (w, h, pad = 0) => { const b = Buffer.alloc(33 + pad); Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(b); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; };
const jpg = (w, h) => { const sof = Buffer.from('ffc2000b080000000001011100', 'hex'); sof.writeUInt16BE(h, 5); sof.writeUInt16BE(w, 7); return Buffer.concat([Buffer.from('ffd8ffe1ea60', 'hex'), Buffer.alloc(0xea60 - 2, 0xff), Buffer.from('ffffc40004aaaa', 'hex'), sof]); };
const webp = (kind, w, h) => {
  const b = Buffer.alloc(40); b.write('RIFF'); b.write('WEBP', 8); b.write(kind, 12);
  if (kind === 'VP8X') { b.writeUIntLE(w - 1, 24, 3); b.writeUIntLE(h - 1, 27, 3); }
  if (kind === 'VP8 ') { b.writeUInt16LE(w, 26); b.writeUInt16LE(h, 28); }
  if (kind === 'VP8L') { b[20] = 0x2f; b.writeUInt32LE((w - 1) | (h - 1) << 14, 21); }
  return b;
};
const upload = async (name, body, who = staff) => {
  const u = await who.post('/api/admin/samples/uploads', { name, size: body.length });
  if (u.status !== 201) return u;
  for (let at = 0; ;) {
    const r = await who.json('PUT', `/api/admin/samples/uploads/${u.id}?offset=${at}`, body.subarray(at, at + u.chunkBytes));
    if (r.status !== 200 || r.file) return { ...r, id: r.file?.id };
    at = r.offset;
  }
};
const add = async (image, thumb, more = {}) => staff.post('/api/admin/samples', { image: (await upload('a.png', image)).id, thumb: (await upload('t.png', thumb)).id, name: 'Ours', style: 'Bold and dark', tag: 'shop', ...more });
const pick = async (who, value) => { const { answers } = await who.get('/api/form'); return who.patch({ styles: { value, base: answers.styles?.rev ?? 0 } }); };
const stored = async (who = c) => (await who.get('/api/form')).answers.styles?.value;

test('each client gets what suits them first', async () => {
  const { samples } = await c.get('/api/form');
  assert.deepEqual(samples.map(s => s.id), ['shelf', 'mixed', 'both', 'serve']);
  assert.deepEqual(samples[0], { id: 'shelf', name: 'Shelf', style: 'Calm and clear', tags: ['shop'], w: 1200, h: 2400, src: '/samples/shelf.webp', thumb: '/samples/shelf-t.webp' });
  assert.deepEqual((await acme.get('/api/form')).samples.map(s => s.id), ['serve', 'mixed', 'both', 'shelf']);
});

test('answers: shape and limits; any wording is a fine link', async () => {
  const texts = ['superbalist', 'example.co.za', ' https://a.co ', 'the blue one from Sandton', 'a.co, b.co and c.co', 'javascript:alert(1)', 'https://', '//x', 'user:pass@x.co', '<b>', 'x'.repeat(500), ' '];
  for (const text of texts) {
    const r = await pick(c, { picks: ['shelf'], links: [{ text, note: 'n' }] });
    assert.equal(r.status, 200, text);
    assert.deepEqual(await stored(), { picks: ['shelf'], links: [{ text, note: 'n' }], why: [] });
  }
  for (const [value, want] of [[{}, { picks: [], links: [], why: [] }], [{ links: [{ text: ' ', note: '' }, {}, { note: 'only a note' }, { text: 'a.co', url: 'ignored' }], why: ['Colours'] }, { picks: [], links: [{ text: '', note: 'only a note' }, { text: 'a.co', note: '' }], why: ['Colours'] }]]) {
    assert.equal((await pick(c, value)).status, 200);
    assert.deepEqual(await stored(), want);
  }
  for (const value of [{ picks: ['nope'] }, { picks: ['shelf', 'shelf'] }, { picks: ['__proto__'] }, { picks: [['shelf']] }, { picks: 'shelf' }, { picks: Array(7).fill('x') }, { why: ['Price'] }, { why: ['Fonts', 'Fonts'] },
    { links: Array(6).fill({ text: 'a.co' }) }, { links: [{ text: 'x'.repeat(501) }] }, { links: [{ text: 'a.co', note: 'x'.repeat(201) }] }, { links: [{ text: 5 }] }, { links: [{ text: 'a.co', evil: 1 }] }, { links: [null] }, { extra: 1 }, 'shelf', []])
    assert.equal((await pick(c, value)).status, 400, JSON.stringify(value).slice(0, 80));
});

test('only a text that is one plain web address becomes a link for staff', async () => {
  for (const [text, url] of [['example.co.za', 'https://example.co.za'], [' HTTP://Example.com/a?b=c#d ', 'HTTP://Example.com/a?b=c#d'], ['example.co.za:8080/x', 'https://example.co.za:8080/x'], ['www.caf\u00e9.co', 'https://www.caf\u00e9.co']]) assert.equal(linkOf(text), url);
  for (const text of ['superbalist', 'a.co b.co', 'see a.co', 'a.co,b.co', 'javascript:alert(1)', 'JavaScript://x.com/%0aalert(1)', 'data:text/html,x', 'mailto:a@b.co', 'a@b.co', 'ftp://a.co', 'file:///etc/passwd', '//evil.com', 'https://nodot', 'https://good.co@evil.co', 'https://u:p@evil.co', 'https://a.co\\@evil.co', 'https://', '.co', '3.5', '', null, 5]) assert.equal(linkOf(text), null, String(text));
  await pick(c, { links: [{ text: 'example.co.za' }, { text: 'javascript:alert(1)', url: 'https://sneaky.co' }] });
  const { links } = (await staff.get('/api/admin/overview')).answers.styles.value;
  assert.deepEqual(links, [{ text: 'example.co.za', note: '', url: 'https://example.co.za' }, { text: 'javascript:alert(1)', note: '' }]);
  assert.ok(!('url' in (await stored()).links[0]));
});

test('the printable page: everything on it, nothing on it can run', async () => {
  const evil = '</style><script>alert(1)</script><img src=x onerror=alert(1)>"\'&';
  const before = (await c.get('/api/form')).answers;
  await c.patch({ anything: { value: `line one\n${evil}`, base: before.anything?.rev ?? 0 }, slides: { value: [{ headline: evil }], base: before.slides?.rev ?? 0 } });
  await pick(c, { picks: ['shelf'], links: [{ text: 'example.co.za/"x', note: evil }, { text: 'javascript:alert(1)' }], why: ['Fonts'] });
  await staff.json('PATCH', '/api/admin/clients/vape-oasis', { name: evil });
  const r = await staff.raw('GET', '/api/admin/answers.html?client=vape-oasis'), page = await r.text();
  await staff.json('PATCH', '/api/admin/clients/vape-oasis', { name: 'Vape Oasis' });
  assert.match(r.headers.get('content-type'), /^text\/html/);
  assert.equal(r.headers.get('content-disposition'), null);
  const csp = r.headers.get('content-security-policy'), css = /<style>([^]*?)<\/style>/.exec(page)[1];
  assert.ok(csp.startsWith("default-src 'none'; style-src 'sha256-") && !/script|unsafe/.test(csp) && csp.includes(crypto.createHash('sha256').update(css).digest('base64')));
  assert.doesNotMatch(page, /<script|onerror=alert\(1\)>|href="javascript/i);
  const tags = new Set([...page.matchAll(/<\/?([a-z0-9]+)/gi)].map(m => m[1]));
  assert.deepEqual([...tags].filter(x => !['html', 'head', 'meta', 'title', 'style', 'body', 'h1', 'h2', 'h3', 'p', 'ul', 'li', 'img', 'br', 'span', 'a'].includes(x)), []);
  assert.deepEqual([...page.matchAll(/<img [^>]*>/g)].map(m => m[0]), ['<img src="/samples/shelf-t.webp" alt="">']);
  assert.ok(page.includes('<a href="https://example.co.za/&#34;x" target="_blank" rel="noopener noreferrer">') && page.includes('<li>javascript:alert(1)</li>'));
  for (const text of ['line one\n&#60;/style&#62;', 'Likes: Fonts', 'Skipped', 'Not confirmed yet', 'Ask before launch', '@media print']) assert.ok(page.includes(text), text);
});

test('a pick or a link counts as answered, reasons alone do not', async () => {
  const done = async () => (await staff.get('/api/admin/overview')).progress.done;
  await pick(c, null);
  const none = await done();
  for (const [value, more] of [[{ why: ['Fonts'] }, 0], [{ picks: ['shelf'] }, 1], [{ links: [{ text: 'a.co' }] }, 1], [{}, 0]]) { await pick(c, value); assert.equal(await done(), none + more, JSON.stringify(value)); }
});

test('exports name the picks and list the links', async () => {
  await pick(c, { picks: ['shelf'], links: [{ text: 'a.co/x', note: '=1+1 <b>' }, { text: 'the *blue* one' }], why: ['Fonts', 'Photos'] });
  const text = async url => (await staff.raw('GET', `/api/admin/${url}`)).text();
  assert.match(await text('export.md'), /- Shelf \(shelf\)\n- https:\/\/a\.co\/x : =1\+1 \\<b\\>\n- the \\\*blue\\\* one\n- Likes: Fonts, Photos/);
  assert.match(await text('export.csv'), /"Shelf \(shelf\)\nhttps:\/\/a\.co\/x : =1\+1 <b>\nthe \*blue\* one\nLikes: Fonts, Photos"/);
});

test('picture sizes are read from every format', async () => {
  for (const [name, body] of [['a.png', png(1200, 2400)], ['a.jpg', jpg(1200, 2400)], ['a.webp', webp('VP8X', 1200, 2400)], ['a.webp', webp('VP8 ', 1200, 2400)], ['a.webp', webp('VP8L', 1200, 2400)]]) {
    const r = await staff.post('/api/admin/samples', { image: (await upload(name, body)).id, thumb: (await upload('t.webp', webp('VP8 ', 600, 750))).id, name: 'Size', style: 'x', tag: 'any' });
    assert.deepEqual([r.status, r.sample?.w, r.sample?.h], [201, 1200, 2400], name);
    assert.equal((await staff.json('DELETE', `/api/admin/samples/${r.sample.id}`)).status, 200);
  }
});

test('uploading a sample: refusals, then a real one, served only to people logged in', async () => {
  for (const name of ['a.svg', 'a.gif', 'a.pdf', '', undefined]) assert.equal((await staff.post('/api/admin/samples/uploads', { name, size: 5 })).status, 415, name);
  assert.equal((await staff.post('/api/admin/samples/uploads', { name: 'a.png', size: 10 * 1048576 + 1 })).error, 'too_big');
  const ok = png(1200, 2000), small = png(600, 750);
  for (const [image, thumb, more, status] of [[Buffer.from('<svg onload="x"/>'), small, {}, 415], [Buffer.from('GIF89a00000000000000'), small, {}, 415], [png(0, 10), small, {}, 415], [png(4001, 10), small, {}, 413], [ok, png(1300, 10), {}, 413],
    [ok, png(600, 750, 2 * 1048576), {}, 413], [Buffer.from('ffd8ffe0', 'hex'), small, {}, 415], [ok, small, { name: '' }, 400], [ok, small, { style: 'one two three four five six seven eight nine' }, 400], [ok, small, { tag: 'all' }, 400], [ok, small, { thumb: 'nope' }, 400]])
    assert.equal((await add(image, thumb, more)).status, status, JSON.stringify(more));
  const same = (await upload('a.png', small)).id;
  assert.equal((await staff.post('/api/admin/samples', { image: same, thumb: same, name: 'x', style: 'x', tag: 'any' })).status, 400);

  const image = (await upload('Mine.png', ok)).id, thumb = (await upload('t.png', small)).id, body = { image, thumb, name: 'Ours', style: 'Bold and dark', tag: 'shop' };
  const made = await staff.post('/api/admin/samples', body);
  assert.deepEqual([made.status, made.sample.src, made.sample.uploaded, made.sample.picked], [201, `/api/samples/${image}`, true, 0]);
  assert.equal((await staff.post('/api/admin/samples', body)).status, 200);
  assert.deepEqual((await c.get('/api/form')).samples.map(s => s.id), ['shelf', 'mixed', image, 'both', 'serve']);
  for (const [url, bytes] of [['', ok], ['?thumb=1', small]]) {
    const r = await acme.raw('GET', `/api/samples/${image}${url}`);
    assert.deepEqual([r.status, r.headers.get('content-type'), r.headers.get('x-content-type-options'), r.headers.get('content-disposition')], [200, 'image/png', 'nosniff', 'inline']);
    assert.match(r.headers.get('content-security-policy'), /sandbox/);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), bytes);
    assert.equal((await t.client().get(`/api/samples/${image}${url}`)).status, 401);
  }
  for (const id of ['shelf', thumb, same, 'nope']) assert.equal((await c.get(`/api/samples/${id}`)).status, 404, id);
  assert.equal((await c.get(`/api/files/${image}`)).status, 404); // no client's file
});

test('only staff manage the gallery', async () => {
  for (const [m, url] of [['GET', 'samples'], ['POST', 'samples'], ['PATCH', 'samples/shelf'], ['DELETE', 'samples/shelf'], ['POST', 'samples/uploads'], ['PUT', 'samples/uploads/x?offset=0'], ['GET', 'samples/uploads/x'], ['DELETE', 'samples/uploads/x']]) {
    assert.equal((await c.json(m, `/api/admin/${url}`)).status, 403, url);
    assert.equal((await t.client().json(m, `/api/admin/${url}`)).status, 401, url);
  }
  assert.equal((await staff.raw('POST', '/api/admin/samples', { body: '{}' })).status, 403); // no CSRF token
});

test('hiding, renaming and deleting never break a client who picked it', async context => {
  const patch = (id, body) => staff.json('PATCH', `/api/admin/samples/${id}`, body), del = id => staff.json('DELETE', `/api/admin/samples/${id}`);
  const { id } = (await add(png(1200, 2000), png(600, 750))).sample;
  await pick(c, { picks: [id, 'shelf'] });
  assert.equal((await patch(id, { hidden: true })).sample.picked, 1);
  assert.equal((await patch('shelf', { hidden: true, name: 'Shelf two', style: 'New words', tag: 'any' })).sample.name, 'Shelf two');
  const mine = (await c.get('/api/form')).samples;
  assert.ok(mine.find(s => s.id === id).retired && mine.find(s => s.id === 'shelf').retired);
  assert.ok(!(await acme.get('/api/form')).samples.some(s => [id, 'shelf'].includes(s.id)));
  assert.equal((await pick(c, { picks: ['shelf', id], why: ['Fonts'] })).status, 200);
  assert.match(await (await staff.raw('GET', '/api/admin/export.md')).text(), /Shelf two \(shelf, no longer offered\)/);
  const used = await del(id);
  assert.deepEqual([used.status, used.error, used.picked], [409, 'in_use', 1]);
  assert.equal((await del('shelf')).status, 400);
  assert.equal((await del('nope')).status, 404);
  for (const body of [{ hidden: 1 }, { name: '' }, { style: '' }, { tag: 'x' }]) assert.equal((await patch('shelf', body)).status, 400);

  assert.equal((await pick(acme, { picks: ['shelf'] })).status, 200); // hidden a moment ago, his page still showed it
  await pick(acme, null);
  const real = Date.now;
  const later = context.mock.method(Date, 'now', () => real() + 25 * 3600e3);
  assert.equal((await pick(acme, { picks: ['shelf'] })).status, 400);
  assert.equal((await pick(c, { picks: ['shelf', id] })).status, 200); // still his
  later.mock.restore();

  await staff.json('PATCH', '/api/admin/clients/vape-oasis', { archived: true });
  assert.equal((await del(id)).status, 409);
  await staff.json('PATCH', '/api/admin/clients/vape-oasis', { archived: false });
  c = t.client(); await c.post('/api/login', { email: 'billy@example.com', password: PASSWORD });
  await pick(c, { picks: ['shelf'] });
  assert.equal((await del(id)).status, 200);
  assert.equal((await staff.raw('GET', `/api/samples/${id}`)).status, 404);
  await patch('shelf', { hidden: false });
});

test('uploads that never became a sample are cleared, samples stay', async context => {
  const dir = path.join(t.dataDir, 'samples/uploads'), count = () => fs.readdirSync(dir).filter(f => f !== 'tmp').length;
  const { id } = (await add(png(1200, 2000), png(600, 750))).sample;
  assert.ok(count() > 2);
  const real = Date.now;
  context.mock.method(Date, 'now', () => real() + 25 * 3600e3);
  await t.app.sweep();
  const kept = t.app.db.all('SELECT id,thumb_id FROM samples WHERE uploaded=1');
  assert.ok(kept.some(s => s.id === id));
  assert.equal(count(), kept.length * 2);
});

test('the gallery is in the backup, and survives a changed, missing or broken list of built-in samples', async context => {
  const { id } = (await staff.get('/api/admin/samples')).samples.find(s => s.uploaded);
  await pick(c, { picks: [id, 'both'] });
  for (const s of (await staff.get('/api/admin/samples')).samples) if (s.uploaded && s.id !== id) await staff.json('DELETE', `/api/admin/samples/${s.id}`);
  const dest = path.join(t.dataDir, 'copy'), file = path.join(t.dataDir, 'list.json');
  execFileSync(process.execPath, ['cli.js', 'backup', dest], { cwd: path.join(import.meta.dirname, '..'), env: { ...process.env, DATA_DIR: t.dataDir } });
  context.mock.method(console, 'error', () => {});
  const run = async (content, check) => {
    if (content === null) fs.rmSync(file, { force: true }); else fs.writeFileSync(file, content);
    const app = createApp({ dataDir: dest, samplesFile: file, env: { PORT: '4113', BASE_URL: 'http://localhost:4113' } });
    await new Promise(r => app.server.listen(4113, r));
    try {
      const who = new Client('http://localhost:4113');
      await who.post('/api/login', { email: 'billy@example.com', password: PASSWORD });
      await check(await who.get('/api/form'), who);
    } finally { await app.close(200); }
  };
  await run(JSON.stringify([{ id: 'both', name: 'Both', style: 'x', tags: ['any'], w: 1, h: 1 }, { id: 'fresh', name: 'Fresh', style: 'x', tags: ['shop'], w: 1, h: 1 }]), async (f, who) => {
    assert.deepEqual(f.samples.map(s => s.id), ['fresh', id, 'both']);
    assert.deepEqual(Buffer.from(await (await who.raw('GET', `/api/samples/${id}`)).arrayBuffer()), png(1200, 2000));
  });
  await run('[{ broken', f => assert.deepEqual(f.samples.map(s => s.id), ['fresh', id, 'both']));
  await run(null, f => {
    assert.deepEqual(f.samples.map(s => [s.id, !!s.retired]), [[id, false], ['both', true]]);
    assert.equal(f.answers.styles.value.picks.length, 2);
  });
  const db = openDb(path.join(dest, 'portal.db'));
  assert.equal(db.get("SELECT name FROM samples WHERE id='shelf'").name, 'Shelf two'); // staff wording kept
  db.close();
});

const real = path.join(import.meta.dirname, '../config/samples.json');
test('the real built-in samples are complete', { skip: !fs.existsSync(real) && 'config/samples.json is not there yet' }, () => {
  const list = JSON.parse(fs.readFileSync(real, 'utf8')), dir = path.join(import.meta.dirname, '../public/samples');
  assert.equal(new Set(list.map(s => s.id)).size, list.length);
  for (const s of list) {
    assert.ok(/^[\w-]{1,64}$/.test(s.id) && s.name && s.style.split(' ').length <= 8 && s.tags.length && s.tags.every(x => ['shop', 'service', 'any'].includes(x)) && s.w > 0 && s.h > 0, s.id);
    assert.ok(fs.statSync(path.join(dir, `${s.id}.webp`)).size <= 180 * 1024 && fs.statSync(path.join(dir, `${s.id}-t.webp`)).size <= 45 * 1024, s.id);
  }
});
