// Merging two people's changes to a list of rows. Only when it is certain which row is which:
// anything else is a question for him, with both versions in full.
const CELL = {
  name: 'name', address: 'address', phone: 'phone', email: 'email', whatsapp: 'WhatsApp',
  weekday: 'Monday to Friday', saturday: 'Saturday', sunday: 'Sunday', confirmed: 'looks right',
  headline: 'text', link: 'link', dates: 'dates',
};
export const cellLabel = (key) => CELL[key] || key;
const text = (r) => JSON.stringify(Object.keys(r).sort().map((k) => (r[k] ?? '').trim()));

// Every row we started with is still in its place, at most reworded. A row that turns up in
// another place, or is gone, means something was removed: then positions prove nothing.
function inPlace(from, now) {
  if (now.length < from.length) return false;
  const a = from.map(text), b = now.map(text);
  return a.every((t, i) => b[i] === t || (!a.includes(b[i]) && !b.includes(t)));
}

// from = what both started with. Returns null when unsure, else { mine, theirs, clashes }:
// the merged list with each clash settled either way.
export function mergeRows(from, mine, theirs, max) {
  if (![from, mine, theirs].every(Array.isArray) || !inPlace(from, mine) || !inPlace(from, theirs)) return null;
  const a = [], b = [], clashes = [];
  from.forEach((o, i) => {
    const ra = {}, rb = {};
    for (const k of new Set([...Object.keys(theirs[i]), ...Object.keys(mine[i])])) {
      const was = o[k] ?? '', m = mine[i][k] ?? '', t = theirs[i][k] ?? '';
      if (m === t || t === was) ra[k] = rb[k] = m;
      else if (m === was) ra[k] = rb[k] = t;
      else { ra[k] = m; rb[k] = t; clashes.push({ row: i, key: k, name: theirs[i].name || mine[i].name || '', mine: m, theirs: t }); }
    }
    a.push(ra); b.push(rb);
  });
  // Slides have no name to tell them apart: two different wordings may be two different slides.
  if (clashes.some((c) => c.key === 'headline')) return null;
  // Added rows: the saved ones first, then his. The saved list stays a prefix, so the next
  // merge can tell again which row is which.
  const saved = theirs.slice(from.length), have = new Set(saved.map(text));
  const extra = [...saved, ...mine.slice(from.length).filter((r) => !have.has(text(r)))];
  if (from.length + extra.length > max) return null;
  return { mine: [...a, ...extra], theirs: [...b, ...extra], clashes };
}

// Rows that would disappear if he picked `kept`.
export const leftOut = (kept, other) => { const have = new Set((kept || []).map(text)); return (other || []).filter((r) => !have.has(text(r))); };

// The gallery: picks and links are sets, so two people adding or removing is no clash. Only two
// different notes on the same site are, or more than fits. Then he gets both versions in full.
const looks = (v) => ({ picks: v?.picks || [], links: v?.links || [], why: v?.why || [] });
export function mergeLooks(from, mine, theirs, { maxPicks = 6, maxLinks = 5 } = {}) {
  const [o, m, t] = [from, mine, theirs].map(looks);
  const set = (k) => { const gone = o[k].filter((x) => !m[k].includes(x)); return [...t[k].filter((x) => !gone.includes(x)), ...m[k].filter((x) => !o[k].includes(x) && !t[k].includes(x))]; };
  if ([o, m, t].some((v) => new Set(v.links.map((l) => l.text)).size !== v.links.length)) return null; // the same site twice: which is which?
  const at = (v, text) => v.links.find((l) => l.text === text), links = [];
  for (const text of new Set([...t.links, ...m.links].map((l) => l.text))) {
    const was = at(o, text), a = at(m, text), b = at(t, text);
    if (!a || !b) { // added by one of us, or removed by one: keep it only if it is new, or its note was changed since
      const kept = a || b;
      if (!was || (kept.note || '') !== (was.note || '')) links.push(kept);
      continue;
    }
    const [x, y, z] = [was, a, b].map((l) => l?.note || '');
    if (y !== z && y !== x && z !== x) return null;
    links.push({ text, note: y === x ? z : y });
  }
  const picks = set('picks');
  if (picks.length > maxPicks || links.length > maxLinks) return null;
  const all = { picks, links, why: set('why') };
  return { mine: all, theirs: all, clashes: [] };
}
