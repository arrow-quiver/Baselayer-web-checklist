import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { makeFiles } from './files.js';
import { HttpError, asText, cleanLine } from './util.js';

const TAGS = ['shop', 'service', 'any'], DAY = 86400e3, MB = 1048576;
const bad = msg => { throw new HttpError(400, 'invalid', msg); };
const nameOf = v => { const s = typeof v === 'string' ? cleanLine(v) : ''; return s && s.length <= 100 ? s : bad('Please enter a name, up to 100 characters.'); };
const styleOf = v => { const s = typeof v === 'string' ? cleanLine(v) : ''; return s && s.length <= 100 && s.split(' ').length <= 8 ? s : bad('Please describe the style in 1 to 8 words.'); };
const tagOf = v => (TAGS.includes(v) ? v : bad('The tag must be shop, service or any.'));

/** Width and height from a png, jpg or webp header, without decoding the picture. Null if it makes no sense. */
export async function imageSize(file, mime) {
  const fh = await fsp.open(file);
  try {
    const read = async (at, n) => { const b = Buffer.alloc(n); return (await fh.read(b, 0, n, at)).bytesRead === n ? b : null; };
    if (mime === 'image/png') {
      const b = await read(12, 12);
      return b?.toString('latin1', 0, 4) === 'IHDR' ? { w: b.readUInt32BE(4), h: b.readUInt32BE(8) } : null;
    }
    if (mime === 'image/webp') {
      const b = await read(12, 18), kind = b?.toString('latin1', 0, 4);
      if (kind === 'VP8X') return { w: b.readUIntLE(12, 3) + 1, h: b.readUIntLE(15, 3) + 1 };
      if (kind === 'VP8 ') return { w: b.readUInt16LE(14) & 0x3fff, h: b.readUInt16LE(16) & 0x3fff };
      if (kind === 'VP8L' && b[8] === 0x2f) { const n = b.readUInt32LE(9); return { w: (n & 0x3fff) + 1, h: (n >>> 14 & 0x3fff) + 1 }; }
      return null;
    }
    if (mime !== 'image/jpeg') return null;
    for (let at = 2, i = 0; i < 500; i++) { // hop from marker to marker until the frame header
      const b = await read(at, 4);
      if (!b || b[0] !== 0xff) return null;
      if (b[1] === 0xff) { at++; continue; } // padding
      if (b[1] >= 0xc0 && b[1] <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(b[1])) {
        const f = await read(at + 5, 4);
        return f && { w: f.readUInt16BE(2), h: f.readUInt16BE(0) };
      }
      at += 2 + b.readUInt16BE(2);
    }
    return null;
  } finally { await fh.close(); }
}

