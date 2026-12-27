// Upload queue: two files at a time, sent in small chunks in the background. When the signal
// drops, a file waits and then carries on from where the server got to.
import { api, renew, token, clientHead, ApiError } from './api.js';
import { bytes } from './ui.js';

const LEAST = 65536;
const LIVE = ['queued', 'up', 'waiting'];
const AGAIN = 'This file changed or moved while it was uploading. Please choose it again.';
let n = 0;

export class Uploads extends EventTarget {
  constructor(store) {
    super();
    this.store = store; this.device = store.device; this.items = []; this.lost = []; this.paused = false; this.chunk = 0;
    addEventListener('online', () => { for (const i of this.items) i.wake?.(); });
  }
  emit(slot) { this.dispatchEvent(new CustomEvent('change', { detail: slot })); }
  say(slot, text) { this.dispatchEvent(new CustomEvent('say', { detail: { slot, text } })); }
  get active() { return this.items.filter((i) => LIVE.includes(i.state)); }
  get failed() { return this.items.filter((i) => i.state === 'failed'); }
  get stuck() { const a = this.active; return a.length > 0 && a.every((i) => i.state === 'waiting') ; }

  /* Files that never arrived because the page was closed or reloaded. */
  get noteKey() { return `u:${this.device.tab}:files`; }
  remember() {
    const now = this.items.filter((i) => i.state !== 'done').map((i) => ({ slot: i.slot, name: i.name, size: i.size, up: i.id || undefined, fix: i.fix === 'choose' ? 'choose' : undefined }));
    const all = [...this.lost, ...now];
    this.device.set(this.noteKey, all.length ? all : null);
  }
  async recover() {
    const alive = await this.device.alive();
    for (const d of this.device.list('u')) {
      if (d.tab !== this.device.tab && alive.has(d.tab)) continue;
      this.device.set(d.key, null);
      this.lost.push(...d.value);
    }
    this.remember();
    // Free the space they held. If one had just arrived after all, it isn't lost.
    await Promise.all(this.lost.filter((l) => l.up).map(async (l) => {
      try { await api('DELETE', `/api/uploads/${encodeURIComponent(l.up)}`); } catch (e) {
        if (e.status === 0) return; // no signal: ask again next time
        if (e.body?.file) {
          this.lost = this.lost.filter((k) => k !== l);
          if (!this.store.files.some((f) => f.id === e.body.file.id)) { this.store.files.push(e.body.file); this.store.epoch++; }
        }
      }
      delete l.up;
    }));
    this.remember(); this.emit();
  }
  forget(l) { this.lost = this.lost.filter((k) => k !== l); this.remember(); this.emit(l.slot); }

  problem(file) {
    const { store } = this;
    const ext = (/\.[^.]+$/.exec(file.name)?.[0] || '').toLowerCase();
    if (!file.size) return 'This file is empty. Try choosing it again.';
    if (!store.accept.includes(ext)) return "We can't open this type of file. Try a PDF, PNG or JPG, or put it in a ZIP.";
    if (file.size > store.limits.fileMb * 1048576) return `This is ${bytes(file.size)} and the limit is ${store.limits.fileMb} MB. Email us a link to it instead: info@bslr.co.za`;
    const used = store.files.reduce((a, f) => a + f.size, 0) + this.active.reduce((a, i) => a + i.size, 0);
    if (used + file.size > store.limits.totalMb * 1048576) return 'Your upload space is full. Email us a link to this one: info@bslr.co.za';
    return null;
  }

  // `instead` is the failed or lost file he is choosing again.
  add(slot, files, instead = null) {
    if (!files.length) return;
    // The same file, or a newer version of one that changed while it was uploading.
    const again = (x) => x.slot === slot && files.some((f) => f.name === x.name && (f.size === x.size || x.fix === 'choose'));
    this.lost = this.lost.filter((l) => l !== instead && !again(l));
    this.items = this.items.filter((i) => i !== instead && !(i.state === 'failed' && again(i)));
    const bad = [];
    for (const file of files) {
      const error = this.problem(file);
      if (error) bad.push(`${file.name} wasn't added. ${error}`);
      this.items.push({
        key: `u${++n}`, slot, file, name: file.name, size: file.size, id: null, offset: 0, loaded: 0, tries: 0,
        state: error ? 'failed' : 'queued', fix: error ? 'none' : null, error,
        url: /^image\/(png|jpeg|webp|gif)$/.test(file.type) ? URL.createObjectURL(file) : null,
      });
    }
    if (files.length && this.store.get('none:' + slot)) this.store.set('none:' + slot, false);
    this.remember(); this.emit(slot); this.pump();
    if (bad.length) this.say(slot, bad.join(' '));
  }

  pump() {
    if (this.paused) return;
    let free = 2 - this.items.filter((i) => i.state === 'up' || i.state === 'waiting').length;
    for (const i of this.items) { if (free <= 0) break; if (i.state === 'queued') { free--; this.run(i); } }
  }

  // fix: how he can put it right. 'retry', 'choose' (pick the file again) or 'none' (we can't take this file).
  fail(i, error, fix) {
    i.run = null; i.state = 'failed'; i.error = error; i.fix = fix;
    this.remember(); this.emit(i.slot); this.say(i.slot, `${i.name} didn't upload. ${error}`); this.pump();
  }

