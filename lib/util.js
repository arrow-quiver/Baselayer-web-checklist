import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    Object.assign(this, { status, code, extra });
  }
}
export const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
export const randomToken = () => crypto.randomBytes(32).toString('base64url');
export const iso = ms => (ms ? new Date(Number(ms)).toISOString() : null);

// Drops control characters and the invisible direction marks used to disguise text.
export const cleanText = s => s.toWellFormed()
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '');
export const cleanLine = s => cleanText(s).replace(/\s+/g, ' ').trim();

/** Text from a request, or '' for anything else. String(x) would throw on {"toString":1}. */
export const asText = v => (typeof v === 'string' ? v : '');
/** A name in one Unicode form, without invisible characters, so two that look the same are the same. */
export const cleanName = v => cleanLine(asText(v).normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, ''));
export const nameKey = name => cleanName(name).toLowerCase().normalize('NFKC');

export function readConfig(env) {
  const num = (key, dflt, max, min = Number.MIN_VALUE) => {
    const n = env[key] === undefined || env[key] === '' ? dflt : Number(env[key]);
    if (!(n >= min)) throw new Error(`${key} must be a number ${min ? 'above 0' : 'of 0 or more'}`);
    return Math.min(n, max);
  };
  const port = num('PORT', 3000, 65535);
  let origin;
  try { origin = new URL(env.BASE_URL || `http://localhost:${port}`).origin; } catch { /* handled below */ }
  if (!origin?.startsWith('http')) throw new Error('BASE_URL must look like https://checklist.example.com');
  // STAFF="Jason <jason@example.com>, Kim <kim@example.com>"
  const staff = (env.STAFF ?? '').split(',').filter(p => p.trim()).map(p => {
    const [, name, email] = /^\s*([^<>]*[^<>\s])\s*<\s*([^<>\s@]+@[^<>\s@]+\.[^<>\s@]+)\s*>\s*$/.exec(p) ?? [];
    if (!email) throw new Error(`STAFF must look like: Jason <jason@example.com>, Kim <kim@example.com>. This part doesn't: ${p.trim()}`);
    return { name, email: email.toLowerCase() };
  });
  if (new Set(staff.map(p => p.email)).size !== staff.length) throw new Error('STAFF has the same email twice.');
  return {
    port, origin, staff, originSet: !!env.BASE_URL, secure: origin.startsWith('https:'),
    trustProxy: env.TRUST_PROXY === '1',
    maxFile: Math.floor(num('MAX_FILE_MB', 200, 4000) * 1048576),
    // 4000 MB keeps the export inside the classic (non-zip64) zip format.
    maxTotal: Math.floor(num('MAX_TOTAL_MB', 2048, 4000) * 1048576),
    minFree: num('MIN_FREE_MB', 1024, 1e9, 0) * 1048576,
  };
}

// In Docker we start as root only long enough to take ownership of a fresh volume,
// then become RUN_UID for good. Does nothing when not root or RUN_UID is unset.
export function dropRoot(env, dataDir) {
  process.umask(0o077);
  const uid = Number(env.RUN_UID);
  fs.mkdirSync(dataDir, { recursive: true });
  if (!uid || process.getuid?.() !== 0) return;
  const own = p => {
    const st = fs.lstatSync(p);
    if (st.uid !== uid) fs.lchownSync(p, uid, uid);
    if (st.isDirectory()) for (const f of fs.readdirSync(p)) own(path.join(p, f));
  };
  own(dataDir);
  process.setgroups([uid]);
  process.setgid(uid);
  process.setuid(uid);
}
