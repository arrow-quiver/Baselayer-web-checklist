// Staff pages: every client, adding one, one client's answers and people, and staff accounts.
// The address says which page and which client: /admin, ?new, ?client=<slug>, ?gallery, ?staff.
// Every call about a client names that client itself, so a slow reply or a second tab can
// never show or change someone else's.
import { h, icon, lockup, sheet, bytes, plural, when, ask } from './ui.js';
import { api, me, keepCurrent, filledIn, clientUrl, slugOk, sendBytes, ApiError } from './api.js';
import { lines, sampleName } from './store.js';
import { nameLines } from './boot.js';
import { picture } from './gallery.js';

const root = document.getElementById('app');
const PRODUCT = 'BaseLayer website checklist';
const home = '/admin', urlOf = (slug) => `/admin?client=${encodeURIComponent(slug)}`;
let user = null, turn = 0; // turn: which page is being opened now; a reply for an older one is dropped
let fresh = null; // a login link just made: { where, link, to, expiresAt }. Links can't be shown twice.

/* ---------- Moving around ---------- */
function go(url) { history.pushState(null, '', url); open({ top: true }); }
const inside = (url) => (e) => { if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); go(url); };
const to = (url, cls, ...kids) => h('a', { class: cls, href: url, onclick: inside(url) }, ...kids);
addEventListener('popstate', () => open({ top: true }));

function frame(title, band, ...kids) {
  document.title = `${title} · ${PRODUCT}`;
  const menu = h('button', { class: 'btn small icon', type: 'button', 'aria-label': 'Menu', 'aria-haspopup': 'dialog', onclick: openMenu }, icon('menu'));
  root.replaceChildren(
    h('header', { class: 'top' }, h('div', { class: 'top-in' }, to(home, 'home', lockup()), menu), band, h('div', { class: 'prog' })),
    h('main', { class: 'adm' }, kids));
}
const bandOf = (name) => h('div', { class: 'band' }, h('div', { class: 'band-in' }, name && h('p', { class: 'band-t', title: name }, name), to(home, 'link', 'All clients')));
const lead = (title, ...kids) => h('div', { class: 'top-row' }, h('h1', { tabindex: '-1' }, title), kids);

function openMenu() {
  const d = sheet('Menu', [h('p', { class: 'h3' }, user.name), h('p', { class: 'mute' }, user.email),
    h('div', { class: 'row menu-c' }, [[home, 'All clients'], ['/admin?gallery', 'Style gallery'], ['/admin?staff', 'Staff accounts']].map(([url, text]) => h('button', { class: 'btn', type: 'button', onclick: () => { d.close(); go(url); } }, text))),
    h('div', { class: 'row' }, h('button', { class: 'btn quiet', type: 'button', onclick: async () => { try { await api('POST', '/api/logout', {}); } catch { /* leaving anyway */ } location.replace('/'); } }, 'Log out'))], { cls: 'menu' });
}

function fail(e) {
  if (e.status === 401 || (e.status === 403 && e.code === 'not_allowed')) { location.replace('/'); return; }
  const gone = e.status === 404;
  frame(gone ? 'Not found' : "This didn't load", bandOf(''), lead(gone ? "We can't find this client" : "This didn't load", h('p', { class: 'mute' }, gone ? 'It may have been removed. Open it from the list instead.' : e.message),
    h('div', { class: 'row' }, gone ? to(home, 'btn lime', 'All clients') : h('button', { class: 'btn lime', type: 'button', onclick: () => open() }, 'Try again'))));
}

// top: a new page, so start at its heading. Otherwise the same page again, where he was.
async function open({ top = false } = {}) {
  const mine = ++turn, q = new URLSearchParams(location.search), slug = q.get('client');
  try {
    if (!user) {
      user = await me();
      if (user?.role !== 'admin') { location.replace('/'); return; }
    }
    const page = slug ? await clientPage(slug) : q.has('staff') ? await staffPage() : q.has('gallery') ? await galleryPage() : q.has('new') ? await addPage() : await homePage();
    if (mine !== turn) return;
    const y = scrollY;
    page();
    if (fresh && fresh.where !== location.search) fresh = null; // shown once, on its own page only
    if (top) { scrollTo(0, 0); root.querySelector('.linkbox .btn, h1')?.focus({ preventScroll: true }); } else scrollTo(0, y);
  } catch (e) { if (mine === turn) fail(e); }
}

/* ---------- All clients ---------- */
const STATUS = { not_started: 'Not started', in_progress: 'Busy with it', finished: 'Finished', changed: 'Finished, changed since' };
const meter = (p) => { const fill = h('i'); fill.style.transform = `scaleX(${p.total ? p.done / p.total : 0})`; return h('div', { class: 'meter', 'aria-hidden': 'true' }, fill); };