  async run(i) {
    const mine = i.run = {}; // cancel and retry start a new run; an old one then stops quietly
    const live = () => i.run === mine;
    i.state = 'up'; i.error = null; this.emit(i.slot);
    let sync = !!i.id;
    while (live()) {
      try {
        if (sync) {
          const r = await api('GET', `/api/uploads/${encodeURIComponent(i.id)}`);
          if (!live()) return;
          if (r.file) return this.done(i, r.file);
          if (r.offset > i.offset) i.tries = 0;
          i.offset = r.offset; sync = false;
        }
        if (!i.id) {
          const r = await api('POST', '/api/uploads', { slot: i.slot, name: i.name, size: i.size });
          if (!live()) { api('DELETE', `/api/uploads/${encodeURIComponent(r.id)}`).catch(() => {}); return; }
          i.id = r.id; i.offset = r.offset || 0; i.most = r.chunkBytes; this.remember();
        }
        i.state = 'up'; i.loaded = i.offset; this.emit(i.slot);
        const size = Math.min(this.chunk || i.most, i.most);
        const r = await this.put(i, size);
        if (!live()) return;
        i.tries = 0; this.chunk = Math.min(i.most, size * 2);
        if (r.file) return this.done(i, r.file);
        i.offset = i.loaded = r.offset; this.emit(i.slot);
      } catch (e) {
        if (!live()) return;
        if (e.status === 409 && Number.isInteger(e.body?.offset)) { i.offset = i.loaded = e.body.offset; if (++i.tries < 8) continue; }
        if (e.status === 401) { i.state = 'queued'; i.run = null; this.paused = true; this.emit(i.slot); this.store.emit('expired'); return; }
        if (e.status === 404 && i.id && i.tries++ < 5) { i.id = null; i.offset = i.loaded = 0; sync = false; continue; } // the server let it go: start again
        if (e.status === 0) {
          const readable = await i.file.slice(i.offset, i.offset + 1).arrayBuffer().then(() => true, () => false);
          if (!live()) return;
          if (!readable) return this.fail(i, AGAIN, 'choose');
          this.chunk = Math.max(LEAST, Math.floor((this.chunk || i.most || LEAST) / 2));
        }
        // No signal: wait as long as it takes. A server fault: a few tries, then ask.
        if (e.status === 0 || ([429, 500, 502, 503, 504].includes(e.status) && i.tries < 5)) {
          i.tries++; i.state = 'waiting'; i.why = e.status === 429 ? 'busy' : 'signal'; this.emit(i.slot);
          const wait = Math.max((e.body?.retryAfter || 0) * 1000, Math.min(12000, 1000 * 2 ** (i.tries - 1)));
          await new Promise((r) => { const t = setTimeout(r, wait); i.wake = () => { clearTimeout(t); r(); }; });
          i.wake = null; sync = !!i.id;
          continue;
        }
        this.fail(i, e.message, 'retry');
        return;
      }
    }
  }

  // One chunk. XHR, because fetch can't report upload progress.
  put(i, size, again = true) {
    return new Promise((resolve, reject) => {
      const x = i.xhr = new XMLHttpRequest(), from = i.offset;
      let watch;
      const alive = () => { clearTimeout(watch); watch = setTimeout(() => x.abort(), 30000); };
      x.open('PUT', `/api/uploads/${encodeURIComponent(i.id)}?offset=${from}`);
      x.setRequestHeader('X-CSRF', token());
      for (const [k, v] of Object.entries(clientHead())) x.setRequestHeader(k, v);
      x.setRequestHeader('Content-Type', 'application/octet-stream');
      x.upload.onprogress = (e) => { i.loaded = from + e.loaded; alive(); this.emit(i.slot); };
      x.onloadend = () => {
        clearTimeout(watch);
        let d = null; try { d = JSON.parse(x.responseText); } catch { /* handled below */ }
        if (x.status >= 200 && x.status < 300 && d) resolve(d);
        else if (x.status === 403 && again) renew().then(() => this.put(i, size, false)).then(resolve, reject);
        else reject(new ApiError(x.status >= 200 && x.status < 300 ? 0 : x.status, d?.error, d?.message || "This didn't upload. Check your signal, then try again.", d));
      };
      alive();
      x.send(i.file.slice(from, from + size));
    });
  }

  done(i, file) {
    i.run = null; i.state = 'done';
    this.items = this.items.filter((k) => k !== i);
    if (i.url) file.url = i.url;
    if (!this.store.files.some((f) => f.id === file.id)) this.store.files.push(file);
    this.changed(i.slot); this.pump();
    this.say(i.slot, `${i.name} uploaded.`);
  }
  changed(slot) {
    this.store.epoch++;
    if (this.store.submittedAt) this.store.changed = true;
    this.remember(); this.emit(slot); this.store.emit('change', slot);
  }

  retry(i) { this.dispatchEvent(new CustomEvent('retry', { detail: i })); i.tries = 0; i.state = 'queued'; this.remember(); this.emit(i.slot); this.pump(); }
  cancel(i) {
    i.run = null; i.state = 'gone';
    this.items = this.items.filter((k) => k !== i);
    i.xhr?.abort(); i.wake?.();
    if (i.id) { // the server also clears abandoned ones
      api('DELETE', `/api/uploads/${encodeURIComponent(i.id)}`)
        .catch((e) => { if (e.body?.file) return this.remove(e.body.file); }).catch(() => {});
    }
    if (i.url) URL.revokeObjectURL(i.url);
    this.remember(); this.emit(i.slot); this.pump();
  }
  async remove(file) {
    try { await api('DELETE', `/api/files/${encodeURIComponent(file.id)}`); } catch (e) {
      if (e.status === 401) this.store.emit('expired');
      if (e.status !== 404) throw e;
    }
    this.store.files = this.store.files.filter((f) => f.id !== file.id);
    if (file.url) URL.revokeObjectURL(file.url);
    this.changed(file.slot);
  }
  resume() { this.paused = false; this.pump(); }
}
