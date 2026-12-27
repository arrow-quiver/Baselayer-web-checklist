// Answers. Every change goes to this device first, then to the server, and only counts as
// saved once the server has confirmed that exact value.
//
// `view` is what each question shows on screen and which revision that was. A change is always
// sent with the revision he was looking at, never a newer one, so the server can tell when
// someone else changed the answer in the meantime.
//
// A question he is busy with is left alone. If the server has something newer, his change is
// held (typed text stays on this device) and merged or asked about once he has moved on.
import { api, ApiError, expectUser } from './api.js';
import { Device } from './device.js';
import { mergeRows, mergeLooks, cellLabel } from './merge.js';

export const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
// The server tidies whitespace, so compare ignoring it.
const tidy = (v) => JSON.stringify(v ?? null).normalize('NFC').replace(/\\[nrt]|\s/g, '');
const alike = (a, b) => tidy(a) === tidy(b);
const clone = (v) => (v == null ? null : structuredClone(v));
const DELAY = 600, LONGEST = 2500; // wait for a pause in typing, but never longer than this

export class Store extends EventTarget {
  constructor(user, slug) {
    super();
    this.user = user; this.slug = slug;
    this.device = new Device(user, slug);
    this.answers = {}; this.files = [];
    this.pending = new Map(); // id -> { value, base, from, sent }
    this.view = new Map(); // id -> { value, rev }
    this.conflicts = {}; this.rejected = {};
    this.held = new Set(); // ids waiting for him to finish
    this.guards = new Map(); // id -> () => is he busy with this question?
    this.fails = 0; this.paused = false; this.busy = null; this.epoch = 0; this.everSaved = false;
    expectUser(user.email);
    for (const ev of ['online', 'pageshow', 'focus']) addEventListener(ev, () => this.nudge());
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  /* ---- loading ---- */
  async load() {
    await this.device.claim();
    this.apply(await this.fetch());
    await this.adopt();
  }

  // Another tab may have logged in as someone from another client: their answers must never
  // land on this screen, nor these answers with them.
  async fetch() {
    const d = await api('GET', '/api/form');
    if (d.client && d.client.slug !== this.slug) throw new ApiError(401, 'auth', 'Please log in again.');
    return d;
  }

  apply(d) {
    const answers = { ...d.answers };
    for (const [slot, v] of Object.entries(d.none || {})) answers['none:' + slot] ||= { value: v, rev: 0 };
    for (const [id, a] of Object.entries(this.answers)) if (a.rev > (answers[id]?.rev || 0)) answers[id] = a; // never go back
    this.answers = answers;
    const known = new Map(this.files.map((f) => [f.id, f.url]));
    this.files = d.files.map((f) => (known.get(f.id) ? { ...f, url: known.get(f.id) } : f));
    this.client = d.client || { slug: this.slug, name: d.form.client };
    this.form = d.form; this.limits = d.limits; this.accept = d.accept;
    const samples = d.samples || [];
    for (const st of this.form.steps) for (const f of st.fields) if (f.type === 'gallery') f.samples = samples; // the names behind the ids
    this.submittedAt = d.submittedAt; this.changed = d.changedSinceSubmit;
  }

  known(id) { const real = id.replace(/^none:/, ''); return this.form.steps.some((st) => st.fields.some((f) => f.id === real)); }
  field(id) { for (const st of this.form.steps) for (const f of st.fields) if (f.id === id) return f; return null; }

  // Pick up drafts from this tab before a reload, or from a tab that has been closed.
  async adopt() {
    const alive = await this.device.alive(), mine = this.device.tab;
    const drafts = this.device.list('a').filter((d) => d.tab === mine || !alive.has(d.tab)).sort((a, b) => (b.tab === mine) - (a.tab === mine) || (b.value.at || 0) - (a.value.at || 0));
    let any = false;
    for (const d of drafts) {
      if (!this.known(d.id)) continue;
      if (this.pending.has(d.id)) continue; // one at a time; the other comes after this one is saved
      if (this.busyWith(d.id)) { clearTimeout(this.later); this.later = setTimeout(() => this.adopt(), 2000); continue; }
      const server = this.answers[d.id] || { value: null, rev: 0 }, p = d.value;
      this.device.set(d.key, null);
      if (alike(server.value, p.value)) continue;
      this.keep(d.id, { value: p.value, base: p.base, from: p.from ?? null, sent: p.sent || [] }); // the server says if it clashes
      any = true;
      this.emit('redraw', d.id);
    }
    if (any) { this.report(); this.flush(); }
  }

  // Changes made on another device. Dropped if anything was saved or uploaded while it travelled.
  async refresh() {
    if (this.busy) return;
    const at = this.epoch, look = () => JSON.stringify([this.answers, this.files.map((f) => f.id), this.submittedAt, this.changed]);
    const d = await this.fetch();
    if (at !== this.epoch || this.busy) return;
    const before = look();
    this.apply(d);
    if (look() !== before) this.emit('remote');
  }

  /* ---- reading and changing ---- */
  get(id) { return this.pending.has(id) ? this.pending.get(id).value : this.answers[id]?.value ?? null; }

  // A question has just been drawn with the current value.
  see(id) {
    const a = this.answers[id];
    this.view.set(id, { value: clone(a?.value), rev: a?.rev || 0 });
  }
  // Is there something newer than what the screen shows?
  stale(id) { return !this.pending.has(id) && this.view.has(id) && this.view.get(id).rev !== (this.answers[id]?.rev || 0); }

  keep(id, p) { this.pending.set(id, p); this.device.set(`a:${this.device.tab}:${id}`, { ...p, at: Date.now() }); }
  drop(id) { this.pending.delete(id); this.held.delete(id); this.device.set(`a:${this.device.tab}:${id}`, null); }

  set(id, value) {
    value = clone(value);
    const p = this.pending.get(id), seen = id.startsWith('none:') ? null : this.view.get(id);
    const base = seen || { value: clone(this.answers[id]?.value), rev: this.answers[id]?.rev || 0 };
    if (!p && same(base.value, value)) return;
    delete this.rejected[id];
    if (p && !p.sent.length && !this.conflicts[id] && same(p.from, value)) this.drop(id);
    else this.keep(id, { value, base: p ? p.base : base.rev, from: p ? p.from : base.value, sent: p?.sent || [] });
    if (this.conflicts[id]) { // typing again takes the question away until he is done
      const { server } = this.conflicts[id];
      delete this.conflicts[id];
      this.emit('conflict', id);
      this.collide(id, server);
    }
    this.epoch++;
    if (this.submittedAt) this.changed = true;
    this.since ||= performance.now();
    this.emit('change', id);
    this.report();
    this.plan(Math.max(0, Math.min(DELAY, this.since + LONGEST - performance.now())));
  }

  discard(id) { // he chose to leave out something the server refused
    this.drop(id); delete this.rejected[id];
    this.emit('conflict', id); this.emit('redraw', id); this.emit('change', id); this.report();
  }

  busyWith(id) { return !this.leaving && !!this.guards.get(id)?.(); }
  // He has moved on: deal with what was held.
  settle(id) {
    if (!this.held.has(id) || this.busyWith(id)) return;
    this.held.delete(id);
    this.collide(id, this.answers[id]);
    this.report();
    this.plan(0);
  }
  // The page is going to the background or he is logging out: don't wait any longer.
  settleAll() {
    this.leaving = true;
    for (const id of [...this.held]) this.settle(id);
    this.leaving = false;
  }

  /* ---- the one state shown in the header ---- */
  get state() {
    if (Object.keys(this.conflicts).length || Object.keys(this.rejected).length) return 'choose';
    if (!this.pending.size) return this.everSaved ? 'saved' : 'idle';
    if (this.fails || this.paused) return 'waiting';
    return this.sendable().length ? 'saving' : 'held';
  }
  report() { const s = `${this.state}${this.device.ok}`; if (s !== this.last) { this.last = s; this.emit('state'); } }
  // Would closing the page now lose something, or leave it only on this device?
  get atRisk() { return this.pending.size > 0 && (this.fails > 0 || this.paused || !this.device.ok || this.held.size > 0 || this.state === 'choose'); }

  /* ---- sending ---- */
  sendable() { return [...this.pending].filter(([id]) => !this.conflicts[id] && !this.rejected[id] && !this.held.has(id)); }
  plan(ms) { clearTimeout(this.timer); this.timer = setTimeout(() => this.flush(), ms); }
  nudge() { if (this.form && this.sendable().length) { this.fails = Math.min(this.fails, 1); this.flush(); } }

  // The page may be going away: send what we have. Never touches the retry timer.
  parting() {
    const list = this.sendable();
    if (list.length && !this.paused) this.send(list, { keepalive: true }).then((r) => { this.took(r, list); this.after(); }, () => {});
  }

  // Resolves when this round is over, saved or not.
  flush() {
    if (this.busy) return this.busy.then(() => (this.fails || !this.sendable().length ? undefined : this.flush()));
    const list = this.paused ? [] : this.sendable();
    if (!list.length) return Promise.resolve();
    clearTimeout(this.timer);
    this.busy = this.run(list).finally(() => { this.busy = null; this.after(); });
    return this.busy;
  }

  send(list, opts) {
    const changes = {};
    for (const [id, p] of list) {
      const prev = p.sent;
      if (!prev.some((v) => same(v, p.value))) p.sent = [...prev.slice(0, 1), ...prev.slice(1).slice(-3), p.value]; // the first and the last few
      this.keep(id, p);
      changes[id] = { value: p.value, base: p.base, prev };
    }
    list.values = new Map(list.map(([id, p]) => [id, p.value]));
    return api('PATCH', '/api/answers', { changes }, opts);
  }

  async run(list) {
    this.since = 0;
    try {
      let r;
      try { r = await this.send(list); } catch (e) {
        if (![400, 413, 422].includes(e.status) && e.code !== 'archived') throw e;
        r = { invalid: e.body?.invalid || Object.fromEntries(list.map(([id]) => [id, e.message])) };
      }
      this.fails = 0;
      this.took(r, list);
    } catch (e) {
      if (e.status === 401) { this.paused = true; this.emit('expired'); return; }
      this.fails++;
      this.plan(Math.max((e.body?.retryAfter || 0) * 1000, Math.min(20000, 1500 * 2 ** (this.fails - 1))));
    }
  }

  took(r, list) {
    this.epoch++;
    for (const [id, rev] of Object.entries(r.saved || {})) this.saved(id, list.values.get(id), rev);
    for (const [id, c] of Object.entries(r.conflicts || {})) {
      if (alike(c.value, list.values.get(id))) this.saved(id, c.value, c.rev); else this.collide(id, c);
    }
    for (const [id, why] of Object.entries(r.invalid || {})) {
      const p = this.pending.get(id);
      if (!p || !same(p.value, list.values.get(id))) continue;
      this.rejected[id] = why; this.emit('conflict', id);
      if (this.field(id)?.type === 'gallery') this.mend(id, p.value);
    }
  }

  // A design he picked was taken out of the gallery a moment ago: leave out that one, keep the rest.
  async mend(id, value) {
    let d;
    try { d = await this.fetch(); } catch { return; }
    if (!this.rejected[id] || !same(this.pending.get(id)?.value, value) || !d.samples) return;
    const picks = (value.picks || []).filter((k) => d.samples.some((x) => x.id === k));
    if (picks.length === (value.picks || []).length) return;
    const gone = value.picks.filter((k) => !picks.includes(k));
    const kept = picks.length || value.links?.length || value.why?.length ? { ...value, picks } : null;
    this.set(id, kept);
    this.emit('conflict', id); this.emit('mended', { id, gone });
    this.field(id).samples = d.samples;
  }

  after() {
    this.report();
    if (!this.pending.size) this.adopt();
    else if (!this.fails && !this.paused && this.sendable().length) this.plan(this.since ? DELAY : 50);
    this.emit('synced');
  }

  saved(id, value, rev) {
    if (rev < (this.answers[id]?.rev || 0)) return; // a late reply to an older save
    this.answers[id] = { value: clone(value), rev };
    this.view.set(id, { value: clone(value), rev });
    this.everSaved = true;
    const p = this.pending.get(id);
    if (!p) return;
    if (same(p.value, value)) this.drop(id); else this.keep(id, { ...p, base: rev, from: clone(value), sent: [] });
  }

  // The server has something we haven't seen. Merge what can be merged, ask about the rest.
  collide(id, server) {
    const p = this.pending.get(id);
    if (server.rev >= (this.answers[id]?.rev || 0)) this.answers[id] = { value: server.value, rev: server.rev };
    if (!p) return;
    if (this.busyWith(id)) { this.held.add(id); this.report(); this.emit('hold', id); return; }
    const onward = (value) => { delete this.conflicts[id]; this.keep(id, { value, base: server.rev, from: clone(server.value), sent: [] }); };
    const f = this.field(id);
    const m = f?.type === 'gallery' ? mergeLooks(p.from, p.value, server.value, f) : f && (f.type === 'stores' || f.type === 'slides') ? mergeRows(p.from || f.default || [], p.value, server.value || f.default || [], f.maxItems || 10) : null;
    if (m && !m.clashes.length) { onward(m.mine); this.emit('redraw', id); this.emit('conflict', id); return; }
    this.conflicts[id] = {
      server, mine: m ? m.mine : p.value, theirs: m ? m.theirs : server.value,
      cells: m && m.clashes.map((c) => ({ ...c, label: [c.name || `Slide ${c.row + 1}`, cellLabel(c.key)].join(', ') })),
    };
    this.emit('conflict', id);
  }

  resolve(id, keepMine) {
    const c = this.conflicts[id];
    if (!c) return;
    delete this.conflicts[id];
    const value = clone(keepMine ? c.mine : c.theirs);
    if (same(value, c.server.value)) this.drop(id);
    else this.keep(id, { value, base: c.server.rev, from: clone(c.server.value), sent: [] });
    this.emit('conflict', id); this.emit('redraw', id); this.emit('change', id);
    this.report();
    this.flush();
  }

  resume() { this.paused = false; this.fails = 0; this.report(); return this.flush(); }
}

/* ---- What counts as answered, and how an answer reads as text ---- */
const filled = (v) => !!String(v ?? '').trim();
const DAYS = [['weekday', 'Monday to Friday'], ['saturday', 'Saturday'], ['sunday', 'Sunday']];
export const hasHours = (r) => ['weekday', 'saturday', 'sunday'].some((k) => filled(r[k]));
export const storeGaps = (rows) => ({ unconfirmed: rows.filter((r) => r.confirmed !== 'yes'), noHours: rows.map((row) => ({ row, days: DAYS.filter(([k]) => !filled(row[k])).map(([, d]) => d) })).filter((x) => x.days.length) });

// What this client calls their places: a store, a branch, an office.
export const nounOf = (f) => f.noun || ['store', 'stores'];
export const placeName = (f, r, i) => r.name?.trim() || `${nounOf(f)[0].replace(/^./, (c) => c.toUpperCase())} ${i + 1}`;

// 'yes', 'part' or 'no'
export function answered(store, f) {
  if (f.type === 'files') return store.files.some((x) => x.slot === f.id) || store.get('none:' + f.id) ? 'yes' : 'no';
  const v = store.get(f.id);
  if (v == null || v === '') return 'no';
  if (f.type === 'stores') {
    const g = storeGaps(v);
    if (!g.unconfirmed.length && !g.noHours.length) return 'yes';
    return g.unconfirmed.length === v.length && !v.some(hasHours) ? 'no' : 'part';
  }
  if (f.type === 'gallery') return v.picks?.length || v.links?.length ? 'yes' : 'no';
  if (f.type === 'slides') return v.some((r) => filled(r.headline) || filled(r.link) || filled(r.dates)) ? 'yes' : 'no';
  if (Array.isArray(v)) return v.length ? 'yes' : 'no';
  return filled(typeof v === 'object' ? v.other : v) ? 'yes' : 'no';
}
export const count = (store, step) => step.fields.filter((f) => answered(store, f) === 'yes').length;

export const hoursText = (r) => [filled(r.weekday) && `Mon to Fri ${r.weekday}`, filled(r.saturday) && `Sat ${r.saturday}`, filled(r.sunday) && `Sun ${r.sunday}`].filter(Boolean).join(', ');

export const sampleName = (f, id, or = 'A design no longer in the gallery') => f.samples?.find((x) => x.id === id)?.name || or;

export function lines(f, v) {
  if (v == null || v === '' || (Array.isArray(v) && !v.length)) return ['Empty'];
  if (f.type === 'stores') return v.map((r) => [r.name, r.address, r.phone, r.whatsapp && `WhatsApp ${r.whatsapp}`, r.email, hoursText(r) || 'no hours yet'].filter(Boolean).join(' · '));
  if (f.type === 'slides') return v.map((r) => [r.headline, r.link, r.dates].filter(Boolean).join(' · ')).filter(Boolean);
  if (f.type === 'gallery') {
    const out = [v.picks?.length && v.picks.map((id) => sampleName(f, id)).join(', '), ...(v.links || []).map((l) => [l.text, l.note].filter(Boolean).join(' · ')), v.why?.length && `Likes: ${v.why.join(', ')}`].filter(Boolean);
    return out.length ? out : ['Empty'];
  }
  if (Array.isArray(v)) return [v.join(', ')];
  if (typeof v === 'object') return [v.other || 'Empty'];
  return String(v).split('\n');
}
