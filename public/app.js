import { h, icon, lockup, sheet, ask, passwordField, plural, when } from './ui.js';
import { api, me, useClient, keepCurrent, filledIn } from './api.js';
import { Store, answered, count, lines, storeGaps, nounOf, placeName } from './store.js';
import { Uploads } from './uploads.js';
import { Sender } from './sender.js';
import { fieldEl, clashBox } from './fields.js';
import { picture } from './gallery.js';
import { welcome } from './boot.js';

const root = document.getElementById('app');
const PRODUCT = 'BaseLayer website checklist';
const MAIL = 'info@bslr.co.za';
const mail = () => h('a', { class: 'link', href: `mailto:${MAIL}` }, MAIL);
const box = (area) => ({
  get: (k) => { try { return window[area].getItem(k); } catch { return null; } },
  set: (k, v) => { try { if (v === null) window[area].removeItem(k); else window[area].setItem(k, v); } catch { /* fine */ } },
});
const session = box('sessionStorage'), local = box('localStorage');

/* ---------- Getting in ---------- */
function card(title, sub, body) {
  const head = h('h1', { tabindex: '-1' }, title);
  root.replaceChildren(h('main', { class: 'gate' }, h('div', { class: 'b-grid', 'aria-hidden': 'true' }), h('div', { class: 'gate-in' }, h('div', { class: 'gate-top' }, lockup(), h('p', { class: 'eyebrow' }, 'Website checklist')),
    h('div', { class: 'card' }, head, sub && h('p', { class: 'mute' }, sub), body), h('p', { class: 'help' }, 'Stuck? Email ', mail()))));
  return head;
}

function form(fields, label, submit) {
  const err = h('p', { class: 'err', role: 'alert' });
  const btn = h('button', { class: 'btn lime big', type: 'submit' }, label);
  const f = h('form', { class: 'gate-f', method: 'post', novalidate: true }, fields, err, btn);
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (btn.disabled) return;
    err.textContent = ''; btn.disabled = true;
    try { await submit(); } catch (x) {
      err.textContent = x.message;
    } finally { btn.disabled = false; }
  });
  return f;
}

function loginForm(email, done) {
  const id = store ? 'again-email' : 'email';
  const mailIn = h('input', { id, name: 'username', type: 'email', autocomplete: 'username', inputmode: 'email', autocapitalize: 'none', spellcheck: 'false', required: true });
  if (email) mailIn.value = email;
  const pw = passwordField('Password', 'current-password');
  const f = form([h('div', { class: 'fld' }, h('label', { htmlFor: id }, 'Email'), mailIn), pw.el], 'Log in', async () => {
    const addr = mailIn.value.trim();
    if (!addr) { mailIn.focus(); throw new Error('Type your email address.'); }
    if (!pw.input.value) { pw.input.focus(); throw new Error('Type your password.'); }
    try { await api('POST', '/api/login', { email: addr, password: pw.input.value }); } catch (e) { pw.input.select(); throw e; }
    done(await me());
  });
  f.first = email ? pw.input : mailIn;
  return f;
}

function login(sub = 'Your website checklist is waiting.') {
  document.title = `Log in · ${PRODUCT}`;
  const f = loginForm(local.get('bl:last') || '', enter);
  card('Log in', sub, [f, h('p', { class: 'help' }, "Forgot your password? Email us and we'll make you a new link.")]);
  f.first.focus();
}

async function invite(tok, now) {
  let who;
  try { who = await api('GET', `/api/invite/${encodeURIComponent(tok)}`); } catch (e) {
    if (e.status === 0 || e.status >= 500 || e.status === 429) {
      card('We lost the connection', e.message, h('button', { class: 'btn lime big', type: 'button', onclick: () => invite(tok, now) }, 'Try again')).focus();
      return;
    }
    session.set('bl:invite', null);
    if (now) { enter(now); return; } // he uses the message as his bookmark: just let him in
    if (e.code === 'link_used') {
      login(`You've already set your password. ${local.get('bl:last') ? 'Log in to carry on.' : 'Log in with your email address. Not sure which one? Email us.'}`);
      return;
    }
    card('This link has run out', "Links work for seven days. Email us and we'll make you a new one.", h('button', { class: 'btn lime big', type: 'button', onclick: () => login() }, 'Log in instead')).focus();
    return;
  }
  const open = !who.email; // invited without an email: he fills in his own
  document.title = `${open ? 'Create your login' : 'Choose a password'} · ${PRODUCT}`;
  const mailIn = h('input', { id: 'email', name: 'username', type: 'email', autocomplete: 'username', inputmode: 'email', autocapitalize: 'none', spellcheck: 'false', readOnly: !open, 'aria-describedby': open && 'email-h' });
  mailIn.value = who.email || '';
  const pw = passwordField('Choose a password', 'new-password', 'At least 10 characters. A short sentence works well.');
  const f = form([h('div', { class: 'fld' }, h('label', { htmlFor: 'email' }, open ? 'Your email' : 'Email'), mailIn, open && h('p', { class: 'help', id: 'email-h' }, 'You log in with this next time.')), pw.el], 'Save and start', async () => {
    const email = mailIn.value.trim();
    if (!/^\S+@\S+\.\S+$/.test(email)) { mailIn.focus(); throw new Error(email ? 'Check your email address. Something is missing.' : 'Type your email address.'); }
    if ([...pw.input.value].length < 10) { pw.input.focus(); throw new Error('Make it at least 10 characters.'); }
    await api('POST', '/api/invite', { token: tok, password: pw.input.value, ...(open && { email }) });
    session.set('bl:invite', null);
    enter(await me());
  });
  card(`Hi ${who.name.split(' ')[0]}`, who.client?.name ? `${open ? 'Add your email, choose a password' : 'Choose a password'} and you're in. This is the website checklist for ${who.client.name}.` : "Choose a password and you're in.", f);
  (open ? mailIn : pw.input).focus();
}