async function homePage() {
  const { clients } = await api('GET', '/api/admin/clients');
  const row = (c) => h('li', {}, to(urlOf(c.slug), 'cl',
    h('span', { class: 'cl-n' }, c.name),
    h('span', { class: 'cl-s' }, !c.archivedAt && /finished|changed/.test(c.status) && icon('tick'), c.archivedAt ? 'Archived' : STATUS[c.status] || c.status),
    h('span', { class: 'cl-p' }, meter(c.progress), h('span', { class: 'file-s' }, `${c.progress.done} of ${c.progress.total}`)),
    h('span', { class: 'file-s cl-a' }, c.lastActivity ? `Last change ${when(c.lastActivity)}` : `Added ${when(c.createdAt)}`),
    h('span', { class: 'file-s cl-f' }, plural(c.files, 'file'))));
  const live = clients.filter((c) => !c.archivedAt), old = clients.filter((c) => c.archivedAt);
  return () => {
    const past = h('ul', { class: 'cls', id: 'archived', hidden: true }, old.map(row));
    const more = h('button', { type: 'button', class: 'old-b', 'aria-expanded': 'false', 'aria-controls': 'archived', onclick: () => { past.hidden = !past.hidden; more.setAttribute('aria-expanded', String(!past.hidden)); } }, `Archived (${old.length})`, icon('down'));
    frame('Clients', null,
      h('div', { class: 'top-row side-by' }, h('h1', { tabindex: '-1' }, 'Clients'), to('/admin?new', 'btn lime', 'Add client')),
      live.length ? h('ul', { class: 'cls' }, live.map(row))
        : h('p', { class: 'mute' }, old.length ? 'Every client is archived.' : 'No clients yet. Add the first one and give them their link.'),
      old.length > 0 && h('div', {}, more, past));
  };
}

/* ---------- Add a client ---------- */
let draft = null; // stays while you look at something else
const blankPlace = () => ({ name: '', address: '', phone: '', email: '' });
let uid = 0;
function box(label, obj, key, { type = 'text', max = 200, ph, help, cls = '', oninput } = {}) {
  const id = `a${++uid}`;
  const el = h('input', { id, type, maxlength: max, placeholder: ph, autocomplete: 'off', autocapitalize: type === 'email' ? 'none' : null, 'aria-describedby': help ? `${id}h` : null, oninput: () => { obj[key] = el.value; oninput?.(); } });
  el.value = obj[key];
  return h('div', { class: `fld ${cls}` }, h('label', { htmlFor: id }, label), el, help && h('p', { class: 'help', id: `${id}h` }, help));
}

// "Welcome to ..." as the client will see it.
function welcomeBox(obj, key, name) {
  const show = h('p', { class: 'wel', 'aria-hidden': 'true' });
  const draw = () => { const t = (obj[key] ?? '').trim() || name().trim() || 'your client'; show.replaceChildren(...['Welcome to', ...(t.length > 24 ? [t] : nameLines(t)[0])].map((l) => h('span', {}, l))); show.classList.toggle('long-n', t.length > 24); };
  const el = box('Welcome to ...', obj, key, { max: 100, ph: 'the Vape Oasis', help: 'How it reads in the welcome. Add "the" in front if that sounds right.', oninput: draw });
  draw();
  return { el: h('div', { class: 'wel-b' }, el, show), input: el.querySelector('input'), draw };
}

