import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server.js';

const PUBLIC = path.join(import.meta.dirname, '../public');
async function run(t, publicDir) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-'));
  const app = createApp({ dataDir, publicDir, env: { INSECURE_HTTP: '1', BASE_URL: 'http://localhost' } });
  const server = app.server ?? app;
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(async () => { server.closeAllConnections?.(); await (app.close?.() ?? new Promise(r => server.close(r))); fs.rmSync(dataDir, { recursive: true, force: true }); });
  return p => fetch(`http://127.0.0.1:${server.address().port}${p}`, { headers: { 'If-None-Match': '*' } });
}

test('browsers are told to keep nothing, and always get the full file', async t => {
  const get = await run(t, PUBLIC);
  for (const p of ['/', '/admin', '/invite/abc', '/app.js', '/admin.js', '/app.css', '/favicon.svg', '/fonts/geist.woff2', '/api/me', '/nope.js']) {
    const r = await get(p);
    assert.equal(r.headers.get('cache-control'), 'no-store', p);
    assert.equal(r.headers.get('etag'), null, p);
    assert.equal(r.status, p === '/nope.js' ? 404 : 200, p);
  }
});

test('the build mark changes only when the pages change', async t => {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'pub-'));
  t.after(() => fs.rmSync(copy, { recursive: true, force: true }));
  fs.cpSync(PUBLIC, copy, { recursive: true });
  const mark = async dir => (await (await run(t, dir))('/api/me')).headers.get('x-build');
  const first = await mark(PUBLIC);
  assert.match(first, /^[0-9a-f]{12}$/);
  assert.equal(await mark(copy), first);
  fs.appendFileSync(path.join(copy, 'app.css'), '\n');
  assert.notEqual(await mark(copy), first);
});
