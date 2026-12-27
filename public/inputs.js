// Text boxes and the undo line, shared by every kind of question.
import { h, touch } from './ui.js';

function grow(t) { t.style.height = 'auto'; t.style.height = `${t.scrollHeight + 2}px`; }

// Enter closes the phone keyboard on one-line fields. It never submits anything.
const enterKey = (e) => { if (e.key === 'Enter' && !e.isComposing && touch()) e.target.blur(); };

export function input({ type = 'text', id, value, max, placeholder, describedby, label, onvalue, mode, auto }) {
  const left = h('p', { class: 'help left', role: 'status' });
  const el = type === 'textarea'
    ? h('textarea', { id, rows: 3, maxlength: max, placeholder, 'aria-describedby': describedby, 'aria-label': label })
    : h('input', { id, type, maxlength: max, placeholder, 'aria-describedby': describedby, 'aria-label': label, enterkeyhint: 'done', inputmode: mode, autocomplete: auto || 'off', onkeydown: enterKey });
  el.value = value || '';
  let cut = false;
  el.addEventListener('paste', (e) => {
    const n = e.clipboardData?.getData('text').replace(/\r\n/g, '\n').length || 0;
    cut = !!max && el.value.length - (el.selectionEnd - el.selectionStart) + n > max;
  });
  el.addEventListener('input', () => {
    if (type === 'textarea') grow(el);
    const n = max ? max - el.value.length : 999;
    left.textContent = cut ? `That was too long, so the end was left out. There is room for ${max} characters.`
      : n <= Math.min(60, max * 0.1) ? `${n} character${n === 1 ? '' : 's'} left` : '';
    cut = false;
    onvalue(el.value);
  });
  if (type === 'textarea') requestAnimationFrame(() => grow(el));
  return [el, left];
}

// A double tap is one tap: the second click on the same choice is ignored.
export function oneTap(el, what = 'input') {
  let last = null, at = 0;
  el.addEventListener('click', (e) => {
    const t = e.target.closest(what);
    if (!t) return;
    const twice = e.detail > 0 && t === last && e.timeStamp - at < 400;
    last = t; at = e.timeStamp;
    if (twice) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);
}

// Says something happened and offers to take it back, for ten seconds or until the next change.
// Call clear() on every change, before offer().
export function undoLine() {
  const el = h('p', { class: 'undo', role: 'status' });
  let t;
  el.clear = () => { clearTimeout(t); el.replaceChildren(); };
  el.offer = (text, undo) => {
    clearTimeout(t);
    el.replaceChildren(`${text} `, h('button', { type: 'button', class: 'btn small', onclick: () => { clearTimeout(t); undo(); el.replaceChildren('Put back.'); t = setTimeout(() => el.replaceChildren(), 3000); } }, 'Undo'));
    t = setTimeout(() => el.replaceChildren(), 10000);
  };
  return el;
}