/** The style gallery, shared by all clients: built-in samples from `file`, plus the ones staff upload. */
export function makeSamples({ db, dataDir, cfg, disk, file }) {
  const files = makeFiles(db, path.join(dataDir, 'samples'), { maxFile: 10 * MB, maxTotal: 2000 * MB, minFree: cfg.minFree }, disk, () => {});
  sync();

  /** Brings the built-in rows in line with the file. Ones no longer in it stay, so old picks keep their names. */
  function sync() {
    let list = [];
    try {
      list = JSON.parse(fs.readFileSync(file, 'utf8')).filter(s => /^[\w-]{1,64}$/.test(s.id) && s.name && s.style && s.tags.every(t => TAGS.includes(t)) && s.w > 0 && s.h > 0);
    } catch (e) {
      if (e.code !== 'ENOENT') { console.error(`Could not read ${file}, so the built-in samples stay as they were:`, e.message); return; }
    }
    db.tx(() => {
      db.run('UPDATE samples SET gone_at=? WHERE uploaded=0 AND gone_at IS NULL AND id NOT IN (SELECT value FROM json_each(?))', Date.now(), JSON.stringify(list.map(s => s.id)));
      list.forEach((s, i) => db.run(`INSERT INTO samples(id,uploaded,pos,name,style,tags,w,h) VALUES(?,0,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        pos=excluded.pos, w=excluded.w, h=excluded.h, gone_at=NULL, name=iif(edited,name,excluded.name), style=iif(edited,style,excluded.style),
        tags=iif(edited,tags,excluded.tags) WHERE uploaded=0`, s.id, i, s.name, s.style, JSON.stringify(s.tags), s.w, s.h));
    });
  }

  const offered = s => !s.hidden_at && !s.gone_at;
  const view = s => ({ id: s.id, name: s.name, style: s.style, tags: JSON.parse(s.tags), w: s.w, h: s.h,
    src: s.uploaded ? `/api/samples/${s.id}` : `/samples/${s.id}.webp`, thumb: s.uploaded ? `/api/samples/${s.id}?thumb=1` : `/samples/${s.id}-t.webp` });
  const samples = {
    files,
    all: () => db.all('SELECT * FROM samples ORDER BY uploaded,pos,rowid'),
    get: id => db.get('SELECT * FROM samples WHERE id=?', id),
    /** Hidden ones count for another day: a page opened before that still shows them. */
    onOffer(id) {
      const s = samples.get(id);
      return !!s && Math.min(s.hidden_at ?? Infinity, s.gone_at ?? Infinity) > Date.now() - DAY;
    },
    /** What suits the client first, then the rest, plus anything already picked. */
    forClient(kind, picked) {
      const rank = s => (s.tags.includes(kind ?? 'service') ? 0 : s.tags.includes('any') ? 1 : 2);
      return samples.all().filter(s => offered(s) || picked.includes(s.id))
        .map(s => ({ ...view(s), ...(!offered(s) && { retired: true }) })).sort((a, b) => rank(a) - rank(b));
    },
    staffView: (s, counts) => ({ ...view(s), uploaded: !!s.uploaded, hidden: !!s.hidden_at, gone: !!s.gone_at, picked: counts.get(s.id) ?? 0 }),

    startUpload({ name, size, user, stillAllowed }) {
      if (!/\.(png|jpe?g|webp)$/i.test(asText(name).trim())) throw new HttpError(415, 'file_type', 'Please use a PNG, JPG or WebP picture.');
      return files.start({ slot: 'sample', name, size, user, stillAllowed });
    },
    /** write(fn) runs fn in a transaction, after checking that this person may still do it. */
    async create({ image, thumb, name, style, tag }, write) {
      const had = samples.get(asText(image));
      if (had?.uploaded) return { id: had.id, fresh: false }; // a repeat after a lost reply
      const row = [nameOf(name), styleOf(style), JSON.stringify([tagOf(tag)])];
      const check = async (id, what, maxSide, maxBytes) => {
        const f = files.get(asText(id));
        if (!f) bad(`The ${what} hasn't finished uploading.`);
        const size = f.previewable && ['image/png', 'image/jpeg', 'image/webp'].includes(f.mime) && await imageSize(files.pathOf(f.id), f.mime).catch(() => null);
        if (!size || !size.w || !size.h) throw new HttpError(415, 'file_type', `The ${what} isn't a PNG, JPG or WebP picture we can read.`);
        if (size.w > maxSide || size.h > maxSide || f.size > maxBytes) throw new HttpError(413, 'too_big', `The ${what} is too big. The limit is ${maxSide} pixels a side and ${maxBytes / MB} MB.`);
        return { ...size, id: f.id };
      };
      const big = await check(image, 'picture', 4000, 10 * MB), small = await check(thumb, 'thumb', 1200, 2 * MB);
      return write(() => {
        if (samples.get(big.id)) return { id: big.id, fresh: false };
        if (big.id === small.id || db.get('SELECT 1 FROM samples WHERE thumb_id IN (?,?) OR id=?', big.id, small.id, small.id)) bad('The picture and the thumb must be two new uploads.');
        if (!files.get(big.id) || !files.get(small.id)) bad('The upload is gone. Please add the picture again.');
        db.run('INSERT INTO samples(id,uploaded,pos,name,style,tags,w,h,thumb_id) VALUES(?,1,?,?,?,?,?,?,?)', big.id, Date.now(), ...row, big.w, big.h, small.id);
        return { id: big.id, fresh: true };
      });
    },
    update(id, { hidden, name, style, tag }) {
      db.tx(() => {
        if (hidden !== undefined) {
          if (typeof hidden !== 'boolean') bad('Hidden should be on or off.');
          db.run('UPDATE samples SET hidden_at=CASE WHEN ? THEN COALESCE(hidden_at,?) END WHERE id=?', hidden ? 1 : 0, Date.now(), id);
        }
        if (name !== undefined) db.run('UPDATE samples SET edited=1,name=? WHERE id=?', nameOf(name), id);
        if (style !== undefined) db.run('UPDATE samples SET edited=1,style=? WHERE id=?', styleOf(style), id);
        if (tag !== undefined) db.run('UPDATE samples SET edited=1,tags=? WHERE id=?', JSON.stringify([tagOf(tag)]), id);
      });
    },
    async remove(s) {
      db.run('DELETE FROM samples WHERE id=?', s.id);
      await files.remove(s.id);
      await files.remove(s.thumb_id);
    },
    /** Unfinished uploads, and finished ones that never became a sample. */
    async sweep() {
      await files.sweep();
      for (const f of db.all('SELECT id FROM files WHERE created_at<? AND id NOT IN (SELECT id FROM samples) AND id NOT IN (SELECT thumb_id FROM samples WHERE thumb_id IS NOT NULL)', Date.now() - DAY)) await files.remove(f.id);
    },
  };
  return samples;
}
