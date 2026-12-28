#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeAuth } from './lib/auth.js';
import { openStore } from './lib/clients.js';
import { dropRoot, readConfig } from './lib/util.js';

const [cmd, ...args] = process.argv.slice(2);
const dataDir = path.resolve(process.env.DATA_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), 'data'));
const usage = `Usage:
  node cli.js list-clients
  node cli.js add-client <name> [premises,shop,till,age]   add a client; list only what applies
  node cli.js invite <email> <name> <client-slug>          print a one-time login link (also resets a password)
  node cli.js invite - <name> <client-slug>                the same, and they fill in their own email
  node cli.js invite <email> <name> --staff                the same, for a BaseLayer staff account
  node cli.js backup <new folder>                          copy every database and file, safe while running
  node cli.js reset-client <client-slug> --yes              empty a client's checklist; their logins and questions stay
  node cli.js delete-client <client-slug> --yes            delete a client's answers, files and logins for good`;

const withStore = job => {
  dropRoot(process.env, dataDir);
  const store = openStore(dataDir);
  try { job(store); } finally { store.close(); }
};
const find = (store, slug) => {
  const client = store.bySlug(slug);
  if (!client) throw new Error(`No client called "${slug}". These exist: ${store.all().map(c => c.slug).join(', ') || 'none'}`);
  return client;
};

try {
  if (cmd === 'list-clients' && !args.length) {
    withStore(store => store.all().forEach(c => console.log(`${c.slug}  ${c.name}${c.archived_at ? '  (archived)' : ''}`)));
  } else if (cmd === 'add-client' && (args.length === 1 || args.length === 2)) {
    withStore(store => console.log(store.create({ name: args[0], flags: (args[1] ?? '').split(',').map(f => f.trim()).filter(Boolean) }).slug));
  } else if (cmd === 'invite' && args.length === 3) {
    const { origin } = readConfig(process.env);
    withStore(store => {
      const [email, name, who] = args, client = who === '--staff' ? null : find(store, who);
      if (client?.archived_at) throw new Error('That client is archived. Restore it on the staff page first.');
      const { token } = makeAuth(store.db).createInvite({ email: email === '-' ? '' : email, name, role: client ? 'client' : 'admin', clientId: client?.id ?? null, force: true });
      console.log(`${origin}/invite/${token}`);
      console.error(`For ${client ? client.name : 'BaseLayer staff'}. Works once, for 7 days. Any older unused link for this person has stopped working.`);
    });
  } else if (cmd === 'backup' && args.length === 1) {
    withStore(store => {
      const dest = path.resolve(args[0]), { missed, damaged } = store.backup(dest);
      if (missed.length) console.error(`Not copied, because they were removed or are missing:\n${missed.join('\n')}`);
      if (damaged.length) { console.error(`NOT BACKED UP, these clients can't be read:\n${damaged.join('\n')}`); process.exitCode = 1; }
      console.log(`Backed up to ${dest}`);
    });
  } else if (cmd === 'reset-client' && args.length >= 1 && args.length <= 2) {
    withStore(store => {
      const client = find(store, args[0]);
      if (args[1] !== '--yes') throw new Error(`This empties the checklist of ${client.name}: every answer and file goes. Make a backup first, then add --yes.`);
      store.reset(client);
      console.log(`Emptied the checklist of ${client.name}. Logins still work.`);
    });
  } else if (cmd === 'delete-client' && args.length >= 1 && args.length <= 2) {
    withStore(store => {
      const client = find(store, args[0]);
      if (args[1] !== '--yes') throw new Error(`This deletes every answer, file and login of ${client.name}, and can't be undone. Add --yes to go ahead.`);
      store.remove(client);
      console.log(`Deleted ${client.name}.`);
    });
  } else {
    console.error(usage);
    process.exitCode = 1;
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
