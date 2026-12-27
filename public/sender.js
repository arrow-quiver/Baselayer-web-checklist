// "Send" is a promise, not a button press: once he has tapped it, it waits for uploads and
// saves, survives moving between steps and switching apps, and retries when the signal is back.
import { api } from './api.js';

export class Sender extends EventTarget {
  constructor(store, uploads) {
    super();
    this.store = store; this.uploads = uploads;
    this.want = null; // null, 'all' (wait for files) or 'now' (files may follow)
    this.follow = false; // sent already, but files were still on their way: send once more after them
    this.error = null; this.fails = 0; this.knowing = new Set();
    uploads.addEventListener('retry', (e) => this.knowing.delete(e.detail)); // a second failure is news again
    const go = () => this.advance();
    uploads.addEventListener('change', go);
    for (const ev of ['synced', 'conflict', 'state', 'change']) store.addEventListener(ev, go);
    for (const ev of ['online', 'pageshow', 'focus']) addEventListener(ev, go);
  }
  tell() { this.dispatchEvent(new Event('change')); }

  // Things that would be left behind if we sent it right now.
  problems() {
    const { store, uploads } = this;
    return [
      ...uploads.failed.map((i) => ({ kind: 'file', item: i })),
      ...uploads.lost.map((l) => ({ kind: 'lost', item: l })),
      ...Object.keys(store.rejected).map((id) => ({ kind: 'refused', id })),
      ...Object.keys(store.conflicts).map((id) => ({ kind: 'clash', id })),
    ];
  }
  get offline() { return this.store.fails > 0 || this.fails > 0 || navigator.onLine === false || (this.want === 'all' && this.uploads.stuck); }

  // knowing = he has seen the problems and sends without them
  start(how, knowing = false) {
    this.want = how; this.follow = this.sentOnce = false; this.error = null; this.fails = 0;
    this.knowing = knowing ? new Set(this.problems().map((p) => p.item || p.id)) : new Set();
    this.store.nudge(); this.tell(); this.advance();
  }
  stop(error = null) { this.want = null; this.follow = false; this.error = error; clearTimeout(this.timer); this.tell(); }

  async advance() {
    if (!this.want || this.busy) return;
    if (this.problems().some((p) => !this.knowing.has(p.item || p.id))) { this.stop('problems'); return; }
    if (this.uploads.active.length && (this.want === 'all' || this.follow)) { this.tell(); return; }
    this.busy = true;
    try {
      await this.store.flush();
      if (this.store.paused || this.store.held.size || this.store.sendable().length) { this.tell(); return; } // 'synced' brings us back
      if (!this.want) return;
      const files = this.uploads.active.length;
      const r = await api('POST', '/api/submit', {});
      this.fails = 0;
      this.store.submittedAt = r.submittedAt;
      this.store.changed = this.store.pending.size > 0;
      this.store.epoch++;
      this.follow = files > 0 || this.uploads.active.length > 0;
      if (!this.follow) this.want = null;
      const again = this.sentOnce; this.sentOnce = this.follow; // the quiet second send, after late files
      this.tell();
      this.dispatchEvent(new CustomEvent('sent', { detail: { again: !!again } }));
    } catch (e) {
      if (e.status === 401) this.store.emit('expired');
      else if (e.status === 0 || e.status === 429 || e.status >= 500) {
        this.fails++; clearTimeout(this.timer);
        this.timer = setTimeout(() => this.advance(), Math.min(20000, 1500 * 2 ** (this.fails - 1)));
        this.tell();
      } else this.stop(e.message);
    } finally { this.busy = false; }
  }
}
