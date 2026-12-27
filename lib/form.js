import { HttpError, cleanText } from './util.js';

const bad = msg => { throw new HttpError(400, 'invalid', msg); };
const str = (v, max, line) => {
  if (typeof v !== 'string') bad('That answer should be text.');
  if (v.length > max) bad(`Please keep this under ${max} characters.`);
  return line ? cleanText(v).replace(/[\r\n]+/g, ' ') : cleanText(v);
};
const rows = (v, max, limits) => {
  if (!Array.isArray(v)) bad('That answer should be a list.');
  if (v.length > max) bad(`Please keep this to ${max} at most.`);
  const keys = Object.keys(limits);
  return v.map(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) bad('One of the rows is not readable.');
    if (Object.keys(row).some(k => !keys.includes(k))) bad('One of the rows has a field we do not know.');
    return Object.fromEntries(keys.map(k => [k, str(Object.hasOwn(row, k) ? row[k] : '', limits[k], true)]));
  });
};

export const STORE_KEYS = ['name', 'address', 'phone', 'email', 'whatsapp', 'weekday', 'saturday', 'sunday', 'confirmed'];

/**
 * The address to open when the whole text is one web address or bare domain, else null. For staff to click;
 * nothing here, or anywhere else on the server, opens it.
 */
export function linkOf(text) {
  const t = String(text ?? '').trim(), full = /^https?:\/\//i.test(t);
  if (/[\s\\]/.test(t) || (!full && !/^([\p{L}\p{N}-]+\.)+\p{L}{2,}(:\d+)?([/?#].*)?$/u.test(t))) return null;
  const url = full ? t : `https://${t}`;
  try {
    const u = new URL(url);
    return u.username || u.password || !/[^.]\.[^.]/.test(u.hostname) ? null : url;
  } catch { return null; }
}
/** A gallery answer as staff see it: links that can be opened get a url. */
export const withUrls = v => (!Array.isArray(v?.links) ? v
  : { ...v, links: v.links.map(l => { const url = linkOf(l?.text); return url ? { ...l, url } : l; }) });

const VALIDATE = {
  text: (f, v) => str(v, f.maxLength ?? 300, true),
  textarea: (f, v) => str(v, f.maxLength ?? 3000),
  single(f, v) {
    if (f.other && v && typeof v === 'object' && Object.keys(v).join() === 'other') return { other: str(v.other, 200, true) };
    return v === '' || f.options.includes(v) ? v : bad('Please pick one of the options.');
  },
  multi(f, v) {
    if (!Array.isArray(v) || v.some(x => !f.options.includes(x)) || new Set(v).size !== v.length) bad('Please pick from the options.');
    if (f.max && v.length > f.max) bad(`Please pick up to ${f.max}.`);
    return v;
  },
  stores(f, v) {
    const list = rows(v, 10, Object.fromEntries(STORE_KEYS.map(k => [k, 300])));
    return list.every(r => ['', 'yes'].includes(r.confirmed)) ? list : bad('A store is either confirmed or not.');
  },
  gallery(f, v, canPick) {
    const list = (x, max, what) => (Array.isArray(x) && x.length <= max ? x : bad(`Please keep this to ${max} ${what} at most.`));
    if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(k => !['picks', 'links', 'why'].includes(k))) bad("We couldn't read that answer.");
    const picks = list(v.picks ?? [], f.maxPicks, 'samples'), why = list(v.why ?? [], f.why.length, 'reasons');
    if (new Set(picks).size !== picks.length || picks.some(id => typeof id !== 'string' || !canPick(f.id, id))) bad('One of those samples is no longer in the gallery.');
    if (new Set(why).size !== why.length || why.some(w => !f.why.includes(w))) bad('Please pick from the options.');
    const links = list(v.links ?? [], f.maxLinks, 'links').map(l => {
      if (!l || typeof l !== 'object' || Object.keys(l).some(k => !['text', 'note', 'url'].includes(k))) bad('One of the links is not readable.');
      return { text: str(l.text ?? '', 500, true), note: str(l.note ?? '', 200, true) };
    }).filter(l => l.text.trim() || l.note.trim());
    return { picks, links, why };
  },
  slides: (f, v) => rows(v, f.maxItems, { headline: 300, link: 1000, dates: 300 }),
};

/** canPick(fieldId, sampleId): may this client pick that gallery sample? */
export function makeForm({ later = [], ...form }, canPick = () => false) { // later: staff only, never part of what clients get
  const fields = new Map(form.steps.flatMap(s => s.fields.map(f => [f.id, f])));
  const isSlot = id => fields.get(id)?.type === 'files';
  return {
    form, later, fields, isSlot,
    /** Returns the cleaned value, or throws an HttpError with a plain sentence. */
    validate(id, value) {
      if (id.startsWith('none:') && isSlot(id.slice(5))) return typeof value === 'boolean' ? value : value === null ? false : bad('That should be on or off.');
      const f = fields.get(id);
      if (!f || f.type === 'files') bad("We don't know that question.");
      return value === null ? null : VALIDATE[f.type](f, value, canPick);
    },
  };
}

export const isEmpty = v => v === null || v === undefined || v === false ||
  (typeof v === 'string' ? !v.trim() : Array.isArray(v) ? v.every(isEmpty)
    : typeof v === 'object' ? (Array.isArray(v.picks) ? isEmpty([v.picks, v.links]) : Object.values(v).every(isEmpty)) : false);

const HOURS = ['weekday', 'saturday', 'sunday'];
/** Saved stores, or the prefilled ones, each with a status and the opening hours still missing. */
export function storeRows(field, value) {
  // The saved value may predate a change to the form, so don't trust its shape.
  const list = Array.isArray(value) ? value.filter(r => r && typeof r === 'object') : field?.default ?? [];
  return list.map(row => {
    const same = field.default.some(d => ['name', 'address', 'phone', 'email', 'whatsapp'].every(k => d[k] === row[k]));
    return { ...row, status: row.confirmed === 'yes' ? 'confirmed' : same ? 'unconfirmed' : 'edited',
      missingHours: HOURS.filter(k => isEmpty(row[k])) };
  });
}
const DAYS = { weekday: 'Monday to Friday', saturday: 'Saturday', sunday: 'Sunday and public holidays' };
const DETAIL = { phone: 'Phone', email: 'Email', whatsapp: 'WhatsApp', ...DAYS };
export const storeLines = stores => stores.map(({ status, missingHours, confirmed, name, address, ...row }) => {
  const head = [name, address].filter(v => !isEmpty(v)).join(', ');
  const details = Object.entries(row).filter(([, v]) => !isEmpty(v)).map(([k, v]) => `${DETAIL[k] ?? k} ${v}`);
  const state = { confirmed: 'Confirmed by the client', edited: 'Changed by the client', unconfirmed: 'Not confirmed yet' }[status];
  return [head, ...details, state, ...(missingHours.length ? [`Hours missing: ${missingHours.map(d => DAYS[d]).join(', ')}`] : [])].filter(Boolean).join(' · ');
});

/** Gallery picks by name, then his own links, then what he likes about them. */
export function galleryLines(value, samples) {
  const { picks = [], links = [], why = [] } = value && typeof value === 'object' ? value : {};
  if (![picks, links, why].every(Array.isArray)) return answerLines(value);
  return [
    ...picks.map(id => { const s = samples.find(x => x.id === id); return s ? `${s.name} (${id}${s.retired ? ', no longer offered' : ''})` : String(id); }),
    ...links.filter(l => l?.text || l?.note).map(l => [linkOf(l.text) ?? l.text, l.note].filter(Boolean).join(' : ')),
    ...(why.length ? [`Likes: ${why.join(', ')}`] : []),
  ];
}

/** One answer as plain text lines, for the exports. */
export function answerLines(value) {
  if (isEmpty(value)) return [];
  if (typeof value === 'string') return value.split(/\r\n|\r|\n/);
  if (!Array.isArray(value)) return [value.other === undefined ? JSON.stringify(value) : `Other: ${value.other}`];
  return value.filter(v => !isEmpty(v)).map(v => typeof v === 'string' ? v
    : Object.entries(v).filter(([, x]) => !isEmpty(x)).map(([k, x]) => `${k}: ${x}`).join('; '));
}

