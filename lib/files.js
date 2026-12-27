import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { HttpError, asText, cleanLine, iso } from './util.js';

const EXT = 'ai eps cdr svg pdf png jpg jpeg webp gif heic heif tif tiff psd indd mp4 mov csv xlsx xls docx doc pptx txt zip ttf otf woff woff2'.split(' ');
export const ACCEPT = EXT.map(e => '.' + e);
const PREVIEW_EXT = ['png', 'jpg', 'jpeg', 'webp', 'gif'];
const CHUNK = 262144;
const MAX_FILES = 500, MAX_UNFINISHED = 10, MAX_READING = 8;
const OWN_IDLE = 30e3, IDLE = 10 * 60e3, EXPIRE = 24 * 3600e3;

/** The picture type the first bytes show, or null. */
const sniff = b =>
  b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ? 'image/png'
  : b.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) ? 'image/jpeg'
  : /^GIF8[79]a/.test(b.toString('latin1')) ? 'image/gif'
  : /^RIFF[^]{4}WEBP/.test(b.toString('latin1')) ? 'image/webp' : null;

/** A safe display name: no folders, no control characters, extension kept. */
export function safeName(raw) {
  const base = cleanLine(asText(raw).split(/[/\\]/).pop()).replace(/^\.+/, '');
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  if (!EXT.includes(ext)) throw new HttpError(415, 'file_type', "We can't open that kind of file. Try a PDF, an image, a document or a zip.");
  return `${base.slice(0, dot).slice(0, 150).toWellFormed().trim() || 'file'}.${base.slice(dot + 1)}`;
}

