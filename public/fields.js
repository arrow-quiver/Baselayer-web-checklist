// One component per question type. Real inputs sit under every chip.
import { h, icon, bytes } from './ui.js';
import { input, undoLine } from './inputs.js';
import { gallery } from './gallery.js';
import { clientUrl } from './api.js';
import { lines, same, hasHours, nounOf, placeName } from './store.js';
import { leftOut } from './merge.js';

let uid = 0;
const NONE = "Don't have it";
const SOLO = ['Not sure', "We don't yet"]; // picking one of these clears the rest

function chips(field, ctx, group) {
  const { store } = ctx, multi = field.type === 'multi', name = `c${++uid}`;
  const wrap = h('div', { class: 'chips' });
  const note = h('p', { class: 'help', role: 'status' });
  const now = () => store.get(field.id);
  const inputs = [];
  // A double tap is one tap: the second click on the same choice is ignored.
  let lastBox = null, lastAt = 0;
  wrap.addEventListener('click', (e) => {
    if (e.target.tagName !== 'INPUT') return;
    const now = e.timeStamp, twice = e.detail > 0 && e.target === lastBox && now - lastAt < 400;
    lastBox = e.target; lastAt = now;
    if (twice) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);
  const add = (label, value) => {
    const box = h('input', { type: multi ? 'checkbox' : 'radio', name, value: label });
    box.checked = multi ? (now() || []).includes(value) : value === null ? typeof now() === 'object' && !!now() : now() === value;
    wrap.append(h('label', { class: 'chip' }, box, h('span', {}, label)));
    inputs.push([box, value]);
    return box;
  };
  for (const o of field.options) add(o, o);

  if (multi) {
    wrap.addEventListener('change', (e) => {
      note.textContent = '';
      const hit = inputs.find(([b]) => b === e.target);
      const on = inputs.filter(([b]) => b.checked);
      if (hit[0].checked) {
        if (SOLO.includes(hit[1])) for (const [b] of inputs) b.checked = b === hit[0];
        else {
          for (const [b, v] of inputs) if (SOLO.includes(v)) b.checked = false;
          if (field.max && on.length > field.max) { hit[0].checked = false; note.textContent = `${field.max} is the most. Tap one to take it off first.`; }
        }
      }
      store.set(field.id, inputs.filter(([b]) => b.checked).map(([, v]) => v));
    });
    group.append(wrap, note);
    return;
  }

  let other, otherBox;
  if (field.other) {
    otherBox = add('Something else', null);
    const cur = now();
    const [el, left] = input({ value: cur?.other, max: 200, label: `${field.label} Something else`, placeholder: 'Tell us', onvalue: (v) => store.set(field.id, v.trim() ? { other: v } : null) });
    other = h('div', { class: 'other', hidden: !otherBox.checked }, el, left);
  }
  let was = inputs.find(([b]) => b.checked)?.[0] || null;
  wrap.addEventListener('click', (e) => { // tapping the picked one again clears it
    if (e.target.tagName !== 'INPUT') return;
    const box = e.target;
    if (box === was) { box.checked = false; was = null; } else was = box;
    const picked = inputs.find(([b]) => b === was);
    if (other) {
      other.hidden = was !== otherBox;
      if (was === otherBox) { const el = other.firstChild; if (e.detail > 0) el.focus(); store.set(field.id, el.value.trim() ? { other: el.value } : null); return; }
    }
    store.set(field.id, picked ? picked[1] : null);
  });
  group.append(wrap);
  if (other) group.append(other);
}

/* Files */
async function dropped(dt) { // folders are opened up, one level of nesting at a time
  const out = [];
  const walk = async (entry) => {
    if (entry.isFile) out.push(await new Promise((r, j) => entry.file(r, j)));
    else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const part = await new Promise((r, j) => reader.readEntries(r, j));
        if (!part.length) break;
        for (const e of part) await walk(e);
      }
    }
  };
  const entries = [...dt.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  if (!entries.length) return [...dt.files];
  for (const e of entries) await walk(e).catch(() => {});
  return out.filter((f) => !/^(\.|Thumbs\.db$)/.test(f.name));
}

function thumb(name, url) {
  const ext = (/\.([^.]+)$/.exec(name)?.[1] || 'file').slice(0, 4).toUpperCase();
  const box = h('span', { class: 'thumb', 'aria-hidden': 'true' }, ext);
  if (url) {
    const img = h('img', { src: url, alt: '', loading: 'lazy', onerror: () => img.remove() });
    box.append(img);
  }
  return box;
}

