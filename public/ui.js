// Small DOM helpers. User data only ever goes in as text nodes or attributes.
const PROPS = new Set(['value', 'checked', 'disabled', 'readOnly', 'multiple', 'hidden', 'htmlFor']);

export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (PROPS.has(k)) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat(9).filter((x) => x != null && x !== false));
  return el;
}

const NS = 'http://www.w3.org/2000/svg';
export function s(tag, attrs, ...kids) {
  const el = document.createElementNS(NS, tag);
  for (const k in attrs) el.setAttribute(k, attrs[k]);
  el.append(...kids);
  return el;
}

const ICONS = {
  up: 'M12 16V5M7.5 9.5 12 5l4.5 4.5M5 19h14',
  x: 'M7 7l10 10M17 7 7 17',
  tick: 'M5.5 12.5 10 17l8.5-9.5',
  down: 'M7 10l5 5 5-5',
  menu: 'M5 9h14M5 15h14',
  eye: 'M3 12s3.2-6 9-6 9 6 9 6-3.2 6-9 6-9-6-9-6ZM12 14.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z',
  bigger: 'M13.5 5H19v5.5M19 5l-6 6M10.5 19H5v-5.5M5 19l6-6',
  left: 'M14 7l-5 5 5 5',
  right: 'M10 7l5 5-5 5',
  retry: 'M19 12a7 7 0 1 1-2.2-5.1M19 4.5V8h-3.5',
  save: 'M12 5v11M7.5 11.5 12 16l4.5-4.5M5 19h14',
};
export const icon = (name) => s('svg', { viewBox: '0 0 24 24', class: 'ic', 'aria-hidden': 'true', focusable: 'false' }, s('path', { d: ICONS[name] }));

export const lockup = () => h('span', { class: 'lockup' },
  h('img', { src: '/mark.svg', alt: '', width: 30, height: 30 }),
  h('span', { class: 'word' }, 'base', h('b', {}, 'layer'), h('i', { 'aria-hidden': 'true' })));

export const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
export const touch = () => matchMedia('(pointer: coarse)').matches;

export function bytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${Math.round(n / 1024)} KB`;
  const mb = n / 1048576;
  return mb < 1024 ? `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB` : `${(mb / 1024).toFixed(1)} GB`;
}
export const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
export const when = (t) => new Date(t).toLocaleString('en-ZA', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });

// A modal sheet built on <dialog>: focus trap, Esc and inert background come for free.
export function sheet(label, content, { locked = false, cls = '' } = {}) {
  const back = document.activeElement;
  const d = h('dialog', { class: `sheet ${cls}`, 'aria-label': label }, h('div', { class: 'sheet-in' }, content));
  if (locked) d.addEventListener('cancel', (e) => e.preventDefault());
  else d.addEventListener('click', (e) => { if (e.target === d) d.close(); });
  d.locked = locked; // browsers let a second Esc or Back through, so open it again
  d.addEventListener('close', () => { if (d.locked) { d.showModal(); return; } d.remove(); if (back && back.isConnected) back.focus({ preventScroll: true }); });
  document.body.append(d);
  d.showModal();
  return d;
}

// Resolves true or false for the two buttons, null if dismissed.
export function ask(title, text, yes, no) {
  return new Promise((res) => {
    let answer = null;
    const d = sheet(title, [
      h('h2', { class: 'h3' }, title), h('p', { class: 'mute' }, text),
      h('div', { class: 'row' },
        h('button', { class: 'btn lime', type: 'button', onclick: () => { answer = true; d.close(); } }, yes),
        h('button', { class: 'btn', type: 'button', onclick: () => { answer = false; d.close(); } }, no)),
    ]);
    d.addEventListener('close', () => res(answer));
  });
}

let pwId = 0;
export function passwordField(label, autocomplete, hint) {
  const id = `pw${++pwId}`;
  const input = h('input', { id, name: 'password', type: 'password', autocomplete, required: true, autocapitalize: 'none', spellcheck: 'false', 'aria-describedby': hint ? `${id}h` : null });
  const text = h('span', {}, 'Show');
  const toggle = h('button', {
    type: 'button', class: 'peek', 'aria-label': 'Show password', 'aria-pressed': 'false',
    onclick: () => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      text.textContent = show ? 'Hide' : 'Show';
      toggle.setAttribute('aria-pressed', String(show));
      input.focus();
    },
  }, text);
  return { input, el: h('div', { class: 'fld' }, h('label', { htmlFor: id }, label), h('div', { class: 'with-peek' }, input, toggle), hint && h('p', { class: 'help', id: `${id}h` }, hint)) };
}