/* ---------- The checklist ---------- */
let store, uploads, sender, user, page, ac, saveEl, liveEl, upEl, navEl, mainEl, barEl, crumbEl, relogin;
const staff = () => user?.role === 'admin';
let back = false; // he came from Review to fix something
const steps = () => store.form.steps;
let base = '/';
const place = () => { try { return decodeURIComponent(location.hash.slice(1)); } catch { return ''; } };
const valid = (p) => p === 'review' || p === 'done' || steps().some((x) => x.id === p);
const started = () => steps().some((x) => count(store, x));
const pageOf = (slot) => steps().find((x) => x.fields.some((f) => f.id === slot))?.id;
const WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight'];

const noClient = () => { card("We can't find this client", 'Go back to the list and open it from there.', h('a', { class: 'btn lime big', href: '/admin' }, 'All clients')).focus(); };

async function enter(who) {
  if (!who) return login();
  user = who;
  // Staff open one client's checklist by its address; a client only ever gets their own.
  const slug = staff() ? new URLSearchParams(location.search).get('client') : who.client?.slug;
  if (!slug) {
    if (staff()) { location.replace('/admin'); return; }
    card('Nothing here yet', "Your login isn't linked to a checklist. Email us and we'll put it right.", h('button', { class: 'btn lime big', type: 'button', onclick: () => logout() }, 'Log out')).focus();
    return;
  }
  if (!useClient(slug)) return noClient();
  local.set('bl:last', who.email);
  root.replaceChildren(h('p', { class: 'loading', role: 'status' }, 'Loading'));
  store = new Store(user, slug);
  let early = false;
  store.addEventListener('expired', () => { early = true; });
  try { await store.load(); } catch (e) {
    if (e.status === 401) { store = null; return login(); }
    if (staff() && e.status === 404) {
      store = null;
      return noClient();
    }
    card('We lost the connection', e.message, h('button', { class: 'btn lime big', type: 'button', onclick: () => enter(user) }, 'Try again')).focus();
    return;
  }
  uploads = new Uploads(store);
  sender = new Sender(store, uploads);
  store.addEventListener('expired', askLogin);
  store.addEventListener('state', saveState);
  store.addEventListener('change', drawNav);
  store.addEventListener('remote', () => { drawNav(); uploads.emit(); if (page === 'review' || page === 'done') show(page, { keep: true }); });
  uploads.addEventListener('change', drawStrip);
  sender.addEventListener('change', drawStrip);
  sender.addEventListener('sent', onSent);

  const was = place(), at = store.device.get('at'), fresh = !started();
  const first = valid(was) ? was : store.submittedAt && !store.changed ? 'done' : valid(at) ? at : steps()[0].id;
  history.scrollRestoration = 'manual';
  base = staff() ? `/?client=${encodeURIComponent(slug)}` : '/';
  history.replaceState(null, '', `${base}#${first}`);
  shell();
  show(first, { quiet: true });
  uploads.recover();
  if (early) askLogin();

  // The welcome plays once per person on this device, never again after that.
  if (!store.device.get('seen') && !session.get(`bl:seen:${slug}`)) {
    root.inert = true;
    const n = steps().length;
    await welcome({ name: store.client.welcome || store.client.name, promise: `${WORDS[n] || n} short ${n === 1 ? 'step' : 'steps'}, about ${plural(store.form.minutes, 'minute')}.`, cta: fresh ? "Let's start →" : 'Carry on →' });
    store.device.set('seen', 1); session.set(`bl:seen:${slug}`, '1');
    root.inert = false;
  }
  mainEl.querySelector('h1')?.focus({ preventScroll: true });
  restoreScroll(first);
}

