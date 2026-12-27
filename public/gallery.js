// "Which of these feel right?": sample websites to tap, links of his own, and what he likes.
import { h, icon, sheet, plural } from './ui.js';
import { input, undoLine } from './inputs.js';
import { sampleName } from './store.js';

const FIRST = 8;
const WHY = ['Colours', 'Layout', 'Photos', 'Fonts', 'Overall feel'];

// Says what is wrong with a link, or gives the one to save.
export function readLink(text) {
  const raw = text.trim();
  if (!raw) return {};
  if (raw.includes('\\')) return { wrong: 'It has a backslash in it. Copy it again from the top of your browser.' };
  if (/\s/.test(raw)) return { wrong: "A link can't have spaces in it. Copy it from the top of your browser." };
  const url = /^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  let u = null;
  try { u = new URL(url); } catch { /* said below */ }
  if (u && !/^https?:$/.test(u.protocol)) return { wrong: 'It needs to be a website link, like example.co.za.' };
  if (!u || !/^[^.]+(\.[^.]+)+\.?$/.test(u.hostname) || u.username || u.password) return { wrong: "This doesn't look like a website link yet. It should look like example.co.za." };
  if (url.length > 500) return { wrong: 'This link is too long to save. The part up to the first question mark is usually enough.' };
  return { url };
}

export function picture(s, thumb, cls = '') {
  const box = h('span', { class: `pic ${cls}` });
  const img = h('img', { src: thumb ? s.thumb : s.src, alt: '', loading: 'lazy', decoding: 'async', draggable: 'false', onload: () => img.classList.add('here'), onerror: () => { img.remove(); box.append(h('span', { class: 'pic-no' }, 'No picture right now')); } });
  box.append(img);
  return box;
}

