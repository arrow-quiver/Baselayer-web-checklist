import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeForm } from '../lib/form.js';
import { buildForm, checkForm } from '../lib/template.js';

const read = name => JSON.parse(fs.readFileSync(new URL(`../config/${name}`, import.meta.url)));
const template = read('template.json');
const FLAGS = ['premises', 'shop', 'till', 'age'];
const combos = Array.from({ length: 16 }, (_, n) => FLAGS.filter((_, i) => n & 1 << i));
const two = [{ name: 'North', address: '1 Main Rd', phone: '', email: '' }, { name: 'South' }];
const words = form => { const out = []; JSON.stringify(form, (k, v) => { if (typeof v === 'string' && !['id', 'type'].includes(k)) out.push(v); return v; }); return out.join('\n'); };

test('the flags offered are the four agreed ones', () => assert.deepEqual(template.flags.map(f => f.id), FLAGS));

for (const flags of combos) test(`template for [${flags}]`, () => {
  for (const locations of [[], two]) {
    const form = buildForm(template, { name: 'Acme & Sons', flags, locations });
    checkForm(form);
    const fields = form.steps.flatMap(s => s.fields), has = id => fields.some(f => f.id === id);
    assert.ok(fields.length <= 22 && fields.length >= 10, `${fields.length} questions`);
    assert.ok(form.minutes <= 15 && form.steps.reduce((n, s) => n + s.minutes, 0) <= form.minutes, `${form.minutes} minutes`);
    const text = words(form);
    assert.ok(!/\{|undefined/.test(text) && !/"(when|secs|optionsFrom|defaultFrom)":/.test(JSON.stringify(form)));
    assert.ok(!/vape|oasis|centurion/i.test(text));
    if (!flags.includes('till')) assert.ok(!/\btill\b/i.test(text), 'Till words');
    if (!flags.includes('shop')) assert.ok(!/\b(shops?|stores?|stock|carts?|checkout|orders?|buy(ers?)?|sells?|sold|courier|delivery|customers can pay)\b/i.test(text), text.match(/.*\b(shops?|stores?|stock|carts?|checkout|orders?|buy(ers?)?|sells?|sold|courier|delivery)\b.*/i)?.[0]);
    if (!flags.includes('shop') && !flags.includes('till')) assert.ok(!/\bproducts?\b/i.test(text), 'product words');
    if (!flags.includes('age')) assert.ok(!/\b18\b/.test(text));
    assert.equal(has('stores'), flags.includes('premises'));
    assert.ok(has('styles') && !['likes', 'mood', 'background', 'f_products'].some(has) && form.kind === (flags.includes('shop') ? 'shop' : 'service'));
    assert.equal(has('contact'), !flags.includes('premises'));
    assert.equal(has('offer'), !flags.includes('shop'));
    assert.equal(has('age_check'), flags.includes('age'));
    assert.equal(has('stock_from'), flags.includes('premises') && flags.includes('shop') && flags.includes('till') && locations.length > 1);
    if (has('stock_from')) assert.deepEqual(fields.find(f => f.id === 'stock_from').options, ['North', 'South', 'Not sure']);
    if (has('stores')) assert.deepEqual(fields.find(f => f.id === 'stores').default.map(s => s.name), locations.length ? ['North', 'South'] : ['']);
    // Every question accepts a sensible answer.
    const f = makeForm(form, () => true);
    for (const q of fields) {
      const value = { text: 'x', textarea: 'x', single: q.options?.[0], multi: q.options?.slice(0, 1), stores: q.default, slides: [{ headline: 'x' }], gallery: { picks: ['a'], links: [{ text: 'example.co.za' }], why: ['Colours'] } }[q.type];
      if (q.type !== 'files') f.validate(q.id, value); else f.validate(`none:${q.id}`, true);
    }
  }
});

test('the name is filled in as it is, and a snapshot shares nothing with the template', () => {
  const before = JSON.stringify(template);
  const form = buildForm(template, { name: "$& {client} O'Brien", flags: [] });
  assert.equal(form.steps[1].fields[0].options[0], "$& {client} O'Brien");
  form.steps[2].fields[2].options.push('changed');
  assert.equal(JSON.stringify(template), before);
});

test('the Vape Oasis form passes the same check, and the check does catch mistakes', () => {
  const vape = read('clients/vape-oasis.json');
  checkForm(vape);
  assert.ok(vape.kind === 'shop' && vape.minutes <= 15 && vape.steps.flatMap(s => s.fields).length <= 22);
  assert.throws(() => checkForm({ ...vape, steps: [...vape.steps, vape.steps[0]] }), /twice/);
  assert.throws(() => checkForm({ ...vape, steps: [] }));
});
