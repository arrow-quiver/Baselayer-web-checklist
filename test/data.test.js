import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hashPassword } from '../lib/auth.js';
import { openStore } from '../lib/clients.js';
import { createApp } from '../server.js';
import { boot, Client, PASSWORD, PNG } from './helpers.js';

const ROOT = path.join(import.meta.dirname, '..');
const temp = context => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-data-')); context.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const cli = (dataDir, ...args) => execFileSync(process.execPath, ['cli.js', ...args], { cwd: ROOT, env: { ...process.env, DATA_DIR: dataDir, BASE_URL: 'http://localhost:4106' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
async function serve(context, dataDir, port) {
  const app = createApp({ dataDir, env: { PORT: String(port), BASE_URL: `http://localhost:${port}` } });
  await new Promise(r => app.server.listen(port, r));
  let open = true;
  const stop = async () => { if (open) { open = false; await app.close(200); } };
  context.after(stop);
  return { app, stop, client: () => new Client(`http://localhost:${port}`) };
}

/** A portal.db exactly as the single-client version made it. */
async function oldPortal(dir) {
  const db = new DatabaseSync(path.join(dir, 'portal.db'));
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE users(id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('client','admin')), pass TEXT, disabled INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_seen INTEGER);
    CREATE TABLE sessions(hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
    CREATE TABLE invites(hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), name TEXT NOT NULL, role TEXT NOT NULL, expires INTEGER NOT NULL, used_at INTEGER);
    CREATE TABLE answers(id TEXT PRIMARY KEY, value TEXT NOT NULL, rev INTEGER NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT, updated_by_id INTEGER);
    CREATE TABLE answers_history(n INTEGER PRIMARY KEY, field TEXT NOT NULL, value TEXT NOT NULL, rev INTEGER NOT NULL, at INTEGER NOT NULL, by TEXT);
    CREATE TABLE files(id TEXT PRIMARY KEY, slot TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, mime TEXT NOT NULL, previewable INTEGER NOT NULL, crc INTEGER NOT NULL, created_at INTEGER NOT NULL, uploaded_by TEXT);
    CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  const soon = Date.now() + 86400e3 * 20, pass = await hashPassword(PASSWORD);
  db.prepare('INSERT INTO users VALUES(1,?,?,?,?,0,1,1)').run('staff@example.com', 'Staff', 'admin', pass);
  db.prepare('INSERT INTO users VALUES(2,?,?,?,?,0,1,1)').run('billy@example.com', 'Billy', 'client', pass);
  db.prepare('INSERT INTO sessions VALUES(?,2,?)').run('h1', soon);
  db.prepare("INSERT INTO invites VALUES(?,2,'Billy','client',?,NULL)").run('h2', soon);
  db.prepare("INSERT INTO answers VALUES('colours',?,3,5,'Billy',2)").run('"teal"');
  db.prepare("INSERT INTO answers VALUES('none:f_other','true',1,5,'Billy',2)").run();
  db.prepare("INSERT INTO answers_history VALUES(1,'colours',?,2,4,'Billy')").run('"red"');
  db.prepare("INSERT INTO files VALUES('abc','f_logo','logo.png',?,'image/png',1,0,5,'Billy')").run(PNG.length);
  db.exec("INSERT INTO meta VALUES('secret','keep-me'),('submittedAt','6'),('dirty','1')");
  db.close();
  fs.mkdirSync(path.join(dir, 'uploads/tmp'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'uploads/abc'), PNG);
}
test('a folder from the older single-client version is refused, with a plain reason and untouched', async context => {
  const dir = temp(context);
  await oldPortal(dir);
  const before = (db => { const rows = db.prepare('SELECT * FROM answers').all().length; db.close(); return rows; })(new DatabaseSync(path.join(dir, 'portal.db')));
  assert.throws(() => openStore(dir), /older version for a single client.*Nothing was changed/);
  for (const args of [['server.js'], ['cli.js', 'list-clients']]) {
    const r = spawnSync(process.execPath, args, { cwd: ROOT, env: { ...process.env, DATA_DIR: dir, PORT: '4106' }, encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /older version/);
    assert.doesNotMatch(r.stderr, /at .*\.js:/);
  }
  const db = new DatabaseSync(path.join(dir, 'portal.db'));
  assert.equal(db.prepare('SELECT * FROM answers').all().length, before);
  assert.ok(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='clients'").get() && fs.existsSync(path.join(dir, 'uploads/abc')));
  db.close();
});

test('many processes starting together on an empty folder add Vape Oasis exactly once', async context => {
  for (let round = 0; round < 4; round++) {
    const dir = temp(context);
    const runs = await Promise.all(Array.from({ length: 8 }, () => new Promise(resolve => {
      const p = spawn(process.execPath, ['cli.js', 'list-clients'], { cwd: ROOT, env: { ...process.env, DATA_DIR: dir } });
      let out = '';
      p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { out += /Warning|--trace/.test(d) ? '' : d; });
      p.on('exit', code => resolve([code, out.trim()]));
    })));
    assert.deepEqual(runs, Array(8).fill([0, 'vape-oasis  Vape Oasis']));
    assert.equal(fs.readdirSync(path.join(dir, 'clients')).length, 1);
  }
});

test('Vape Oasis is added once, and never again after it is gone', async context => {
  const dir = temp(context);
  const slugs = () => { const s = openStore(dir), all = s.all(); s.close(); return all.map(c => c.slug); };
  assert.deepEqual([slugs(), slugs()], [['vape-oasis'], ['vape-oasis']]);
  const id = (s => { const c = s.bySlug('vape-oasis'); s.close(); return c.id; })(openStore(dir));
  assert.throws(() => cli(dir, 'delete-client', 'vape-oasis'), /Add --yes/);
  assert.match(cli(dir, 'delete-client', 'vape-oasis', '--yes'), /Deleted Vape Oasis/);
  assert.ok(!fs.existsSync(path.join(dir, 'clients', id)));
  assert.deepEqual([slugs(), slugs()], [[], []]);
  assert.equal(cli(dir, 'add-client', 'Vape Oasis', 'shop,till'), 'vape-oasis');
  assert.deepEqual(slugs(), ['vape-oasis']);
});

test('command line: add, invite, move, refuse', async context => {
  const dir = temp(context);
  assert.equal(cli(dir, 'add-client', 'Smith Law', 'premises'), 'smith-law');
  assert.throws(() => cli(dir, 'add-client', 'Other', 'nope'), /don't know the choice/);
  assert.match(cli(dir, 'list-clients'), /vape-oasis {2}Vape Oasis\nsmith-law {2}Smith Law/);
  assert.throws(() => cli(dir, 'invite', 'a@b.co', 'Ann', 'nope'), /These exist: vape-oasis, smith-law/);
  assert.throws(() => cli(dir, 'invite', 'a@b.co', 'Ann'), /Usage/);
  const { client } = await serve(context, dir, 4106);
  const join = async (...args) => { const c = client(); const r = await c.post('/api/invite', { token: cli(dir, 'invite', ...args).split('/').pop(), password: PASSWORD }); return [c, r.user]; };
  const [ann, user] = await join('a@b.co', 'Ann', 'smith-law');
  assert.equal(user.client.slug, 'smith-law');
  const [, moved] = await join('a@b.co', 'Ann', 'vape-oasis');
  assert.equal(moved.client.slug, 'vape-oasis');
  assert.equal((await ann.get('/api/form')).status, 401);
  const [boss, staff] = await join('boss@b.co', 'Boss', '--staff');
  assert.deepEqual([staff.role, staff.client], ['admin', null]);
  // Deleted while the portal runs: gone at once, and everyone else carries on.
  boss.slug = 'smith-law';
  assert.equal((await boss.get('/api/form')).status, 200);
  cli(dir, 'delete-client', 'smith-law', '--yes');
  assert.equal((await boss.get('/api/form')).status, 404);
  boss.slug = 'vape-oasis';
  assert.equal((await boss.get('/api/form')).status, 200);
});

test('delete-client leaves no trace of the person, also while the portal runs, nor in later backups', async context => {
  const dir = temp(context), { app, client, stop } = await serve(context, dir, 4106);
  cli(dir, 'add-client', 'Zebrafish Traders', 'shop');
  const c = client();
  await c.post('/api/invite', { token: cli(dir, 'invite', 'quagga@zebra.example', 'Quagga Person', 'zebrafish-traders').split('/').pop(), password: PASSWORD });
  await c.patch({ anything: { value: 'okapi secret', base: 0 }, styles: { value: { picks: [], links: [{ text: 'okapi.example' }] }, base: 0 } });
  await c.upload('okapi.png', PNG);
  const found = root => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(f => f.isFile())
    .map(f => path.join(f.parentPath, f.name)).filter(f => /zebra|quagga|okapi/i.test(fs.readFileSync(f, 'latin1')));
  const openFiles = () => fs.readdirSync('/proc/self/fd').map(n => { try { return fs.readlinkSync(`/proc/self/fd/${n}`); } catch { return ''; } }).filter(l => l.includes(id));
  const { id } = app.store.bySlug('zebrafish-traders');
  assert.ok(found(dir).length && openFiles().length);
  cli(dir, 'delete-client', 'zebrafish-traders', '--yes');
  assert.deepEqual(found(dir), []);
  app.letGo();
  assert.deepEqual(openFiles(), []);
  cli(dir, 'backup', path.join(dir, 'bk'));
  assert.deepEqual(found(dir), []);
  await stop();
  assert.deepEqual(found(dir), []);
});

test('backup of a running portal restores every client into an empty folder', async context => {
  const t = await boot(4108);
  const staff = await t.loggedIn('staff@example.com', 'admin');
  await staff.post('/api/admin/clients', { name: 'Acme' });
  const people = [['vape-oasis', await t.loggedIn('a@example.com')], ['acme', await t.loggedIn('b@example.com', 'client', 'acme')]];
  for (const [slug, c] of people) {
    await c.patch({ colours: { value: 'first', base: 0 } });
    await c.patch({ colours: { value: null, base: 1 } });
    await c.patch({ colours: { value: `of ${slug}`, base: 2 } });
    await c.upload('logo.png', Buffer.concat([PNG, Buffer.from(slug)]));
    await c.post('/api/uploads', { slot: 'f_logo', name: 'half.png', size: 10 });
  }
  const away = temp(context), copy = path.join(away, 'copy');
  assert.match(cli(t.dataDir, 'backup', copy), /Backed up/);
  assert.throws(() => cli(t.dataDir, 'backup', copy), /EEXIST/);
  assert.ok(!fs.readdirSync(copy, { recursive: true }).some(f => f.includes('tmp')));
  await t.stop();
  const { client } = await serve(context, copy, 4109);
  const boss = client();
  await boss.post('/api/login', { email: 'staff@example.com', password: PASSWORD });
  assert.deepEqual((await boss.get('/api/admin/clients')).clients.map(c => [c.slug, c.files]), [['vape-oasis', 1], ['acme', 1]]);
  for (const [slug, email] of [['vape-oasis', 'a@example.com'], ['acme', 'b@example.com']]) {
    const c = client();
    assert.equal((await c.post('/api/login', { email, password: PASSWORD })).status, 200);
    const f = await c.get('/api/form');
    assert.equal(f.answers.colours.value, `of ${slug}`);
    assert.deepEqual(Buffer.from(await (await c.raw('GET', `/api/files/${f.files[0].id}`)).arrayBuffer()), Buffer.concat([PNG, Buffer.from(slug)]));
    boss.slug = slug;
    assert.equal((await boss.get('/api/admin/history?field=colours')).history[0].value, 'first');
  }
});

test('one damaged client does not stop the backup of the others, but it is reported', async context => {
  const dir = temp(context), dest = path.join(dir, 'bk');
  cli(dir, 'add-client', 'Broken'); cli(dir, 'add-client', 'Fine');
  const store = openStore(dir), idOf = slug => store.bySlug(slug).id, [bad, fine] = [idOf('broken'), idOf('fine')];
  fs.writeFileSync(path.join(store.dirOf(bad), 'checklist.db'), 'garbage'.repeat(3000));
  store.close();
  const r = spawnSync(process.execPath, ['cli.js', 'backup', dest], { cwd: ROOT, env: { ...process.env, DATA_DIR: dir }, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /NOT BACKED UP.*\nBroken/);
  assert.ok(fs.existsSync(path.join(dest, 'clients', fine, 'checklist.db')));
});

test('nothing in the code can call out', () => {
  const files = ['server.js', 'cli.js', ...fs.readdirSync(path.join(ROOT, 'lib')).map(f => `lib/${f}`)];
  const allowed = ['node:crypto', 'node:fs', 'node:fs/promises', 'node:http', 'node:net', 'node:path', 'node:sqlite', 'node:stream', 'node:stream/promises', 'node:url', 'node:util', 'node:zlib'];
  for (const f of files) {
    const code = fs.readFileSync(path.join(ROOT, f), 'utf8');
    for (const [, m] of code.matchAll(/^(?:import|export)\b.*?from '([^']+)'/gm)) assert.ok(m.startsWith('./') || m.startsWith('../') || allowed.includes(m), `${f} imports ${m}`);
    assert.doesNotMatch(code, /\bfetch\(|WebSocket|EventSource|https?\.(request|get)\(|\bnet\.(?!isIP)|http\.(?!createServer)\w+\(|getBuiltinModule|\bimport\(|\brequire\(|createConnection|sendmail|smtp/i, f);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'))).dependencies, undefined);
});

test('a real run through the whole portal opens no outbound connection', async context => {
  const dir = temp(context), log = path.join(dir, 'calls.log'), hook = path.join(dir, 'hook.mjs');
  fs.writeFileSync(log, '');
  fs.writeFileSync(hook, `import net from 'node:net'; import dns from 'node:dns'; import dgram from 'node:dgram'; import cp from 'node:child_process'; import fs from 'node:fs';
const note = what => fs.appendFileSync(${JSON.stringify(log)}, what + '\\n');
for (const [o, names] of [[net.Socket.prototype, ['connect']], [dns, ['lookup', 'resolve', 'resolve4']], [dgram.Socket.prototype, ['send', 'connect']], [cp, ['spawn', 'exec', 'execFile', 'fork']]])
  for (const n of names) { const real = o[n]; o[n] = function (...a) { note(n); return real.apply(this, a); }; }
process.on('SIGUSR2', () => net.connect(1, '127.0.0.1').on('error', () => {}));`);
  const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', hook, 'server.js'],
    { cwd: ROOT, env: { ...process.env, PORT: '4110', DATA_DIR: path.join(dir, 'data'), BASE_URL: 'http://localhost:4110', ADMIN_EMAIL: 'boss@example.com', RUN_UID: '' } });
  const exited = new Promise(r => srv.on('exit', r));
  context.after(() => { srv.kill('SIGKILL'); return exited; });
  let out = '';
  await new Promise(r => srv.stdout.on('data', d => { out += d; if (/invite\/\S+\s/.test(out)) r(); }));
  const staff = new Client('http://localhost:4110');
  assert.equal((await staff.post('/api/invite', { token: /invite\/(\S+)/.exec(out)[1], password: PASSWORD })).status, 200);
  const { link, slug } = await staff.post('/api/admin/clients', { name: 'Acme', flags: ['shop'], person: { name: 'Bea', email: 'bea@example.com' } });
  const bea = new Client('http://localhost:4110');
  await bea.post('/api/invite', { token: link.split('/').pop(), password: PASSWORD });
  await bea.patch({ colours: { value: 'see https://example.com', base: 0 } });
  assert.equal((await bea.upload('logo.png', PNG)).status, 201);
  assert.ok((await bea.post('/api/submit')).submittedAt);
  await staff.post('/api/admin/staff', { name: 'Kim', email: 'kim@example.com' });
  for (const url of ['export.md', 'export.csv', 'files.zip']) await (await staff.raw('GET', `/api/admin/${url}?client=${slug}`)).arrayBuffer();
  await staff.get('/api/admin/clients');
  assert.equal(fs.readFileSync(log, 'utf8'), '');
  srv.kill('SIGUSR2'); // the check itself works
  for (let i = 0; i < 50 && !fs.readFileSync(log, 'utf8'); i++) await new Promise(r => setTimeout(r, 20));
  assert.match(fs.readFileSync(log, 'utf8'), /connect/);
  srv.kill('SIGTERM');
  assert.equal(await exited, 0);
});