function shell() {
  const menu = h('button', { class: 'btn small icon', type: 'button', 'aria-label': 'Menu', 'aria-haspopup': 'dialog', onclick: openMenu }, icon('menu'));
  saveEl = h('p', { class: 'save', 'aria-hidden': 'true' });
  liveEl = h('p', { class: 'sr', role: 'status' }); // speaks only when something goes wrong or is right again
  upEl = h('div', { class: 'strip', role: 'status', hidden: true });
  navEl = h('nav', { class: 'rail', 'aria-label': 'Steps' });
  mainEl = h('main', { id: 'main' });
  barEl = h('div', { class: 'prog', role: 'progressbar', 'aria-label': 'Progress', 'aria-valuemin': 0, 'aria-valuemax': steps().length + 1 }, h('i'));
  root.replaceChildren(h('header', { class: 'top' }, h('div', { class: 'top-in' }, lockup(), saveEl, menu), staff() && band(), barEl), liveEl, h('div', { class: 'body' }, h('div', { class: 'side' }, navEl), mainEl), upEl);
  saveState();
}

// Staff must never wonder whose checklist this is.
const band = () => h('div', { class: 'band' }, h('div', { class: 'band-in' }, h('p', { class: 'band-t', title: store.client.name }, `You're viewing ${store.client.name}'s checklist as staff`),
  h('a', { class: 'link', href: `/admin?client=${encodeURIComponent(store.slug)}` }, 'Staff page')));

let trouble = false;
function saveState() {
  const st = store.state, kept = store.device.ok, off = navigator.onLine === false;
  const text = { idle: '', saving: 'Saving', saved: '✓ Saved', choose: 'An answer needs a look', held: 'Not saved yet' }[st]
    ?? (!kept ? 'Not saved yet. Keep this page open' : off ? 'No signal. Kept on this device' : 'Not saved yet, retrying');
  const bad = st === 'waiting' || st === 'choose';
  saveEl.textContent = text;
  saveEl.classList.toggle('bad', bad);
  if (bad) liveEl.textContent = text; else if (trouble && st === 'saved') liveEl.textContent = 'Saved.';
  trouble = bad || (trouble && st !== 'saved');
}
for (const ev of ['online', 'offline']) addEventListener(ev, () => { if (saveEl) { saveState(); drawStrip(); } });

function navList(done) {
  const item = (id, title, note, full) => h('li', {}, h('button', { type: 'button', class: 'nav-i', 'aria-current': page === id ? 'step' : null, onclick: () => { done?.(); back = false; go(id); } },
    h('span', { class: full ? 'dot full' : 'dot' }, full && icon('tick')), h('span', { class: 'nav-t' }, title), h('span', { class: 'nav-n' }, note)));
  const sent = !!store.submittedAt && !store.changed;
  return h('ol', {}, steps().map((x) => { const n = count(store, x), all = x.fields.length; return item(x.id, x.title, n ? h('span', {}, h('span', { 'aria-hidden': 'true' }, `${n}/${all}`), h('span', { class: 'sr' }, `${n} of ${all} answered`)) : '', n === all); }),
    item('review', 'Review and finish', sent ? 'Finished' : '', sent));
}
let navQueued;
function drawNav() {
  if (navQueued) return;
  navQueued = requestAnimationFrame(() => {
    navQueued = 0;
    const at = [...navEl.querySelectorAll('button')].indexOf(document.activeElement);
    navEl.replaceChildren(navList());
    if (at >= 0) navEl.querySelectorAll('button')[at]?.focus();
    drawCrumb();
  });
}

// Counts only what is still open from here on. The minutes per step are what they really take;
// form.minutes, which the welcome promises, leaves room for finding files and being interrupted.
function minutesLeft(i) {
  const left = steps().slice(i).reduce((a, x) => a + (x.minutes * x.fields.filter((f) => answered(store, f) !== 'yes').length) / x.fields.length, 0);
  return Math.ceil(left);
}
function drawCrumb() {
  const i = steps().findIndex((x) => x.id === page);
  if (i < 0 || !crumbEl) return;
  const n = minutesLeft(i), text = `Step ${i + 1} of ${steps().length} · ${n ? `about ${n} min left` : 'all filled in'}`;
  if (crumbEl.textContent !== text) crumbEl.textContent = text;
}

