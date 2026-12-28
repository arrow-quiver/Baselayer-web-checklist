import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHECKLIST, REGISTRY, openDb } from './db.js';
import { HttpError, cleanName, nameKey, randomToken } from './util.js';
import { buildForm, checkForm } from './template.js';

const CONFIG = path.join(path.dirname(fileURLToPath(import.meta.url)), '../config');
const readConfigFile = name => JSON.parse(fs.readFileSync(path.join(CONFIG, name), 'utf8'));
const FIRST = { slug: 'vape-oasis', name: 'Vape Oasis', welcome: 'the Vape Oasis', file: 'clients/vape-oasis.json' };

const newId = () => crypto.randomBytes(16).toString('hex');
const has = (db, table, column = '') => !!db.raw.prepare('SELECT 1 FROM pragma_table_info(?) WHERE ? IN (name, \'\')').get(table, column);
const line = (v, max, msg) => {
  const s = cleanName(v);
  if (!s || s.length > max) throw new HttpError(400, 'invalid', msg);
  return s;
};
const slugOf = name => name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '') || 'client';

/** The registry of clients. The first time ever, it gets Vape Oasis. */
export function openStore(dataDir) {
  const file = path.join(dataDir, 'portal.db');
  const dirOf = id => path.join(dataDir, 'clients', id);
  const db = openDb(file);

  const store = {
    db, dirOf,
    template: readConfigFile('template.json'),
    all: () => db.all('SELECT id,slug,name,welcome,created_at,archived_at FROM clients ORDER BY created_at,rowid'),
    bySlug: slug => db.get('SELECT * FROM clients WHERE slug=?', String(slug)),
    byId: id => db.get('SELECT * FROM clients WHERE id=?', id),
    nameTaken: (name, id = '') => store.all().some(c => c.id !== id && nameKey(c.name) === nameKey(name)),

    /** alongside(id) runs in the same transaction: if it throws, there is no new client. */
    create({ name, welcome, flags, locations }, alongside = () => {}) {
      name = line(name, 100, 'Please enter a name, up to 100 characters.');
      welcome = welcome === undefined || welcome === null || welcome === '' ? name : line(welcome, 100, 'Please keep the welcome text under 100 characters.');
      const form = buildForm(store.template, { name, flags, locations });
      const id = newId();
      try {
        return db.tx(() => {
          if (store.nameTaken(name)) throw new HttpError(409, 'name_taken', 'There is already a client with that name. Look under archived clients too.');
          const base = slugOf(name);
          let slug = base;
          while (store.bySlug(slug)) slug = `${base}-${crypto.randomBytes(2).toString('hex')}`; // a number would tell clients about each other
          insert({ id, slug, name, welcome, form });
          return { id, slug, extra: alongside(id) };
        });
      } catch (e) {
        fs.rmSync(dirOf(id), { recursive: true, force: true });
        throw e;
      }
    },
    update(client, { name, welcome, archived }) {
      db.tx(() => {
        if (name !== undefined) {
          name = line(name, 100, 'Please enter a name, up to 100 characters.');
          if (store.nameTaken(name, client.id)) throw new HttpError(409, 'name_taken', 'There is already a client with that name.');
          db.run('UPDATE clients SET name=? WHERE id=?', name, client.id);
        }
        if (welcome !== undefined) db.run('UPDATE clients SET welcome=? WHERE id=?', line(welcome, 100, 'Please enter the welcome text, up to 100 characters.'), client.id);
        if (archived !== undefined) {
          if (typeof archived !== 'boolean') throw new HttpError(400, 'invalid', 'Archived should be on or off.');
          db.run('UPDATE clients SET archived_at=CASE WHEN ? THEN COALESCE(archived_at,?) END WHERE id=?', archived ? 1 : 0, Date.now(), client.id);
          if (archived) db.run('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE client_id=?)', client.id);
        }
      });
    },
    /** For good: logins, answers, history and files. */
    remove(client) {
      db.tx(() => {
        for (const t of ['sessions', 'invites']) db.run(`DELETE FROM ${t} WHERE user_id IN (SELECT id FROM users WHERE client_id=?)`, client.id);
        db.run('DELETE FROM invites WHERE client_id=?', client.id);
        db.run('DELETE FROM users WHERE client_id=?', client.id);
        db.run('DELETE FROM clients WHERE id=?', client.id);
      });
      fs.rmSync(dirOf(client.id), { recursive: true, force: true });
      // Rewrite the registry and empty its log, so no name or email stays behind in unused space.
      // The log can only be emptied while nobody reads; a running portal reads in very short bursts.
      db.raw.exec('VACUUM');
      for (let n = 0; db.raw.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy; n++) {
        if (n === 20) throw new Error('The client is deleted, but traces may remain in portal.db-wal. Restart the portal to clear them.');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      }
    },
    /** Back to an empty checklist: answers, history and files go; the questions, name and logins stay. */
    reset(client) {
      const id = newId();
      openDb(path.join(dirOf(id), 'checklist.db'), CHECKLIST).close();
      db.tx(() => { // under a new id, a running portal lets go of the old databases and files by itself
        db.raw.exec('PRAGMA defer_foreign_keys=ON');
        db.run('UPDATE clients SET id=? WHERE id=?', id, client.id);
        for (const t of ['users', 'invites']) db.run(`UPDATE ${t} SET client_id=? WHERE client_id=?`, id, client.id);
      });
      fs.rmSync(dirOf(client.id), { recursive: true, force: true });
    },
    /** Every database and file, copied while the portal runs. Returns what could not be copied: single files, and whole clients. */
    backup(dest) {
      fs.mkdirSync(dest, { mode: 0o700 }); // refuses to overwrite an existing backup
      db.run('VACUUM INTO ?', path.join(dest, 'portal.db'));
      const copy = openDb(path.join(dest, 'portal.db')), clients = copy.all('SELECT id,name FROM clients'), missed = [], damaged = [];
      const gallery = copy.all('SELECT id,name FROM files');
      copy.close();
      const copyFiles = (list, from, to, owner) => list.forEach(f => {
        try { fs.copyFileSync(path.join(from, f.id), path.join(to, f.id)); } catch (e) {
          if (e.code !== 'ENOENT') throw e;
          missed.push(`${owner}: ${f.name}`);
        }
      });
      for (const c of clients) {
        const from = dirOf(c.id), to = path.join(dest, 'clients', c.id);
        fs.mkdirSync(path.join(to, 'uploads'), { recursive: true, mode: 0o700 });
        const dbs = [];
        try {
          if (!fs.existsSync(path.join(from, 'checklist.db'))) throw new Error('checklist.db is missing');
          dbs.push(openDb(path.join(from, 'checklist.db'), CHECKLIST));
          dbs[0].run('VACUUM INTO ?', path.join(to, 'checklist.db'));
          dbs.push(openDb(path.join(to, 'checklist.db')));
          copyFiles(dbs[1].all('SELECT id,name FROM files'), path.join(from, 'uploads'), path.join(to, 'uploads'), c.name);
        } catch (e) { damaged.push(`${c.name} (folder ${from}): ${e.message}`); } finally { dbs.forEach(d => d.close()); } // the other clients still get theirs
      }
      if (gallery.length) fs.mkdirSync(path.join(dest, 'samples/uploads'), { recursive: true, mode: 0o700 });
      copyFiles(gallery, path.join(dataDir, 'samples/uploads'), path.join(dest, 'samples/uploads'), 'Style gallery');
      return { missed, damaged };
    },
    close: () => db.close(),
  };

  /** Folder and database first, row last: a crash halfway leaves an unused folder and no broken client. */
  function insert({ id = newId(), slug, name, welcome, form }) {
    openDb(path.join(dirOf(id), 'checklist.db'), CHECKLIST).close();
    db.run('INSERT INTO clients VALUES(?,?,?,?,?,?,NULL)', id, slug, name, welcome, JSON.stringify(form), Date.now());
    db.setMeta('seeded', 1);
    return id;
  }
  // One transaction, taken before looking: of two processes starting together, the second waits and finds it done.
  try {
    db.tx(() => {
      if (has(db, 'answers') || (has(db, 'users') && !has(db, 'users', 'client_id'))) {
        throw new Error(`${dataDir} was made by the older version for a single client, which this version can't read. Nothing was changed. Use an empty folder.`);
      }
      db.raw.exec(REGISTRY);
      db.run('INSERT OR IGNORE INTO meta VALUES(?,?)', 'secret', randomToken());
      if (!db.meta('seeded') && !db.get('SELECT 1 FROM clients')) insert({ ...FIRST, form: checkForm(readConfigFile(FIRST.file)) });
      // Our own edits to the first client's questions: raise "version" in its file. Answers are never touched;
      // answers to a question that is gone stay visible to staff.
      const first = store.bySlug(FIRST.slug), latest = readConfigFile(FIRST.file);
      if (first?.name === FIRST.name && (JSON.parse(first.form).version ?? 1) < latest.version) {
        db.run('UPDATE clients SET form=? WHERE id=?', JSON.stringify(checkForm(latest)), first.id);
      }
    });
  } catch (e) { db.close(); throw e; }
  return store;
}
