import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { boot, PASSWORD, PNG } from './helpers.js';
import { openStore } from '../lib/clients.js';

const cli = (t, ...args) => execFileSync('node', ['cli.js', ...args], { cwd: path.join(import.meta.dirname, '..'), encoding: 'utf8', env: { ...process.env, DATA_DIR: t.dataDir, BASE_URL: t.base, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' } });

test('reset-client empties one checklist while the portal runs, and logins still work', async () => {
  const t = await boot(4119);
  try {
    const c = await t.loggedIn(), a = await t.loggedIn('staff@example.com', 'admin');
    const other = t.app.store.create({ name: 'Smith Law', flags: [] });
    const o = await t.loggedIn('jane@smith.example', 'client', other.slug);
    await c.patch({ colours: { value: 'teal', base: 0 } });
    await o.patch({ colours: { value: 'navy', base: 0 } });
    assert.equal((await c.upload('logo.png', PNG)).status, 201);
    const old = t.app.store.dirOf(t.app.store.bySlug('vape-oasis').id);
    assert.throws(() => cli(t, 'reset-client', 'vape-oasis'));
    assert.match(cli(t, 'reset-client', 'vape-oasis', '--yes'), /Emptied/);
    const now = await c.get('/api/form');
    assert.equal(now.status, 200);
    assert.deepEqual([now.answers, now.files, now.submittedAt ?? null], [{}, [], null]);
    assert.equal((await o.get('/api/form')).answers.colours.value, 'navy');
    assert.equal(fs.existsSync(old), false);
    assert.equal((await c.patch({ colours: { value: 'blue', base: 0 } })).saved.colours, 1);
    assert.equal((await c.upload('logo.png', PNG)).status, 201);
    assert.equal((await a.get('/api/admin/overview')).files.length, 1);
    const again = t.client();
    assert.equal((await again.post('/api/login', { email: 'billy@example.com', password: PASSWORD })).status, 200);
  } finally { await t.stop(); }
});

test('a newer version of the first client\'s questions replaces the old ones once, and keeps answers', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-ver-'));
  let s = openStore(dir);
  const { id, form } = s.bySlug('vape-oasis'), old = JSON.parse(form);
  assert.ok(old.version >= 2);
  const ids = old.steps.flatMap(x => x.fields.map(f => f.id));
  for (const q of ['gateways', 'couriers', 'domain_at', 'takeover']) assert.ok(ids.includes(q), q);
  delete old.version; old.steps = old.steps.slice(0, 1);
  s.db.run('UPDATE clients SET form=? WHERE id=?', JSON.stringify(old), id);
  const lawId = s.create({ name: 'Smith Law', flags: [] }).id, law = s.byId(lawId).form;
  s.close();
  s = openStore(dir);
  assert.equal(s.byId(id).form, form);
  assert.equal(s.byId(lawId).form, law);
  s.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