/* One line above the buttons: files on their way, or a finish that is waiting. */
let sentNote;
function stripText() {
  const live = uploads.active, n = live.length, bad = sender.problems().length;
  if (sender.want && !sender.follow) {
    if (sender.offline) return [`No signal. We'll finish when it's back`, 'review'];
    return [n ? 'Finishing when your uploads are done' : 'Finishing', 'review'];
  }
  if (sentNote && !n && !bad && !store.pending.size) return ['✓ Finished. Everything is saved', 'done'];
  if (sender.error === 'problems' && bad && !store.submittedAt) return ['Not finished yet. Something needs a look', 'review', true];
  if (n) {
    const at = pageOf(live[0].slot);
    if (live.every((i) => pageOf(i.slot) === page)) return null; // that step shows its own progress
    const total = live.reduce((a, i) => a + i.size, 0), got = live.reduce((a, i) => a + Math.min(i.loaded, i.size), 0);
    return [uploads.stuck ? `${plural(n, 'file')} waiting for signal` : `Uploading ${plural(n, 'file')} · ${total ? Math.floor((got / total) * 100) : 0}%`, at];
  }
  const files = uploads.failed.length + uploads.lost.length;
  const gone = [...uploads.failed, ...uploads.lost];
  if (files && !gone.every((i) => pageOf(i.slot) === page)) return [`${plural(files, 'file')} didn't upload. Take a look`, page === 'review' ? null : 'review', true];
  return null;
}
function drawStrip() {
  if (!upEl) return;
  const s = stripText();
  // Review says all of this in full, right where he is looking.
  upEl.hidden = !s || page === 'review' || (page === 'done' && !s[2]);
  if (upEl.hidden) { upEl.replaceChildren(); return; }
  const [text, to, bad] = s;
  upEl.classList.toggle('bad', !!bad);
  let b = upEl.firstChild;
  if (!b) { b = h('button', { type: 'button' }); upEl.append(b); }
  b.onclick = () => go(to);
  // Percentages change all the time: don't read each one out.
  upEl.setAttribute('aria-live', /%/.test(text) ? 'off' : 'polite');
  if (b.textContent !== text) b.textContent = text;
}

function onSent(e) {
  drawNav();
  if (e.detail.again && page !== 'done') { drawStrip(); return; }
  if (page === 'review') { history.replaceState(null, '', `${base}#done`); show('done'); return; }
  if (page === 'done') { show('done', { keep: true }); return; }
  clearTimeout(sentNote);
  sentNote = setTimeout(() => { sentNote = null; drawStrip(); }, 12000); // he is busy elsewhere: just say so
  drawStrip();
}

// `want` is the part of a question to land on: 'hours' or 'confirm' for the stores.
function go(id, field, want) {
  store.flush();
  if (id === page && !field) return;
  if (page === 'review' && id !== 'done') back = true;
  if (id !== page) history.pushState(null, '', `${base}#${id}`);
  show(id, { field, want });
}
addEventListener('popstate', () => { if (store && page && valid(place()) && place() !== page) { store.flush(); show(place()); } });

const titled = (title) => { document.title = staff() ? `${store.client.name} (staff view) · ${title}` : `${title} · ${store.client.name} checklist`; };

function show(id, { quiet = false, field = null, want = null, keep = false } = {}) {
  ac?.abort(); ac = new AbortController();
  page = id;
  if (id === 'review' || id === 'done') back = false;
  if (id !== 'done') store.device.set('at', id);
  const all = steps(), i = all.findIndex((x) => x.id === id), y = scrollY;
  crumbEl = null;
  const view = id === 'review' ? review() : id === 'done' ? done() : step(all[i], i);
  mainEl.replaceChildren(view);
  mainEl.classList.toggle('in', !keep && !quiet);
  const at = i < 0 ? all.length + 1 : i + 1;
  barEl.setAttribute('aria-valuenow', at);
  barEl.setAttribute('aria-valuetext', i < 0 ? 'Review and finish' : `Step ${at} of ${all.length}`);
  barEl.firstChild.style.transform = `scaleX(${at / (all.length + 1)})`;
  if (page !== 'done') titled(i < 0 ? 'Review and finish' : all[i].title); // the last page names itself
  drawNav(); drawCrumb(); drawStrip();
  if (keep) { scrollTo(0, y); return; }
  scrollTo(0, 0);
  if (quiet) return;
  if (field) {
    const q = document.getElementById(`q-${field}`);
    const open = want === 'hours' ? [...q.querySelectorAll('.hours input[type=text]')].find((x) => !x.value.trim())
      : want === 'confirm' ? q.querySelector('.store [aria-pressed=false]') : null;
    const at2 = open || q?.querySelector('input,textarea,button');
    at2?.focus({ preventScroll: true });
    at2?.scrollIntoView({ block: 'center' }); // the box itself, not the middle of a long question
  } else mainEl.querySelector('h1').focus({ preventScroll: true });
}

