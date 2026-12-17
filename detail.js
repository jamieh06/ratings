/* In-depth ratings: the whole show, each character, and each pair of characters, scored category by category.
   One global: window.Detail. It takes over the sheet's main pane (the sidebar stays), as Top Rated and the Diary do,
   and opens from "Rate in depth" on the show page.

   Scores are INTEGER TENTHS (87 = 8.7), 0..100, as everywhere else in the app; a category with no score is simply absent.
   Kept in this browser under 'tvr.detail', one document per show:
     { name, at (ISO, the latest change), scores {category: tenths}, notes {category: text}, picks {category: character id},
       chars [{ id, name, actor, photo, scores {}, notes {}, ep {s, e} | null }], pairs { 'idA|idB': tenths } }
   Sync: the whole document of a show travels, the newer 'at' wins (server functions tv_app_detail and tv_app_detail_write,
   TV Ratings/bridge/2026-12-17-detail-ratings.sql). Until that is run on the server the calls fail quietly and the
   ratings stay in this browser. Export and Import carry them as rows of kind 'detail'.

   First episode, last episode, best episode and best season are NOT categories: they are read from the ratings store
   and shown on the Show tab, ready for the formula that will turn all of this into one score. */
(function () {
  'use strict';
  const App = window.App, R = window.Ratings, T = window.TMDB;
  const sheet = document.querySelector('.sheet'), pane = document.querySelector('.pane');
  if (!App || !App.sections || !R || !sheet || !pane) return;
  const esc = App.esc, fmt = App.fmt;
  const $ = (s, r = document) => r.querySelector(s);
  const bs = v => { const b = v == null ? null : App.band(v); return b ? `--b:var(--band-${b.key});--bf:${b.ink}` : ''; };
  const mean = a => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : null);

  /* ---------- the categories ----------
     extra: 'char' = you click which character it is; 'text' = you write what you mean; 'episode' = you choose the episode */
  const c = (key, label, extra, hint) => ({ key, label, extra: extra || null, hint: hint || '' });
  const SHARED = {
    story: c('story', 'Story'), introduction: c('introduction', 'Introduction'), conclusion: c('conclusion', 'Conclusion'),
    consistency: c('consistency', 'Consistency'),
    best_arc: c('best_arc', 'Best arc', 'text', 'Which arc?'), overall_arcs: c('overall_arcs', 'Overall arcs'),
    development: c('development', 'Development'),
    highest_peak: c('highest_peak', 'Highest peak', 'text', 'Which moment?'), peaks: c('peaks', 'Peaks'),
    main_dynamic: c('main_dynamic', 'Main dynamic', 'text', 'Which dynamic?'), dynamics: c('dynamics', 'Dynamics'),
    depth: c('depth', 'Depth'), complexity: c('complexity', 'Complexity'),
    main_theme: c('main_theme', 'Main theme', 'text', 'Which theme?'), overall_themes: c('overall_themes', 'Overall themes'),
    symbolism: c('symbolism', 'Symbolism'), quotes: c('quotes', 'Quotes'),
    emotion: c('emotion', 'Emotion'), personal_impact: c('personal_impact', 'Personal impact'),
  };
  const S = SHARED;
  const SHOW_GROUPS = [
    ['Story', [S.story, c('plot', 'Plot'), S.introduction, S.conclusion, c('buildup', 'Buildup'), c('payoff', 'Payoff'),
      c('plot_twists', 'Plot twists'), c('pacing', 'Pacing'), S.consistency, c('world_building', 'World building')]],
    ['Arcs and peaks', [S.best_arc, S.overall_arcs, S.development, S.highest_peak, S.peaks]],
    ['Characters', [c('protagonist', 'Protagonist', 'char'), c('deuteragonist', 'Deuteragonist', 'char'), c('tritagonist', 'Tritagonist', 'char'),
      c('antagonist', 'Antagonist', 'char'), c('side_cast', 'Side cast'), S.main_dynamic, S.dynamics, S.depth, S.complexity]],
    ['Themes', [S.main_theme, S.overall_themes, S.symbolism, c('parallels', 'Parallels'), S.quotes]],
    ['Craft', [c('main_performance', 'Main performance', 'char'), c('overall_performance', 'Overall performance'),
      c('cinematography', 'Cinematography'), c('execution', 'Execution')]],
    ['For you', [S.emotion, S.personal_impact, c('enjoyment', 'Enjoyment')]],
  ];
  const CHAR_GROUPS = [
    ['Story', [S.story, S.introduction, S.conclusion, c('backstory', 'Backstory'), c('goals', 'Goals'), S.consistency]],
    ['Arcs and peaks', [S.best_arc, S.overall_arcs, S.development, S.highest_peak, S.peaks, c('best_episode', 'Best episode', 'episode')]],
    ['Character', [S.depth, S.complexity, c('internal_conflict', 'Internal conflict'), c('external_conflict', 'External conflict'),
      c('worldview', 'Worldview'), c('self_view', 'Self-view'), S.main_dynamic, S.dynamics]],
    ['Themes', [S.main_theme, S.overall_themes, S.symbolism, S.quotes]],
    ['Performance', [c('performance', 'Performance'), c('dialogues', 'Dialogues'), c('monologues', 'Monologues')]],
    ['For you', [S.emotion, S.personal_impact]],
  ];
  const flat = groups => groups.flatMap(g => g[1]);
  const SHOW_CATS = flat(SHOW_GROUPS), CHAR_CATS = flat(CHAR_GROUPS);
  const keysOf = list => new Set(list.map(x => x.key));
  const SHOW_KEYS = keysOf(SHOW_CATS), CHAR_KEYS = keysOf(CHAR_CATS);

  /* ---------- the store ---------- */
  const KEY = 'tvr.detail', MAX_CHARS = 200, MAX_PAIRS = 2000;
  const isTenths = v => Number.isInteger(v) && v >= 0 && v <= 100;
  const str = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
  const isId = v => typeof v === 'string' && /^[a-z0-9]{4,16}$/.test(v);
  const pairKey = (a, b) => (a < b ? a + '|' + b : b + '|' + a);
  function cleanScores(o, keys) { const out = {}; if (o && typeof o === 'object') for (const k of keys) if (isTenths(o[k])) out[k] = o[k]; return out; }
  function cleanNotes(o, keys) { const out = {}; if (o && typeof o === 'object') for (const k of keys) { const t = str(o[k], 200); if (t) out[k] = t; } return out; }
  // Anything read from storage, a file or the server goes through here: what is not shaped right is dropped, never trusted.
  function norm(d) {
    if (!d || typeof d !== 'object') return null;
    const at = typeof d.at === 'string' && isFinite(Date.parse(d.at)) ? new Date(Date.parse(d.at)).toISOString() : '';
    const out = { name: str(d.name, 200), at, scores: cleanScores(d.scores, SHOW_KEYS), notes: cleanNotes(d.notes, SHOW_KEYS), picks: {}, chars: [], pairs: {} };
    const ids = new Set();
    for (const ch of Array.isArray(d.chars) ? d.chars.slice(0, MAX_CHARS) : []) {
      if (!ch || !isId(ch.id) || ids.has(ch.id) || !str(ch.name, 120)) continue;
      ids.add(ch.id);
      const ep = ch.ep && Number.isInteger(ch.ep.s) && Number.isInteger(ch.ep.e) && ch.ep.s >= 0 && ch.ep.s <= 200 && ch.ep.e >= 1 && ch.ep.e <= 5000 ? { s: ch.ep.s, e: ch.ep.e } : null;
      out.chars.push({ id: ch.id, name: str(ch.name, 120), actor: str(ch.actor, 120), photo: /^\/[\w.-]+$/.test(ch.photo || '') ? ch.photo : '',
        scores: cleanScores(ch.scores, CHAR_KEYS), notes: cleanNotes(ch.notes, CHAR_KEYS), ep });
    }
    if (d.picks && typeof d.picks === 'object') for (const k of SHOW_KEYS) if (ids.has(d.picks[k])) out.picks[k] = d.picks[k];
    if (d.pairs && typeof d.pairs === 'object') {
      for (const k of Object.keys(d.pairs).slice(0, MAX_PAIRS)) {
        const [a, b] = k.split('|');
        if (ids.has(a) && ids.has(b) && a !== b && k === pairKey(a, b) && (d.pairs[k] === null || isTenths(d.pairs[k]))) out.pairs[k] = d.pairs[k];
      }
    }
    return out;
  }
  const blank = () => ({ name: '', at: '', scores: {}, notes: {}, picks: {}, chars: [], pairs: {} });
  const isEmpty = d => !d || (!Object.keys(d.scores).length && !Object.keys(d.notes).length && !d.chars.length);

  let db = {}, persistent = true;
  function load() {
    db = {};
    let raw = null;
    try { raw = localStorage.getItem(KEY); } catch (e) { persistent = false; return; }
    if (raw == null) return;
    try {
      const o = JSON.parse(raw);
      if (!o || o.v !== 1 || !o.shows || typeof o.shows !== 'object') throw new Error('shape');
      for (const id of Object.keys(o.shows)) { const d = /^\d+$/.test(id) ? norm(o.shows[id]) : null; if (d) db[id] = d; }
    } catch (e) {   // unreadable: keep a copy before anything is written over it
      try { localStorage.setItem(KEY + '.corrupt-' + Date.now(), raw); } catch (x) { persistent = false; }
    }
  }
  function persist() {
    if (!persistent) return false;
    try { localStorage.setItem(KEY, JSON.stringify({ v: 1, shows: db })); return true; } catch (e) { return false; }
  }
  const listeners = [];
  function emit(ev) { listeners.slice().forEach(fn => { try { fn(ev); } catch (e) {} }); }
  let lastAt = 0;
  function stamp() { let t = Date.now(); if (t <= lastAt) t = lastAt + 1; lastAt = t; return new Date(t).toISOString(); }
  const get = id => db[id] || blank();
  // every change goes through here: one write, one new 'at', one event
  function mutate(id, name, fn) {
    const d = db[id] || blank();
    fn(d);
    d.at = stamp();
    if (name) d.name = String(name).slice(0, 200);
    db[id] = d;
    const ok = persist();
    emit({ type: 'set', id: +id });
    syncSoon();
    return ok;
  }
  function restore(id, json) { db[id] = norm(JSON.parse(json)) || blank(); db[id].at = stamp(); persist(); emit({ type: 'set', id: +id }); syncSoon(); }
  load();
  try {
    addEventListener('storage', e => { if (e.key === KEY) { load(); emit({ type: 'external' }); } });   // another tab wrote
  } catch (e) {}

  /* ---------- export / import (rows of kind 'detail' in the ratings file) ---------- */
  function exportRows() { return Object.keys(db).filter(id => !isEmpty(db[id])).map(id => ({ kind: 'detail', tmdb_id: +id, show_name: db[id].name, doc: db[id] })); }
  // newer 'at' wins, as in sync; returns how many shows were taken
  function importRows(rows) {
    let n = 0;
    for (const r of rows || []) {
      const id = r && Number.isInteger(r.tmdb_id) && r.tmdb_id > 0 ? String(r.tmdb_id) : null, d = id && norm(r.doc);
      if (!d || isEmpty(d) || (db[id] && db[id].at >= d.at)) continue;
      if (!d.at) d.at = stamp();
      db[id] = d; n++;
    }
    if (n) { persist(); emit({ type: 'import' }); syncSoon(); }
    return n;
  }

  /* ---------- sync: a show's whole document, the newer one wins ---------- */
  let syncTimer = 0, syncing = false;
  function syncSoon(ms) { clearTimeout(syncTimer); syncTimer = setTimeout(syncNow, ms == null ? 1500 : ms); }
  async function syncNow() {
    const Sy = window.Sync;
    if (!Sy || !Sy.rpc || syncing || Sy.status().state === 'off') return;
    syncing = true;
    try {
      const server = await Sy.rpc('tv_app_detail');
      if (!Array.isArray(server)) return;
      const remote = new Map();
      for (const r of server) { const d = r && norm(r.doc); if (d && Number.isInteger(r.tmdb_id)) remote.set(String(r.tmdb_id), d); }
      const put = [];
      let took = false;
      for (const id of new Set([...Object.keys(db), ...remote.keys()])) {
        const L = db[id] || null, Sv = remote.get(id) || null;
        if (Sv && (!L || Sv.at > L.at)) { db[id] = Sv; took = true; }
        else if (L && !isEmpty(L) && (!Sv || L.at > Sv.at)) put.push({ tmdb_id: +id, doc: L });
      }
      if (took) { persist(); emit({ type: 'remote' }); }
      if (put.length) await Sy.rpc('tv_app_detail_write', { p_docs: put });
    } catch (e) { /* signed out, offline, or the server side isn't set up yet: the ratings stay here and go up later */ }
    finally { syncing = false; }
  }
  if (window.Sync && Sync.on) Sync.on(st => { if (st.state === 'ok') syncSoon(300); });

  /* ---------- the panel ---------- */
  const desk = matchMedia('(min-width: 1024px) and (min-height: 620px)');
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const ui = { open: false, id: null, tab: 'show', char: null, cast: [], castFor: null, ref: { show: 'all', char: 'all' } };
  try { const o = JSON.parse(localStorage.getItem('tvr.detail.ref')); if (o && typeof o.show === 'string' && typeof o.char === 'string') ui.ref = { show: o.show, char: o.char }; } catch (e) {}
  let root, body, subEl, titleEl;
  const showData = () => (App.showData ? App.showData(ui.id) : null);
  const showName = () => (showData() && showData().name) || get(ui.id).name || `Show ${ui.id}`;
  const doc = () => get(ui.id);
  const charOf = id => doc().chars.find(x => x.id === id) || null;
  const initials = name => name.split(/\s+/).map(w => w[0] || '').join('').slice(0, 2).toUpperCase();
  const newId = () => { let s; do { s = Math.random().toString(36).slice(2, 10); } while (!isId(s) || charOf(s)); return s; };
  const avatar = ch => `<span class="dx-ava ph">${App.img(ch.photo || null, 'poster', 'small', initials(ch.name))}</span>`;
  const rated = (scores, cats) => cats.map(x => scores[x.key]).filter(v => v != null);

  function build() {
    if (root) return;
    root = document.createElement('section');
    root.className = 'detail'; root.hidden = true; root.setAttribute('aria-labelledby', 'dx-title');
    root.innerHTML = `<header class="dx-top"><button class="tp-back" type="button" data-dx="back" aria-label="Back to the show"><svg class="ic" aria-hidden="true"><use href="#i-chev-l"></use></svg><span>Show</span></button>`
      + `<div class="dx-titles"><h2 class="dx-h" id="dx-title" tabindex="-1"></h2><p class="dx-sub" role="status"></p></div></header>`
      + `<div class="dx-tabs"><div class="seg dx-seg" role="radiogroup" aria-label="What to rate">`
      + [['show', 'Show'], ['chars', 'Characters'], ['pairs', 'Character pairs']].map(([k, l]) => `<button class="seg__btn" type="button" role="radio" aria-checked="false" data-tab="${k}">${l}</button>`).join('')
      + `</div></div><div class="dx-scroll"></div>`;
    pane.append(root);
    body = $('.dx-scroll', root); subEl = $('.dx-sub', root); titleEl = $('#dx-title', root);
    root.addEventListener('click', onClick);
    root.addEventListener('change', onChange);
    root.addEventListener('keydown', onKey);
    root.addEventListener('submit', e => { e.preventDefault(); const f = e.target; if (f.matches('.dx-add')) addChar(f.elements.name.value); if (f.matches('.dx-addpair')) addPair(f.elements.a.value, f.elements.b.value); });
  }

  /* ----- one score row: the name (and what it refers to), 0 to 10, and a box for a decimal ----- */
  function row(scope, key, label, v, extraHtml, refs) {
    const whole = v != null && v % 10 === 0, near = v == null ? -1 : Math.min(10, Math.floor(v / 10));
    let picks = '';
    for (let i = 0; i <= 10; i++) {
      const on = whole && v / 10 === i, ring = !whole && i === near;
      picks += `<button class="dx-pick${ring ? ' is-near' : ''}" type="button" role="radio" tabindex="-1" aria-checked="${on}" data-v="${i}"${on || ring ? ` style="${bs(v)}"` : ''}>${i}</button>`;
    }
    return `<div class="dx-row" data-scope="${scope}" data-key="${esc(key)}">`
      + `<div class="dx-lab"><span class="dx-name">${label}</span>${extraHtml || ''}</div>`
      + `<div class="dx-picks" role="radiogroup" aria-label="${esc(label.replace(/<[^>]+>/g, ''))}: quick pick 0 to 10">${picks}</div>`
      + `<div class="dx-refs">${refs || ''}</div>`
      + `<input class="dx-num${v == null ? '' : ' has-v'}" type="text" inputmode="decimal" autocomplete="off" placeholder="?" value="${v == null ? '' : fmt(v)}" style="${bs(v)}" aria-label="${esc(label.replace(/<[^>]+>/g, ''))} score, 0 to 10, like 8.7">`
      + `</div>`;
  }
  function charSelect(cat, cur) {
    const d = doc();
    return `<label class="dx-pickwrap"><span class="visually-hidden">Which character is the ${esc(cat.label.toLowerCase())}</span><select class="dx-sel" data-pick="${cat.key}">`
      + `<option value="">${d.chars.length ? 'Choose who…' : 'No characters yet'}</option>`
      + d.chars.map(ch => `<option value="${ch.id}"${ch.id === cur ? ' selected' : ''}>${esc(ch.name)}</option>`).join('')
      + castOptions() + `<option value="__add">Someone else…</option></select></label>`;
  }
  // the cast you haven't added yet: choosing one adds the character and picks them in one go
  function castOptions() {
    const have = new Set(doc().chars.map(x => x.name.toLowerCase())), rest = ui.cast.filter(x => !have.has(x.name.toLowerCase())).slice(0, 30);
    return rest.length ? `<optgroup label="From the cast">${rest.map(x => `<option value="cast:${esc(x.name)}">${esc(x.name)}</option>`).join('')}</optgroup>` : '';
  }
  function epSelect(ch) {
    const sh = showData(), cur = ch.ep ? ch.ep.s + '-' + ch.ep.e : '';
    let opts = '<option value="">Choose the episode…</option>', found = !cur;
    for (const se of (sh && sh.seasons) || []) {
      opts += `<optgroup label="Season ${se.n}">` + se.eps.map(x => {
        const v = se.n + '-' + x.e; if (v === cur) found = true;
        return `<option value="${v}"${v === cur ? ' selected' : ''}>S${se.n}E${x.e}${x.title ? ' · ' + esc(x.title) : ''}</option>`;
      }).join('') + '</optgroup>';
    }
    if (!found) opts += `<option value="${cur}" selected>S${ch.ep.s}E${ch.ep.e}</option>`;
    return `<label class="dx-pickwrap"><span class="visually-hidden">Which episode is ${esc(ch.name)}'s best</span><select class="dx-sel" data-ep>${opts}</select></label>`;
  }
  function extra(cat, holder, ch) {
    if (cat.extra === 'text') return `<input class="dx-note" type="text" maxlength="200" autocomplete="off" data-note="${cat.key}" placeholder="${esc(cat.hint)}" value="${esc(holder.notes[cat.key] || '')}" aria-label="${esc(cat.label)}: ${esc(cat.hint)}">`;
    if (cat.extra === 'char') return charSelect(cat, holder.picks[cat.key] || '');
    if (cat.extra === 'episode') return epSelect(ch);
    return '';
  }
  const groupsHtml = (groups, scope, holder, ch) => {
    const refs = scope === 'show' ? showRefs() : charRefs(), sel = ui.ref[scope];
    return groups.map(([title, cats]) =>
      `<section class="dx-group"><h3 class="dx-gh">${title}</h3>${cats.map(cat => row(scope, cat.key, esc(cat.label), holder.scores[cat.key] ?? null, extra(cat, holder, ch), refChips(cat, refs, sel, scope === 'show' ? ownRefs(cat) : []))).join('')}</section>`).join('');
  };

  /* ----- a point of reference: what you gave the same category elsewhere (other shows; other characters) ----- */
  const short = name => name.replace(/^The /, '').split(/\s+/).map(w => w[0] || '').join('').slice(0, 3).toUpperCase();
  function showRefs() {
    return Object.keys(db).filter(id => +id !== ui.id && Object.keys(db[id].scores).length).map(id => {
      const d = db[id], who = k => (d.chars.find(x => x.id === d.picks[k]) || {}).name || '';
      return { key: 's' + id, name: d.name || `Show ${id}`, sub: '', scores: d.scores, at: d.at, says: k => d.notes[k] || who(k) };
    }).sort((a, b) => (a.at < b.at ? 1 : -1));
  }
  function charRefs() {
    const out = [];
    for (const id of Object.keys(db)) for (const ch of db[id].chars) {
      if ((+id === ui.id && ch.id === ui.char) || !Object.keys(ch.scores).length) continue;
      out.push({ key: 'c' + id + '-' + ch.id, name: ch.name, sub: db[id].name || '', scores: ch.scores, at: db[id].at, here: +id === ui.id,
        says: k => ch.notes[k] || (k === 'best_episode' && ch.ep ? `S${ch.ep.s}E${ch.ep.e}` : '') });
    }
    return out.sort((a, b) => (b.here - a.here) || (a.at < b.at ? 1 : -1));
  }
  /* on the Show tab: what this show's own characters got for the matching category, so the two stay consistent */
  const ROLE_KEYS = ['protagonist', 'deuteragonist', 'tritagonist', 'antagonist'];
  function ownRefs(cat) {
    const d = doc(), out = [], shared = new Set(CHAR_CATS.map(x => x.key));
    const add = (ch, v, what) => { if (ch && v != null) out.push({ name: ch.name, v, what }); };
    const picked = k => d.chars.find(x => x.id === d.picks[k]);
    if (ROLE_KEYS.includes(cat.key)) { const ch = picked(cat.key); add(ch, ch ? charFormula(ch).v : null, 'formula score'); if (out[0]) out[0].two = true; }
    else if (cat.key === 'main_performance') { const ch = picked(cat.key); add(ch, ch ? ch.scores.performance : null, 'Performance'); }
    else if (cat.key === 'overall_performance') d.chars.forEach(ch => add(ch, ch.scores.performance, 'Performance'));
    else if (shared.has(cat.key)) d.chars.forEach(ch => add(ch, ch.scores[cat.key], ch.notes[cat.key] || cat.label));
    return out.sort((a, b) => b.v - a.v);
  }
  function refChips(cat, refs, sel, own) {
    if (sel === 'none') return '';
    own = own || [];
    const ownMore = own.length > 3 ? own.length - 2 : 0, ownShown = ownMore ? own.slice(0, 2) : own;
    const ownHtml = ownShown.map(r => { const n = r.two ? fmt2(r.v) : fmt(r.v), full = `${r.name}, this show: ${n} · ${r.what}`;
      return `<span class="dx-ref dx-ref--own" title="${esc(full)}" aria-label="${esc(full)}"><span class="dx-ref__n" aria-hidden="true">${esc(short(r.name))}</span><span class="score" style="${bs(r.v)}" aria-hidden="true">${n}</span></span>`; }).join('')
      + (ownMore ? `<span class="dx-ref dx-ref--own dx-ref--more" title="${esc(own.slice(2).map(r => r.name + ' ' + fmt(r.v)).join(', '))}">+${ownMore}</span>` : '');
    if (!refs.length) return ownHtml;
    return ownHtml + otherChips(cat, refs, sel, own.length ? 3 : 5);
  }
  function otherChips(cat, refs, sel, cap) {
    const one = sel !== 'all' && refs.some(r => r.key === sel);
    let list = (one ? refs.filter(r => r.key === sel) : refs).filter(r => r.scores[cat.key] != null);
    if (!one) list = list.slice().sort((a, b) => b.scores[cat.key] - a.scores[cat.key]);
    const more = list.length > cap ? list.length - (cap - 1) : 0;
    if (more) list = list.slice(0, cap - 1);
    return list.map(r => {
      const v = r.scores[cat.key], said = r.says(cat.key), full = `${r.name}${r.sub ? ' (' + r.sub + ')' : ''}: ${fmt(v)}${said ? ' · ' + said : ''}`;
      return `<span class="dx-ref" title="${esc(full)}" aria-label="${esc(full)}"><span class="dx-ref__n" aria-hidden="true">${esc(short(r.name))}</span><span class="score" style="${bs(v)}" aria-hidden="true">${fmt(v)}</span></span>`;
    }).join('') + (more ? `<span class="dx-ref dx-ref--more" title="${more} more">+${more}</span>` : '');
  }
  function refPicker(scope) {
    const refs = scope === 'show' ? showRefs() : charRefs();
    if (!refs.length) return '';
    const sel = ui.ref[scope], cur = sel === 'none' || refs.some(r => r.key === sel) ? sel : 'all';
    return `<label class="dx-cmp"><span class="dx-cmp__lab">Compare with</span><select class="dx-sel" data-ref="${scope}">`
      + `<option value="all"${cur === 'all' ? ' selected' : ''}>${scope === 'show' ? 'All your rated shows' : 'All your rated characters'}</option>`
      + refs.map(r => `<option value="${r.key}"${cur === r.key ? ' selected' : ''}>${esc(r.name)}${r.sub ? ' · ' + esc(r.sub) : ''}</option>`).join('')
      + `<option value="none"${cur === 'none' ? ' selected' : ''}>Nothing</option></select></label>`;
  }

  /* ----- what your episode and season scores already say (not categories; kept for the formula) ----- */
  function autoVals(id) {
    const sh = App.showData ? App.showData(id) : null, rows = R.forShow(id);
    const ep = new Map(), se = new Map();
    for (const r of rows) { if (r.kind === 'episode') ep.set(r.season + ':' + r.episode, r); else if (r.kind === 'season') se.set(r.season, r.tenths); }
    const seasons = ((sh && sh.seasons) || []).filter(s => s.n >= 1);
    const epAt = (se_, x) => { if (!se_ || !x) return { v: null, text: 'Not known yet' }; const r = ep.get(se_.n + ':' + x.e); return { v: r ? r.tenths : null, text: `S${se_.n}E${x.e}${x.title ? ' · ' + x.title : ''}` }; };
    const lastSe = seasons[seasons.length - 1];
    let best = null;
    for (const r of rows) if (r.kind === 'episode' && r.season >= 1 && (!best || r.tenths > best.tenths)) best = r;
    let bestSe = null;
    for (const s of seasons) {
      const own = se.get(s.n), avg = own != null ? null : mean(s.eps.map(x => ep.get(s.n + ':' + x.e)).filter(Boolean).map(r => r.tenths));
      const v = own != null ? own : avg;
      if (v != null && (!bestSe || v > bestSe.v || (v === bestSe.v && own != null && !bestSe.own))) bestSe = { n: s.n, v, own: own != null };
    }
    return {
      first_episode: epAt(seasons[0], seasons[0] && seasons[0].eps[0]),
      last_episode: epAt(lastSe, lastSe && lastSe.eps[lastSe.eps.length - 1]),
      best_episode: { v: best ? best.tenths : null, text: best ? `S${best.season}E${best.episode}${best.episode_name ? ' · ' + best.episode_name : ''}` : 'No episode rated yet' },
      best_season: { v: bestSe ? bestSe.v : null, text: bestSe ? `Season ${bestSe.n} · ${bestSe.own ? 'your season score' : 'average of its rated episodes'}` : 'No season rated yet' },
    };
  }
  function autoHtml() {
    const a = autoVals(ui.id);
    const tile = (lab, x) => `<div class="dx-auto__item"><span class="score" style="${bs(x.v)}">${fmt(x.v)}</span><span class="dx-auto__txt"><span class="dx-auto__lab">${lab}</span><span class="dx-auto__what">${esc(x.text)}</span></span></div>`;
    return `<h3 class="dx-gh">From your episode and season scores</h3><div class="dx-auto__grid">`
      + tile('First episode', a.first_episode) + tile('Last episode', a.last_episode) + tile('Best episode', a.best_episode) + tile('Best season', a.best_season)
      + `</div><p class="dx-hint">These four aren't scored here. They come from the scores you already give and make up ${EP_POINTS} of the formula's 100 points.</p>`;
  }

  /* ----- the formula: one score for a show, one for a character -----
     A weighted mean of whatever is rated (a power mean that favours peaks, see PEAK below): every variable has points, a full set adds up to 100, an unrated one is
     skipped and the rest rescaled. No score until half the points (50) are rated.
     The points come from Jamie's own order of the variables (17 Dec 2026), most important first: the first is worth
     ten times the last and the points fall by the same amount each place. To change the formula, reorder these lists.
     Show: the 36 categories plus four numbers read from the episode and season scores (best season, best episode,
     last episode, first episode). The average of all rated episodes is deliberately NOT in it. Pairs feed neither. */
  const SHOW_ORDER = ['story', 'best_season', 'protagonist', 'highest_peak', 'development', 'conclusion', 'main_dynamic', 'peaks', 'best_episode', 'depth',
    'execution', 'complexity', 'consistency', 'best_arc', 'main_theme', 'cinematography', 'payoff', 'plot', 'personal_impact', 'dynamics',
    'plot_twists', 'deuteragonist', 'antagonist', 'overall_arcs', 'last_episode', 'emotion', 'enjoyment', 'pacing', 'buildup', 'introduction',
    'first_episode', 'main_performance', 'overall_themes', 'tritagonist', 'world_building', 'side_cast', 'symbolism', 'parallels', 'overall_performance', 'quotes'];
  const CHAR_ORDER = ['depth', 'complexity', 'highest_peak', 'development', 'main_dynamic', 'conclusion', 'best_arc', 'best_episode', 'peaks', 'overall_arcs',
    'emotion', 'consistency', 'internal_conflict', 'external_conflict', 'main_theme', 'monologues', 'personal_impact', 'dynamics', 'dialogues', 'story',
    'self_view', 'introduction', 'overall_themes', 'performance', 'backstory', 'worldview', 'goals', 'symbolism', 'quotes'];
  const TOP_TO_BOTTOM = 10;
  function pointsFrom(order) {
    const n = order.length, raw = order.map((k, i) => TOP_TO_BOTTOM - (TOP_TO_BOTTOM - 1) * i / (n - 1)), sum = raw.reduce((a, b) => a + b, 0), out = {};
    order.forEach((k, i) => { out[k] = raw[i] * 100 / sum; });
    return out;
  }
  const EP_KEYS = ['best_season', 'best_episode', 'last_episode', 'first_episode'];
  const SHOW_ALL_W = pointsFrom(SHOW_ORDER), CHAR_W = pointsFrom(CHAR_ORDER);
  const SHOW_W = {}, EP_W = {};
  for (const k of SHOW_ORDER) (EP_KEYS.includes(k) ? EP_W : SHOW_W)[k] = SHOW_ALL_W[k];
  const CAT_SHARE = 1;
  const EP_POINTS = Math.round(EP_KEYS.reduce((a, k) => a + EP_W[k], 0));
  const NEED = 50;
  /* Peaks count for much more than lows (Jamie, 17 Dec 2026: "pushed really hard"): a weighted power mean, not a plain
     average. 1 would be the plain average; the higher it is, the more a 10 outweighs an 8.5. Formula scores keep two
     decimals (as tenths with one decimal, e.g. 97.9 = 9.79) because whole shows land within a few hundredths. */
  const PEAK = 40;
  const fmt2 = v => (v == null ? '?' : (v / 10).toFixed(2));
  function weigh(items) {   // [[tenths | null, points]] -> { v: tenths | null, cover: points rated, of 100 }
    let sum = 0, cover = 0;
    for (const [v, w] of items) if (v != null) { sum += w * Math.pow(v / 100, PEAK); cover += w; }
    return { v: cover >= NEED ? Math.round(Math.pow(sum / cover, 1 / PEAK) * 1000) / 10 : null, cover: Math.round(cover * 10) / 10 };
  }
  function showFormula(id) {
    const d = get(id), a = autoVals(id);
    const cats = SHOW_CATS.map(x => [d.scores[x.key] ?? null, SHOW_W[x.key] * CAT_SHARE]), eps = Object.keys(EP_W).map(k => [a[k].v, EP_W[k]]);
    return Object.assign(weigh(cats.concat(eps)), { cats: cats.filter(x => x[0] != null).length, eps: eps.filter(x => x[0] != null).length });
  }
  const charFormula = ch => Object.assign(weigh(CHAR_CATS.map(x => [ch.scores[x.key] ?? null, CHAR_W[x.key]])), { cats: rated(ch.scores, CHAR_CATS).length });
  const pts = n => String(Math.round(n * 10) / 10);
  function formulaHtml() {
    const f = showFormula(ui.id), b = f.v == null ? null : App.band(f.v);
    return `<span class="score score--own dx-formula__num" style="${bs(f.v)}">${fmt2(f.v)}</span><span class="dx-formula__txt">`
      + `<span class="dx-formula__lab">Formula score${b ? ' · ' + b.name : ''}</span>`
      + `<span class="dx-formula__what">${f.v == null ? `Needs ${NEED} of 100 points rated; ${pts(f.cover)} so far` : `From ${pts(f.cover)} of 100 points`} · ${f.cats} of ${SHOW_CATS.length} categories, ${f.eps} of 4 episode numbers</span></span>`;
  }
  function whoScoreHtml(ch) {
    const f = charFormula(ch);
    return `<span class="score score--own dx-formula__num" style="${bs(f.v)}">${fmt2(f.v)}</span><span class="dx-formula__what">${f.v == null ? `Needs ${NEED} of 100 points; ${pts(f.cover)} so far` : `Formula · ${pts(f.cover)} of 100 points`}</span>`;
  }
  function refreshFormula() {
    const el = $('.dx-formula', body); if (el) el.innerHTML = formulaHtml();
    const ch = ui.char && charOf(ui.char), w = ch && $('.dx-who__score', body); if (w) w.innerHTML = whoScoreHtml(ch);
  }

  /* ----- the three tabs ----- */
  function showTab() { return `<section class="dx-formula" aria-live="polite">${formulaHtml()}</section><section class="dx-auto">${autoHtml()}</section>` + refPicker('show') + groupsHtml(SHOW_GROUPS, 'show', doc()); }
  function charsTab() {
    const d = doc();
    if (ui.char && !charOf(ui.char)) ui.char = null;
    if (!ui.char && d.chars.length) ui.char = d.chars[0].id;
    const have = new Set(d.chars.map(x => x.name.toLowerCase()));
    const sugg = ui.cast.filter(x => !have.has(x.name.toLowerCase())).slice(0, 16);
    const chips = d.chars.map(ch => {
      const r = rated(ch.scores, CHAR_CATS), a = charFormula(ch).v;
      return `<button class="dx-chip" type="button" role="tab" aria-selected="${ch.id === ui.char}" data-char="${ch.id}">${avatar(ch)}<span class="dx-chip__t"><span class="dx-chip__n">${esc(ch.name)}</span><span class="dx-chip__m">${r.length} of ${CHAR_CATS.length}</span></span><span class="score" style="${bs(a)}">${fmt2(a)}</span></button>`;
    }).join('');
    let html = `<section class="dx-people"><div class="dx-chips" role="tablist" aria-label="Characters">${chips}</div>`
      + `<form class="dx-add"><input class="dx-field" name="name" type="text" maxlength="120" autocomplete="off" list="dx-cast" placeholder="Add a character, like Walter White" aria-label="Character's name"><button class="pillbtn" type="submit">Add</button>`
      + `<datalist id="dx-cast">${ui.cast.map(x => `<option value="${esc(x.name)}">${esc(x.actor)}</option>`).join('')}</datalist></form>`
      + (sugg.length ? `<div class="dx-sugg"><span class="dx-sugg__lab">From the cast</span>${sugg.map(x => `<button class="dx-sg" type="button" data-sugg="${esc(x.name)}" title="${esc(x.actor)}">${esc(x.name)}</button>`).join('')}</div>` : '')
      + `</section>`;
    const ch = ui.char && charOf(ui.char);
    if (!ch) return html + `<p class="dx-empty">Add the characters you want to rate. They are also who you pick from for Protagonist, Deuteragonist, Tritagonist, Antagonist and Main performance.</p>`;
    html += `<section class="dx-who" data-who="${ch.id}"><div class="dx-who__head">${avatar(ch)}<div class="dx-who__t"><h3 class="dx-who__n">${esc(ch.name)}</h3><p class="dx-who__a">${ch.actor ? 'Played by ' + esc(ch.actor) : ''}</p></div><div class="dx-who__score" aria-live="polite">${whoScoreHtml(ch)}</div>`
      + `<button class="dx-remove" type="button" data-dx="remove-char">Remove</button></div>${refPicker('char')}${groupsHtml(CHAR_GROUPS, 'char', ch, ch)}</section>`;
    return html;
  }
  function pairsTab() {
    const d = doc(), name = id => (charOf(id) || {}).name || '?';
    if (d.chars.length < 2) return `<p class="dx-empty">Add at least two characters in Characters, then rate how any two of them play off each other.</p>`;
    const opts = d.chars.map(ch => `<option value="${ch.id}">${esc(ch.name)}</option>`).join('');
    const keys = Object.keys(d.pairs).sort((a, b) => (d.pairs[b] ?? -1) - (d.pairs[a] ?? -1) || a.localeCompare(b));
    return `<form class="dx-addpair"><select class="dx-sel" name="a" aria-label="First character"><option value="">First character…</option>${opts}</select><span class="dx-x" aria-hidden="true">×</span>`
      + `<select class="dx-sel" name="b" aria-label="Second character"><option value="">Second character…</option>${opts}</select><button class="pillbtn" type="submit">Add pair</button></form>`
      + (keys.length ? `<section class="dx-group">${keys.map(k => { const [a, b] = k.split('|'); return row('pair', k, `${esc(name(a))} <span class="dx-x" aria-hidden="true">×</span> ${esc(name(b))}`, d.pairs[k], `<button class="dx-remove dx-remove--sm" type="button" data-dx="remove-pair">Remove</button>`); }).join('')}</section>`
        : `<p class="dx-empty">No pairs yet. Pick two characters above to rate their dynamic.</p>`);
  }
  function summary() {
    const d = doc();
    titleEl.textContent = showName();
    if (ui.tab === 'show') { const r = rated(d.scores, SHOW_CATS); const f = showFormula(ui.id); subEl.textContent = `${r.length} of ${SHOW_CATS.length} rated${f.v != null ? ' · formula ' + fmt2(f.v) : ''}`; }
    else if (ui.tab === 'chars') subEl.textContent = `${d.chars.length} character${d.chars.length === 1 ? '' : 's'}`;
    else { const n = Object.keys(d.pairs).length; subEl.textContent = `${n} pair${n === 1 ? '' : 's'}`; }
  }
  function draw(keepScroll) {
    if (!ui.open) return;
    const top = body.scrollTop;
    root.querySelectorAll('[data-tab]').forEach(b => b.setAttribute('aria-checked', b.dataset.tab === ui.tab));
    body.innerHTML = ui.tab === 'show' ? showTab() : ui.tab === 'chars' ? charsTab() : pairsTab();
    summary();
    body.scrollTop = keepScroll ? top : 0;
  }
  // a score changed: redraw just that row (focus and scroll stay where they are)
  function refreshRow(el, v) {
    const whole = v != null && v % 10 === 0, near = v == null ? -1 : Math.min(10, Math.floor(v / 10));
    el.querySelectorAll('.dx-pick').forEach(p => {
      const i = +p.dataset.v, on = whole && v / 10 === i, ring = !whole && i === near;
      p.setAttribute('aria-checked', on); p.classList.toggle('is-near', ring);
      p.setAttribute('style', on || ring ? bs(v) : '');
    });
    const num = $('.dx-num', el);
    num.value = v == null ? '' : fmt(v); num.setAttribute('style', bs(v)); num.classList.toggle('has-v', v != null); num.classList.remove('is-bad');
  }
  function refreshChip() {
    const ch = ui.char && charOf(ui.char), chip = ch && body.querySelector(`.dx-chip[data-char="${ch.id}"]`);
    if (!chip) return;
    const r = rated(ch.scores, CHAR_CATS), a = charFormula(ch).v, sc = $('.score', chip);
    $('.dx-chip__m', chip).textContent = `${r.length} of ${CHAR_CATS.length}`;
    sc.textContent = fmt2(a); sc.setAttribute('style', bs(a));
  }

  /* ----- writes ----- */
  const scoreAt = (scope, key) => { const d = doc(); return scope === 'show' ? d.scores[key] ?? null : scope === 'pair' ? d.pairs[key] ?? null : (charOf(ui.char) || { scores: {} }).scores[key] ?? null; };
  function setScore(el, v) {
    const scope = el.dataset.scope, key = el.dataset.key, cid = ui.char;
    if (v === scoreAt(scope, key)) return refreshRow(el, v);
    const ok = mutate(ui.id, showName(), d => {
      if (scope === 'show') { if (v == null) delete d.scores[key]; else d.scores[key] = v; }
      else if (scope === 'pair') { if (key in d.pairs) d.pairs[key] = v; }
      else { const ch = d.chars.find(x => x.id === cid); if (ch) { if (v == null) delete ch.scores[key]; else ch.scores[key] = v; } }
    });
    refreshRow(el, v); summary(); refreshFormula(); if (scope === 'char') refreshChip();
    if (!ok) App.banner('Not saved', "This browser wouldn't store that score. It will be gone when you close the app.", null);
  }
  function addChar(raw, quiet) {
    const name = str(raw, 120);
    if (!name) return null;
    const have = doc().chars.find(x => x.name.toLowerCase() === name.toLowerCase());
    if (have) { ui.char = have.id; if (!quiet) draw(true); return have.id; }
    if (doc().chars.length >= MAX_CHARS) return null;
    const cast = ui.cast.find(x => x.name.toLowerCase() === name.toLowerCase()), id = newId();
    mutate(ui.id, showName(), d => d.chars.push({ id, name: cast ? cast.name : name, actor: cast ? cast.actor : '', photo: cast ? cast.photo || '' : '', scores: {}, notes: {}, ep: null }));
    ui.char = id;
    if (!quiet) { draw(true); $('.dx-add input', body)?.focus({ preventScroll: true }); }
    return id;
  }
  function addPair(a, b) {
    if (!a || !b || a === b || !charOf(a) || !charOf(b)) { App.banner('Pick two different characters', 'A pair needs a first and a second character.', null); return; }
    const k = pairKey(a, b);
    if (!(k in doc().pairs)) mutate(ui.id, showName(), d => { d.pairs[k] = null; });
    draw(true);
    body.querySelector(`.dx-row[data-key="${k}"] .dx-num`)?.focus();
  }
  function withUndo(title, text, fn) {
    const id = ui.id, before = JSON.stringify(doc());
    mutate(id, showName(), fn);
    draw(true);
    App.banner(title, text, () => { restore(id, before); if (ui.open && ui.id === id) draw(true); App.banner('Put back', text, null); });
  }

  /* ----- events ----- */
  const parse = s => {   // "8.7", "8,7" or "87" (= 8.7), "10", "0"
    const m = /^(\d{1,3})(?:[.,](\d))?$/.exec(s.trim());
    if (!m) return null;
    const n = +m[1];
    if (m[2] != null) { const v = n * 10 + +m[2]; return n <= 10 && v <= 100 ? v : null; }
    return n <= 10 ? n * 10 : n <= 100 ? n : null;
  };
  function onClick(e) {
    const pick = e.target.closest('.dx-pick');
    if (pick) return setScore(pick.closest('.dx-row'), +pick.dataset.v * 10);
    const tab = e.target.closest('[data-tab]');
    if (tab) { if (ui.tab !== tab.dataset.tab) { ui.tab = tab.dataset.tab; draw(false); } return; }
    const chip = e.target.closest('[data-char]');
    if (chip) { ui.char = chip.dataset.char; draw(true); body.querySelector(`.dx-chip[data-char="${ui.char}"]`)?.focus({ preventScroll: true }); return; }
    const sg = e.target.closest('[data-sugg]');
    if (sg) return void addChar(sg.dataset.sugg);
    const a = e.target.closest('[data-dx]')?.dataset.dx;
    if (a === 'back') return close({ focus: true });
    if (a === 'remove-char') {
      const ch = charOf(ui.char); if (!ch) return;
      const id = ch.id; ui.char = null;
      return withUndo('Character removed', `${ch.name} and their scores`, d => {
        d.chars = d.chars.filter(x => x.id !== id);
        for (const k of Object.keys(d.picks)) if (d.picks[k] === id) delete d.picks[k];
        for (const k of Object.keys(d.pairs)) if (k.split('|').includes(id)) delete d.pairs[k];
      });
    }
    if (a === 'remove-pair') {
      const k = e.target.closest('.dx-row').dataset.key, [x, y] = k.split('|');
      return withUndo('Pair removed', `${(charOf(x) || {}).name || '?'} × ${(charOf(y) || {}).name || '?'}`, d => { delete d.pairs[k]; });
    }
  }
  function onChange(e) {
    const t = e.target;
    if (t.matches('.dx-num')) {
      const el = t.closest('.dx-row'), s = t.value.trim();
      if (!s) return setScore(el, null);
      const v = parse(s);
      if (v == null) { t.classList.add('is-bad'); t.value = ''; t.placeholder = '0–10'; setTimeout(() => { t.classList.remove('is-bad'); t.placeholder = '?'; refreshRow(el, scoreAt(el.dataset.scope, el.dataset.key)); }, 900); return; }
      return setScore(el, v);
    }
    if (t.matches('[data-ref]')) {
      ui.ref[t.dataset.ref] = t.value;
      try { localStorage.setItem('tvr.detail.ref', JSON.stringify(ui.ref)); } catch (x) {}
      draw(true); body.querySelector(`[data-ref="${t.dataset.ref}"]`)?.focus({ preventScroll: true });
      return;
    }
    if (t.matches('[data-note]')) {
      const key = t.dataset.note, text = str(t.value, 200), scope = t.closest('.dx-row').dataset.scope, cid = ui.char;
      mutate(ui.id, showName(), d => { const h = scope === 'show' ? d : d.chars.find(x => x.id === cid); if (!h) return; if (text) h.notes[key] = text; else delete h.notes[key]; });
      return;
    }
    if (t.matches('[data-pick]')) {
      const key = t.dataset.pick;
      if (t.value.startsWith('cast:')) {
        const id = addChar(t.value.slice(5), true);
        if (id) mutate(ui.id, showName(), d => { d.picks[key] = id; });
        draw(true); body.querySelector(`[data-pick="${key}"]`)?.focus({ preventScroll: true });
        return;
      }
      if (t.value === '__add') { t.value = doc().picks[key] || ''; ui.tab = 'chars'; draw(false); $('.dx-add input', body)?.focus(); return; }
      mutate(ui.id, showName(), d => { if (t.value) d.picks[key] = t.value; else delete d.picks[key]; });
      return;
    }
    if (t.matches('[data-ep]')) {
      const [s, ep] = t.value.split('-').map(Number), cid = ui.char;
      mutate(ui.id, showName(), d => { const ch = d.chars.find(x => x.id === cid); if (ch) ch.ep = t.value ? { s, e: ep } : null; });
    }
  }
  function onKey(e) {
    const t = e.target;
    if (e.key === 'Enter' && t.matches('.dx-num, .dx-note')) {   // Return saves and moves to the next score
      e.preventDefault();
      const boxes = [...body.querySelectorAll('.dx-num')], i = boxes.indexOf(t.closest('.dx-row').querySelector('.dx-num'));
      const next = boxes[t.matches('.dx-note') ? i : i + 1];
      if (next && next !== t) { next.focus(); next.select(); } else t.blur();
      return;
    }
    if (e.key === 'Escape' && t.matches('input, select')) {   // Esc in a field leaves it as it was
      e.preventDefault(); e.stopPropagation();
      const el = t.closest('.dx-row');
      if (t.matches('.dx-num') && el) t.value = (v => (v == null ? '' : fmt(v)))(scoreAt(el.dataset.scope, el.dataset.key));
      t.blur();
    }
  }

  /* ----- open and close ----- */
  function loadCast(id) {
    if (ui.castFor === id || !T || !T.cast) return;
    ui.castFor = id; ui.cast = [];
    T.cast(id).then(list => { if (ui.id !== id || !Array.isArray(list)) return; ui.cast = list; if (ui.open && ui.tab !== 'pairs' && !body.contains(document.activeElement)) draw(true); }, () => {});
  }
  function open(id, tab) {
    id = +id;
    if (!Number.isInteger(id) || id <= 0) return;
    build();
    if (App.top && App.top.isOpen && App.top.isOpen()) App.top.close({ focus: false });
    if (App.diary && App.diary.isOpen && App.diary.isOpen()) App.diary.close({ focus: false });
    if (ui.id !== id) { ui.char = null; ui.tab = 'show'; }
    if (tab) ui.tab = tab;
    ui.id = id; ui.open = true;
    loadCast(id);
    root.hidden = false;
    sheet.classList.add('has-detail');
    draw(false);
    if (!still.matches) { root.classList.remove('is-in'); void root.offsetWidth; }
    root.classList.add('is-in');
    if (!desk.matches) root.scrollIntoView({ block: 'start' });
    titleEl.focus({ preventScroll: true });
  }
  function close(o) {
    if (!ui.open) return;
    if (root.contains(document.activeElement)) document.activeElement.blur();   // a half-typed score or note saves first
    ui.open = false;
    root.hidden = true; root.classList.remove('is-in');
    sheet.classList.remove('has-detail');
    App.render();   // the show page's "Rate in depth" button says how many are rated
    if (o && o.focus) $('.show [data-detail]')?.focus({ preventScroll: true });
  }

  listeners.push(ev => { if (ui.open && ev.type !== 'set') draw(true); });                      // another tab, an import, a sync
  R.on('change', () => { if (ui.open && ui.tab === 'show') { const a = $('.dx-auto', body); if (a) a.innerHTML = autoHtml(); refreshFormula(); summary(); } });
  document.addEventListener('click', e => {
    const b = e.target.closest?.('[data-detail]');
    if (b && App.currentShow) { const id = App.currentShow(); if (id != null) open(id, b.dataset.detail || null); return; }
    if (!ui.open) return;
    // the Dock, a show in the library, a Control Center tile: the panel steps aside (capture, before the page redraws)
    if (e.target.closest?.('.dock [data-section], .side [data-show], .cc [data-show]')) close({ focus: false });
  }, true);
  document.addEventListener('keydown', e => {
    if (!ui.open || e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
    if (document.querySelector('dialog[open]') || e.target.closest?.('input, textarea, select')) return;
    e.preventDefault(); close({ focus: true });
  });
  addEventListener('hashchange', () => { if (ui.open) close({ focus: false }); });
  const origOpenShow = App.openShow;
  App.openShow = function (id, opts) { if (ui.open) close({ focus: false }); return origOpenShow.call(App, id, opts); };
  for (const name of ['stats', 'diary', 'search']) {
    const prev = App.sections[name];
    if (typeof prev === 'function') App.sections[name] = function () { if (ui.open) close({ focus: false }); return prev.apply(this, arguments); };
  }

  window.Detail = {
    open, close, isOpen: () => ui.open,
    get: id => JSON.parse(JSON.stringify(get(id))),
    summary(id) { const d = get(id), r = rated(d.scores, SHOW_CATS); return { rated: r.length, total: SHOW_CATS.length, mean: mean(r), formula: showFormula(id).v, chars: d.chars.length, pairs: Object.keys(d.pairs).length }; },
    showFormula, charFormula: (id, cid) => { const ch = get(id).chars.find(x => x.id === cid); return ch ? charFormula(ch) : null; },
    WEIGHTS: { show: SHOW_W, episodes: EP_W, character: CHAR_W, showOrder: SHOW_ORDER, charOrder: CHAR_ORDER, need: NEED },
    on(fn) { listeners.push(fn); },
    exportRows, importRows, syncNow,
    SHOW_GROUPS, CHAR_GROUPS,
  };
  App.detail = window.Detail;
  syncSoon(2500);
})();
