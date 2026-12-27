import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import zlib from 'node:zlib';
import { answerLines, galleryLines, linkOf, storeLines } from './form.js';

const mdEscape = s => s.replace(/&/g, '&amp;').replace(/[\\`*_{}[\]<>#|!~]/g, '\\$&')
  .replace(/^(\s*)([-+=])/, '$1\\$2').replace(/^(\s*\d+)([.)])/, '$1\\$2');
// Quote every cell; a leading ' stops spreadsheets running an answer as a formula.
const csvCell = s => `"${(/^\s*[=+\-@\t\r]/.test(s) ? "'" : '') + s.replace(/"/g, '""')}"`;

const size = n => (n < 1048576 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`);
const fileLine = f => `${f.name} (${size(f.size)})`;
/** Answers and files whose question has since been removed from the form. */
function removed({ form, files, retired }) {
  const slots = new Set(form.steps.flatMap(s => s.fields.map(f => f.id)));
  const bySlot = Map.groupBy(files.filter(f => !slots.has(f.slot)), f => f.slot);
  return [...retired.map(r => ({ ...r, lines: answerLines(r.value) })).filter(r => r.lines.length),
    ...[...bySlot].map(([id, list]) => ({ id, lines: list.map(fileLine) }))];
}

/** data = the admin overview object. Yields {step, field, lines} per question. */
function* questions({ form, answers, files, none, stores, samples }) {
  for (const step of form.steps) for (const field of step.fields) {
    let lines;
    if (field.type === 'files') {
      lines = files.filter(f => f.slot === field.id).map(fileLine);
      if (!lines.length && none[field.id]) lines = ["Doesn't have it"];
    } else if (field.type === 'stores') lines = storeLines(stores);
    else if (field.type === 'gallery') lines = galleryLines(answers[field.id]?.value, samples);
    else lines = answerLines(answers[field.id]?.value);
    yield { step, field, lines };
  }
}

export function toMarkdown(data) {
  const out = [`# ${mdEscape(data.form.client)}: ${mdEscape(data.form.title.toLowerCase())}`, '',
    data.submittedAt ? `Finished ${data.submittedAt}${data.changedSinceSubmit ? ' (changed since)' : ''}` : 'Not finished yet'];
  let last;
  for (const { step, field, lines } of questions(data)) {
    if (step !== last) out.push('', `## ${mdEscape(step.title)}`);
    last = step;
    out.push('', `### ${mdEscape(field.label)}`, '');
    if (!lines.length) out.push('_Skipped_');
    else if (typeof data.answers[field.id]?.value === 'string') out.push(lines.map(l => `> ${mdEscape(l)}`).join('  \n'));
    else out.push(...lines.map(l => `- ${mdEscape(l)}`));
  }
  const old = removed(data);
  if (old.length) out.push('', '## Questions we no longer ask', '', ...old.flatMap(r => r.lines.map(l => `- ${mdEscape(`${r.id}: ${l}`)}`)));
  if (data.later.length) out.push('', '## Ask before launch', '', ...data.later.map(l => `- ${mdEscape(l)}`));
  return out.join('\n') + '\n';
}

const PAGE_CSS = `
:root { color-scheme: light }
body { margin: 0 auto; max-width: 760px; padding: 40px 24px 80px; font: 16px/1.5 system-ui, sans-serif; color: #16181d; background: #fff }
h1 { font-size: 32px; line-height: 1.15; letter-spacing: -.03em; margin: 0 0 4px }
h2 { font-size: 20px; margin: 40px 0 4px; padding-bottom: 8px; border-bottom: 1px solid #c9ccd3 }
h3 { font-size: 14px; margin: 20px 0 4px; color: #565b66 }
p, ul { margin: 0 } ul { padding-left: 20px }
.text { white-space: pre-wrap } .text, li { overflow-wrap: anywhere }
.quiet { color: #565b66 } a { color: inherit }
.picks { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; padding: 0; margin: 8px 0; list-style: none }
.picks img { display: block; width: 100%; aspect-ratio: 4 / 5; object-fit: cover; object-position: top; border: 1px solid #c9ccd3; border-radius: 8px }
h2, h3 { break-after: avoid } li, .picks li { break-inside: avoid }
@media print { body { max-width: none; padding: 0; font-size: 11pt } .screen { display: none } }
@page { margin: 18mm }
`;
const PAGE_HASH = crypto.createHash('sha256').update(PAGE_CSS).digest('base64');
export const PAGE_CSP = `default-src 'none'; style-src 'sha256-${PAGE_HASH}'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

/** A page to read or print. No script, and every piece of text goes through esc. */
export function toHtml(data) {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  const list = lines => `<ul>${lines.map(l => `<li>${esc(l)}</li>`).join('')}</ul>`;
  const gallery = ({ picks = [], links = [], why = [] }) => {
    const shown = picks.map(id => data.samples.find(s => s.id === id) ?? { name: id });
    return (shown.length ? `<ul class="picks">${shown.map(s => `<li>${s.thumb ? `<img src="${esc(s.thumb)}" alt="">` : ''}${esc(s.name)}<br><span class="quiet">${esc(s.style)}</span></li>`).join('')}</ul>` : '')
      + (links.length ? `<ul>${links.map(l => {
        const url = linkOf(l.text);
        return `<li>${url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(l.text)}</a>` : esc(l.text)}${l.note ? ` <span class="quiet">${esc(l.note)}</span>` : ''}</li>`;
      }).join('')}</ul>` : '')
      + (why.length ? `<p>Likes: ${esc(why.join(', '))}</p>` : '');
  };
  const out = [];
  let last;
  for (const { step, field, lines } of questions(data)) {
    if (step !== last) out.push(`<h2>${esc(step.title)}</h2>`);
    last = step;
    const value = data.answers[field.id]?.value;
    out.push(`<h3>${esc(field.label)}</h3>`, !lines.length ? '<p class="quiet">Skipped</p>'
      : field.type === 'gallery' && [value?.picks ?? [], value?.links ?? [], value?.why ?? []].every(Array.isArray) ? gallery(value)
      : typeof value === 'string' ? `<p class="text">${esc(value)}</p>` : list(lines));
  }
  const old = removed(data);
  if (old.length) out.push('<h2>Questions we no longer ask</h2>', list(old.flatMap(r => r.lines.map(l => `${r.id}: ${l}`))));
  if (data.later.length) out.push('<h2>Ask before launch</h2>', list(data.later));
  const day = iso => new Date(iso).toLocaleDateString('en-ZA', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Johannesburg' });
  const state = !data.submittedAt ? 'Not finished yet' : `Finished ${day(data.submittedAt)}${data.changedSinceSubmit ? ', changed since' : ''}`;
  return `<!doctype html><html lang="en-ZA"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<title>${esc(data.form.client)}: website checklist</title><style>${PAGE_CSS}</style></head><body><h1>${esc(data.form.client)}</h1>`
    + `<p class="quiet">Website checklist. ${esc(state)}. ${data.progress.done} of ${data.progress.total} answered.</p>`
    + `<p class="quiet screen">To print or save as PDF, use your browser's Print.</p>${out.join('\n')}</body></html>`;
}

export function toCsv(data) {
  const rows = [['Step', 'Question', 'Answer', 'Last changed', 'By']];
  for (const { step, field, lines } of questions(data)) {
    const a = data.answers[field.id];
    rows.push([step.title, field.label, lines.join('\n'), a?.updatedAt ?? '', a?.updatedBy ?? '']);
  }
  for (const r of removed(data)) rows.push(['Questions we no longer ask', r.id, r.lines.join('\n'), r.updatedAt ?? '', r.updatedBy ?? '']);
  for (const label of data.later) rows.push(['Ask before launch', label, '', '', '']);
  return '\ufeff' + rows.map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

/** Names that are safe to unpack on Windows, macOS and Linux, and unique ignoring case. */
export function zipName(folder, name, taken) {
  const dot = name.lastIndexOf('.');
  let stem = name.slice(0, dot).replace(/[<>:"|?*/\\\u0000-\u001f]/g, '_').replace(/[. ]+$/, '') || 'file';
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(stem)) stem = '_' + stem;
  const ext = name.slice(dot);
  for (let n = 1; ; n++) {
    const end = (n > 1 ? ` (${n})` : '') + ext;
    // Most systems allow 255 bytes per name, and one Chinese character or emoji takes 3 or 4.
    let chars = [...stem], room = 240 - Buffer.byteLength(end);
    while (Buffer.byteLength(chars.join('')) > room) chars = chars.slice(0, -1);
    const full = `${folder}/${chars.join('').trimEnd()}${end}`;
    const key = full.normalize('NFC').toLowerCase();
    if (!taken.has(key)) { taken.add(key); return full; }
  }
}

/** Streams an uncompressed zip. entries: async iterable of {name, size, crc, date, body}. */
export async function* zipStream(entries) {
  const central = [];
  let offset = 0;
  for await (const { name, size, crc, date, body } of entries) {
    const n = Buffer.from(name), d = new Date(date);
    const time = d.getUTCHours() << 11 | d.getUTCMinutes() << 5 | d.getUTCSeconds() >> 1;
    const day = (d.getUTCFullYear() - 1980) << 9 | (d.getUTCMonth() + 1) << 5 | d.getUTCDate();
    const common = Buffer.alloc(26);
    [[20, 0], [0x800, 2], [0, 4], [time, 6], [day, 8]].forEach(([v, at]) => common.writeUInt16LE(v, at));
    common.writeUInt32LE(crc, 10); common.writeUInt32LE(size, 14); common.writeUInt32LE(size, 18);
    common.writeUInt16LE(n.length, 22);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    central.push(Buffer.concat([Buffer.from([0x50, 0x4b, 1, 2, 20, 0]), common, tail, n]));
    const local = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), common, n]);
    yield local;
    let sent = 0;
    for await (const chunk of body) { sent += chunk.length; yield chunk; }
    if (sent !== size) throw new Error('file changed while zipping');
    offset += local.length + size;
  }
  const dir = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length, 8); end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  yield dir; yield end;
}

const textEntry = (name, text) => {
  const b = Buffer.from(text);
  return { name, size: b.length, crc: zlib.crc32(b), date: Date.now(), body: [b] };
};
export async function* zipEntries(data, files) {
  yield textEntry('answers.md', toMarkdown(data));
  const taken = new Set(), missing = [];
  for (const f of data.files) {
    const row = files.get(f.id);
    let fh;
    try {
      if (!row) throw new Error('removed');
      fh = await fsp.open(files.pathOf(f.id));
      if ((await fh.stat()).size !== f.size) throw new Error('size');
    } catch { await fh?.close(); missing.push(f.name); continue; }
    try {
      yield { name: zipName(f.slot, f.name, taken), size: f.size, crc: row.crc, date: Date.parse(f.created_at), body: fh.createReadStream({ autoClose: false }) };
    } finally { await fh.close(); }
  }
  if (missing.length) yield textEntry('MISSING.txt', `These files could not be read or were removed while exporting:\n${missing.join('\n')}\n`);
}