// After an interruption, put him back exactly where he was on the page.
function rememberScroll() { if (page && store) session.set('bl:scroll', `${store.slug}/${page}|${Math.round(scrollY)}`); }
function restoreScroll(id) {
  const [p, y] = (session.get('bl:scroll') || '').split('|');
  session.set('bl:scroll', null);
  if (p === `${store.slug}/${id}` && y > 0) requestAnimationFrame(() => requestAnimationFrame(() => scrollTo(0, +y)));
}

function crumb(text) {
  const label = h('span', {}, text);
  const b = h('button', { type: 'button', class: 'crumb', 'aria-haspopup': 'dialog', onclick: () => { const d = sheet('All steps', [h('h2', { class: 'h3' }, 'All steps'), h('div', { class: 'rail' }, navList(() => d.close()))]); } }, label, icon('down'));
  b.label = label;
  return b;
}

const forward = (long, short, onclick) => h('button', { class: 'btn lime big', type: 'button', onclick, 'aria-label': long.replace(' →', '') }, h('span', { class: 'long', 'aria-hidden': 'true' }, long), h('span', { class: 'short', 'aria-hidden': 'true' }, short));

function step(st, i) {
  const all = steps(), next = all[i + 1];
  const ctx = { store, uploads, signal: ac.signal };
  const top = crumb('');
  crumbEl = top.label;
  const again = back || !!store.submittedAt; // one answer to fix: straight back, not through every step
  return h('div', { class: 'view' },
    top,
    h('h1', { tabindex: '-1' }, st.title),
    h('p', { class: 'talk' }, st.talk),
    store.submittedAt && h('p', { class: 'mute' }, `You finished this on ${when(store.submittedAt)}. Changes still save as you go.`),
    h('div', { class: st.fields.every((f) => f.type === 'files') ? 'slots' : 'qs' }, st.fields.map((f) => fieldEl(f, ctx))),
    h('div', { class: 'foot' },
      i > 0 && h('button', { class: 'btn big', type: 'button', onclick: () => go(all[i - 1].id) }, 'Back'),
      again ? forward('Back to review →', 'To review →', () => go('review'))
        : forward(next ? `Next: ${next.title} →` : 'Review and finish →', next ? 'Next →' : 'Review →', () => go(next ? next.id : 'review'))));
}

