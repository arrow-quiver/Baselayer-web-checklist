// The welcome. The BaseLayer mark prints itself bottom layer first, then the headline
// prints the same way, then three short lines and one button. About six seconds.
// Everything is real text in its final place; the .play class only adds the motion.
import { h, s, icon, reduced } from './ui.js';

// Same geometry as mark.svg, one <svg> per layer so each can print on its own.
const LAYERS = [
  { d: 'M6 32 11.22 29.1 24 36.2 36.78 29.1 42 32 24 42Z', fill: '#C8FF3D' },
  { d: 'M6 24 11.22 21.1 24 28.2 36.78 21.1 42 24 24 34Z', fill: '#EEF1F4', 'fill-opacity': '.5' },
  { d: 'M7.6 16 24 6.9 40.4 16 24 25.1Z', fill: 'none', stroke: '#EEF1F4', 'stroke-width': '2.4', 'stroke-linejoin': 'round' },
];
const END = 5700;

// Splits a name over lines and finds the largest size at which every line, and the button
// under it, still fits. A short name keeps the size in app.css and its last word on its own.
function balance(words, n) { // n lines, as even as possible
  if (n >= words.length) return words.map((w) => [w]);
  let best = null;
  const len = (l) => l.join(' ').length;
  const walk = (from, left, got) => {
    if (left === 1) { const all = [...got, words.slice(from)], most = Math.max(...all.map(len)), odd = all.reduce((a, l) => a + len(l) ** 2, 0); if (!best || most < best.most || (most === best.most && odd < best.odd)) best = { most, odd, all }; return; }
    for (let i = from + 1; i <= words.length - left + 1; i++) walk(i, left - 1, [...got, words.slice(from, i)]);
  };
  walk(0, n, []);
  return best.all;
}
export function nameLines(name, most = 4) {
  const words = name.trim().split(/\s+/).slice(0, 40), out = [];
  const natural = words.length > 1 ? [words.slice(0, -1), words.slice(-1)] : [words];
  out.push(natural);
  if (words.length <= 16) for (let n = 1; n <= Math.min(most, words.length); n++) out.push(balance(words, n));
  else out.push(Array.from({ length: most }, (_, i) => words.slice(Math.ceil((words.length * i) / most), Math.ceil((words.length * (i + 1)) / most))));
  return out.map((o) => o.map((l) => l.join(' ')));
}

const printed = (cls, ...kids) => h('span', { class: `pr ${cls}` }, h('span', { class: 'pr-win' }, h('span', { class: 'pr-in' }, ...kids)), h('i', { class: 'pr-scan' }));

export async function welcome({ name, cta, promise }) {
  const mark = h('div', { class: 'bm', 'aria-hidden': 'true' },
    LAYERS.map((a, i) => h('div', { class: `bm-l bm-${i}` }, printed('', s('svg', { viewBox: '0 0 48 48' }, s('path', a))))));
  const go = h('button', { class: 'btn lime big b-go', type: 'button' }, cta);
  const skip = h('button', { class: 'btn b-skip', type: 'button' }, 'Skip');
  const title = h('h1', { class: 'b-title', 'aria-label': `Welcome to ${name}` });
  const set = (list) => {
    title.replaceChildren(...['Welcome to', ...list].flatMap((t, i, all) => [printed(`t${i}`, t, i === all.length - 1 && h('i', { class: 'b-cur' })), ' ']));
    for (const el of title.children) el.setAttribute('aria-hidden', 'true');
  };
  const ways = nameLines(name);
  set(ways[0]);
  const box = h('div', { class: 'boot', tabindex: '-1', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Welcome' },
    h('div', { class: 'b-grid', 'aria-hidden': 'true' }),
    skip,
    h('div', { class: 'b-stage' }, mark,
      h('div', { class: 'b-copy' }, title,
        h('ul', { class: 'b-lines' },
          [promise, 'Tap, type or drop files. It saves as you go.', "Not sure? Skip it. We'll sort it out together."]
            .map((t, i) => h('li', { class: `l${i}` }, icon('tick'), t))),
        go)));
  document.body.append(box);
  const wide = () => [...title.querySelectorAll('.pr-in')].every((l) => l.scrollWidth <= title.clientWidth + 1);
  const roomy = () => wide() && box.scrollHeight <= box.clientHeight + 1; // sideways and down
  const fit = () => {
    title.style.fontSize = ''; title.classList.remove('wrap');
    set(ways[0]);
    if (roomy()) return;
    const top = parseFloat(getComputedStyle(title).fontSize);
    for (const fits of [roomy, wide]) { // a very low screen scrolls instead
      for (let size = top; size >= 26; size -= 2) {
        title.style.fontSize = `${size}px`;
        for (const way of ways) { set(way); if (fits()) return; }
      }
    }
    set([name]); title.classList.add('wrap'); // endless: let it wrap by itself
  };
  document.documentElement.classList.add('booting');

  return new Promise((resolve) => {
    let over = false, final = false, timer;
    const born = performance.now();
    const leave = () => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      removeEventListener('keydown', key, true);
      document.documentElement.classList.remove('booting');
      box.dispatchEvent(new Event('gone'));
      box.classList.add('out');
      setTimeout(() => box.remove(), reduced() ? 0 : 420);
      resolve();
    };
    const rest = () => { // the final frame: wait for the button
      final = true;
      box.classList.add('final');
      skip.hidden = true;
      if (!over) go.focus({ preventScroll: true });
    };
    const key = (e) => {
      if (e.key === 'Tab') { e.preventDefault(); (final ? go : skip).focus(); return; }
      if (e.repeat || performance.now() - born < 250) { if (e.key === 'Enter') e.preventDefault(); return; }
      if (e.key === 'Escape' || (e.key === 'Enter' && !final)) { e.preventDefault(); leave(); }
    };
    addEventListener('keydown', key, true);
    go.addEventListener('click', leave);
    box.addEventListener('click', () => { if (!final && performance.now() - born > 250) leave(); });
    const refit = () => { if (final) { box.classList.remove('play'); fit(); } };
    addEventListener('resize', refit);
    box.addEventListener('gone', () => removeEventListener('resize', refit));
    document.fonts.load('600 40px Geist').then(() => { if (!over && final) refit(); }, () => {});
    if (reduced()) { fit(); rest(); return; }
    box.focus({ preventScroll: true });
    const fonts = Promise.race([document.fonts.load('600 40px Geist'), new Promise((r) => setTimeout(r, 600))]);
    box.classList.add('hold');
    fonts.catch(() => {}).then(() => {
      if (over) return;
      fit();
      // Where the mark starts: the middle of the screen, larger than where it settles.
      const r = mark.getBoundingClientRect();
      const size = Math.min(innerWidth * 0.62, innerHeight * 0.44, 420);
      mark.style.setProperty('--dx', `${innerWidth / 2 - (r.left + r.width / 2)}px`);
      mark.style.setProperty('--dy', `${innerHeight / 2 - (r.top + r.height / 2)}px`);
      mark.style.setProperty('--ds', String(size / r.width));
      box.classList.remove('hold');
      box.classList.add('play');
      timer = setTimeout(rest, END);
    });
  });
}