/** Files of one client. `disk.reserved` is shared by all clients: bytes promised but not yet written. */
export function makeFiles(db, clientDir, cfg, disk, onFinished) {
  const dir = path.join(clientDir, 'uploads'), tmp = path.join(dir, 'tmp');
  fs.rmSync(tmp, { recursive: true, force: true }); // unfinished uploads don't survive a restart
  fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  let stored = Number(db.get('SELECT COALESCE(SUM(size),0) n FROM files').n);
  let count = Number(db.get('SELECT COUNT(*) n FROM files').n);
  let reserved = 0; // declared bytes of unfinished uploads
  const uploads = new Map();
  const pathOf = id => path.join(dir, id), partOf = id => path.join(tmp, id);
  const gone = () => new HttpError(404, 'not_found', 'That upload has stopped. Please add the file again.');
  const loggedOut = () => new HttpError(401, 'login_required', 'Please log in again.');
  const noSpace = () => new HttpError(507, 'disk_full', 'We ran out of space on our side. Please tell us and try again later.');
  const reserve = n => { reserved += n; disk.reserved += n; };
  const diskError = e => e.code === 'ENOSPC' ? noSpace() : e;

  /** Runs jobs for one upload strictly one after the other. */
  const locked = (u, job) => {
    const run = u.queue.then(job);
    u.queue = run.catch(() => {});
    return run;
  };
  const drop = u => locked(u, async () => {
    if (!uploads.delete(u.id)) return false;
    reserve(-u.size);
    await fsp.rm(partOf(u.id), { force: true });
    return true;
  });
  const dropIdle = (ms, userId) => Promise.all([...uploads.values()]
    .filter(u => Date.now() - u.touched >= ms && (!userId || u.userId === userId)).map(drop));
  const own = (id, user) => { const u = uploads.get(id); return u?.userId === user.id ? u : null; };
  const finished = id => { const f = files.get(id); return f && { offset: f.size, size: f.size, file: files.view(f) }; };

  /** Moves a complete temp file into place and records it. */
  async function finalise(u, fh, crc, head, stillAllowed) {
    await fh.sync();
    const image = sniff(head);
    const previewable = image && PREVIEW_EXT.includes(u.name.split('.').pop().toLowerCase()) ? 1 : 0;
    const row = { id: u.id, slot: u.slot, name: u.name, size: u.size, mime: previewable ? image : 'application/octet-stream', previewable, crc, created_at: Date.now(), uploaded_by: u.userName };
    await fsp.rename(partOf(u.id), pathOf(u.id));
    // No awaits between this check and the insert.
    try {
      if (!stillAllowed()) throw loggedOut();
      db.run('INSERT INTO files VALUES(?,?,?,?,?,?,?,?,?)', ...Object.values(row));
    } catch (e) {
      await fsp.rename(pathOf(u.id), partOf(u.id)); // so the last chunk can be tried again
      throw e;
    }
    uploads.delete(u.id);
    reserve(-u.size); stored += u.size; count++;
    return files.view(row);
  }

  const files = {
    pathOf,
    usedBytes: () => stored,
    list: () => db.all('SELECT * FROM files ORDER BY created_at,rowid').map(files.view),
    view: f => ({ id: f.id, slot: f.slot, name: f.name, size: f.size, mime: f.mime, created_at: iso(f.created_at), previewable: !!f.previewable, uploadedBy: f.uploaded_by }),
    get: id => db.get('SELECT * FROM files WHERE id=?', id),
    sweep: () => dropIdle(EXPIRE),

    async start({ slot, name, size, user, stillAllowed }) {
      name = safeName(name);
      if (!Number.isSafeInteger(size) || size < 0) throw new HttpError(400, 'invalid', "We couldn't read that file's size.");
      if (!size) throw new HttpError(400, 'empty_file', 'That file is empty. Please check it and try again.');
      if (size > cfg.maxFile) throw new HttpError(413, 'too_big', `That file is too big. The limit is ${Math.round(cfg.maxFile / 104857.6) / 10} MB per file.`);
      const mine = () => [...uploads.values()].filter(u => u.userId === user.id).length >= MAX_UNFINISHED;
      const noRoom = () => stored + reserved + size > cfg.maxTotal;
      const tooMany = () => count + uploads.size >= MAX_FILES;
      if (mine()) { // most likely left behind by a page reload
        const oldest = [...uploads.values()].filter(u => u.userId === user.id).sort((a, b) => a.touched - b.touched)[0];
        if (Date.now() - oldest.touched >= OWN_IDLE) await drop(oldest);
      }
      if (noRoom() || tooMany()) { await dropIdle(OWN_IDLE, user.id); await dropIdle(IDLE); }
      const { bavail, bsize } = await fsp.statfs(dir);
      // No awaits from here until the space is reserved.
      if (!stillAllowed()) throw loggedOut();
      if (mine()) throw new HttpError(429, 'slow_down', 'Please wait for the other uploads to finish.', { retryAfter: 30 });
      if (tooMany()) throw new HttpError(413, 'too_many_files', 'That is a lot of files. Please put the rest in one zip.');
      if (noRoom()) throw new HttpError(413, 'total_full', 'There is no space left for more files. Send us a link instead, or remove one.');
      if (Number(bavail) * bsize - disk.reserved - size < cfg.minFree) throw noSpace();
      const u = { id: crypto.randomBytes(16).toString('hex'), slot, name, size, userId: user.id, userName: user.name,
        offset: 0, crc: 0, head: Buffer.alloc(0), touched: Date.now(), reading: 0, queue: Promise.resolve() };
      uploads.set(u.id, u);
      reserve(size);
      try { await fsp.writeFile(partOf(u.id), '', { flag: 'wx', mode: 0o600 }); } catch (e) { await drop(u); throw diskError(e); }
      return { id: u.id, offset: 0, chunkBytes: CHUNK };
    },

    /** Writes the request body at offset. Every piece counts as soon as it is written, so a
        connection that dies halfway still makes progress. */
    async append(id, offset, user, req, stillAllowed) {
      const u = own(id, user);
      if (!u) { const done = !uploads.has(id) && finished(id); if (done) return done; throw gone(); }
      const wrongOffset = () => new HttpError(409, 'offset', 'Carrying on from where the upload stopped.', { offset: u.offset });
      if (offset !== u.offset) throw wrongOffset();
      // The HTTP parser holds the body to its declared length, so these checks cover all of it.
      const length = Number(req.headers['content-length'] ?? 0);
      if (length > CHUNK) throw new HttpError(413, 'too_big', 'That piece of the file is too big.');
      if (!length || offset + length > u.size) throw new HttpError(400, 'invalid', "That piece of the file doesn't fit. Please add the file again.");
      if (u.reading >= MAX_READING) throw new HttpError(429, 'slow_down', 'Please wait a moment and try again.', { retryAfter: 5 });
      let at = offset, result;
      u.reading++;
      const fh = await fsp.open(partOf(id), 'r+').catch(() => null);
      try {
        if (!fh) { const done = !uploads.has(id) && finished(id); if (done) return done; throw gone(); }
        for await (const piece of req.iterator({ destroyOnReturn: false })) {
          // Locked per piece, so a stalled connection can't block the retry that replaces it.
          result = await locked(u, async () => {
            if (!stillAllowed()) throw loggedOut();
            if (!uploads.has(id)) { const done = finished(id); if (done) return done; throw gone(); }
            if (at !== u.offset) throw wrongOffset();
            const end = at + piece.length;
            const crc = zlib.crc32(piece, u.crc);
            const head = u.head.length < 16 ? Buffer.concat([u.head, piece.subarray(0, 16)]).subarray(0, 16) : u.head;
            // State moves only after everything worked; a failed write is simply overwritten by the retry.
            for (let n = 0; n < piece.length;) n += (await fh.write(piece, n, piece.length - n, at + n)).bytesWritten;
            const file = end === u.size && await finalise(u, fh, crc, head, stillAllowed);
            Object.assign(u, { offset: at = end, crc, head, touched: Date.now() });
            if (file) onFinished(file);
            return file ? { offset: end, file } : { offset: end };
          });
          if (result.file) break;
        }
        return result;
      } catch (e) { throw diskError(e); } finally { u.reading--; await fh?.close(); }
    },

    status(id, user) {
      const u = own(id, user), done = !u && !uploads.has(id) && finished(id);
      if (!u && !done) throw gone();
      return u ? { offset: u.offset, size: u.size } : done;
    },
    async cancel(id, user) {
      const u = own(id, user);
      if (u && await drop(u)) return;
      const done = !uploads.has(id) && finished(id);
      throw done ? new HttpError(409, 'already_done', 'That file had already finished uploading.', { file: done.file }) : gone();
    },

    async remove(id) {
      const f = files.get(id);
      if (!f || !db.run('DELETE FROM files WHERE id=?', id).changes) return false;
      stored -= f.size; count--;
      await fsp.rm(pathOf(id), { force: true });
      return true;
    },
  };
  return files;
}