function files(field, ctx, group) {
  const { store, uploads, signal } = ctx, noneId = 'none:' + field.id;
  const pick = h('input', { type: 'file', multiple: true, class: 'sr', accept: field.id === 'f_photos' ? 'image/*,video/*' : null, 'aria-label': `Choose files: ${field.label}` });
  const zoneText = h('span', { class: 'zone-t' });
  const zone = h('label', { class: 'zone' }, pick, h('span', { class: 'zone-i' }, icon('up')), zoneText);
  const none = h('input', { type: 'checkbox' });
  const noneChip = h('label', { class: 'chip small' }, none, h('span', {}, NONE));
  const list = h('ul', { class: 'files' });
  const lost = h('ul', { class: 'lost' });
  const say = h('p', { class: 'sr', role: 'status' });
  const rows = new Map();

  let instead = null;
  pick.addEventListener('click', () => { instead = null; });
  pick.addEventListener('change', () => { uploads.add(field.id, [...pick.files], instead); instead = null; pick.value = ''; });
  none.addEventListener('change', () => { store.set(noneId, none.checked); draw(); });

  let depth = 0;
  group.addEventListener('dragenter', (e) => { if (e.dataTransfer.types.includes('Files')) { depth++; group.classList.add('over'); } });
  group.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; group.classList.remove('over'); } });
  group.addEventListener('dragover', (e) => e.preventDefault());
  group.addEventListener('drop', async (e) => {
    e.preventDefault(); depth = 0; group.classList.remove('over');
    const got = await dropped(e.dataTransfer);
    if (got.length) uploads.add(field.id, got);
  });

  const savedRow = (f) => {
    const err = h('p', { class: 'err' });
    const x = h('button', { type: 'button', class: 'mini', 'aria-label': `Remove ${f.name}` }, icon('x'));
    let armed;
    x.addEventListener('click', async () => {
      if (!armed) { // first tap asks, second tap removes
        x.replaceChildren('Remove?'); x.classList.add('armed');
        x.setAttribute('aria-label', `Tap again to remove ${f.name}`);
        armed = setTimeout(() => { armed = null; x.classList.remove('armed'); x.replaceChildren(icon('x')); x.setAttribute('aria-label', `Remove ${f.name}`); }, 4000);
        return;
      }
      clearTimeout(armed); x.disabled = true;
      try { await uploads.remove(f); say.textContent = `${f.name} removed.`; pick.focus({ preventScroll: true }); } catch (e) { x.disabled = false; armed = null; x.classList.remove('armed'); x.replaceChildren(icon('x')); err.textContent = e.message; }
    });
    return h('li', { class: 'file' }, thumb(f.name, f.url || (f.previewable ? clientUrl(`/api/files/${encodeURIComponent(f.id)}?preview=1`) : null)),
      h('div', { class: 'file-b' }, h('span', { class: 'file-n' }, f.name), h('span', { class: 'file-s ok' }, `✓ ${bytes(f.size)}`), err), x);
  };

  const liveRow = (i) => {
    const st = h('span', { class: 'file-s' }), bar = h('span', { class: 'bar' }, h('i'));
    const retry = h('button', { type: 'button', class: 'mini wide', 'aria-label': `Retry ${i.name}`, onclick: () => uploads.retry(i) }, 'Retry');
    const again = h('button', { type: 'button', class: 'mini wide', 'aria-label': `Choose ${i.name} again`, onclick: () => { pick.click(); instead = i; } }, 'Choose again');
    const x = h('button', { type: 'button', class: 'mini', onclick: () => { uploads.cancel(i); pick.focus({ preventScroll: true }); } }, icon('x'));
    const li = h('li', { class: 'file' }, thumb(i.name, i.url), h('div', { class: 'file-b' }, h('span', { class: 'file-n' }, i.name), st, bar), retry, again, x);
    li.update = () => {
      const pc = i.size ? Math.min(100, Math.round((i.loaded / i.size) * 100)) : 0, bad = i.state === 'failed';
      st.className = bad ? 'file-s bad' : 'file-s';
      st.textContent = bad ? i.error : i.state === 'waiting' ? (i.why === 'busy' ? 'Waiting for the other uploads.' : "Waiting for signal. We'll carry on from here.") : i.state === 'queued' ? `Next in line · ${bytes(i.size)}` : pc >= 100 ? 'Finishing' : `${pc}% of ${bytes(i.size)}`;
      bar.hidden = bad; retry.hidden = !bad || i.fix !== 'retry'; again.hidden = !bad || i.fix !== 'choose';
      bar.firstChild.style.transform = `scaleX(${pc / 100})`;
      x.setAttribute('aria-label', bad ? `Remove ${i.name}` : `Cancel ${i.name}`);
    };
    return li;
  };

  function draw() {
    const mine = store.files.filter((f) => f.slot === field.id), live = uploads.items.filter((i) => i.slot === field.id);
    const want = [...mine.map((f) => [f.id, () => savedRow(f)]), ...live.map((i) => [i.key, () => liveRow(i)])];
    const keep = new Set(want.map(([k]) => k));
    for (const [k, el] of rows) if (!keep.has(k)) { el.remove(); rows.delete(k); }
    want.forEach(([k, make], at) => {
      if (!rows.has(k)) rows.set(k, make());
      const el = rows.get(k);
      if (list.children[at] !== el) list.insertBefore(el, list.children[at] || null);
      el.update?.();
    });
    const any = want.length > 0, off = !!store.get(noneId) && !any;
    list.hidden = !any; noneChip.hidden = any; none.checked = off;
    group.classList.toggle('off', off); group.classList.toggle('has', any);
    zoneText.replaceChildren(...(any ? ['Add more'] : [h('b', {}, 'Choose files'), h('span', { class: 'mouse' }, ' or drop them here')]));
    const gone = uploads.lost.filter((l) => l.slot === field.id);
    lost.hidden = !gone.length;
    lost.replaceChildren(...gone.map((g) => h('li', { class: 'file' }, h('p', { class: 'warn-t' }, `${g.name} didn't arrive. Please add it again.`),
      h('button', { type: 'button', class: 'mini', 'aria-label': `Forget ${g.name}`, onclick: () => uploads.forget(g) }, icon('x')))));
  }
  group.append(h('div', { class: 'slot-b' }, lost, list, zone), noneChip, say);
  draw();
  uploads.addEventListener('change', (e) => { if (!e.detail || e.detail === field.id) draw(); }, { signal });
  uploads.addEventListener('say', (e) => { if (e.detail.slot === field.id) say.textContent = e.detail.text; }, { signal });
}