function review() {
  const signal = ac.signal;
  const owner = (id) => steps().find((x) => x.fields.some((f) => f.id === id));
  const labelOf = (id) => { const f = owner(id)?.fields.find((k) => k.id === id); return f ? f.label.replace(/[?.]$/, '') : id; };
  const jump = (id, text, want) => h('button', { type: 'button', class: 'btn small', onclick: () => go(owner(id).id, id, want) }, text);

  /* Anything that would be left behind, with a way to fix each one right here. */
  const issues = h('section', { class: 'rev issues', 'aria-label': 'Needs a look' });
  let instead = null; // the chosen file takes the place of this one
  const pick = h('input', { type: 'file', multiple: true, class: 'sr', tabindex: '-1', 'aria-hidden': 'true', onchange: () => { uploads.add(instead.slot, [...pick.files], instead); pick.value = ''; } });
  const swap = (i) => { instead = i; pick.click(); };
  const issue = (p) => {
    const row = (title, why, ...btns) => h('li', {}, h('div', { class: 'file-b' }, h('p', { class: 'iss-t' }, title), h('p', { class: 'file-s bad' }, why)), h('div', { class: 'row' }, btns));
    const small = (text, onclick, label) => h('button', { type: 'button', class: 'btn small', onclick, 'aria-label': label }, text);
    if (p.kind === 'file') {
      const i = p.item;
      return row(i.name, i.error, i.fix === 'retry' && small('Retry', () => uploads.retry(i), `Retry ${i.name}`), i.fix !== 'retry' && small('Choose another', () => swap(i), `Choose another file instead of ${i.name}`), small('Remove', () => uploads.cancel(i), `Remove ${i.name}`));
    }
    if (p.kind === 'lost') return row(p.item.name, "This didn't arrive. The page was closed too soon.", small('Add it again', () => swap(p.item), `Add ${p.item.name} again`), small('Remove', () => uploads.forget(p.item), `Remove ${p.item.name}`));
    const f = owner(p.id)?.fields.find((k) => k.id === p.id);
    return h('li', {}, h('p', { class: 'iss-t' }, labelOf(p.id)), clashBox(store, f), p.kind === 'refused' && h('div', { class: 'row' }, jump(p.id, 'Answer it again')));
  };

  const err = h('p', { class: 'err', role: 'alert' }), foot = h('div', { class: 'foot' }), wait = h('p', { class: 'sending', role: 'status' });
  let last = '';
  const draw = () => {
    const probs = sender.problems(), n = uploads.active.length, waiting = sender.want && !sender.follow;
    const key = JSON.stringify([probs.map((p) => [p.kind, p.item?.key || p.item?.name || p.id, p.item?.error, store.conflicts[p.id]]), !!waiting, n, sender.offline, sender.error, store.state === 'waiting', store.device.ok]);
    if (key === last) return;
    const typing = foot.contains(document.activeElement);
    last = key;
    issues.hidden = !probs.length;
    issues.replaceChildren(h('h2', { class: 'h3' }, probs.length === 1 ? 'One thing needs a look' : `${probs.length} things need a look`), h('ul', {}, probs.map(issue)));
    const note = waiting
      ? sender.offline ? `There's no signal right now. Keep this page open and we'll finish when it's back.` : n ? `Finishing when your uploads are done: ${plural(n, 'file')} to go. You can keep working.` : 'Finishing'
      : n ? `${plural(n, 'file')} still uploading.` : '';
    if (wait.textContent !== note) wait.textContent = note;
    err.textContent = sender.error && sender.error !== 'problems' ? sender.error : sender.error === 'problems' && probs.length ? "You're not finished yet. Have a look at the list below first, or finish without those." : '';
    const kids = waiting
      ? [h('button', { class: 'btn big', type: 'button', onclick: () => sender.stop() }, 'Not yet'),
        n > 0 && !sender.offline ? h('button', { class: 'btn lime big', type: 'button', onclick: () => sender.start('now', true) }, 'Finish now, files follow')
          : h('button', { class: 'btn lime big', type: 'button', disabled: true }, sender.offline ? 'Waiting for signal' : 'Finishing')]
      : [h('button', { class: 'btn big', type: 'button', onclick: () => go(steps().at(-1).id) }, 'Back'),
        h('button', { class: 'btn lime big', type: 'button', 'aria-label': probs.length ? 'Finish without these' : store.submittedAt ? 'Finish again' : 'Finish', onclick: () => sender.start('all', probs.length > 0) },
          h('span', { class: 'long', 'aria-hidden': 'true' }, probs.length ? 'Finish without these →' : store.submittedAt ? 'Finish again →' : 'Finish →'),
          h('span', { class: 'short', 'aria-hidden': 'true' }, probs.length ? 'Finish without these' : store.submittedAt ? 'Finish again →' : 'Finish →'))];
    foot.replaceChildren(...kids);
    if (typing) foot.querySelector('.lime:not(:disabled),button').focus({ preventScroll: true });
  };
  draw();
  for (const [t, ev] of [[uploads, 'change'], [sender, 'change'], [store, 'conflict'], [store, 'state'], [store, 'synced']]) t.addEventListener(ev, draw, { signal });

  const stepBlock = (st) => {
    const el = h('section', { class: 'rev' });
    const fill = () => {
      const got = st.fields.filter((f) => answered(store, f) !== 'no'), not = st.fields.filter((f) => answered(store, f) === 'no');
      const gaps = st.fields.filter((f) => f.type === 'stores' && answered(store, f) === 'part').flatMap((f) => {
        const rows = store.get(f.id), g = storeGaps(rows), names = (l) => (l.length === rows.length && l.length > 1 ? `all ${nounOf(f)[1]}` : l.map((r) => placeName(f, r, rows.indexOf(r))).join(', '));
        const days = new Map(); // which days are missing -> the stores missing them
        for (const { row, days: d } of g.noHours) { const k = d.length === 3 ? 'Opening' : d.join(' and '); days.set(k, [...(days.get(k) || []), row]); }
        return [...[...days].map(([d, l]) => jump(f.id, `${d} hours: ${names(l)}`, 'hours')), g.unconfirmed.length && jump(f.id, `Check the details: ${names(g.unconfirmed)}`, 'confirm')].filter(Boolean);
      });
      el.replaceChildren(...[
        h('div', { class: 'rev-h' }, h('h2', { class: 'h3' }, st.title), h('button', { type: 'button', class: 'btn small', 'aria-label': `${got.length ? 'Edit' : 'Fill in'} ${st.title}`, onclick: () => go(st.id) }, got.length ? 'Edit' : 'Fill in')),
        got.length > 0 && h('dl', {}, got.map((f) => h('div', {}, h('dt', {}, f.label), h('dd', { class: f.type === 'stores' ? 'many' : null }, value(f))))),
        got.length === 0 ? h('p', { class: 'mute' }, 'Skipped for now.')
          : (gaps.length + not.length) > 0 && h('div', { class: 'skipped' }, h('p', {}, gaps.length ? 'Still open' : 'Skipped'), gaps, not.map((f) => jump(f.id, labelOf(f.id)))),
      ].filter(Boolean));
    };
    fill();
    const mine = (e) => { if (!e.detail || st.fields.some((f) => f.id === String(e.detail).replace(/^none:/, ''))) fill(); };
    store.addEventListener('change', mine, { signal }); store.addEventListener('redraw', mine, { signal });
    return el;
  };
  const value = (f) => {
    if (f.type === 'gallery') {
      const v = store.get(f.id), seen = (v.picks || []).map((id) => f.samples?.find((x) => x.id === id)).filter(Boolean);
      return [seen.length > 0 && h('div', { class: 'pics', 'aria-hidden': 'true' }, seen.map((s) => picture(s, true))), lines(f, v).map((t) => h('p', {}, t))];
    }
    if (f.type !== 'files') return lines(f, store.get(f.id)).map((t) => h('p', {}, t));
    const mine = store.files.filter((x) => x.slot === f.id);
    if (!mine.length) return h('p', {}, "Don't have it");
    const names = mine.slice(0, 3).map((x) => x.name).join(', ');
    return h('p', {}, `${plural(mine.length, 'file')}: ${names}${mine.length > 3 ? ` and ${mine.length - 3} more` : ''}`);
  };
  const total = steps().reduce((a, x) => a + x.fields.length, 0), n = steps().reduce((a, x) => a + count(store, x), 0);
  const sent = !!store.submittedAt;
  return h('div', { class: 'view' },
    crumb('Last look'),
    h('h1', { tabindex: '-1' }, 'Review and finish'),
    h('p', { class: 'talk' }, sent && store.changed ? "You've changed things since you finished. Your changes are saved. Tap Finish again when you're done." : sent ? `You finished this on ${when(store.submittedAt)}. Nothing has changed since.` : n === total ? 'Everything is filled in. Have a quick look, then finish.' : `You've answered ${n} of ${total}. Gaps are fine: finish as it is and we'll sort out the rest together.`),
    err, issues, pick, wait,
    h('div', { class: 'revs' }, steps().map(stepBlock)), foot);
}

