import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { HttpError, sha256, randomToken, asText, cleanName, iso } from './util.js';

const slowHash = promisify(crypto.scrypt);
const COST = { N: 32768, r: 8, p: 1, maxmem: 64 * 1048576 };
const DAY = 86400e3, SESSION = 30 * DAY, INVITE = 7 * DAY;

const busy = () => new HttpError(503, 'busy', "It's very busy right now. Please try again in a few seconds.", { retryAfter: 3 });
/**
 * Password hashing is slow and heavy on purpose. Two run at a time, which leaves half of Node's four worker
 * threads for reading and writing files. The rest wait their turn: few in total, and only some per key, so one
 * address can't fill the queue. People we have reason to trust (`first`: a working login link, or a browser that has
 * logged in before) go ahead of strangers and are never pushed out by them. When it is full of strangers, a
 * random one gives way, so newcomers still have a chance.
 */
export function makeQueue({ running = 2, waiting = 60, perKey = 10 } = {}) {
  const queue = [], held = new Map(); // queue: trusted ones, then strangers
  let active = 0;
  const next = () => { while (active < running && queue.length) { active++; queue.shift().go(); } };
  return async (key, job, first = false) => {
    if ((held.get(key) ?? 0) >= perKey) throw busy();
    held.set(key, (held.get(key) ?? 0) + 1);
    try {
      await new Promise((go, stop) => {
        const strangersAt = () => { const i = queue.findIndex(q => !q.first); return i < 0 ? queue.length : i; };
        if (queue.length >= waiting) {
          const from = strangersAt();
          if (from === queue.length) throw busy();
          queue.splice(crypto.randomInt(from, queue.length), 1)[0].stop(busy());
        }
        queue.splice(first ? strangersAt() : queue.length, 0, { go, stop, first });
        next();
      });
      try { return await job(); } finally { active--; next(); }
    } finally {
      const n = held.get(key) - 1;
      n ? held.set(key, n) : held.delete(key);
    }
  };
}
const inTurn = makeQueue();
const scrypt = ({ key, first }, ...args) => inTurn(key, () => slowHash(...args), first);
const NOBODY = { key: '' };

export async function hashPassword(password, who = NOBODY) {
  const salt = crypto.randomBytes(16);
  return `${salt.toString('base64')}:${(await scrypt(who, password, salt, 32, COST)).toString('base64')}`;
}
async function passwordMatches(password, stored, who) {
  const [salt, hash] = stored.split(':').map(s => Buffer.from(s, 'base64'));
  return crypto.timingSafeEqual(await scrypt(who, password, salt, 32, COST), hash);
}
const DUMMY = await hashPassword(randomToken()); // unknown accounts cost the same time as real ones

export function checkPassword(p) {
  if (typeof p !== 'string' || p.length < 10) throw new HttpError(400, 'invalid', 'Please use at least 10 characters for your password.');
  if (p.length > 200) throw new HttpError(400, 'invalid', 'That password is too long. Please keep it under 200 characters.');
  return p;
}

/** Counts attempts per key in a fixed window. In memory: a restart clears it. */
export class Throttle {
  constructor(windowMs = 10 * 60e3) { this.windowMs = windowMs; this.hits = new Map(); }
  take(key, max) {
    const now = Date.now();
    let h = this.hits.get(key);
    if (!h || h.until <= now) {
      this.hits.delete(key);
      if (this.hits.size >= 20000) this.hits.delete(this.hits.keys().next().value);
      this.hits.set(key, h = { n: 0, until: now + this.windowMs });
    }
    if (h.n >= max) {
      const s = Math.ceil((h.until - now) / 1000);
      throw new HttpError(429, 'slow_down', `Too many tries. Please wait ${Math.ceil(s / 60)} min and try again.`, { retryAfter: s });
    }
    h.n++;
  }
  refund(key) { const h = this.hits.get(key); if (h) h.n--; }
  clear(key) { this.hits.delete(key); }
}

// Someone invited without an email holds this in its place. The ':' can't be in a real address, so nobody can log in with it.
const OPEN = 'open:';
const shown = email => (email.startsWith(OPEN) ? null : email);
function cleanEmail(email) {
  email = asText(email).trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@<>"',;:\\]+@[^\s@<>"',;:\\]+\.[^\s@<>"',;:\\]+$/.test(email)) throw new HttpError(400, 'invalid', 'Please enter a valid email address.');
  return email;
}