/* Stores */
const HOURS = [['weekday', 'Monday to Friday', '09:00 to 18:00'], ['saturday', 'Saturday', '09:00 to 16:00'], ['sunday', 'Sunday', '09:00 to 13:00']];
const hoursOf = (r) => HOURS.map(([k]) => r[k] || '');

function stores(field, ctx, group, memo) {
  const { store } = ctx;
  const rows = structuredClone(store.get(field.id) || field.default);
  const [one, many] = nounOf(field), told = (r) => ['name', 'address', 'phone', 'email', 'whatsapp'].some((k) => r[k]?.trim());
  memo.open ||= new Set(rows.flatMap((r, i) => (told(r) ? [] : [i]))); // cards that are open stay open when the question is redrawn
  const start = rows.length; // a card he adds counts from the first letter in it
  const alike = rows.every((r) => same(hoursOf(r), hoursOf(rows[0])));
  if (!alike) memo.differ = true;
  const undo = undoLine();
  const save = () => { undo.clear(); store.set(field.id, rows.filter((r, i) => i < start || told(r))); };

  const line = (r, k, label, opt = {}) => {
    const id = `s${++uid}`;
    const [el, left] = input({ id, value: r[k], max: opt.max || 200, placeholder: opt.ph, type: opt.type || 'text', mode: opt.mode, onvalue: opt.onvalue || ((v) => { r[k] = v; save(); }) });
    return h('div', { class: `fld ${opt.cls || ''}` }, h('label', { htmlFor: id }, label), el, left);
  };
  // One box per day, with "Closed" as a real choice: an empty day must never look answered.
  const hourFields = (r, onvalue = (k, v) => { r[k] = v; save(); }) => h('div', { class: 'hours' }, HOURS.map(([k, l, ph]) => {
    const shut = h('input', { type: 'checkbox', 'aria-label': `${l}: closed` });
    const el = line(r, k, l, { ph, max: 60, onvalue: (v) => { onvalue(k, v); mark(); } }), box = el.querySelector('input');
    const mark = () => { shut.checked = /^\s*closed\s*$/i.test(box.value); };
    shut.addEventListener('change', () => { box.value = shut.checked ? 'Closed' : ''; onvalue(k, box.value); });
    box.after(h('label', { class: 'chip small' }, shut, h('span', {}, 'Closed')));
    mark();
    return el;
  }));

  /* Hours, once for all stores unless he says they differ. */
  const hours = h('div', { class: 'store open', role: 'group', 'aria-label': 'Opening hours', tabindex: '-1' });
  const drawHours = () => {
    if (rows.length < 2) memo.differ = false;
    if (!memo.differ) {
      hours.replaceChildren(...[h('p', { class: 'store-n' }, rows.length > 1 ? `Opening hours, all ${many}` : 'Opening hours'),
        hourFields(rows[0], (k, v) => { for (const r of rows) r[k] = v; save(); }),
        rows.length > 1 && h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn small', onclick: () => { memo.differ = true; drawHours(); draws.forEach((d) => d()); list.querySelector('.hours input').focus(); } }, `Hours differ per ${one}`))].filter(Boolean));
    } else {
      hours.replaceChildren(h('p', { class: 'store-n' }, `Opening hours differ per ${one}`), h('p', { class: 'mute' }, `Fill them in on each ${one} below.`),
        h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn small', onclick: () => {
          const before = rows.map(hoursOf), first = rows.find(hasHours) || rows[0], h1 = hoursOf(first);
          for (const r of rows) HOURS.forEach(([k], n) => { r[k] = h1[n]; });
          memo.differ = false; save(); drawHours(); draws.forEach((d) => d()); hours.focus({ preventScroll: true });
          if (before.some((b) => b.some(Boolean) && !same(b, h1))) {
            undo.offer(`All ${many} now have ${placeName(field, first, rows.indexOf(first))}'s hours.`, () => { rows.forEach((r, i) => HOURS.forEach(([k], n) => { r[k] = before[i][n]; })); memo.differ = true; save(); drawHours(); draws.forEach((d) => d()); });
          }
        } }, 'Use the same hours for all')));
    }
  };

  const list = h('div', { class: 'stores' });
  let draws = [];
  const all = h('button', { type: 'button', class: 'btn', onclick: () => { for (const r of rows) r.confirmed = 'yes'; save(); draws.forEach((d) => d()); list.querySelector('[aria-pressed]')?.focus(); } }, 'All of these look right');

  const cards = () => { draws = []; list.replaceChildren(); rows.forEach((r, i) => {
    const card = h('div', { class: 'store', role: 'group' });
    const draw = (focus) => {
      const name = placeName(field, r, i), open = memo.open.has(i);
      card.setAttribute('aria-label', name);
      all.hidden = rows.length < 2 || !rows.every(told) || rows.every((x) => x.confirmed === 'yes');
      const own = memo.differ && h('div', { class: 'own-hours' }, h('p', { class: 'fld-t' }, `${name} hours`), hourFields(r));
      card.className = open ? 'store open' : 'store';
      if (!open) {
        const ok = r.confirmed === 'yes';
        const edit = h('button', { type: 'button', class: 'btn small', 'aria-label': `Edit ${name}`, onclick: () => { memo.open.add(i); draw(true); } }, 'Edit');
        const yes = h('button', { type: 'button', class: ok ? 'btn small ok' : 'btn small', 'aria-pressed': String(ok), 'aria-label': `Looks right: ${name}`, onclick: () => { r.confirmed = r.confirmed === 'yes' ? '' : 'yes'; save(); draws.forEach((d) => d()); card.querySelector('[aria-pressed]').focus(); } }, ok && icon('tick'), 'Looks right');
        card.replaceChildren(...[
          h('div', { class: 'store-t' }, h('p', { class: 'store-n' }, name), h('p', {}, r.address), h('p', {}, [r.phone, r.whatsapp && `WhatsApp ${r.whatsapp}`, r.email].filter(Boolean).join(' · '))),
          h('div', { class: 'row' }, yes, edit), own].filter(Boolean));
        if (focus) edit.focus({ preventScroll: true });
        return;
      }
      const title = h('p', { class: 'store-n' }, name);
      const drop = field.noun && i >= field.default.length && h('button', { type: 'button', class: 'btn small quiet', 'aria-label': `Remove ${name}`, onclick: () => remove(i) }, 'Remove');
      const touched = (k) => (v) => {
        r[k] = v; r.confirmed = 'yes'; save();
        if (k !== 'name') return;
        const now = title.textContent = placeName(field, r, i);
        card.setAttribute('aria-label', now); if (drop) drop.setAttribute('aria-label', `Remove ${now}`);
      };
      card.replaceChildren(...[
        title,
        h('div', { class: 'grid2' },
          line(r, 'name', `${one.replace(/^./, (c) => c.toUpperCase())} name`, { onvalue: touched('name') }), line(r, 'phone', 'Phone', { type: 'tel', max: 40, onvalue: touched('phone') }),
          line(r, 'address', 'Address', { cls: 'full', max: 300, onvalue: touched('address') }),
          line(r, 'email', 'Email', { type: 'email', onvalue: touched('email') }), line(r, 'whatsapp', 'WhatsApp', { type: 'tel', max: 40, ph: 'If different from the phone', onvalue: touched('whatsapp') })),
        own,
        h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn small', onclick: () => { if (!told(r)) { card.querySelector('input').focus(); return; } memo.open.delete(i); r.confirmed = 'yes'; save(); draws.forEach((d) => d()); card.querySelector('[aria-label^=Edit]').focus({ preventScroll: true }); } }, 'Done'),
          drop)].filter(Boolean));
      if (focus) card.querySelector('input').focus();
    };
    draws.push(draw);
    list.append(card);
  }); draws.forEach((d) => d()); more.hidden = !field.noun || rows.length >= 10; };

  /* Only for forms from the template: we may not know every place they have. */
  const more = h('button', { type: 'button', class: 'btn', onclick: () => {
    undo.clear();
    const last = rows.length;
    rows.push(Object.fromEntries(Object.keys(rows[0]).map((k) => [k, !memo.differ && ['weekday', 'saturday', 'sunday'].includes(k) ? rows[0][k] : ''])));
    memo.open.add(last); drawHours(); cards(); list.lastChild.querySelector('input').focus();
  } }, `Add another ${one}`);
  const remove = (i) => {
    const [gone] = rows.splice(i, 1), name = placeName(field, gone, i);
    const shift = (d) => { memo.open = new Set([...memo.open].filter((n) => n !== i || d > 0).map((n) => (n >= i + (d > 0 ? 0 : 1) ? n + d : n))); };
    shift(-1); save(); drawHours(); cards(); more.focus({ preventScroll: true });
    if (told(gone)) undo.offer(`${name} removed.`, () => { rows.splice(i, 0, gone); shift(1); save(); drawHours(); cards(); });
  };
  drawHours();
  cards();
  group.append(hours, undo, list, h('div', { class: 'row' }, all, more));
}