async function addPage() {
  const { flags } = await api('GET', '/api/admin/flags').then((flags) => ({ flags }));
  draft ||= { name: '', welcome: '', own: false, flags: [], locations: [blankPlace()], person: { name: '', email: '' } };
  const d = draft;
  return () => {
    const err = h('p', { class: 'err', role: 'alert' });
    const wel = welcomeBox(d, 'welcome', () => d.name);
    wel.input.addEventListener('input', () => { d.own = !!d.welcome.trim(); });
    const name = box('Client name', d, 'name', { max: 100, oninput: () => { if (!d.own) { d.welcome = d.name; wel.input.value = d.name; } wel.draw(); } });

    const places = h('div', { class: 'stores' });
    const drawPlaces = (at) => {
      places.replaceChildren(...d.locations.map((l, i) => h('div', { class: 'store open', role: 'group', 'aria-label': `Location ${i + 1}` },
        h('div', { class: 'grid2' }, box('Name', l, 'name', { max: 100, ph: 'Centurion' }), box('Phone', l, 'phone', { type: 'tel', max: 40 }), box('Address', l, 'address', { cls: 'full', max: 300 }), box('Email', l, 'email', { type: 'email' })),
        d.locations.length > 1 && h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn small quiet', 'aria-label': `Remove location ${i + 1}`, onclick: () => { d.locations.splice(i, 1); drawPlaces(); add.focus(); } }, 'Remove')))));
      add.hidden = d.locations.length >= 10;
      if (at != null) places.children[at].querySelector('input').focus();
    };
    const add = h('button', { type: 'button', class: 'btn small', onclick: () => { d.locations.push(blankPlace()); drawPlaces(d.locations.length - 1); } }, 'Add another location');
    const where = h('section', { class: 'rev' }, h('h2', { class: 'h3' }, 'Their locations'), h('p', { class: 'mute' }, 'Optional. Fill in what you know, and they only have to check it.'), places, h('div', { class: 'row' }, add));
    drawPlaces();
    const showPlaces = () => { where.hidden = !d.flags.includes('premises'); };

    const chips = flags.map((f) => {
      const id = `a${++uid}`, tick = h('input', { type: 'checkbox', 'aria-describedby': id, onchange: () => { d.flags = flags.map((x) => x.id).filter((x) => (x === f.id ? tick.checked : d.flags.includes(x))); showPlaces(); } });
      tick.checked = d.flags.includes(f.id);
      return h('li', {}, h('label', { class: 'chip' }, tick, h('span', {}, f.label)), h('p', { class: 'help', id }, f.help));
    });
    showPlaces();

    const btn = h('button', { class: 'btn lime big', type: 'submit' }, 'Add client');
    const oops = (text, el) => { err.textContent = text; el?.focus(); };
    const form = h('form', { class: 'add', novalidate: true, onsubmit: async (e) => {
      e.preventDefault();
      if (btn.disabled) return;
      err.textContent = '';
      const inputs = form.querySelectorAll('.person-f input'), who = { name: d.person.name.trim(), email: d.person.email.trim() };
      if (!d.name.trim()) return oops("Type the client's name.", name.querySelector('input'));
      const kept = d.flags.includes('premises') ? d.locations.filter((l) => Object.values(l).some((v) => v.trim())) : [];
      const bad = kept.find((l) => !l.name.trim());
      if (bad) return oops('Give each location a name.', places.children[d.locations.indexOf(bad)].querySelector('input'));
      if (who.email && !who.name) return oops('Add their name too, so we can make a login link.', inputs[0]);
      if (!d.flags.length && !d.sure) {
        if (await ask('Nothing ticked', "They'll get the basic questions for a service business. Add anyway?", 'Add client', 'Go back') !== true) return;
        d.sure = true;
      }
      btn.disabled = true;
      try {
        const r = await api('POST', '/api/admin/clients', { name: d.name.trim(), welcome: d.welcome.trim() || undefined, flags: d.flags, ...(kept.length && { locations: kept }), ...(who.name && { person: who }) });
        draft = null;
        const url = urlOf(r.slug);
        if (r.link) fresh = { where: url.slice(url.indexOf('?')), link: r.link, to: who.name, expiresAt: r.expiresAt };
        history.replaceState(null, '', url); // Back goes to the list, not to an empty form
        open({ top: true });
      } catch (x) { if (x.status === 401) fail(x); else err.textContent = x.message; } finally { btn.disabled = false; }
    } },
    h('section', { class: 'rev' }, name, wel.el),
    h('section', { class: 'rev' }, h('h2', { class: 'h3' }, 'What applies?'), h('p', { class: 'mute' }, 'This decides which questions they get. It is fixed once the client is added.'), h('ul', { class: 'flags' }, chips)),
    where,
    h('section', { class: 'rev person-f' }, h('h2', { class: 'h3' }, 'Who fills it in?'), h('p', { class: 'mute' }, "Optional. You get a login link to give them yourself. The portal doesn't email anyone. Leave the email empty and they fill in their own."),
      h('div', { class: 'grid2' }, box('Name', d.person, 'name', { max: 100 }), box('Email (optional)', d.person, 'email', { type: 'email' }))),
    err, h('div', { class: 'row' }, btn, to(home, 'btn big', 'Cancel')));
    frame('Add a client', bandOf(''), lead('Add a client'), form);
  };
}

/* ---------- One client ---------- */
function answer(d, f) {
  if (f.type === 'files') {
    const mine = d.files.filter((x) => x.slot === f.id);
    if (!mine.length) return d.none[f.id] ? "Doesn't have it" : null;
    return mine.map((x) => {
      const pic = x.previewable && h('img', { src: clientUrl(`/api/files/${encodeURIComponent(x.id)}?preview=1`, d.slug), alt: '', loading: 'lazy', onerror: () => pic.remove() });
      return h('div', { class: 'file' }, h('span', { class: 'thumb', 'aria-hidden': 'true' }, (x.name.split('.').pop() || '').slice(0, 4).toUpperCase(), pic),
        h('div', { class: 'file-b' }, h('span', { class: 'file-n', title: x.name }, x.name), h('span', { class: 'file-s' }, `${bytes(x.size)} · ${x.uploadedBy || ''} · ${when(x.created_at)}`)),
        h('a', { class: 'mini', href: clientUrl(`/api/files/${encodeURIComponent(x.id)}`, d.slug), download: x.name, 'aria-label': `Download ${x.name}` }, icon('save')));
    });
  }
  if (f.type === 'stores' && !d.answers[f.id] && d.stores.every((s) => !s.name && !s.address)) return null;
  if (f.type === 'stores') return [d.stores.map((s) => storeEl(f, s, d.submittedAt ? 'file-s bad' : 'file-s')), earlier(d.slug, f, d.answers[f.id])];
  if (f.type === 'gallery') return looksEl(d, f);
  const a = d.answers[f.id], text = lines(f, a?.value), has = text.length && text[0] !== 'Empty';
  if (!has && !(a?.rev > 1)) return null;
  return [has ? text.map((t) => h('p', {}, t)) : h('p', { class: 'mute' }, 'Cleared'), earlier(d.slug, f, a)];
}

// Picks as pictures, links to open, and what they like about them.
function looksEl(d, f) {
  f.samples = d.samples || [];
  const a = d.answers[f.id], v = a?.value;
  if (!v || !(v.picks?.length || v.links?.length || v.why?.length)) return a?.rev > 1 ? [h('p', { class: 'mute' }, 'Cleared'), earlier(d.slug, f, a)] : null;
  return [v.picks?.length > 0 && h('ul', { class: 'smps small-s' }, v.picks.map((id) => {
    const s = f.samples.find((x) => x.id === id);
    return h('li', { class: 'smp' }, s && h('a', { href: s.src, target: '_blank', rel: 'noopener noreferrer', 'aria-label': `${s.name}, the whole page` }, picture(s, true)), h('p', { class: 'smp-n' }, sampleName(f, id)), h('p', { class: 'smp-s' }, s?.retired ? 'Not in the gallery any more' : s?.style));
  })),
  (v.links || []).map((l) => h('div', { class: 'adm-l' }, l.text && h('p', {}, /^https?:\/\//i.test(l.url || '') ? h('a', { class: 'link', href: l.url, target: '_blank', rel: 'noopener noreferrer' }, l.text) : l.text), l.note && h('p', { class: 'mute' }, l.note))),
  v.why?.length > 0 && h('p', {}, `They like: ${v.why.join(', ')}`), earlier(d.slug, f, a)];
}

const DAYS = { weekday: 'Monday to Friday', saturday: 'Saturday', sunday: 'Sunday' };
// Gaps only turn red once they have said they are finished.
function storeEl(f, s, open) {
  const { status, missingHours: gone = [], ...row } = s;
  return h('div', { class: 'adm-store' }, h('p', {}, lines(f, [row])[0]),
    h('p', { class: status === 'unconfirmed' ? open : 'file-s' }, { confirmed: '✓ Confirmed', edited: '✓ Corrected by them' }[status] || 'Not confirmed yet'),
    gone.length > 0 && h('p', { class: open }, `Hours missing: ${gone.map((k) => DAYS[k] || k).join(', ')}`));
}

// Autosave keeps every pause in typing. Show the versions worth reading: someone else's, an
// older sitting, or one that was cut down a lot.
function worth(history, now) {
  const size = (v) => JSON.stringify(v ?? '').length;
  let newer = { by: now.updatedBy, at: now.updatedAt, value: now.value };
  return history.filter((v) => {
    const drop = v.by === newer.by && new Date(newer.at) - new Date(v.at) < 120000 && size(v.value) - size(newer.value) < 20;
    newer = v;
    return !drop;
  });
}
function earlier(slug, f, a) {
  if (!(a?.rev > 1)) return null;
  const out = h('div', { class: 'old' });
  const b = h('button', { type: 'button', class: 'old-b', 'aria-expanded': 'false', 'aria-label': `Earlier versions: ${f.label}`, onclick: async () => {
    if (b.getAttribute('aria-expanded') === 'true') { b.setAttribute('aria-expanded', 'false'); out.replaceChildren(); return; }
    b.disabled = true;
    try {
      const { history } = await api('GET', `/api/admin/history?field=${encodeURIComponent(f.id)}`, undefined, { client: slug }), list = worth(history, a);
      out.replaceChildren(...(list.length ? list.map((v) => h('div', { class: 'old-v' }, h('p', { class: 'file-s' }, `${v.by || 'Someone'} · ${when(v.at)}`), lines(f, v.value).map((t) => h('p', {}, t)))) : [h('p', { class: 'file-s' }, 'Only small changes while typing.')]));
      b.setAttribute('aria-expanded', 'true');
    } catch (e) { if (e.status === 401) return void fail(e); out.replaceChildren(h('p', { class: 'err' }, e.message)); } finally { b.disabled = false; }
  } }, 'Earlier versions', icon('down'));
  return [b, out];
}

function linkBox() {
  if (!fresh || fresh.where !== location.search) return null;
  const { link, to: name, expiresAt } = fresh;
  const field = h('input', { id: 'link', type: 'text', readonly: true, 'aria-label': `Login link for ${name}`, onfocus: () => field.select() });
  field.value = link;
  const done = h('span', { class: 'sr', role: 'status' });
  const copy = h('button', { class: 'btn lime big', type: 'button', onclick: async () => {
    try { await navigator.clipboard.writeText(link); } catch { field.select(); document.execCommand('copy'); }
    copy.textContent = '✓ Copied'; done.textContent = 'Copied';
  } }, 'Copy link');
  return h('section', { class: 'linkbox', 'aria-label': 'Login link' }, h('h2', { class: 'h3' }, `${name}'s login link`),
    h('p', { class: 'mute' }, `Give it to them yourself. It works once${expiresAt ? `, until ${when(expiresAt)}` : ', for seven days'}. Copy it now: it isn't shown again.`), field, h('div', { class: 'row' }, copy, done));
}

const seenText = (u) => (u.disabled ? 'Switched off' : u.active ? (u.lastSeen ? `Last here ${when(u.lastSeen)}` : 'Not logged in yet') : u.invitePending ? 'Link not used yet' : 'Link ran out');

// People with a login. `make` asks the server for a link for {name, email}.
function people(list, { title, make, add, client, still }) {
  const err = h('p', { class: 'err', role: 'alert' }), who = { name: '', email: '' };
  const link = async (body, btn) => {
    const here = location.search;
    err.textContent = ''; btn.disabled = true;
    try {
      const r = await make(body);
      if (location.search !== here) return;
      fresh = { where: here, link: r.link, to: body.name, expiresAt: r.expiresAt };
      await open({ top: true });
    } catch (e) { if (e.status === 401) fail(e); else err.textContent = e.message; } finally { btn.disabled = false; }
  };
  const btn = h('button', { class: 'btn', type: 'submit' }, 'Make a login link');
  const form = h('form', { class: 'gate-f', novalidate: true, onsubmit: (e) => {
    e.preventDefault();
    if (btn.disabled) return;
    const body = { name: who.name.trim(), email: who.email.trim() };
    if (!body.name || (!client && !body.email)) { err.textContent = client ? 'Add a name.' : 'Add a name and an email address.'; form.querySelectorAll('input')[body.name ? 1 : 0].focus(); return; }
    link(body, btn);
  } }, h('div', { class: 'grid2' }, box('Name', who, 'name', { max: 100 }), box(client ? 'Email (optional)' : 'Email', who, 'email', { type: 'email', ...(client && { help: 'Leave it empty and they fill in their own.' }) })), err, h('div', { class: 'row' }, btn));
  return h('section', { class: 'rev' }, h('h2', { class: 'h3' }, title),
    list.length > 0 && h('div', {}, list.map((u) => h('div', { class: 'person' },
      h('div', {}, h('p', {}, u.name, u.email === user.email && h('span', { class: 'mute' }, ' · you')), h('p', { class: 'file-s' }, `${u.email || 'No email yet'} · ${seenText(u)}`)),
      still && u.email !== user.email && h('button', { class: 'btn small', type: 'button', 'aria-label': `New link for ${u.name}`, onclick: async (e) => {
        const b = e.currentTarget;
        if (u.active && !u.disabled && await ask(`Make a new link for ${u.name}?`, 'Use this when they forgot their password. The old password works until they open the link and choose a new one.', 'Make a new link', 'Cancel') !== true) return;
        link(u.email ? { name: u.name, email: u.email } : { name: u.name, user: u.id }, b);
      } }, 'New link'),
      !u.disabled && u.email !== user.email && h('button', { class: 'btn small quiet', type: 'button', 'aria-label': `Switch off ${u.name}`, onclick: async () => {
        if (await ask(`Switch off ${u.name}?`, 'They are logged out right away. A new link switches them back on.', 'Switch off', 'Keep') !== true) return;
        try { await api('POST', `/api/admin/users/${u.id}/disable`, {}, { client }); await open(); } catch (e) { if (e.status === 401) fail(e); else err.textContent = e.message; }
      } }, 'Switch off')))),
    still ? [h('h3', { class: 'legend' }, add), form] : h('p', { class: 'mute' }, 'Nobody can log in while this client is archived.'));
}

function rename(c) {
  const v = { name: c.name, welcome: c.welcome || '' };
  const err = h('p', { class: 'err', role: 'alert' }), btn = h('button', { class: 'btn lime', type: 'submit' }, 'Save');
  const wel = welcomeBox(v, 'welcome', () => v.name);
  const d = sheet('Rename', [h('h2', { class: 'h3' }, 'Rename'), h('form', { class: 'gate-f', novalidate: true, onsubmit: async (e) => {
    e.preventDefault();
    if (btn.disabled) return;
    if (!v.name.trim()) { err.textContent = "Type the client's name."; return; }
    btn.disabled = true;
    try { await api('PATCH', `/api/admin/clients/${encodeURIComponent(c.slug)}`, { name: v.name.trim(), welcome: v.welcome.trim() || v.name.trim() }); d.close(); open(); } catch (x) { if (x.status === 401) fail(x); else err.textContent = x.message; } finally { btn.disabled = false; }
  } }, box('Client name', v, 'name', { max: 100, oninput: wel.draw }), wel.el, err, h('div', { class: 'row' }, btn, h('button', { class: 'btn', type: 'button', onclick: () => d.close() }, 'Cancel')))]);
}

async function clientPage(slug) {
  if (!slugOk(slug)) throw new ApiError(404, 'not_found', '');
  const [d, { clients }] = await Promise.all([api('GET', '/api/admin/overview', undefined, { client: slug }), api('GET', '/api/admin/clients')]);
  const c = { ...clients.find((x) => x.slug === slug), ...d.client, slug };
  c.name ||= d.form.client;
  d.slug = slug;
  return () => {
    const { progress: p } = d, size = d.files.reduce((a, f) => a + f.size, 0), away = !!c.archivedAt;
    const status = !d.submittedAt ? (p.done || d.files.length ? 'Busy with it' : 'Not started') : d.changedSinceSubmit ? `Finished ${when(d.submittedAt)}, changed since` : `Finished ${when(d.submittedAt)}`;
    const get = (path) => clientUrl(path, slug), err = h('p', { class: 'err', role: 'alert' });
    const archive = async (archived) => {
      if (archived && await ask(`Archive ${c.name}?`, 'Their logins stop working right away. Their answers and files stay, and you can restore them at any time.', 'Archive', 'Keep') !== true) return;
      try { await api('PATCH', `/api/admin/clients/${encodeURIComponent(slug)}`, { archived }); await open(); } catch (e) { if (e.status === 401) fail(e); else err.textContent = e.message; }
    };
    const links = linkBox();
    frame(c.name, bandOf(c.name), links,
      lead(c.name,
        h('p', { class: 'stat' }, away && 'Archived · ', `${p.done} of ${p.total} answered · ${status}`), meter(p),
        away && h('p', { class: 'mute' }, 'Nobody at this client can log in. Everything they gave us is still here.'),
        h('div', { class: 'row' }, h('a', { class: links ? 'btn' : 'btn lime', href: get('/api/admin/files.zip'), download: true }, 'Download all'),
          h('a', { class: 'btn', href: get('/api/admin/answers.html'), target: '_blank', rel: 'noopener noreferrer' }, 'View answers'), h('a', { class: 'btn', href: get('/api/admin/export.csv'), download: true }, 'Export as spreadsheet'),
          h('a', { class: 'btn', href: `/?client=${encodeURIComponent(slug)}` }, 'Open checklist')),
        h('p', { class: 'help' }, `The download is a ZIP with the answers and ${plural(d.files.length, 'file')} (${bytes(size)}).`),
        h('div', { class: 'row small-row' }, h('button', { class: 'btn small quiet', type: 'button', onclick: () => open() }, 'Refresh'), h('button', { class: 'btn small quiet', type: 'button', onclick: () => rename(c) }, 'Rename'),
          h('button', { class: 'btn small quiet', type: 'button', onclick: () => archive(!away) }, away ? 'Restore' : 'Archive')), err),
      people(d.users.filter((u) => u.role === 'client'), { title: 'People', add: 'Give someone a login', client: slug, still: !away, make: (body) => api('POST', '/api/admin/invites', { ...body, role: 'client' }, { client: slug }) }),
      d.form.steps.map((st, i) => {
        const got = st.fields.map((f) => [f, answer(d, f)]), not = got.filter(([, a]) => !a).map(([f]) => f.label.replace(/[?.]$/, ''));
        return h('section', { class: 'rev' }, h('div', { class: 'rev-h' }, h('h2', { class: 'h3' }, st.title), h('span', { class: 'mute' }, `${p.steps[i].done} of ${p.steps[i].total}`)),
          got.some(([, a]) => a) && h('dl', {}, got.filter(([, a]) => a).map(([f, a]) => h('div', {}, h('dt', {}, f.label), h('dd', { class: f.type === 'stores' || f.type === 'gallery' ? 'many' : null }, a)))),
          not.length > 0 && h('p', { class: 'help' }, `${d.submittedAt ? 'Skipped' : 'Not answered yet'}: ${not.join(', ')}`));
      }),
      d.later?.length > 0 && h('section', { class: 'rev' }, h('h2', { class: 'h3' }, 'Ask before launch'), h('p', { class: 'mute' }, 'Not part of the checklist. The client never sees this list.'), h('ul', { class: 'later' }, d.later.map((t) => h('li', {}, t)))));
  };
}

/* ---------- The style gallery ---------- */
const TAG = { shop: 'Shops', service: 'Services', any: 'Everyone' };
const tagChips = (v, key) => h('fieldset', {}, h('legend', { class: 'fld-t' }, 'Who sees it first?'), h('div', { class: 'chips' }, Object.entries(TAG).map(([id, text]) => {
  const r = h('input', { type: 'radio', name: `tag${key}`, value: id, onchange: () => { v.tag = id; } });
  r.checked = v.tag === id;
  return h('label', { class: 'chip' }, r, h('span', {}, text));
})));
const styleHelp = 'Up to eight plain words, like "Calm, light, big photos".';
const wordy = (v) => (!v.name.trim() ? 'Give it a name.' : !v.style.trim() || v.style.trim().split(/\s+/).length > 8 ? 'Describe the style in one to eight words.' : '');

// The browser prepares both pictures: the page at most 1200 wide and 2400 tall, and a small 4:5 one.
async function prepare(file) {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) throw new Error('Please use a PNG, JPG or WebP picture.');
  if (file.size > 40 * 1048576) throw new Error('This picture is too big. Try one under 40 MB.');
  let pic;
  try { pic = await createImageBitmap(file); } catch { throw new Error("We can't open this picture. Try saving it again as a PNG or JPG."); }
  const cut = async (w, tall, q) => { // the full width, from the top down
    const c = h('canvas'), scale = w / pic.width, high = Math.min(tall, Math.round(pic.height * scale));
    c.width = w; c.height = high;
    const g = c.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.fillStyle = '#fff'; g.fillRect(0, 0, w, high); // see-through parts would turn black in a JPG
    g.drawImage(pic, 0, 0, pic.width, high / scale, 0, 0, w, high);
    const blob = await new Promise((r) => c.toBlob(r, 'image/webp', q));
    const out = blob?.type === 'image/webp' ? blob : await new Promise((r) => c.toBlob(r, 'image/jpeg', q)); // Safari can't make WebP
    if (!out) throw new Error("We couldn't read this picture. Try a smaller one.");
    return out;
  };
  if (pic.width < 600) throw new Error(`This picture is only ${pic.width} pixels wide. Use one of at least 600.`);
  try { return { big: await cut(Math.min(1200, pic.width), 2400, 0.86), thumb: await cut(600, 750, 0.8) }; } finally { pic.close(); }
}

function editSample(s) {
  const v = { name: s.name, style: s.style, tag: s.tags[0] };
  const err = h('p', { class: 'err', role: 'alert' }), btn = h('button', { class: 'btn lime', type: 'submit' }, 'Save');
  const d = sheet('Edit a design', [h('h2', { class: 'h3' }, 'Edit a design'), h('form', { class: 'gate-f', novalidate: true, onsubmit: async (e) => {
    e.preventDefault();
    if (btn.disabled) return;
    err.textContent = wordy(v);
    if (err.textContent) return;
    btn.disabled = true;
    try { await api('PATCH', `/api/admin/samples/${encodeURIComponent(s.id)}`, { name: v.name, style: v.style, ...(v.tag !== s.tags[0] && { tag: v.tag }) }); d.close(); open(); } catch (x) { if (x.status === 401) fail(x); else err.textContent = x.message; } finally { btn.disabled = false; }
  } }, box('Name', v, 'name', { max: 100 }), box('Style', v, 'style', { max: 100, help: styleHelp }), tagChips(v, 'e'), err, h('div', { class: 'row' }, btn, h('button', { class: 'btn', type: 'button', onclick: () => d.close() }, 'Cancel')))]);
}

let adding = null; // what was typed stays while the page is refreshed
async function galleryPage() {
  const { samples } = await api('GET', '/api/admin/samples');
  adding ||= { name: '', style: '', tag: 'any', file: null };
  return () => {
    const v = adding, err = h('p', { class: 'err', role: 'alert' }), oops = h('p', { class: 'err', role: 'alert' });
    const act = async (btn, job) => {
      oops.textContent = ''; btn.disabled = true;
      const key = btn.dataset.k;
      try { await job(); await open(); root.querySelector(`[data-k="${key}"]`)?.focus({ preventScroll: true }); } catch (e) { if (e.status === 401) fail(e); else { oops.textContent = e.message; oops.scrollIntoView({ block: 'center' }); } } finally { btn.disabled = false; }
    };
    const at = (s) => `/api/admin/samples/${encodeURIComponent(s.id)}`;
    const card = (s, i) => {
      const off = s.hidden || s.gone;
      return h('li', { class: off ? 'smp off' : 'smp' }, h('a', { href: s.src, target: '_blank', rel: 'noopener noreferrer', 'aria-label': `${s.name}, the whole page` }, picture(s, true)),
        h('p', { class: 'smp-n' }, s.name), h('p', { class: 'smp-s' }, s.style),
        h('p', { class: 'smp-s' }, [s.tags.map((t) => TAG[t] || t).join(', '), s.picked > 0 && `picked by ${plural(s.picked, 'client')}`, s.gone ? 'Taken out' : s.hidden && 'Hidden'].filter(Boolean).join(' · ')),
        h('div', { class: 'row' },
          !s.gone && h('button', { type: 'button', class: 'btn small', 'data-k': `h${i}`, 'aria-label': `${s.hidden ? 'Show' : 'Hide'} ${s.name}`, onclick: (e) => { const b = e.currentTarget; act(b, () => api('PATCH', at(s), { hidden: !s.hidden })); } }, s.hidden ? 'Show' : 'Hide'),
          h('button', { type: 'button', class: 'btn small quiet', 'aria-label': `Edit ${s.name}`, onclick: () => editSample(s) }, 'Edit'),
          s.uploaded && !s.picked && h('button', { type: 'button', class: 'btn small quiet', 'data-k': `d${i}`, 'aria-label': `Delete ${s.name}`, onclick: async (e) => { const b = e.currentTarget; if (await ask(`Delete ${s.name}?`, "This can't be undone. You can also hide it, and it stays here.", 'Delete', 'Keep') === true) act(b, () => api('DELETE', at(s))); } }, 'Delete')));
    };
    const shown = samples.filter((s) => !s.hidden && !s.gone).length;

    const pick = h('input', { type: 'file', class: 'sr', accept: 'image/png,image/jpeg,image/webp', 'aria-label': 'Choose a picture of a website' });
    const name = h('span', {}, h('b', {}, v.file ? v.file.name : 'Choose a picture'));
    pick.addEventListener('change', () => { if (!pick.files[0]) return; v.file = pick.files[0]; name.replaceChildren(h('b', {}, v.file.name)); err.textContent = ''; });
    const btn = h('button', { class: 'btn lime', type: 'submit' }, 'Add to the gallery');
    const form = h('form', { class: 'gate-f', novalidate: true, onsubmit: async (e) => {
      e.preventDefault();
      if (btn.disabled) return;
      err.textContent = !v.file ? 'Choose a picture first.' : wordy(v);
      if (err.textContent) return;
      const here = location.search;
      btn.disabled = true; btn.textContent = 'Adding';
      try {
        const { big, thumb } = await prepare(v.file), ext = (b) => (b.type === 'image/webp' ? 'webp' : 'jpg'), path = '/api/admin/samples/uploads';
        const image = await sendBytes(path, `page.${ext(big)}`, big), small = await sendBytes(path, `thumb.${ext(thumb)}`, thumb);
        await api('POST', '/api/admin/samples', { image: image.id, thumb: small.id, name: v.name.trim(), style: v.style.trim(), tag: v.tag });
        adding = null;
        if (location.search === here) await open();
      } catch (x) { if (x.status === 401) fail(x); else err.textContent = x.message; } finally { btn.disabled = false; btn.textContent = 'Add to the gallery'; }
    } }, h('label', { class: 'zone' }, pick, icon('up'), name), h('div', { class: 'grid2' }, box('Name', v, 'name', { max: 100 }), box('Style', v, 'style', { max: 100, help: styleHelp })), tagChips(v, 'n'), err, h('div', { class: 'row' }, btn));

    frame('Style gallery', bandOf(''), lead('Style gallery', h('p', { class: 'mute' }, `Clients pick what they like from these. ${plural(shown, 'design')} on show.`)),
      h('section', { class: 'rev' }, h('h2', { class: 'h3' }, 'Upload your own'), h('p', { class: 'mute' }, 'A screenshot of a whole page works best. A long one is cut off at the bottom.'), form), oops,
      samples.length ? h('ul', { class: 'smps' }, samples.map(card)) : h('p', { class: 'mute' }, 'No designs yet. Add the first one.'));
  };
}

/* ---------- Staff accounts ---------- */
async function staffPage() {
  const { staff: list } = await api('GET', '/api/admin/staff');
  return () => frame('Staff accounts', bandOf(''), linkBox(), lead('Staff accounts', h('p', { class: 'mute' }, 'Staff see every client.')),
    people(list, { title: 'Staff', add: 'Add a staff account', still: true, make: (body) => api('POST', '/api/admin/staff', body) }));
}

keepCurrent(() => !root.querySelector('.linkbox') && !filledIn()); // a new link is shown only once
open();