export function makeAuth(db) {
  const throttle = new Throttle();
  const auth = {
    startSession(userId) {
      const sid = randomToken(), now = Date.now();
      db.run('DELETE FROM sessions WHERE expires<?', now);
      db.run('INSERT INTO sessions VALUES(?,?,?)', sha256(sid), userId, now + SESSION);
      db.run('UPDATE users SET last_seen=? WHERE id=?', now, userId);
      return sid;
    },
    endSession: sid => db.run('DELETE FROM sessions WHERE hash=?', sha256(sid)),
    /** Returns {user, renewed}; renewed means the cookie should be sent again. */
    session(sid) {
      if (!sid) return {};
      const hash = sha256(sid), now = Date.now();
      const row = db.get(`SELECT u.id,u.name,u.email,u.role,u.client_id,s.expires FROM sessions s JOIN users u ON u.id=s.user_id
        LEFT JOIN clients c ON c.id=u.client_id WHERE s.hash=? AND s.expires>? AND u.disabled=0 AND c.archived_at IS NULL`, hash, now);
      if (!row) return {};
      const { expires, ...user } = row;
      const renewed = expires - now < SESSION - DAY;
      if (renewed) {
        db.run('UPDATE sessions SET expires=? WHERE hash=?', now + SESSION, hash);
        db.run('UPDATE users SET last_seen=? WHERE id=?', now, user.id);
      }
      return { user, renewed };
    },
    /** device: set when this browser has logged in before, and to whom. */
    async login(email, password, ip, device) {
      email = asText(email).trim().toLowerCase().slice(0, 254);
      password = asText(password).slice(0, 1000);
      // Keyed by account AND address, so a stranger elsewhere can't lock the owner out.
      // Counted before the slow hash, so parallel guesses don't slip through.
      const acct = `${ip}|${email}`;
      throttle.take(ip, 40);
      throttle.take(acct, 8);
      const u = db.get('SELECT id,pass,disabled FROM users WHERE email=?', email);
      const ok = await passwordMatches(password, u?.pass ?? DUMMY, device ? { key: `d|${device}`, first: true } : { key: ip }).catch(e => {
        if (e.code === 'busy') { throttle.refund(ip); throttle.refund(acct); } // never got to guess
        throw e;
      });
      // Read again: the account may have been disabled or reset while hashing.
      const now = u && db.get('SELECT u.pass,u.disabled,c.archived_at FROM users u LEFT JOIN clients c ON c.id=u.client_id WHERE u.id=?', u.id);
      if (!ok || !u?.pass || !now || now.disabled || now.archived_at || now.pass !== u.pass) throw new HttpError(401, 'bad_login', "That email and password don't match. Please try again.");
      throttle.clear(acct);
      throttle.refund(ip);
      return u.id;
    },
    /** force: the command line may move an account to another role or client; the staff page may not. */
    /** A client's person may be invited without an email: they fill it in themselves. userId: a new link for someone who hasn't yet. */
    createInvite({ email, name, role = 'client', clientId = null, userId = null, force = false }) {
      const again = userId && db.get("SELECT id,email FROM users WHERE id=? AND client_id=? AND pass IS NULL AND email LIKE 'open:%'", Number(userId) || 0, clientId);
      if (userId && !again) throw new HttpError(409, 'changed', 'This person has changed in the meantime. Refresh the page and try again.');
      email = again ? again.email : role !== 'client' || !(email == null || (typeof email === 'string' && !email.trim())) ? cleanEmail(email) : `${OPEN}${randomToken()}`;
      name = cleanName(name).slice(0, 100).toWellFormed();
      if (!name) throw new HttpError(400, 'invalid', 'Please enter a name.');
      if (role !== 'client' && role !== 'admin') throw new HttpError(400, 'invalid', 'The role must be client or admin.');
      if ((role === 'client') !== !!clientId) throw new HttpError(400, 'client_required', 'Please choose a client first.');
      const token = randomToken(), now = Date.now();
      return db.tx(() => {
        const u = db.get('SELECT id,role,pass,client_id FROM users WHERE email=?', email);
        if (u?.pass && !force) {
          if (u.role !== role) throw new HttpError(409, 'role_mismatch', `That email already has a ${u.role === 'admin' ? 'staff' : 'client'} account.`);
          if (u.client_id !== clientId) throw new HttpError(409, 'other_client', 'That email already logs in for another client. Please use a different one.');
        }
        const id = u?.id ?? Number(db.run('INSERT INTO users(email,name,role,client_id,created_at) VALUES(?,?,?,?,?)', email, name, role, clientId, now).lastInsertRowid);
        if (u && !u.pass) db.run('UPDATE users SET name=?,role=?,client_id=? WHERE id=?', name, role, clientId, id);
        auth.cancelInvites(id);
        db.run('INSERT INTO invites(hash,user_id,name,role,expires,client_id) VALUES(?,?,?,?,?,?)', sha256(token), id, name, role, now + INVITE, clientId);
        return { token, expires: now + INVITE, user: { id, email: shown(email), name, role } };
      });
    },
    cancelInvites: userId => db.run('UPDATE invites SET used_at=? WHERE user_id=? AND used_at IS NULL', Date.now(), userId),
    findInvite(token) {
      const i = db.get(`SELECT i.*,u.email,c.name client_name,c.archived_at FROM invites i JOIN users u ON u.id=i.user_id
        LEFT JOIN clients c ON c.id=i.client_id WHERE i.hash=?`, sha256(asText(token)));
      if (!i) throw new HttpError(404, 'not_found', "That link isn't right. Please check it, or ask us for a new one.");
      if (i.used_at) throw new HttpError(410, 'link_used', 'This link has already been used. Log in, or ask us for a new one.');
      if (i.expires <= Date.now() || i.archived_at) throw new HttpError(410, 'link_expired', 'This link has expired. Ask us for a new one.');
      return { ...i, email: shown(i.email) };
    },
    async acceptInvite(token, password, ip, email) {
      // Cheap refusals first: only a working link with a usable password reaches the slow hash, and only so often.
      const link = auth.findInvite(token), keys = [`link|${link.hash}`, `links|${ip}`];
      const own = link.email ? null : cleanEmail(email); // invited without one: theirs to fill in
      const free = () => { if (own && db.get('SELECT 1 FROM users WHERE email=?', own)) throw new HttpError(409, 'email_taken', 'That email address already has a login here. Please use a different one, or ask us for help.'); };
      checkPassword(password);
      free();
      throttle.take(keys[1], 30);
      throttle.take(keys[0], 6);
      const pass = await hashPassword(password, { key: `i|${ip}`, first: true }).catch(e => {
        if (e.code === 'busy') keys.forEach(k => throttle.refund(k));
        throw e;
      });
      throttle.refund(keys[1]);
      return db.tx(() => {
        const i = auth.findInvite(token); // again, in case it was used while hashing
        free();
        if (own) db.run('UPDATE users SET email=? WHERE id=?', own, i.user_id);
        db.run('UPDATE invites SET used_at=? WHERE hash=?', Date.now(), i.hash);
        db.run('UPDATE users SET pass=?,name=?,role=?,client_id=?,disabled=0 WHERE id=?', pass, i.name, i.role, i.client_id, i.user_id);
        db.run('DELETE FROM sessions WHERE user_id=?', i.user_id);
        return i.user_id;
      });
    },
    disable(id) {
      return db.tx(() => {
        const others = db.get("SELECT 1 FROM users WHERE role='admin' AND pass IS NOT NULL AND disabled=0 AND id<>?", id);
        if (!others && db.get("SELECT 1 FROM users WHERE role='admin' AND id=?", id)) throw new HttpError(400, 'invalid', "The last staff account can't be switched off.");
        const { changes } = db.run('UPDATE users SET disabled=1 WHERE id=?', id);
        db.run('DELETE FROM sessions WHERE user_id=?', id);
        auth.cancelInvites(id);
        return changes > 0;
      });
    },
    /** One client's people, or the staff when clientId is null. */
    listUsers: clientId => db.all(`SELECT u.*, EXISTS(SELECT 1 FROM invites i WHERE i.user_id=u.id AND i.used_at IS NULL AND i.expires>?) AS pending
      FROM users u WHERE u.client_id IS ? ORDER BY u.id`, Date.now(), clientId).map(u => ({ id: u.id, name: u.name, email: shown(u.email), role: u.role,
      disabled: !!u.disabled, active: !!u.pass, invitePending: !!u.pending, lastSeen: iso(u.last_seen) })),
  };
  return auth;
}