/* Slides: only the headline is asked. Anything else already saved on a slide is kept. */
function slides(field, ctx, group, memo) {
  const { store } = ctx;
  const blank = () => ({ headline: '', link: '', dates: '' });
  const full = (r) => [r.headline, r.link, r.dates].some((v) => v?.trim());
  const rows = structuredClone(store.get(field.id) || []);
  if (memo.blank || !rows.length) rows.push(blank());
  const example = field.placeholder || /"([^"]+)"/.exec(field.help || '')?.[1] || 'One short line';
  const list = h('div', { class: 'slides' }), undo = undoLine();
  const add = h('button', { type: 'button', class: 'btn', onclick: () => { undo.clear(); rows.push(blank()); memo.blank = true; draw(); list.lastChild.querySelector('input').focus(); } }, 'Add slide');
  const save = () => { undo.clear(); memo.blank = rows.length > 1 && !full(rows.at(-1)); store.set(field.id, rows.filter(full)); };
  const draw = () => {
    list.replaceChildren(...rows.map((r, i) => {
      const id = `s${++uid}`;
      const [el, left] = input({ id, value: r.headline, max: 200, placeholder: i ? 'Another one' : example, onvalue: (v) => { r.headline = v; save(); } });
      return h('div', { class: 'slide', role: 'group' }, h('label', { htmlFor: id }, `Slide ${i + 1}`),
        h('div', { class: 'slide-r' }, el, rows.length > 1 && h('button', { type: 'button', class: 'mini', 'aria-label': `Remove slide ${i + 1}`, onclick: () => {
          const [gone] = rows.splice(i, 1);
          save(); draw(); add.focus({ preventScroll: true });
          if (full(gone)) undo.offer(`Slide ${i + 1} removed.`, () => { rows.splice(i, 0, gone); save(); draw(); });
        } }, icon('x'))), left);
    }));
    add.hidden = rows.length >= field.maxItems;
  };
  draw();
  group.append(list, undo, add);
}

