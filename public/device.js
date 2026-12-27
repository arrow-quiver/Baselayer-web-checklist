// What this browser remembers. Every key belongs to one person, one client and one tab: two
// tabs never overwrite each other's drafts, and staff who open two clients never mix them.
// A tab holds a lock while it is open; drafts of a closed tab are picked up by the next one.
const uid = () => [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, '0')).join('');

export class Device {
  constructor(user, slug) {
    this.prefix = `bl:${user.email}:@${slug}:`;
    this.locks = `bl-tab:${user.email}:@${slug}:`; // a tab now used by someone else doesn't hold this person's drafts
    // Before there were many clients, the client was not in the key. A client's own person has
    // only ever had this one checklist, so everything of his is brought along.
    this.old = user.role === 'client' ? { prefix: `bl:${user.email}:`, locks: `bl-tab:${user.email}:` } : null;
    this.ok = true; // false once the browser refuses to store anything
    this.tab = uid();
    this.probe();
  }
  probe() { this.set('probe', 1); this.set('probe', null); }

  // Keep the same tab id over a reload, unless this is a duplicated tab.
  async claim() {
    let old = null;
    try { old = sessionStorage.getItem('bl:tab'); } catch { /* new id */ }
    if (old && await this.lock(old)) this.tab = old; else await this.lock(this.tab);
    try { sessionStorage.setItem('bl:tab', this.tab); } catch { /* fine */ }
    await this.alive();
  }
  lock(id) {
    if (!navigator.locks) return Promise.resolve(true);
    return new Promise((res) => {
      navigator.locks.request(this.locks + id, { ifAvailable: true }, (l) => {
        res(!!l);
        return l ? new Promise(() => {}) : undefined; // held until the page goes away
      }).catch(() => res(true));
    });
  }
  async alive() {
    const s = new Set([this.tab]);
    let held = [];
    try { held = (await navigator.locks.query()).held.map((l) => l.name); } catch { /* only this tab */ }
    for (const n of held) if (n.startsWith(this.locks)) s.add(n.slice(this.locks.length));
    this.bring(held);
    return s;
  }
  bring(held) {
    if (!this.old) return;
    const { prefix, locks } = this.old;
    try {
      for (const k of Object.keys(localStorage)) {
        const rest = k.startsWith(prefix) ? k.slice(prefix.length) : '@';
        if (rest[0] === '@') continue; // someone else's, or already in its place
        const [, tab] = /^[au]:([^:]*):/.exec(rest) || [];
        if (tab && held.includes(locks + tab)) continue; // a tab from before the update is still using it
        const to = this.prefix + rest, val = localStorage.getItem(k);
        if (localStorage.getItem(to) !== null) { if (!tab) localStorage.removeItem(k); continue; } // never write over a newer draft
        localStorage.removeItem(k); // first, so there is room even when storage is nearly full
        try { localStorage.setItem(to, val); } catch { localStorage.setItem(k, val); }
      }
    } catch { /* blocked */ }
  }

  get(key) { try { return JSON.parse(localStorage.getItem(this.prefix + key)); } catch { return null; } }
  set(key, val) {
    try {
      if (val === null) localStorage.removeItem(this.prefix + key);
      else { localStorage.setItem(this.prefix + key, JSON.stringify(val)); this.ok = true; }
    } catch { this.ok = false; }
  }
  // Entries of one kind: "a" drafts or "u" uploads, as [{key, tab, id, value}].
  list(kind) {
    const out = [], start = `${this.prefix}${kind}:`;
    try {
      for (const k of Object.keys(localStorage)) {
        if (!k.startsWith(start)) continue;
        const rest = k.slice(start.length), at = rest.indexOf(':'), key = k.slice(this.prefix.length);
        const value = this.get(key);
        if (value) out.push({ key, tab: rest.slice(0, at), id: rest.slice(at + 1), value });
      }
    } catch { /* none */ }
    return out;
  }
}