function done() {
  if (!store.submittedAt) { history.replaceState(null, '', '#review'); page = 'review'; return review(); }
  const next = [['We read everything', 'If something is unclear, we get in touch.'], ['We design your first concept', 'Built from your answers, your files and what you like.'], ['You tell us what to change', pageOf('show_products') ? 'Then we build it and connect it to Till.' : 'Then we build it and put it live.']];
  const name = user.name.split(' ')[0], changed = store.changed && !sender.follow;
  const mark = h('span', { class: 'done-m', 'aria-hidden': 'true' }), head = h('h1', { tabindex: '-1' }), wait = h('p', { class: 'sending', role: 'status' });
  const look = h('div', { class: 'row' }, h('button', { class: 'btn', type: 'button', onclick: () => go('review') }, 'Take a look'));
  let last = '';
  const draw = () => { // "Everything is saved" only when it is
    const n = uploads.active.length, saving = store.pending.size > 0, bad = sender.problems().length;
    const key = [n, saving, bad].join();
    if (key === last) return;
    last = key;
    mark.replaceChildren(icon(n || saving ? 'up' : 'tick'));
    head.textContent = n || saving ? 'Almost done' : bad ? `Thank you, ${name}` : `Thank you, ${name}. Everything is saved.`;
    titled(n || saving ? 'Almost done' : 'Finished');
    wait.textContent = n ? `Keep this page open while ${plural(n, 'file')} ${n === 1 ? 'finishes' : 'finish'}.` : saving ? 'Keep this page open while we save your last changes.' : bad ? `Everything else is saved, but ${bad === 1 ? 'one thing' : `${bad} things`} didn't make it.` : '';
    look.hidden = !bad;
  };
  draw();
  for (const [t, ev] of [[uploads, 'change'], [sender, 'change'], [store, 'synced'], [store, 'change'], [store, 'conflict']]) t.addEventListener(ev, draw, { signal: ac.signal });
  return h('div', { class: 'view done' }, mark, head,
    h('p', { class: 'lead' }, changed ? "You've changed things since you finished. Tap Finish again when you're done." : `You finished on ${when(store.submittedAt)}.`),
    wait, look,
    h('h2', { class: 'h3' }, 'What happens next'),
    h('ol', { class: 'next' }, next.map(([a, b]) => h('li', {}, h('b', {}, a), h('span', { class: 'mute' }, b)))),
    h('p', { class: 'mute' }, 'Thought of something else? Come back and change anything, any time. Questions? ', mail()),
    h('div', { class: 'row' }, changed && h('button', { class: 'btn lime big', type: 'button', onclick: () => go('review') }, 'Review the changes →'), h('button', { class: 'btn big', type: 'button', onclick: () => go('review') }, changed ? 'See my answers' : 'Change an answer')));
}

