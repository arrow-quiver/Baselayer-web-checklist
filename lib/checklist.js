import path from 'node:path';
import { CHECKLIST } from './db.js';
import { ACCEPT, makeFiles } from './files.js';
import { isEmpty, makeForm, storeRows, withUrls } from './form.js';
import { HttpError, iso } from './util.js';

/** One client's checklist: its own database, its own files, its own copy of the questions. */
export function openChecklist(clientDir, formJson, cfg, disk, samples, pool) {
  const db = pool.open(path.join(clientDir, 'checklist.db'), CHECKLIST);
  db.meta('dirty'); // stops here if the folder is missing or damaged, before anything is created in it
  const picksOf = fieldId => {
    const row = db.get('SELECT value FROM answers WHERE id=?', fieldId), picks = row && JSON.parse(row.value)?.picks;
    return Array.isArray(picks) ? picks : [];
  };
  const form = makeForm(JSON.parse(formJson), (fieldId, sampleId) => samples.onOffer(sampleId) || picksOf(fieldId).includes(sampleId));
  const galleries = [...form.fields.values()].filter(f => f.type === 'gallery').map(f => f.id);
  /** Every gallery sample this client has picked right now. */
  const picks = () => known.picks ??= [...new Set(galleries.flatMap(picksOf))];
  // The staff list asks every client for these, so they are kept until something changes.
  let known = {};
  const touch = () => { known = {}; db.setMeta('dirty', 1); };
  const files = makeFiles(db, clientDir, cfg, disk, file => {
    db.run("UPDATE answers SET value='false', rev=rev+1 WHERE id=? AND value='true'", `none:${file.slot}`);
    touch();
  });

  const submitState = () => {
    const at = db.meta('submittedAt');
    return { submittedAt: iso(at), changedSinceSubmit: !!at && db.meta('dirty') === '1' };
  };
  /** full = with the extras only staff get. */
  function state(name, full) {
    const answers = {}, none = {}, retired = [];
    for (const r of db.all('SELECT * FROM answers')) {
      const value = JSON.parse(r.value);
      if (r.id.startsWith('none:')) { if (value) none[r.id.slice(5)] = true; continue; }
      if (!form.fields.has(r.id)) { retired.push({ id: r.id, value, updatedAt: iso(r.updated_at), updatedBy: r.updated_by }); continue; }
      answers[r.id] = { value: full ? withUrls(value) : value, rev: r.rev, ...(full && { updatedAt: iso(r.updated_at), updatedBy: r.updated_by }) };
    }
    return { form: { ...form.form, client: name }, ...(full && { retired }), answers, files: files.list(), none, ...submitState(),
      samples: galleries.length ? samples.forClient(form.form.kind, picks()) : [],
      limits: { fileMb: cfg.maxFile / 1048576, totalMb: cfg.maxTotal / 1048576, usedBytes: files.usedBytes() }, accept: ACCEPT };
  }
  function overview(name) {
    const all = state(name, true);
    const storesField = [...form.fields.values()].find(f => f.type === 'stores');
    const stores = storeRows(storesField, all.answers[storesField?.id]?.value);
    const isDone = f => f.type === 'files' ? all.none[f.id] || all.files.some(x => x.slot === f.id)
      : f.type === 'stores' ? stores.length > 0 && stores.every(r => r.status !== 'unconfirmed' && !r.missingHours.length)
      : !isEmpty(all.answers[f.id]?.value);
    const steps = form.form.steps.map(s => ({ id: s.id, title: s.title, total: s.fields.length,
      done: s.fields.filter(isDone).length }));
    const sum = k => steps.reduce((n, s) => n + s[k], 0);
    return { ...all, stores, later: form.later, progress: { done: sum('done'), total: sum('total'), steps } };
  }
  /** What the list of clients shows. */
  const summary = () => known.summary ??= summarise();
  function summarise() {
    const { progress: { done, total }, files: list, submittedAt, changedSinceSubmit } = overview('');
    const touched = db.get('SELECT MAX(t) t, COUNT(*) n FROM (SELECT updated_at t FROM answers UNION ALL SELECT created_at FROM files)');
    return { progress: { done, total }, files: list.length, finishedAt: submittedAt,
      status: changedSinceSubmit ? 'changed' : submittedAt ? 'finished' : touched.n ? 'in_progress' : 'not_started',
      lastActivity: iso(Math.max(touched.t ?? 0, Number(db.meta('submittedAt') ?? 0))) };
  }
  function submit() {
    known = {};
    db.tx(() => { db.setMeta('submittedAt', Date.now()); db.setMeta('dirty', 0); });
    return submitState();
  }
  function history(field) {
    const list = db.all('SELECT value,rev,at,by FROM answers_history WHERE field=? ORDER BY n DESC', field)
      .map(h => ({ value: withUrls(JSON.parse(h.value)), rev: h.rev, at: iso(h.at), by: h.by }));
    if (!list.length && !form.fields.has(field)) throw new HttpError(400, 'invalid', "We don't know that question.");
    return { field, history: list };
  }

  const sameValue = (id, value, json) => {
    try { return value !== undefined && JSON.stringify(form.validate(id, value)) === json; } catch { return false; }
  };
  function save(changes, user) {
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new HttpError(400, 'invalid', "We couldn't read that request.");
    const list = Object.entries(changes);
    if (list.length > 200) throw new HttpError(400, 'invalid', 'That is too many changes at once.');
    const saved = {}, conflicts = {}, invalid = Object.create(null);
    db.tx(() => {
      for (const [id, change] of list) {
        let value, prev;
        try {
          if (!change || typeof change !== 'object' || change.value === undefined) throw new HttpError(400, 'invalid', 'That answer is missing.');
          value = JSON.stringify(form.validate(id, change.value));
          prev = change.prev ?? [];
          if (!Array.isArray(prev) || prev.length > 5) throw new HttpError(400, 'invalid', "We couldn't read that change.");
        } catch (e) {
          if (!(e instanceof HttpError)) throw e;
          invalid[id] = e.message;
          continue;
        }
        const now = db.get('SELECT * FROM answers WHERE id=?', id) ?? { value: undefined, rev: 0 };
        const flag = id.startsWith('none:');
        // Stale, unless what's stored is this user's own earlier save that his page never heard back about.
        const stale = !flag && now.rev && (change.base ?? 0) !== now.rev
          && !(now.updated_by_id === user.id && prev.some(v => sameValue(id, v, now.value)));
        if (now.value === value) saved[id] = now.rev;
        else if (stale) conflicts[id] = { value: JSON.parse(now.value ?? 'null'), rev: now.rev };
        else {
          saved[id] = now.rev + 1;
          // One entry per burst of autosaves, plus one whenever an answer is wiped.
          const sameBurst = now.updated_by_id === user.id && Date.now() - now.updated_at < 5 * 60e3 && !isEmpty(JSON.parse(value));
          if (now.rev && !flag && !sameBurst && !isEmpty(JSON.parse(now.value))) {
            db.run('INSERT INTO answers_history(field,value,rev,at,by) VALUES(?,?,?,?,?)', id, now.value, now.rev, now.updated_at, now.updated_by);
            db.run('DELETE FROM answers_history WHERE field=? AND n<=(SELECT n FROM answers_history WHERE field=? ORDER BY n DESC LIMIT 1 OFFSET 200)', id, id);
          }
          db.run(`INSERT INTO answers(id,value,rev,updated_at,updated_by,updated_by_id) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value,
            rev=excluded.rev, updated_at=excluded.updated_at, updated_by=excluded.updated_by,
            updated_by_id=excluded.updated_by_id`, id, value, now.rev + 1, Date.now(), user.name, user.id);
          touch();
        }
      }
    });
    const bad = Object.keys(invalid);
    if (bad.length && bad.length === list.length) throw new HttpError(400, 'invalid', invalid[bad[0]], { invalid });
    return { saved, conflicts, ...(bad.length && { invalid }) };
  }
  return { db, form, files, touch, state, overview, summary, submit, history, save, picks, close: () => db.close() };
}