/* The two versions of an answer that was changed in two places, or an answer that was refused. */
export function clashBox(store, field) {
  const c = store.conflicts[field.id], no = store.rejected[field.id];
  if (no) {
    return h('div', { class: 'clash' }, h('p', { class: 'err' }, `We couldn't save this one. ${no}`),
      h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn small', onclick: () => store.discard(field.id) }, 'Leave it out')));
  }
  if (!c) return null;
  const show = (side, v, other) => {
    if (c.cells) return c.cells.map((x) => h('span', { class: 'pick-v' }, `${x.label}: ${x[side] || 'empty'}`));
    const gone = field.type === 'slides' ? leftOut(v, other) : [];
    return [lines(field, v).map((t, i) => h('span', { class: 'pick-v' }, field.type === 'slides' && v?.length ? `${i + 1}. ${t}` : t)),
      gone.length > 0 && h('span', { class: 'mute' }, `Leaves out: ${lines(field, gone).join(', ')}`)];
  };
  const opt = (label, side, v, mine) => h('button', { type: 'button', class: 'pickone', onclick: () => store.resolve(field.id, mine) }, h('span', { class: 'mute' }, label), show(side, v, mine ? c.theirs : c.mine));
  return h('div', { class: 'clash' }, h('p', {}, 'This was also changed somewhere else. Tap the one to keep.'),
    h('div', { class: 'grid2' }, opt('Typed here', 'mine', c.mine, true), opt('Changed elsewhere', 'theirs', c.theirs, false)));
}

/* The frame around every question: label, help, answer, and any clash to settle. */
export function fieldEl(field, ctx) {
  const { store, signal } = ctx, id = `q-${field.id}`, plain = field.type === 'text' || field.type === 'textarea';
  const helpId = field.help ? `${id}-h` : null;
  const help = field.help && h('p', { class: 'help', id: helpId }, field.help);
  if (field.type === 'files') {
    const el = h('fieldset', { class: 'slot', id, 'aria-describedby': helpId }, h('legend', {}, field.label), help);
    files(field, ctx, el);
    return el;
  }
  const body = h('div', { class: 'ans' }), clash = h('div', { role: 'alert' }), memo = {};
  // Only ever called when he is not busy in this question.
  const build = () => {
    store.see(field.id);
    body.replaceChildren();
    if (plain) body.append(...input({ type: field.type, id: `${id}-i`, value: store.get(field.id), max: field.maxLength, placeholder: field.placeholder, describedby: helpId, onvalue: (v) => store.set(field.id, v) }));
    else if (field.type === 'single' || field.type === 'multi') chips(field, ctx, body);
    else if (field.type === 'stores') stores(field, ctx, body, memo);
    else if (field.type === 'slides') slides(field, ctx, body, memo);
    else if (field.type === 'gallery') gallery(field, ctx, body, memo);
  };
  build();
  const el = plain
    ? h('div', { class: 'q', id }, h('label', { class: 'legend', htmlFor: `${id}-i` }, field.label), help, body, clash)
    : h('fieldset', { class: `q ${field.type}`, id, 'aria-describedby': helpId }, h('legend', {}, field.label), help, body, clash);

  const showClash = () => { const b = clashBox(store, field); clash.replaceChildren(...(b ? [b] : [])); };
  showClash();
  store.addEventListener('conflict', (e) => { if (e.detail === field.id) showClash(); }, { signal });

  // While he is in this question, or was typing a moment ago, nothing in it moves: no redraw,
  // no merge, no question about a clash. All of that waits until he has moved on.
  let typed = -1e9, down = false, timer;
  const busy = () => down || memo.busy?.() || el.contains(document.activeElement) || performance.now() - typed < 2000;
  const settle = () => {
    clearTimeout(timer);
    if (signal.aborted || !(store.held.has(field.id) || store.stale(field.id))) return;
    if (busy()) { timer = setTimeout(settle, 500); return; }
    store.settle(field.id);
    if (store.stale(field.id)) build();
  };
  store.guards.set(field.id, busy);
  el.addEventListener('input', () => { typed = performance.now(); }, { signal });
  addEventListener('pointerdown', () => { down = true; }, { signal, capture: true });
  for (const ev of ['pointerup', 'pointercancel']) addEventListener(ev, () => { down = false; }, { signal, capture: true });
  // The store only asks for this when he isn't busy here, or has just tapped a choice.
  store.addEventListener('redraw', (e) => { if (e.detail === field.id) build(); }, { signal });
  store.addEventListener('remote', settle, { signal });
  store.addEventListener('hold', (e) => { if (e.detail === field.id) settle(); }, { signal });
  signal.addEventListener('abort', () => { clearTimeout(timer); store.guards.delete(field.id); store.settle(field.id); });
  return el;
}