function openMenu() {
  const d = sheet('Menu', [
    h('p', { class: 'h3' }, user.name), h('p', { class: 'mute' }, user.email), h('p', { class: 'mute' }, store.client.name),
    h('p', { class: 'menu-c' }, 'Questions? ', mail()),
    h('div', { class: 'row' }, page !== 'review' && h('button', { class: 'btn', type: 'button', onclick: () => { d.close(); go('review'); } }, 'Review answers'),
      user.role === 'admin' && h('a', { class: 'btn', href: `/admin?client=${encodeURIComponent(store.slug)}` }, 'Staff page'),
      h('button', { class: 'btn', type: 'button', onclick: () => { d.close(); logout(); } }, 'Log out'))], { cls: 'menu' });
}

let leaving = false;
async function logout() {
  if (!store) { try { await api('POST', '/api/logout', {}); } catch { /* leaving anyway */ } location.replace('/'); return; }
  store.settleAll();
  await store.flush();
  if (uploads.active.length && await ask('Files are still uploading', 'If you log out now, they stop.', 'Keep uploading', 'Log out') !== false) return;
  if (store.pending.size && await ask("Some answers aren't saved yet", store.device.ok ? "They're kept on this device. Log in here again and we'll save them." : "This browser can't keep them. If you log out now, they're gone.", 'Stay logged in', 'Log out') !== false) return;
  try { await api('POST', '/api/logout', {}); } catch (e) { if (e.status !== 401) { sheet('Not logged out', [h('h2', { class: 'h3' }, "We couldn't log you out"), h('p', { class: 'mute' }, e.message)]); return; } }
  leaving = true;
  location.replace('/');
}

// The session ran out. Everything stays on screen; he logs in on top and carries on.
function askLogin() {
  if (relogin) return;
  store.paused = uploads.paused = true; store.report();
  const f = loginForm(user.email, (who) => {
    if (!who || who.email !== user.email || who.client?.slug !== user.client?.slug) { leaving = true; location.reload(); return; }
    relogin.locked = false; relogin.close();
    store.resume(); uploads.resume(); sender.advance();
  });
  relogin = sheet('Log in again', [h('h2', { class: 'h3' }, 'Please log in again'), h('p', { class: 'mute' }, 'You were logged out to keep things safe. Your answers are all still here.'), f], { locked: true });
  relogin.addEventListener('close', () => { if (!relogin.locked) relogin = null; });
  f.first.focus();
}

addEventListener('focusout', (e) => { if (store && mainEl?.contains(e.target)) store.flush(); });
addEventListener('pagehide', () => { if (!store || !uploads) return; rememberScroll(); store.settleAll(); store.parting(); });
let hiddenAt = 0;
addEventListener('visibilitychange', () => {
  if (!store || !uploads) return;
  if (document.hidden) { hiddenAt = Date.now(); rememberScroll(); store.settleAll(); store.parting(); return; }
  store.nudge(); sender.advance();
  if (Date.now() - hiddenAt > 20000 && !relogin) store.refresh().catch((e) => { if (e.status === 401) askLogin(); });
});
keepCurrent(() => (!store ? !filledIn() : uploads && !relogin && !store.pending.size && !store.busy && !uploads.active.length && !uploads.failed.length && !sender.want), () => { leaving = true; });
addEventListener('beforeunload', (e) => {
  if (!store || leaving || !uploads) return;
  store.parting();
  if (uploads.active.length || store.atRisk || (sender.want && !sender.follow)) e.preventDefault();
});
// A file dropped beside a drop zone must not replace the page.
for (const ev of ['dragover', 'drop']) addEventListener(ev, (e) => e.preventDefault());

// Some browsers shrink the page for the keyboard. Then the bar would sit on top of the very
// field he is typing in, so it steps aside until the keyboard is gone.
let tall = 0, wide = 0;
function roomToType() {
  if (innerWidth !== wide) { wide = innerWidth; tall = 0; }
  tall = Math.max(tall, innerHeight);
  const a = document.activeElement, text = a && (a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && !/checkbox|radio|file/.test(a.type)));
  const squeezed = text && innerHeight < tall * 0.8;
  document.documentElement.classList.toggle('typing', squeezed);
  if (squeezed) requestAnimationFrame(() => a.scrollIntoView({ block: 'center' }));
}
addEventListener('resize', roomToType);
addEventListener('focusin', () => { if (document.documentElement.classList.contains('typing') || innerHeight < tall * 0.8) roomToType(); });

async function start() {
  const m = /^\/invite\/([^/]+)/.exec(location.pathname);
  if (m) { session.set('bl:invite', decodeURIComponent(m[1])); history.replaceState(null, '', '/'); }
  let who;
  try { who = await me(); } catch (e) {
    card('We lost the connection', e.message, h('button', { class: 'btn lime big', type: 'button', onclick: start }, 'Try again')).focus();
    return;
  }
  const tok = session.get('bl:invite');
  if (tok) invite(tok, who); else if (who) enter(who); else login();
}
roomToType();
start();
