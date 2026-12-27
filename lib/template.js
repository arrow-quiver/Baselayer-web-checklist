import { HttpError, cleanLine, cleanName, nameKey } from './util.js';
import { STORE_KEYS } from './form.js';

const TYPES = ['files', 'text', 'textarea', 'single', 'multi', 'stores', 'slides', 'gallery'];
const bad = msg => { throw new HttpError(400, 'invalid', msg); };

/** Checks a finished form. Throws a plain Error, since a bad one is our mistake and not the user's. */
export function checkForm(form) {
  const fail = msg => { throw new Error(`Form problem: ${msg}`); };
  const filled = s => typeof s === 'string' && s.trim();
  if (!filled(form.title) || !(form.minutes > 0) || !form.steps?.length) fail('title, minutes and steps are needed');
  const seen = new Set();
  for (const s of form.steps) {
    if (!filled(s.id) || !filled(s.title) || !filled(s.talk) || !(s.minutes > 0) || !s.fields?.length) fail(`step ${s.id}`);
    for (const f of s.fields) {
      if (!/^\w{1,60}$/.test(f.id) || seen.has(f.id)) fail(`id ${f.id} is odd or used twice`);
      seen.add(f.id);
      if (!TYPES.includes(f.type) || !filled(f.label)) fail(`${f.id} needs a known type and a label`);
      if (['single', 'multi'].includes(f.type) && (!f.options?.length || !f.options.every(filled) || new Set(f.options).size !== f.options.length)) fail(`${f.id} options`);
      if (['text', 'textarea'].includes(f.type) && !(f.maxLength > 0)) fail(`${f.id} maxLength`);
      if (f.type === 'slides' && !(f.maxItems > 0)) fail(`${f.id} maxItems`);
      if (f.type === 'gallery' && !(f.maxPicks > 0 && f.maxLinks > 0 && f.why?.length)) fail(`${f.id} maxPicks, maxLinks or why`);
      if (f.type === 'stores' && (!f.default?.length || f.default.some(r => Object.keys(r).join() !== STORE_KEYS.join()))) fail(`${f.id} default rows`);
    }
  }
  if (!(form.later ?? []).every(filled)) fail('later');
  return form;
}

export function cleanLocations(list) {
  if (!Array.isArray(list)) bad('The locations should be a list.');
  if (list.length > 10) bad('Please keep it to 10 locations at most.');
  const seen = new Set(['not sure']);
  return list.map(loc => {
    if (!loc || typeof loc !== 'object') bad('One of the locations is not readable.');
    const row = Object.fromEntries(STORE_KEYS.map(k => [k, '']));
    for (const k of ['name', 'address', 'phone', 'email']) {
      if (loc[k] !== undefined && typeof loc[k] !== 'string') bad('One of the locations is not readable.');
      row[k] = k === 'name' ? cleanName(loc[k]) : cleanLine(loc[k] ?? '');
      if (row[k].length > 300) bad('Please keep each location box under 300 characters.');
    }
    if (!row.name || row.name.length > 100) bad('Each location needs a short name.');
    if (seen.has(nameKey(row.name))) bad('Each location needs a different name.');
    seen.add(nameKey(row.name));
    return row;
  });
}

/** Turns the template into one client's own form. The result never refers back to the template. */
export function buildForm(template, { name, flags = [], locations = [] }) {
  if (!Array.isArray(flags)) bad('The choices should be a list.');
  for (const f of flags) if (!template.flags.some(t => t.id === f)) bad(typeof f === 'string' ? `We don't know the choice "${cleanLine(f).slice(0, 40)}".` : 'The choices should be words.');
  const applies = ({ when = [] }) => [when].flat().every(w => (w[0] === '!' ? !flags.includes(w.slice(1)) : flags.includes(w)));
  const places = flags.includes('premises') ? cleanLocations(locations) : [];
  const fill = v => (typeof v === 'string' ? v.replaceAll('{client}', () => name)
    : Array.isArray(v) ? v.map(fill) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])) : v);
  let total = 90; // choosing a password and looking over the answers
  const steps = [];
  for (const { when, fields, ...step } of template.steps.filter(applies)) {
    let secs = 0;
    const kept = fields.filter(applies).map(({ when, secs: s, optionsFrom, defaultFrom, ...field }) => {
      // Pointless with one place to choose from.
      if (optionsFrom && places.length < 2) return null;
      secs += s;
      const out = fill(field);
      if (optionsFrom) out.options = [...places.map(p => p.name), 'Not sure'];
      if (defaultFrom) out.default = places.length ? places : [Object.fromEntries(STORE_KEYS.map(k => [k, '']))];
      return out;
    }).filter(Boolean);
    if (!kept.length) continue;
    total += secs;
    steps.push({ ...fill(step), minutes: Math.max(1, Math.round(secs / 60)), fields: kept });
  }
  return checkForm({
    client: name, kind: flags.includes('shop') ? 'shop' : 'service', title: template.title,
    minutes: Math.ceil(total * 1.1 / 60), // a little room for looking for files
    steps, later: template.later.filter(l => applies(l)).map(l => fill(l.label ?? l)),
  });
}