export function gallery(field, ctx, group, memo) {
  const { store, signal } = ctx, max = field.maxPicks || 6, most = field.maxLinks || 5;
  const saved = store.get(field.id) || {};
  const picks = new Set(saved.picks || []), why = new Set(saved.why || []);
  // Links he typed that aren't links yet stay on this device, so nothing he typed is lost.
  const odd = `x:${field.id}`;
  const rows = [...(saved.links || []).map((l) => ({ url: l.url, note: l.note || '' })), ...(memo.odd || store.device.get(odd) || [])];
  if (!rows.length || memo.blank) rows.push({ url: '', note: '' });

  const check = (r) => {
    const got = readLink(r.url);
    if (got.url && rows.slice(0, rows.indexOf(r)).some((x) => readLink(x.url).url === got.url)) return { wrong: "You've already added this one." };
    if (got.url && rows.slice(0, rows.indexOf(r)).filter((x) => readLink(x.url).url).length >= most) return { wrong: `There is room for ${most} links. Remove one to save this one.` };
    if (!r.url.trim() && r.note.trim()) return { wrong: 'Add the link this is about.' };
    return got;
  };
  const links = () => rows.map((r) => ({ url: check(r).url, note: r.note.trim() })).filter((l) => l.url);
  const save = () => {
    undo.clear();
    const list = links(), any = picks.size || list.length;
    memo.odd = rows.filter((r) => check(r).wrong).map(({ url, note }) => ({ url, note }));
    memo.blank = rows.length > 1 && !rows.at(-1).url && !rows.at(-1).note;
    store.device.set(odd, memo.odd.length ? memo.odd : null);
    store.set(field.id, any ? { picks: [...picks], links: list, why: [...why] } : null);
    draw();
  };

  /* ---- the designs ---- */
  const all = [...(field.samples || [])];
  for (const id of picks) if (!all.some((s) => s.id === id)) all.push({ id, name: sampleName(field, id), style: '', gone: true });
  // Everything he picked is in sight when he comes back.
  const last = all.reduce((n, s, i) => (picks.has(s.id) ? i + 1 : n), 0);
  memo.shown = Math.max(memo.shown || FIRST, Math.ceil(last / FIRST) * FIRST);

  const FULL = `That's ${max} already. Take one off to swap it.`;
  const tally = h('p', { class: 'tally', role: 'status' }), grid = h('ul', { class: 'smps' }), cards = new Map();
  const toggle = (id, on) => { // false when there is no room
    if (on && picks.size >= max) return false;
    if (on) picks.add(id); else picks.delete(id);
    save();
    return true;
  };
  let sayT;
  const full = (card) => {
    clearTimeout(sayT);
    for (const c of cards.values()) c.say.textContent = '';
    card.say.textContent = FULL;
    tally.textContent = ''; tally.textContent = `${max} of ${max} picked. Take one off to swap it.`;
    sayT = setTimeout(() => { card.say.textContent = ''; }, 5000);
  };

  function cardOf(s) {
    const box = h('input', { type: 'checkbox', 'aria-label': [s.name, s.style].filter(Boolean).join(', ') });
    const say = h('span', { class: 'smp-say', 'aria-hidden': 'true' });
    const c = { s, box, say };
    box.addEventListener('change', () => { if (!toggle(s.id, box.checked)) { box.checked = false; full(c); } });
    c.big = !s.gone && h('button', { type: 'button', class: 'smp-big', 'aria-label': `See ${s.name} bigger`, 'aria-haspopup': 'dialog', onclick: () => view(s) }, h('span', {}, icon('bigger')));
    c.el = h('li', { class: 'smp' },
      h('label', {}, box, h('span', { class: 'smp-p' }, s.gone ? h('span', { class: 'pic' }, h('span', { class: 'pic-no' }, 'Still counts as your pick')) : picture(s, true), h('span', { class: 'smp-t', 'aria-hidden': 'true' }, icon('tick')), say),
        h('span', { class: 'smp-n' }, s.name), h('span', { class: 'smp-s' }, s.style)), c.big);
    cards.set(s.id, c);
    return c.el;
  }
  const more = h('button', { type: 'button', class: 'btn', onclick: () => {
    const from = memo.shown;
    memo.shown += FIRST; fill(); draw();
    grid.children[from]?.querySelector('input').focus({ preventScroll: true });
  } }, 'Show more');
  const fill = () => { for (const s of all.slice(grid.children.length, memo.shown)) grid.append(cardOf(s)); more.hidden = memo.shown >= all.length; };

  /* ---- one design, large ---- */
  let open = false;
  memo.busy = () => open; // nothing underneath changes while he is looking
  function view(first) {
    const list = all.filter((s) => !s.gone);
    let at = list.indexOf(first);
    const title = h('h2', { class: 'h3' }), style = h('p', { class: 'mute' }), note = h('p', { class: 'v-note', role: 'status' });
    const scroll = h('div', { class: 'v-pic', tabindex: '0', role: 'group' });
    const like = h('button', { type: 'button', onclick: () => {
      const s = list[at];
      note.textContent = toggle(s.id, !picks.has(s.id)) ? '' : `You've picked ${max} already. Take one off first.`;
      paint();
    } });
    const step = (n) => { at = (at + n + list.length) % list.length; note.textContent = ''; turn(); };
    const nav = (n, name, ic) => h('button', { type: 'button', class: 'btn icon', 'aria-label': name, onclick: () => step(n) }, icon(ic));
    const paint = () => { const on = picks.has(list[at].id); like.className = on ? 'btn ok' : 'btn lime'; like.setAttribute('aria-pressed', String(on)); like.replaceChildren(...(on ? [icon('tick')] : []), on ? 'You like this' : 'I like this'); };
    const turn = () => {
      const s = list[at], pic = picture(s, false);
      pic.prepend(h('img', { class: 'v-first here', src: s.thumb, alt: '', onerror: (e) => e.target.remove() })); // already loaded, and exactly the top of the page
      if (s.w && s.h) pic.style.aspectRatio = `${s.w} / ${s.h}`;
      title.textContent = s.name; style.textContent = `${s.style ? `${s.style} · ` : ''}${at + 1} of ${list.length}`;
      scroll.setAttribute('aria-label', `${s.name}, the whole page`);
      scroll.replaceChildren(pic); scroll.scrollTop = 0;
      paint();
    };
    turn();
    open = true;
    const d = sheet('Look at a design', [
      h('div', { class: 'v-top' }, h('div', { 'aria-live': 'polite' }, title, style), h('button', { type: 'button', class: 'btn icon', 'aria-label': 'Close', onclick: () => d.close() }, icon('x'))),
      scroll, note, h('div', { class: 'v-foot' }, nav(-1, 'Previous design', 'left'), like, nav(1, 'Next design', 'right'))], { cls: 'viewer' });
    like.focus({ preventScroll: true });
    d.addEventListener('keydown', (e) => { if (e.altKey || e.ctrlKey || e.metaKey) return; if (e.key === 'ArrowLeft') step(-1); else if (e.key === 'ArrowRight') step(1); });
    d.addEventListener('close', () => {
      open = false;
      const c = cards.get(list[at].id);
      if (c && c.big.isConnected && list[at] !== first) { c.big.focus({ preventScroll: true }); c.el.scrollIntoView({ block: 'nearest' }); }
    });
    signal.addEventListener('abort', () => { if (d.open) d.close(); }, { once: true });
  }

  /* ---- his own links ---- */
  const list = h('div', { class: 'links' }), undo = undoLine();
  const add = h('button', { type: 'button', class: 'btn small', onclick: () => { undo.clear(); rows.push({ url: '', note: '' }); memo.blank = true; drawLinks(); draw(); list.lastChild.querySelector('input').focus(); } }, 'Add another');
  const drawLinks = () => {
    list.replaceChildren(...rows.map((r, i) => {
      const n = rows.length > 1 ? ` ${i + 1}` : '';
      const err = h('p', { class: 'link-e', id: `lk${field.id}${i}`, role: 'status' });
      const [url] = input({ value: r.url, max: 600, placeholder: 'example.co.za', mode: 'url', label: `Website link${n}`, describedby: err.id, onvalue: (v) => { r.url = v; if (err.textContent) tell(); about.hidden = !r.url.trim() && !r.note; save(); } });
      const tell = () => { const { wrong } = check(r); err.textContent = wrong || ''; url.setAttribute('aria-invalid', String(!!wrong)); };
      url.setAttribute('autocapitalize', 'none'); url.setAttribute('spellcheck', 'false');
      const [note, left] = input({ value: r.note, max: 200, placeholder: 'What do you like about it?', label: `What do you like about link${n || ' 1'}? Optional`, onvalue: (v) => { r.note = v; if (err.textContent) tell(); save(); } });
      const about = h('div', { hidden: !r.url.trim() && !r.note }, note, left);
      for (const el of [url, note]) el.addEventListener('change', () => setTimeout(tell, 300)); // a moment later, so the button he is pressing doesn't move away
      if (check(r).wrong) tell();
      return h('div', { class: 'link-r', role: 'group', 'aria-label': `Link${n || ' 1'}` },
        h('div', { class: 'slide-r' }, url, rows.length > 1 && h('button', { type: 'button', class: 'mini', 'aria-label': `Remove link${n}`, onclick: () => {
          const [gone] = rows.splice(i, 1);
          save(); drawLinks(); (add.hidden ? list.querySelector('input') : add).focus({ preventScroll: true });
          if (gone.url || gone.note) undo.offer('Link removed.', () => { rows.splice(i, 0, gone); save(); drawLinks(); });
        } }, icon('x'))), err, about);
    }));
    add.hidden = rows.length >= most;
  };

  /* ---- and why ---- */
  const reasons = h('fieldset', { class: 'why' }, h('legend', { class: 'fld-t' }, 'What do you like about them?'),
    h('div', { class: 'chips' }, (field.why || WHY).map((w) => {
      const box = h('input', { type: 'checkbox', onchange: () => { if (box.checked) why.add(w); else why.delete(w); save(); } });
      box.checked = why.has(w);
      return h('label', { class: 'chip small' }, box, h('span', {}, w));
    })));

  function draw() {
    for (const c of cards.values()) { const on = picks.has(c.s.id); c.box.checked = on; if (picks.size < max) c.say.textContent = ''; }
    const text = picks.size ? `${picks.size} of ${max} picked` : `Pick up to ${max}`;
    if (tally.textContent !== text) tally.textContent = text;
    tally.classList.toggle('some', picks.size > 0);
    reasons.hidden = !picks.size && !links().length;
  }
  fill(); drawLinks(); draw();
  const own = h('div', { class: 'own', role: 'group', 'aria-label': 'Seen a site you love?' }, h('p', { class: 'legend', 'aria-hidden': 'true' }, 'Seen a site you love?'), h('p', { class: 'help' }, 'Any website or template link works.'), list, undo, h('div', { class: 'row' }, add));
  const top = h('div', { class: 'tally-b' }, tally);
  group.append(...(all.length ? [h('div', { class: 'smp-w' }, top, grid, h('div', { class: 'row' }, more))] : []), own, reasons);

  // The count stays in sight under the header, whatever height that is.
  const head = document.querySelector('.top');
  const under = () => { top.style.top = head && getComputedStyle(head).position === 'sticky' ? `${head.offsetHeight}px` : '0px'; };
  under(); addEventListener('resize', under, { signal });

  // Someone took a design out of the gallery while he had it picked: say so, keep the rest.
  memo.end?.abort(); memo.end = new AbortController();
  store.addEventListener('mended', (e) => {
    if (e.detail.id !== field.id) return;
    for (const id of e.detail.gone) picks.delete(id);
    draw();
    tally.textContent = `${sampleName(field, e.detail.gone[0], 'One design')} isn't in the gallery any more, so we took it off. Your other picks are safe.`;
  }, { signal: memo.end.signal });
}
export const oddLinks = (store, id) => (store.device.get(`x:${id}`) || []).length;
