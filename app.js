/* app.js — SLeigh prediction browser.
 *
 * The page shows one thing: the ranking.  Everything else (search, filters, the detail pane)
 * exists to get you to a row of it.  Ranks and logits are read verbatim from the deposit; only
 * the per-graph contributions are reconstructed in the browser, and they are labelled as
 * approximate wherever they appear.
 */
'use strict';

import * as D from './data.js';
import * as U from './universe.js';
import { createBrowser } from './partners.js';

/* ------------------------------------------------------------------------------ DOM helpers */

/** el('div', {class: 'x'}, 'text', el('b', null, 'bold'), [more, nodes]) */
function el(tag, attrs, ...kids) {
  const n = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith('aria-')) {          // "" is not a valid ARIA token; write the word
        if (v !== null && v !== undefined) n.setAttribute(k, String(v));
        continue;
      }
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k === 'html') n.innerHTML = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? '' : String(v));
    }
  }
  // flat(Infinity): callers nest arrays several levels deep, and a single-level flatten used to
  // append an Array object, which throws inside an async handler and silently kills the panel.
  for (const c of kids.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    n.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return n;
}

const INT = new Intl.NumberFormat('en-US');
const $ = (id) => document.getElementById(id);

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

/** Logits are small and signed; always show the sign so the column reads as a scale. */
function fLogit(x) {
  if (x === null || x === undefined || Number.isNaN(x)) return '';
  const s = Math.abs(x) < 5e-5 ? '0.0000' : Math.abs(x).toFixed(4);
  return (x < 0 ? '−' : '+') + s;
}

/** sigmoid(logit).  Near 0 and 1 a fixed number of decimals hides everything, so switch form. */
function fScore(s) {
  if (s >= 0.9999) return (1 - s < 1e-7) ? '>0.9999999' : (1 - (1 - s)).toPrecision(7).slice(0, 9);
  if (s < 0.001) return s.toExponential(2).replace('e-', '×10⁻');
  return s.toFixed(s < 0.1 ? 5 : 4);
}

const partnerList = createBrowser($('gene-ranking'), el,
  (a,b) => showPair(a,b).catch(reportError), closeDetail, tableChanged);

function geneLink(g) {
  return el('button', {class:'gene-link', type:'button', title:'Browse partners of ' + D.sym(g),
    onclick:e => { e.stopPropagation(); showGene(g).catch(reportError); }}, D.sym(g));
}

function geneSpan(g) {
  const s = el('span', { class: 'g' });
  s.appendChild(geneLink(g));
  if (D.isCE(g)) s.appendChild(el('span', { class: 'mark', text: ' CE' }));
  return s;
}

/* ------------------------------------------------------------------------------------- state */

const S = {
  noCE: true,
  pred: true,          // predictions only: hide every pair a screen measured
  top: 1,              // first VIEW rank on screen
  visible: 26,
  rowH: 22,
  sel: null,           // {a, b} of the open pair
  cursorRank: null,    // RAW rank of the open pair, so the arrows can step to the next one.
                       // Raw, not view: a view rank means a different row once a filter changes.
  gen: 0,              // detail-pane generation; stale async work checks it and gives up
  pgen: 0,             // list generation, bumped on every repaint
  hasPred: false,
  lastHash: '',
};

/** Number of rows in the view the checkboxes currently select. */
function viewTotal() {
  if (!S.noCE) return S.pred ? U.FREE : D.M.nAll;
  return (S.pred && S.hasPred) ? D.nPred() : D.M.nNonCE; }

function viewName() { return (S.pred && S.hasPred) ? 'predictions' : 'pairs'; }

/* ------------------------------------------------------------------------------------ notices */

let noticeTimer = 0;
function note(msg, sticky) {
  const n = $('notice');
  clearTimeout(noticeTimer);
  if (!msg) { n.hidden = true; n.textContent = ''; return; }
  n.textContent = msg;
  n.hidden = false;
  if (!sticky) noticeTimer = setTimeout(() => { n.hidden = true; }, 9000);
}

/* ------------------------------------------------------------------------------------ the list */

/** Set S.rowH / S.visible from a row's real height.  The probe must carry the SAME cells as a
 *  rendered row, `lo` included: the narrow layout has one column fewer, so a probe with an extra
 *  cell wrapped onto a second grid line and reported twice the height, which halved the number of
 *  rows and made every wheel and touch gesture move half as far as it should. */
function measureRows() {
  const sc = $('scroller');
  let h = 0;
  const real = $('rows').firstElementChild;
  if (real) {
    h = real.getBoundingClientRect().height;
  } else {
    const probe = el('div', { class: 'row' },
      $('list').classList.contains('haspred') ? el('span', { class: 'n p', text: '1' }) : null,
      el('span', { class: 'n r', text: '1' }),
      el('span', null, 'A'), el('span', null, 'B'), el('span', { class: 'n', text: '0' }),
      el('span', { class: 'n lo', text: '0' }),
      $('list').classList.contains('hasscreen') ? el('span', { class: 's' }) : null);
    $('rows').appendChild(probe);
    h = probe.getBoundingClientRect().height;
    probe.remove();
  }
  S.rowH = h > 4 ? h : 22;
  const avail = sc.getBoundingClientRect().height || 560;
  S.visible = Math.max(6, Math.floor(avail / S.rowH));
}

async function paint() {
  if (partnerList.active()) return;
  const gen = ++S.pgen;
  const total = viewTotal();
  S.top = clamp(S.top, 1, Math.max(1, total - S.visible + 1));

  const filtered = S.pred && S.hasPred;
  const r0 = filtered && S.noCE ? await D.rankOfPredRank(S.top) : S.top;
  if (gen !== S.pgen || r0 === null) return;

  const win = S.noCE ? await D.viewWindow(r0, S.visible, filtered) : await U.windowAt(r0,S.visible,filtered);
  if (gen !== S.pgen) return;

  if (win.length && S.noCE) {
    const span = win[win.length - 1].rank - win[0].rank + 1;
    if (span <= 1 << 20) { await D.warmLogit(win[0].rank, span); if (gen !== S.pgen) return; }
    await D.warmOrder(win[0].rank, span <= 1 << 16 ? span : S.visible);
    if (gen !== S.pgen) return;
  }

  // The screened column only earns its width when the filter is off: with it on, every row in
  // the view is label-free by construction and the column would be blank end to end.
  const showScreened = S.hasPred && !S.pred;
  $('list').classList.toggle('haspred', S.hasPred);
  $('list').classList.toggle('hasscreen', showScreened);
  // The jump box follows the selected ranking. Narrow layouts keep its column visible.
  $('jumplabel').textContent = filtered ? 'label-free rank' : S.noCE ? 'non-CE rank' : 'all-pair rank';
  // the visible label is not the accessible name: without this the box stays "jump to a rank"
  // while its meaning flips between two numberings that both accept every value typed into it
  $('jump').setAttribute('aria-label',
    filtered ? 'jump to a prediction rank' : 'jump to an overall rank');
  // a screen reader hears the list's name; with the filter off it is not the prediction ranking
  $('scroller').setAttribute('aria-label', filtered ? 'prediction ranking' : 'full ranking');

  const box = $('rows');
  const frag = document.createDocumentFragment();
  for (const record of win) {
    const { rank, pred, screened, cls } = record;
    const t = record.full ? record.tri : D.triAtRankCached(rank);
    const lg = record.full ? record.logit : D.logitAtRankCached(rank);
    const pair = t === null ? null : D.pairOf(t);
    const a = pair ? pair[0] : null, b = pair ? pair[1] : null;
    const on = !!(pair && S.sel && S.sel.a === a && S.sel.b === b);
    // The head is aria-hidden and the cells are bare spans, so a row would otherwise be read as a
    // run of unlabelled numbers -- and with two rank columns the first number heard is ambiguous.
    // Naming the option spells out which rank is which.
    const said = [];
    if (S.hasPred) said.push(pred === null ? 'no prediction rank' : `prediction ${INT.format(pred)}`);
    said.push(`overall rank ${INT.format(rank)}`);
    if (pair) said.push(`${D.sym(a)} and ${D.sym(b)}`);
    if (lg !== null) said.push(`score ${fScore(D.sigmoid(lg))}`);
    const tsaid = screened ? trainSaid(cls) : null;
    if (tsaid) said.push(tsaid);
    else if (screened) said.push('measured in a screen of the dataset');
    const row = el('div', {
      class: 'row' + (t === null ? ' pending' : '') + (on ? ' on' : ''),
      role: 'option', tabindex: '-1', 'data-rank': rank, 'aria-selected': on,
      'aria-label': said.join(', '),
    },
      S.hasPred ? el('span', { class: 'n p', text: pred === null ? '\u2014' : INT.format(pred) }) : null,
      el('span', { class: 'n r', text: INT.format(rank) }),
      pair ? geneSpan(a) : el('span', null, '\u2026'),
      pair ? geneSpan(b) : el('span', null, ''),
      el('span', { class: 'n', text: lg === null ? '' : fScore(D.sigmoid(lg)) }),
      el('span', { class: 'n lo', text: lg === null ? '' : fLogit(lg) }),
      showScreened
        ? el('span', { class: 's' },
            screened
              ? (record.full && !record.nonRank ? el('span', {class:'tchip out',title:'Measured, excluded from training due to common essentiality'},'not used') : trainChip(cls)
                 || el('span', { class: 'yes', title: 'a screen of the dataset measured this pair' }))
              : null)
        : null);
    if (pair) {
      row.addEventListener('click', () => {
        S.cursorRank = rank;
        showPair(a, b, record.full ? record : rank).catch(reportError);
      });
    }
    frag.appendChild(row);
  }
  box.replaceChildren(frag);

  // A rendered row is the only honest measurement, and the layout can change under us (a window
  // resize, the screened column appearing).  Correct and redraw once if the fit has changed.
  const first = box.firstElementChild;
  if (first) {
    const h = first.getBoundingClientRect().height;
    if (h > 4 && Math.abs(h - S.rowH) > 0.5) {
      S.rowH = h;
      const avail = $('scroller').getBoundingClientRect().height || 560;
      const vis = Math.max(6, Math.floor(avail / h));
      if (vis !== S.visible) { S.visible = vis; repaint(); return; }
    }
  }

  // the slider carries up to 201M positions over ~900 px, so it is a coarse seek; the rank box is exact
  const slider = $('pos');
  slider.max = String(Math.max(1, total - S.visible + 1));
  slider.value = String(S.top);
  $('posinfo').textContent =
    `${INT.format(S.top)}–${INT.format(Math.min(total, S.top + win.length - 1))} of ${INT.format(total)}`;

  // pairs that were still being fetched: redraw once the bytes land
  if (S.noCE && win.some(({ rank }) => D.triAtRankCached(rank) === null)) {
    await D.triAtRank(win[0].rank);
    if (gen === S.pgen) paint();
  }
}

let painting = null;
function repaint() { painting = (painting || Promise.resolve()).then(paint).catch(reportError); }

function move(delta) { S.top = clamp(S.top + delta, 1, Math.max(1, viewTotal() - S.visible + 1)); repaint(); }

/** Step the open pair `delta` rows along the list, scrolling only as far as it takes to keep it
 *  on screen.  With nothing open, the arrows scroll the list instead. */
let cursorBusy = false;
async function moveCursor(delta) {
  if (cursorBusy) return;
  cursorBusy = true;
  try {
    const filtered = S.pred && S.hasPred;
    const total = viewTotal();

    // where the open pair sits in the view we are in NOW; it may have joined or left this view
    // since it was opened, so convert rather than remembering a view rank
    let cur = S.top;
    if (S.cursorRank !== null) {
      const here = !filtered ? S.cursorRank : S.noCE ? await D.predRankOf(S.cursorRank)
        : (await U.fromAll(S.cursorRank)).pred;
      if (here !== null) cur = here;
    }

    const v = clamp(cur + delta, 1, total);
    if (v < S.top) S.top = v;
    else if (v > S.top + S.visible - 1) S.top = v - S.visible + 1;
    S.top = clamp(S.top, 1, Math.max(1, total - S.visible + 1));

    if (!S.noCE) {
      const [row] = await U.windowAt(v,1,filtered);
      if (S.noCE || partnerList.active()) return;
      S.cursorRank = row.rank;
      const [a,b] = D.pairOf(row.tri);
      await showPair(a,b,row);
      return;
    }
    const raw = filtered ? await D.rankOfPredRank(v) : v;
    if (raw === null) return;
    S.cursorRank = raw;
    const t = await D.triAtRank(raw);
    const [a, b] = D.pairOf(t);
    await showPair(a, b, raw);
  } finally { cursorBusy = false; }
}

/** An arrow press: move the open pair if there is one, else scroll the list. */
function step(delta) {
  if (S.sel) moveCursor(delta).catch(reportError); else move(delta);
}

function goView(v) { S.top = clamp(Math.round(v), 1, Math.max(1, viewTotal() - S.visible + 1)); repaint(); }

/**
 * Warm the order file a view position will land in.  With the filter on, a prediction rank is not
 * a backbone rank, but 98% of the backbone is label-free so the two differ by under 2% -- close
 * enough to pick the right file, and picking the wrong one costs one unused 512-byte request.
 */
function warmViewRank(v) {
  if (!v || !S.noCE) return;
  const r = (S.pred && S.hasPred)
    ? Math.min(D.M.nNonCE, Math.round(v * (D.M.nNonCE / Math.max(1, D.nPred()))))
    : v;
  D.warmOrderFor(r);
}

/** Centre the list on a RAW rank, converting to the current view's numbering. */
async function goRaw(rank) {
  let v = rank;
  if (S.pred && S.hasPred) {
    const pr = await D.predRankOf(rank);
    if (pr === null) {
      // the pair is a measured pair, so it has no row in this view — drop the filter for it
      $('f-pred').checked = false; S.pred = false;
      note('A screen of the dataset measured this pair, so the predictions-only filter was turned off.');
      v = rank;
      updateCounts();                       // the header still said "N predictions" otherwise
    } else { v = pr; }
  }
  S.cursorRank = rank;
  goView(Math.max(1, v - Math.floor(S.visible / 3)));
}

/* ------------------------------------------------------------------------------------ filters */

function buildFilters() {
  const mk = (id, label, checked, disabled, title) => {
    const cb = el('input', { type: 'checkbox', id, checked: checked, disabled: disabled });
    cb.checked = checked;
    cb.disabled = !!disabled;
    const lab = el('label', { for: id, class: disabled ? 'off' : null, title: title || null },
      cb, el('span', { text: label }));
    return lab;
  };
  $('filters').replaceChildren(
    mk('f-ce','Exclude CE',S.noCE,false,'Exclude pairs containing a common-essential gene'),
    mk('f-pred','Label-free only',S.pred,!S.hasPred,'Exclude pairs measured in the seven training screens'));
  const change = () => {
    S.pred = $('f-pred').checked;
    S.noCE = $('f-ce').checked;
    S.top = 1;
    S.cursorRank = null;
    S.pgen++;
    updateCounts();
    if (partnerList.active()) showGene(partnerList.current()).catch(reportError);
    else {
      if (S.sel) closeDetail();
      repaint();
    }
  };
  $('f-ce').addEventListener('change',change);
  $('f-pred').addEventListener('change',change);

}

function updateCounts() {
  const scope = S.noCE ? 'excluding CE' : 'including CE';
  $('universe').textContent = INT.format(viewTotal()) + ' ' + viewName() + ' · ' + scope;
  $('head').querySelector('.r').textContent = S.noCE ? 'non-CE' : 'all pairs';
  $('head').querySelector('.p').textContent = 'label-free';
  $('head').querySelector('.r').title = 'Rank among pairs ' + scope + ', including measured pairs';
  $('head').querySelector('.p').title = 'Rank among label-free pairs ' + scope;

}

/* ------------------------------------------------------------------------------- detail pane */

function closeDetail() {
  $('q').value = '';
  if (partnerList.active()) {
    partnerList.reset();
    $('f-ce').disabled = false;
    requestAnimationFrame(() => { measureRows(); repaint(); });
  }
  S.sel = null;
  S.cursorRank = null;
  S.gen++;                                   // anything still loading for the old selection stops
  $('detail').replaceChildren();
  $('partners').hidden = true;
  $('partners').replaceChildren();
  document.querySelector('main').classList.add('solo');
  setHash('');
  repaint();
}

function dismissPanel() {
  if (partnerList.active() && S.sel) {
    showGene(partnerList.current(), true).catch(reportError);
  } else closeDetail();
}

function panel(title, body) {
  const h = el('h2', null, title,
    el('button', { class: 'x', type: 'button', title: 'close', 'aria-label':'Close detail', onclick: dismissPanel }, '×'));
  $('detail').replaceChildren(h, ...body);
  document.querySelector('main').classList.remove('solo');
  // narrow layout puts the detail above the list, so a tap further down the list would otherwise
  // change something the reader cannot see
  if ((!partnerList.active() || S.sel) && window.matchMedia('(max-width: 1040px)').matches) {
    $('detail').scrollIntoView({ block: 'start', behavior: 'smooth' });
  }
}

function block(title, ...body) {
  return el('div', { class: 'block' }, title ? el('div', { class: 't' }, title) : null, body);
}

function dl(rows) {
  const out = [];
  for (const [k, v, wide] of rows) {
    if (v === null || v === undefined) continue;
    out.push(el('dt', null, k));
    out.push(el('dd', { class: wide ? 'wide' : null }, v));
  }
  return el('dl', null, out);
}

/**
 * The "in training" cell.  class.bin says what a screen of the dataset reported for this pair and
 * whether any of the three ensemble members was fitted on it.  Every SL pair and every robust
 * not-SL pair outside the common-essential set is trained on whole; only the lenient not-SL pool is
 * sampled, 376,851 of 3,318,297 per member, so "measured but not trained on" is always a lenient
 * not-SL pair.  Those get a hollow chip rather than an empty cell, which would read as "no screen
 * ever looked at this pair" -- the one thing it does not mean.
 */
function trainChip(cls) {
  const c = D.classInfo(cls);
  if (!c) return null;
  const what = c.sl ? 'SL' : 'not SL';
  const weight = c.robust ? 'robust' : 'lenient';
  if (!c.trained) {
    return el('span', {
      class: 'tchip out ' + (c.sl ? 'sl' : 'nsl'),
      title: `a screen of the dataset reported ${what} (${weight}); no ensemble member was fitted `
           + 'on it, because the lenient not-SL pool is sampled rather than taken whole',
    }, 'not used');
  }
  return el('span', {
    class: 'tchip ' + (c.sl ? 'sl' : 'nsl') + (c.robust ? ' rob' : ' len'),
    title: `${what} · ${weight} · fitted on by at least one of the three ensemble members`,
  }, what);
}

function trainSaid(cls) {
  const c = D.classInfo(cls);
  if (!c) return null;
  const what = c.sl ? 'SL' : 'not SL';
  return c.trained ? `in training as ${what}, ${c.robust ? 'robust' : 'lenient'}`
                   : `measured as ${what}, not used in training`;
}

/** The line under a screen label: did the ensemble actually see this pair? */
function trainedLine(cls, rankKind) {
  const c = D.classInfo(cls);
  if (c) {
    return c.trained
      ? 'in the training data of at least one of the three ensemble members'
      : 'not in any member\u2019s training data: the lenient not-SL pool is sampled, '
        + '376,851 of 3,318,297 per member';
  }
  if (rankKind === 'ce') {
    return 'not in any member\u2019s training data: training leaves out every pair with a gene '
         + 'that is essential in most cell lines';
  }
  return 'whether a member was fitted on it is not recorded in this payload';
}

function labelChip(rec) {
  if (!rec) return null;
  const studies = D.studyNames(rec.studies);
  const txt = (rec.label ? 'SL' : 'not SL') + ' · ' + (rec.weight === 100 ? 'robust' : 'lenient');
  return el('span', null,
    el('span', { class: 'chip ' + (rec.label ? 'sl' : 'nsl'), text: txt }),
    studies && studies.length ? el('span', { class: 'dim', text: ' ' + studies.join(', ') }) : null);
}

async function showPair(a, b, knownRank) {
  if (a === b) return showGene(a);            // the last line of defence; see parseQuery
  if (a > b) { const t = a; a = b; b = t; }
  D.warmPairPath();
  const gen = ++S.gen;
  S.sel = { a, b };
  if (partnerList.active()) {
    if (partnerList.current() === a || partnerList.current() === b) partnerList.select(a,b);
    else { partnerList.reset(); $('f-ce').disabled = false; measureRows(); }
  }
  setHash(`#pair=${encodeURIComponent(D.sym(a))},${encodeURIComponent(D.sym(b))}`);

  if (!partnerList.active()) $('q').value = D.sym(a) + ' ' + D.sym(b);
  const head = el('span', null, geneLink(a), ' · ', geneLink(b));
  const facts = el('div', { class: 'block' });
  const contribBox = el('div', { class: 'block' });
  const labelBox = el('div', { class: 'block' });
  const nbrBox = el('div', { class: 'block' });
  panel(head, [facts, contribBox, labelBox, nbrBox]);
  if (partnerList.active()) {
    $('detail').prepend(el('button', {class:'link back-partners', type:'button',
      onclick:() => $('gene-ranking').scrollIntoView({block:'start'})},
      '← ' + D.sym(partnerList.current()) + ' partners'));
  }
  repaint();

  facts.replaceChildren(el('span', { class: 'dim', text: 'locating…' }));

  // 1. the exact rank, from the ranking itself — never from the reconstruction
  let res;
  const ce = D.isCE(a) || D.isCE(b);
  let all = knownRank?.full ? knownRank : null;
  if (ce) {
    if (!all) all = await U.cePair(a,b);
    res = {kind:'ce'};
  } else if (knownRank) res = { kind: 'exact', rank: all ? all.nonRank : knownRank, via: 'list' };
  else res = await D.exactRank(a, b, D.CFG.rankScanDefault, null,
    (n) => { if (gen === S.gen) facts.replaceChildren(el('span', { class: 'dim', text: `scanning… ${INT.format(n)} ranks` })); });
  if (gen !== S.gen) return;

  const rows = [];
  if (res.kind === 'exact' || ce) {
    const lg = ce ? all.logit : await D.logitAtRank(res.rank);
    const pr = !ce && S.hasPred ? await D.predRankOf(res.rank) : null;
    if (!all) {
      try { all = await U.fromNonCE(res.rank); }
      catch (err) { console.warn('All-pair ranking unavailable', err); }
    }
    if (gen !== S.gen) return;
    const rank = v => v == null ? 'measured' : INT.format(v);
    if (all) {
      rows.push(['all-pair rank',rank(all.rank)],['label-free rank',rank(all.pred)]);
      const pct = 100 * all.rank / D.M.nAll;
      rows.push(['top, all pairs', (pct < 0.01 ? pct.toPrecision(2) : pct.toFixed(2)) + '%']);
    }
    if (!ce) {
      rows.push(['excluding CE',rank(res.rank)]);
      if (S.hasPred) rows.push(['label-free, excluding CE',rank(pr)]);
    }
    rows.push(['score',fScore(D.sigmoid(lg))],['log-odds',fLogit(lg)]);
    facts.replaceChildren(dl(rows),el('div',{class:'dim'},ce
      ? 'Contains a common-essential gene. Excluded from training.'
      : 'Ranks and log-odds from the deposited predictions.'));
    if (!knownRank && !partnerList.active()) {
      if (ce && S.noCE) includeCE();
      if (S.noCE) goRaw(res.rank).catch(reportError);
      else if (all) {
        if (S.pred && all.pred === null) {
          S.pred = $('f-pred').checked = false;
          note('Showing measured pairs to include this result.');
          updateCounts();
        }
        S.cursorRank = all.rank;
        goView((S.pred ? all.pred : all.rank)-Math.floor(S.visible/3));
      }
    }
  } else {
    facts.replaceChildren(dl([
      ['rank', 'not resolved'],
      ['searched', INT.format(res.scanned) + ' ranks'],
      ['tie block', INT.format(res.tieSize) + ' pairs at log-odds ' + fLogit(res.tieLogit)],
    ]), el('button', {
      class: 'link', type: 'button', style: 'margin-top:4px',
      onclick: () => { keepScanning(a, b, res.state, gen, facts).catch(reportError); },
    }, 'keep scanning'));
  }

  // 2. the reconstruction: contributions, and the logit they sum to
  const approx = await D.approxScore(a, b);
  if (gen !== S.gen) return;
  renderContributions(contribBox, approx);

  // 3. what the screens of the dataset reported, and whether the ensemble was fitted on it
  const rec = await D.pairLabel(a, b);
  if (gen !== S.gen) return;
  const cls = res.kind === 'exact' ? await D.classAtRank(res.rank) : null;
  if (gen !== S.gen) return;
  const labKids = [el('div', { class: 't' }, 'Screen label'),
    rec ? labelChip(rec)
        : el('span', { class: 'dim' }, 'no screen of the dataset reports this pair, as SL or as not-SL')];
  if (rec) labKids.push(el('div', { class: 'dim', style: 'margin-top:3px' }, trainedLine(cls, res.kind)));
  labelBox.replaceChildren(...labKids);

  // 4. where the two genes meet in the support graphs -- offered, not read (see renderShared)
  renderShared(nbrBox, a, b, gen);

  // 5. each gene's best-ranked partners, under the list -- also offered, not read
  if (partnerList.active()) return;
  if (ce) $('partners').hidden = true;
  else offerPartners([a, b], gen);
}

async function keepScanning(a, b, state, gen, facts) {
  facts.replaceChildren(el('span', { class: 'dim', text: 'scanning…' }));
  const res = await D.exactRank(a, b, D.CFG.rankScanMore, state,
    (n) => { if (gen === S.gen) facts.replaceChildren(el('span', { class: 'dim', text: `scanning… ${INT.format(n)} ranks` })); });
  if (gen !== S.gen) return;
  if (res.kind === 'exact') { showPair(a, b, res.rank).catch(reportError); }
  else {
    facts.replaceChildren(dl([
      ['rank', 'not resolved'],
      ['searched', INT.format(res.scanned) + ' ranks'],
    ]), el('button', {
      class: 'link', type: 'button',
      onclick: () => keepScanning(a, b, res.state, gen, facts).catch(reportError),
    }, 'keep scanning'));
  }
}

/* The eleven support graphs carry six kinds of evidence, and a kind of evidence always wears the
   same colour, here and everywhere else this project draws it.  The palette is colour-blind safe
   (Paul Tol's qualitative set) and the main SL graph is deliberately grey, because it is the
   model's own prior and not an evidence type.  Colouring the bars by SIGN instead, as this panel
   used to, made the eleven graphs look like two kinds of thing. */
const TYPE_COLOUR = {
  'Main SL graph': '#BDBDBD',
  'Co-essentiality': '#332288',
  'Expression': '#117733',
  'PPI & complexes': '#DDCC77',
  'Functional annotation': '#CC6677',
  'Phylogenetic profile': '#AA4499',
};
const GRAPH_TYPE = {
  gosim_bp: 'Functional annotation', gosim_cc: 'Functional annotation',
  biogrid_ppi: 'PPI & complexes', cocomplex: 'PPI & complexes', ppi_string: 'PPI & complexes',
  coessentiality: 'Co-essentiality', coessentiality_anti: 'Co-essentiality',
  coexpression: 'Expression', coexpression_anti: 'Expression',
  phylo_coevolution: 'Phylogenetic profile', phylo_complementary: 'Phylogenetic profile',
};

/** The data type of contribution term k.  The last term is the main SL graph; an unmapped graph
 *  name falls back to the ink colour rather than being filed under a type it may not belong to. */
function graphColour(k) {
  const type = k === D.M.graphLabels.length - 1 ? 'Main SL graph' : GRAPH_TYPE[D.M.graphs[k]];
  return type ? TYPE_COLOUR[type] : 'var(--ink)';
}

function renderContributions(box, approx) {
  const labels = D.M.graphLabels;
  const vals = Array.from(approx.contrib);
  const order = vals.map((v, k) => k).sort((p, q) => Math.abs(vals[q]) - Math.abs(vals[p]));
  const scale = Math.max(1e-9, ...vals.map(Math.abs));
  const rows = order.map((k) => {
    const v = vals[k];
    const w = Math.abs(v) / scale * 50;      // 50% of the 64 px track either side of zero
    return el('div', { class: 'contrib' + (k === labels.length - 1 ? ' main' : '') },
      el('span', { class: 'nm' },
        el('i', { class: 'sw', style: `background:${graphColour(k)}` }), labels[k]),
      el('span', { class: 'bar' },
        el('i', { class: v < 0 ? 'n' : 'p', style: `width:${w}%;--c:${graphColour(k)}` })),
      el('span', { class: 'v', text: fLogit(v) }));
  });
  box.replaceChildren(
    el('div', { class: 't' }, 'Graph contributions'),
    el('div', { class: 'dim', style: 'margin-bottom:4px' },
      `approximate · they add up to ${fLogit(approx.logit)} · colours group the graphs by data `
      + `type. A term's zero is real — the model has no bias term, so a `
      + `graph that contributes nothing contributes 0. Hatched bars, left of the line, are terms `
      + `that push the pair DOWN the ranking.`),
    ...rows);
}

/** The data type of support graph k, and its figure colour. */
function typeOf(k) {
  const name = GRAPH_TYPE[D.M.graphs[k]] || null;
  return { name: name || D.M.graphs[k], colour: name ? TYPE_COLOUR[name] : 'var(--ink)' };
}

const SVGNS = 'http://www.w3.org/2000/svg';
function sv(tag, attrs, ...kids) {
  const n = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'text') { n.textContent = String(v); continue; }
    n.setAttribute(k, String(v));
  }
  for (const c of kids.flat(Infinity)) if (c !== null && c !== undefined) n.appendChild(c);
  return n;
}

// Shared neighbours drawn per support graph by default.  This is a drawing limit, not a data one:
// the adjacency of both genes in all eleven graphs is already in memory by the time a panel is
// built, so every extra row costs nothing but height.  8 fits the pane without scrolling; the
// panels that run deep run very deep (STRING shares 247 neighbours between BRCA2 and PARP1, 196
// between EHMT2 and HDAC2), so the rest is behind a per-panel toggle rather than drawn by default.
const PANEL_ROWS = 8;

/**
 * One small graph per support graph, not one picture with every data type in it.
 *
 * Mixing them read as a single network when it is eleven different ones: an edge in STRING and an
 * edge in co-expression are different claims about the pair, and stacking them hid which graph
 * carried the shared neighbour.  Each panel is therefore one graph, in that graph's data-type
 * colour: gene A left, gene B right, a row per neighbour the two share IN THAT GRAPH, and the
 * direct A-B edge as an arc below when the graph has one.
 *
 * This costs no extra payload.  Counting shared neighbours already reads both genes' adjacency in
 * all eleven graphs out of graphs.bin, so the panels are drawn from bytes the pane had anyway.
 */
function graphPanel(a, b, p, limit) {
  // PAD_T leaves a line of its own for the two hub labels.  Beside the hubs they sat 8 units above
  // the hub centre, which falls between rows: a 13-character gene B symbol (29 genes have one,
  // longest LOC400927-CSNK1E) then printed on top of the second row's neighbour label.
  const W = 300, ROW = 15, PAD_T = 20, PAD_B = 9, LABEL_Y = 10;
  const colour = typeOf(p.k).colour;
  const drawn = p.shared.slice(0, limit === undefined ? PANEL_ROWS : limit);
  const rows = Math.max(1, drawn.length);
  const H = PAD_T + rows * ROW + PAD_B;
  const xa = 18, xm = 150, xb = W - 18;
  const ymid = PAD_T + (rows * ROW) / 2;
  const kids = [];

  if (p.direct) {
    const apex = H - 4;
    kids.push(sv('path', {
      d: drawn.length
        ? `M ${xa} ${ymid} Q ${xm} ${2 * apex - ymid} ${xb} ${ymid}`
        : `M ${xa} ${ymid} L ${xb} ${ymid}`,
      fill: 'none', stroke: colour, 'stroke-width': 1.5, opacity: 0.9,
    }, sv('title', { text: `${D.sym(a)} and ${D.sym(b)} are joined directly in ${D.M.graphs[p.k]}` })));
  }

  drawn.forEach((e, idx) => {
    const y = PAD_T + idx * ROW + ROW / 2;
    const tip = sv('title', { text: `${D.sym(a)} — ${D.sym(e.g)} — ${D.sym(b)} in ${D.M.graphs[p.k]}` });
    kids.push(sv('path', { d: `M ${xa} ${ymid} L ${xm - 4} ${y}`, fill: 'none',
      stroke: colour, 'stroke-width': 1, opacity: 0.8 }, tip));
    kids.push(sv('path', { d: `M ${xm + 4} ${y} L ${xb} ${ymid}`, fill: 'none',
      stroke: colour, 'stroke-width': 1, opacity: 0.8 }));
    const node = sv('g', { class: 'nd', tabindex: '0', role: 'button',
      'aria-label': `open ${D.sym(e.g)}` },
      sv('rect', { x: xm - 3, y: y - 3, width: 6, height: 6, fill: colour }),
      sv('text', { x: xm + 7, y: y + 3, class: 'lb', text: D.sym(e.g) }),
      sv('title', { text: `${D.sym(e.g)} · shared by ${D.sym(a)} and ${D.sym(b)} in ${D.M.graphs[p.k]}` }));
    node.addEventListener('click', () => showGene(e.g).catch(reportError));
    node.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); showGene(e.g).catch(reportError); }
    });
    kids.push(node);
  });

  for (const [x, g, anchor] of [[xa, a, 'start'], [xb, b, 'end']]) {
    kids.push(sv('circle', { cx: x, cy: ymid, r: 4, fill: 'var(--purple)' }));
    kids.push(sv('text', { x, y: LABEL_Y, 'text-anchor': anchor, class: 'hb', text: D.sym(g) }));
  }
  return sv('svg', { class: 'gv', viewBox: `0 0 ${W} ${H}`, role: 'img',
    'aria-label': `${D.M.graphs[p.k]}: ${D.sym(a)} and ${D.sym(b)} with `
      + `${drawn.length} shared neighbour${drawn.length === 1 ? '' : 's'} drawn`
      + (p.direct ? ', joined directly' : '') }, kids);
}

/**
 * The panels are NOT read when a pair opens.
 *
 * Measured against the live site: opening one pair costs 95 range requests, and 65 of them are the
 * eleven support graphs' adjacency for the two genes -- about 1.2 s of pure round trips, spent
 * whether or not anyone scrolls down to look.  Everything else in the pane (rank, score, the twelve
 * contributions, the screen label) needs 30.  So the section offers itself and reads the graphs on
 * demand.  Browsing the ranking pair by pair now costs nothing extra per pair.
 */
function renderShared(box, a, b, gen) {
  const go = el('button', { class: 'link', type: 'button' }, 'show shared neighbours');
  go.addEventListener('click', () => {
    if (gen !== S.gen) return;                     // the pane moved on while this sat unclicked
    loadShared(box, a, b, gen).catch(reportError);
  });
  box.replaceChildren(el('div', { class: 't' }, 'Shared neighbours'),
    el('div', { class: 'dim', style: 'margin-bottom:3px' },
      'the genes each support graph joins to both of this pair'),
    go);
}

async function loadShared(box, a, b, gen) {
  box.replaceChildren(el('div', { class: 't' }, 'Shared neighbours'),
    el('span', { class: 'dim' }, 'reading graphs…'));

  const panels = [];
  for (let k = 0; k < D.M.graphs.length; k++) {
    const [na, nb] = await Promise.all([D.graphNeighbors(k, a), D.graphNeighbors(k, b)]);
    if (gen !== S.gen) return;
    const wa = new Map();
    for (let i = 0; i < na.idx.length; i++) wa.set(na.idx[i], na.w[i]);
    const shared = [];
    for (let i = 0; i < nb.idx.length; i++) {
      const x = nb.idx[i];
      if (x === a || x === b || !wa.has(x)) continue;
      shared.push({ g: x, w: Math.min(wa.get(x), nb.w[i]) });   // the weaker hop bounds the path
    }
    const direct = wa.has(b);
    if (shared.length || direct) {
      shared.sort((u, v) => v.w - u.w || u.g - v.g);            // same pair, same picture
      panels.push({ k, direct, shared });
    }
  }
  panels.sort((u, v) => v.shared.length - u.shared.length || u.k - v.k);

  const kids = [el('div', { class: 't' }, 'Shared neighbours')];
  if (!panels.length) {
    kids.push(el('span', { class: 'dim' },
      'the two genes share no neighbour, and are joined in no support graph'));
    box.replaceChildren(...kids);
    return;
  }
  // Panels are ordered by how many neighbours the pair shares, NOT by path strength: edge weights
  // are not comparable across graphs (biogrid_ppi carries log counts up to ~4.3, the other ten are
  // bounded at 1), so "strongest first" across panels would be meaningless and would put
  // biogrid_ppi on top of almost every pair.  Strength orders the rows inside one panel, where the
  // weights do come from the same graph.
  kids.push(el('div', { class: 'dim', style: 'margin-bottom:2px' },
    `${panels.length} of ${D.M.graphs.length} support graphs connect them`
    + ' · most shared neighbours first, strongest paths first within a panel'
    + ' · click a gene to open it'));
  for (const p of panels) kids.push(panelBlock(a, b, p, PANEL_ROWS));
  box.replaceChildren(...kids);
}

/** One support graph's panel, with the toggle that draws the rest of its shared neighbours. */
function panelBlock(a, b, p, limit) {
  const n = p.shared.length;
  const shown = Math.min(n, limit);
  const bits = [];
  if (n) bits.push(shown < n ? `${INT.format(shown)} of ${INT.format(n)} shared`
                             : `${INT.format(n)} shared`);
  if (p.direct) bits.push('joined directly');
  const head = el('div', { class: 'gh' },
    el('i', { class: 'sw', style: `background:${typeOf(p.k).colour}` }),
    D.M.graphs[p.k],
    el('span', { class: 'dim', text: ` · ${bits.join(' · ')}` }));
  const block = el('div', { class: 'gpanel' }, head, graphPanel(a, b, p, limit));
  if (n > PANEL_ROWS) {
    const more = shown < n;
    const btn = el('button', { class: 'link small', type: 'button' },
      more ? `draw all ${INT.format(n)}` : `draw ${PANEL_ROWS} only`);
    btn.addEventListener('click', () => {
      block.replaceWith(panelBlock(a, b, p, more ? n : PANEL_ROWS));
    });
    head.appendChild(el('span', { class: 'dim' }, ' · '));
    head.appendChild(btn);
  }
  return block;
}


/* ------------------------------------------------- best partners, as bubbles, under the list */

const PARTNERS_N = [10, 30];

/**
 * A gene's best-ranked partners as circles, under the list: size by rank, fill by what the screens
 * of the dataset said about the pair and whether a member trained on it.
 *
 * Cheap, but not free, so it is offered rather than drawn.  top.bin answers "this gene's 200
 * best-ranked partners" in ONE 1,600-byte range request, and the ranks come with it; what costs
 * something is the class of each pair, which is one 512-byte pred.bin block plus a class.bin window
 * per partner, their ranks being scattered over the backbone.  Ten partners is about twenty small
 * requests, thirty is about sixty.
 *
 * Size is the rank on a log scale, normalised within the strip -- the biggest circle is the gene's
 * best partner, the smallest its n-th.  The rank itself is printed under every circle, because a
 * normalised scale makes a gene whose partners are ranked 42 to 68 look as spread out as one whose
 * partners run from 1e3 to 1e7.
 */
function partnerFill(cls) {
  const p = NET_PEN[penOf(cls)];
  // the circles are filled, so the network's double line becomes a hairline of paper inside the
  // disc -- the same "doubled means robust" reading, at a size that cannot carry two strokes
  return { col: p.col, dbl: p.dbl, what: lineSays(cls) };
}

function partnerStrip(g, rows) {
  const PER = 10, CW = 76, CH = 70, TOP = 26;
  const lines = Math.ceil(rows.length / PER);
  const W = PER * CW, H = lines * CH;
  const us = rows.map((r) => Math.log10(Math.max(1, r.rank)));
  const lo = Math.min(...us), hi = Math.max(...us);
  const kids = [];
  rows.forEach((r, i) => {
    const cx = (i % PER) * CW + CW / 2;
    const cy = Math.floor(i / PER) * CH + TOP;
    const t = hi > lo ? (hi - us[i]) / (hi - lo) : 1;
    const rad = 8 + 13 * t;
    const f = partnerFill(r.cls);
    const description = r.table ? tableDescription(r) : 'non-CE rank ' + INT.format(r.rank);
    const node = sv('g', { class: 'nd', tabindex: '0', role: 'button',
      'aria-label': `open ${D.sym(g)} and ${D.sym(r.partner)}, ${description}, ${f.what}` },
      sv('circle', { cx, cy, r: rad, fill: f.col, stroke: f.col, 'stroke-width': 1.6 }),
      f.dbl ? sv('circle', { cx, cy, r: Math.max(2.5, rad - 2.8), fill: 'none',
                             stroke: 'var(--paper)', 'stroke-width': 1.1 }) : null,
      sv('text', { x: cx, y: cy + rad + 11, 'text-anchor': 'middle', class: 'bl',
                   text: D.sym(r.partner) }),
      sv('text', { x: cx, y: cy + rad + 21, 'text-anchor': 'middle', class: 'br',
                   text: INT.format(r.rank) }),
      sv('title', { text: `${D.sym(g)} — ${D.sym(r.partner)} · ${description} · ${f.what}` }));
    const open = () => showPair(g, r.partner, r.table ? undefined : r.rank).catch(reportError);
    node.addEventListener('click', open);
    node.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); open(); }
    });
    kids.push(node);
  });
  return sv('svg', { class: 'bub', viewBox: `0 0 ${W} ${H}`, role: 'img',
    'aria-label': `${rows.length} best-ranked partners of ${D.sym(g)}` }, kids);
}

function partnerKey() {
  const dot = (i) => {
    const p = NET_PEN[i];
    return sv('svg', { width: 10, height: 10, 'aria-hidden': 'true',
        style: 'vertical-align:middle;margin:0 4px 0 10px' },
      sv('circle', { cx: 5, cy: 5, r: 4, fill: p.col, stroke: p.col, 'stroke-width': 1 }),
      p.dbl ? sv('circle', { cx: 5, cy: 5, r: 2.3, fill: 'none', stroke: 'var(--paper)',
                             'stroke-width': 0.9 }) : null);
  };
  return el('div', { class: 'key' },
    'size: rank, biggest first · ',
    ...KEY_ORDER.filter((i) => i !== 5).flatMap((i) => [dot(i), NET_PEN[i].key]));
}

function partnersLead(genes) {
  return genes.length > 1
    ? `the pairs ${D.sym(genes[0])} and ${D.sym(genes[1])} rank highest in`
    : `the pairs ${D.sym(genes[0])} ranks highest in`;
}

// A gene view owns its drawing even while its pair inspector is open.
// The table supplies the rows in display order. Scrolling never changes membership.
let tableView = null, drawing = null, limit = 10, revision = 0, pendingDraw;
const mutualIndex = new Map();

function tableChanged(view) {
  tableView = view;
  clearTimeout(pendingDraw);
  revision++;
  const box = $('partners');
  if (!view) {
    box.replaceChildren();
    box.hidden = true;
    if (!partnerList.active()) { drawing = null; limit = 10; }
    return;
  }
  box.hidden = false;
  renderTablePartners();
}

function screenBits(label) {
  // Bit 3 marks gene-label records, which don't encode training membership.
  return label ? 8 | label.label | (label.weight === 100 ? 2 : 0) : null;
}

function tableDescription(r) {
  return `row ${r.rank} · score ${fScore(r.score)} · raw rank ${INT.format(r.raw)} · Min Z ${r.minZ.toFixed(2)} · Z rank ${INT.format(r.adjusted)} · gain ${INT.format(r.gain)}`;
}

async function tableNetwork(g, rows, mode) {
  if (!mutualIndex.has(mode)) {
    mutualIndex.set(mode, D.whole('reciprocal' + mode + '.bin').then(buf => {
      if (buf.byteLength !== D.M.nGenes * 20) throw new Error('Invalid reciprocal partner index');
      return new Uint16Array(buf);
    }).catch(err => { mutualIndex.delete(mode); throw err; }));
  }
  const [index] = await Promise.all([mutualIndex.get(mode), D.loadGoCat().catch(() => false)]);
  const neighbors = id => index.subarray(id * 10, id * 10 + 10);
  const edges = rows.map(r => ({ a:g, b:r.id, star:true, cls:r.cls, tip:tableDescription(r) }));
  for (const r of rows) {
    for (const s of rows) {
      if (s.id <= r.id || !neighbors(r.id).includes(s.id) || !neighbors(s.id).includes(r.id)) continue;
      edges.push({a:r.id, b:s.id, star:false, cls:null, tip:'reciprocal top 10 by score'});
    }
  }
  if (!(mode & 2)) {
    await Promise.all(edges.filter(e => !e.star).map(async e => {
      e.cls = screenBits(await D.pairLabel(e.a,e.b));
    }));
  }
  return { hubs:[g], partners:rows.map(r => r.id), edges,
    table:new Map(rows.map(r => [r.id,r])), hubRank:new Map(rows.map(r => [r.id,r.rank])) };
}

function networkViewport(svg) {
  const view = el('div', {class:'net-view', tabindex:0, 'aria-label':'Scrollable gene network'}, svg);
  const label = el('output', {'aria-live':'polite'});
  const controls = el('div', {class:'net-zoom'});
  const frame = el('div', {class:'net-frame'},controls,view);
  let zoom = 1;
  const {width, height} = svg.viewBox.baseVal;
  function fitWidth() {
    // At 100% fit both dimensions. Zoom may exceed the viewport in either direction.
    const vh = document.fullscreenElement === frame ? 89 : 68;
    svg.style.width = `min(${100*zoom}%, ${vh*zoom*width/height}vh, ${width*1.35*zoom}px)`;
  }
  function scale(next) {
    const ratio = next / zoom;
    zoom = next;
    const x = view.scrollLeft + view.clientWidth/2, y = view.scrollTop + view.clientHeight/2;
    fitWidth();
    label.textContent = Math.round(100*zoom) + '%';
    view.scrollLeft = ratio*x - view.clientWidth/2;
    view.scrollTop = ratio*y - view.clientHeight/2;
    minus.disabled = zoom <= 1;
    plus.disabled = zoom >= 5;
  }
  const button = (text, title, onclick) => el('button', {class:'link',type:'button',
    title, 'aria-label':title, onclick}, text);
  const minus = button('−','Zoom out', () => scale(Math.max(1,zoom/1.5)));
  const plus = button('+','Zoom in', () => scale(Math.min(5,zoom*1.5)));
  controls.append(minus,label,plus,button('Fit','Fit network', () => scale(1)));
  if (frame.requestFullscreen && document.fullscreenEnabled) {
    const expand = button('Expand','Toggle full screen', () => {
      if (document.fullscreenElement === frame) document.exitFullscreen().catch(reportError);
      else frame.requestFullscreen().catch(reportError);
    });
    frame.addEventListener('fullscreenchange', () => {
      expand.textContent = document.fullscreenElement === frame ? 'Exit full screen' : 'Expand';
      scale(1);
    });
    controls.append(expand);
  }
  minus.disabled = true;
  label.textContent = '100%';
  fitWidth();
  return frame;
}

function renderTablePartners() {
  const box = $('partners'), ticket = ++revision;
  clearTimeout(pendingDraw);
  const {g, rows: source, order, mode} = tableView;
  const rows = source.slice(0,limit).map((r,i) => ({
    ...r, partner:r.id, rank:i+1, cls:screenBits(r.label), table:true,
  }));
  const controls = el('div', {class:'partner-actions'});
  function action(label, fn) {
    controls.append(el('button', {class:'link', type:'button', onclick:() => {
      fn(); renderTablePartners();
    }},label));
  }
  if (drawing !== 'network') action('Draw as a network', () => { drawing = 'network'; });
  if (drawing !== 'strip') action('Show as a strip', () => { drawing = 'strip'; });
  if (drawing) {
    const value = el('output', {for:'network-limit'}, String(rows.length));
    const slider = el('input', {id:'network-limit',type:'range',min:1,max:Math.max(1,source.length),
      value:Math.max(1,rows.length),step:1,disabled:source.length<2,'aria-label':'Partners to draw'});
    slider.addEventListener('input', () => { value.textContent = slider.value; });
    // Commit on release so dragging doesn't repeatedly solve a force layout.
    slider.addEventListener('change', () => {
      limit = slider.valueAsNumber;
      const focus = document.activeElement === slider;
      renderTablePartners();
      if (focus) $('network-limit').focus({preventScroll:true});
    });
    controls.append(el('label',{class:'network-limit'},'Partners',slider,value));
    for (const n of [10,30,100]) {
      if (n <= source.length) action('Show ' + n, () => { limit = n; });
    }
    action('Hide drawing', () => { drawing = null; });
  }
  box.replaceChildren(el('div', {class:'t'}, D.sym(g) + ' · table partners'),
    el('div', {class:'dim'}, rows.length
      ? `First ${rows.length} matching partners · ${order} · follows table sorting and filters`
      : 'No matching partners. Change the filters to see the drawing.'), controls);
  if (!rows.length || !drawing) return;
  if (drawing === 'strip') {
    box.append(partnerStrip(g,rows), el('div',{class:'key'},'Numbers and sizes follow table position.'),partnerKey());
    return;
  }
  const status = el('div', {class:'dim',role:'status'}, 'Drawing network…');
  box.append(status);
  pendingDraw = setTimeout(async () => {
    try {
      const d = await tableNetwork(g,rows,mode);
      if (revision !== ticket) return;
      const svg = networkSvg(d, Math.max(320,Math.min(760,box.clientWidth)));
      status.replaceWith(networkViewport(svg), el('div', {class:'key'},
        'Each partner connects to the query. Extra links join mutual top-10 partners by raw score under the same CE and label settings. Hover for ranks or select a partner to inspect the pair.'),
        networkKey(d));
    } catch (e) {
      if (revision !== ticket) return;
      status.replaceChildren('Could not draw the network. ', el('button', {
        class:'link', type:'button', onclick:renderTablePartners,
      },'Retry'));
      console.warn(e);
    }
  }, 100);
}

function offerPartners(genes, gen) {
  const box = $('partners');
  box.hidden = false;
  const strip = el('button', { class: 'link', type: 'button' },
    `show the ${PARTNERS_N[0]} best-ranked partners`);
  strip.addEventListener('click', () => {
    if (gen !== S.gen) return;
    loadPartners(genes, PARTNERS_N[0], gen, 'strip').catch(reportError);
  });
  const net = el('button', { class: 'link', type: 'button' }, 'draw them as a network');
  net.addEventListener('click', () => {
    if (gen !== S.gen) return;
    loadPartners(genes, PARTNERS_N[0], gen, 'network').catch(reportError);
  });
  box.replaceChildren(el('div', { class: 't' }, 'Best-ranked non-CE partners'),
    el('div', { class: 'dim' }, partnersLead(genes)),
    strip, el('span', { class: 'dim' }, ' · '), net);
}

async function loadPartners(genes, n, gen, mode) {
  const box = $('partners');
  box.replaceChildren(el('div', { class: 't' }, 'Best-ranked non-CE partners'),
    el('span', { class: 'dim' }, 'reading…'));
  if (mode === 'network') return loadNetwork(genes, n, gen);
  const strips = [];
  for (const g of genes) {
    const top = (await D.geneTop(g)).slice(0, n);
    if (gen !== S.gen) return;
    const cls = await Promise.all(top.map((r) => D.classAtRank(r.rank).catch(() => null)));
    if (gen !== S.gen) return;
    strips.push({ g, rows: top.map((r, i) => ({ ...r, cls: cls[i] })) });
  }

  const kids = [el('div', { class: 't' }, 'Best-ranked non-CE partners')];
  for (const st of strips) {
    if (!st.rows.length) {
      kids.push(el('div', { class: 'strip' }, el('div', { class: 'sh' },
        `${D.sym(st.g)} · ` + (D.isCE(st.g)
          ? 'the compact network covers non-CE pairs only'
          : 'no stored partners'))));
      continue;
    }
    kids.push(el('div', { class: 'strip' },
      el('div', { class: 'sh' },
        el('i', { class: 'gene', text: D.sym(st.g) }),
        ` · ${st.rows.length} best-ranked partners · click one to open the pair`),
      partnerStrip(st.g, st.rows)));
  }
  kids.push(partnerKey());
  kids.push(partnerSwitch(genes, n, gen, 'strip'));
  box.replaceChildren(...kids);
}

/** The "show 30 instead / draw as a network" row that both views carry. */
function partnerSwitch(genes, n, gen, mode) {
  const row = el('div', { style: 'margin-top:5px' });
  const add = (label, nn, mm) => {
    const b = el('button', { class: 'link small', type: 'button' }, label);
    b.addEventListener('click', () => {
      if (gen !== S.gen) return;
      loadPartners(genes, nn, gen, mm).catch(reportError);
    });
    if (row.firstChild) row.appendChild(el('span', { class: 'dim' }, ' · '));
    row.appendChild(b);
  };
  const other = PARTNERS_N.find((v) => v !== n);
  if (other) add(`show ${other} instead`, other, mode);
  add(mode === 'network' ? 'back to the strip' : 'draw them as a network', n,
      mode === 'network' ? 'strip' : 'network');
  return row;
}


/* ------------------------------------------------- the same partners, drawn as a network */

/**
 * A gene and its best-ranked partners as a grouped network: every gene drawn once, grouped into
 * shaded Gene Ontology areas, a line for every pair the drawing is about.
 *
 * The edge rule is the whole design.  "Y is among X's 200 best partners" joins almost everything to
 * almost everything -- measured over 40 genes, 39.5% of all possible partner pairs qualify at 30
 * partners, and BRCA2's best ten are a COMPLETE graph -- so that rule draws a hairball, not a
 * network.  Thresholding on rank barely helps (54-58%).  What works is RECIPROCITY: a line between
 * two partners only when each is among the other's ten best.  Over 57 genes that gives a median of
 * 10 lines among 30 partners, and 2 among 10 -- sparse enough to read, and it means something
 * stronger than proximity.
 *
 * Costs one 1,600-byte range per gene drawn (top.bin) plus a class lookup per line, so it is behind
 * a click like everything else here.
 */
const NET_PARTNER_K = 10;        // reciprocity window: each must be in the other's K best

function pkey(a, b) { return a < b ? a + ':' + b : b + ':' + a; }

async function networkData(genes, n, gen) {
  await D.loadGoCat().catch(() => false);
  if (gen !== S.gen) return null;

  const hubs = genes.slice();
  const tops = new Map();
  for (const g of hubs) {
    tops.set(g, await D.geneTop(g));
    if (gen !== S.gen) return null;
  }
  const partners = [], seen = new Set(hubs);
  for (const g of hubs) {
    for (const r of tops.get(g).slice(0, n)) {
      if (!seen.has(r.partner)) { seen.add(r.partner); partners.push(r.partner); }
    }
  }
  await Promise.all(partners.map(async (g) => { tops.set(g, await D.geneTop(g).catch(() => [])); }));
  if (gen !== S.gen) return null;

  const rankOf = new Map(), best10 = new Map();
  for (const [g, list] of tops) {
    best10.set(g, new Set(list.slice(0, NET_PARTNER_K).map((r) => r.partner)));
    for (const r of list) rankOf.set(pkey(g, r.partner), r.rank);
  }
  // the rank under a partner is the rank of its pair WITH THE GENE THAT WAS OPENED (the better of
  // the two when a pair was opened), never its best rank with some other node in the drawing
  const hubRank = new Map();
  for (const g of hubs) {
    for (const r of tops.get(g).slice(0, n)) {
      if (!hubRank.has(r.partner) || r.rank < hubRank.get(r.partner)) hubRank.set(r.partner, r.rank);
    }
  }

  const edges = new Map();
  const put = (a, b, star) => {
    const k = pkey(a, b);
    if (!edges.has(k)) edges.set(k, { a, b, rank: rankOf.get(k) || null, star });
  };
  for (const g of hubs) for (const r of tops.get(g).slice(0, n)) put(g, r.partner, true);
  if (hubs.length === 2) put(hubs[0], hubs[1], true);
  for (let i = 0; i < partners.length; i++) {
    for (let j = i + 1; j < partners.length; j++) {
      const a = partners[i], b = partners[j];
      if (best10.get(a) && best10.get(b) && best10.get(a).has(b) && best10.get(b).has(a)) put(a, b, false);
    }
  }
  const list = [...edges.values()];
  await Promise.all(list.map(async (e) => {
    e.cls = e.rank ? await D.classAtRank(e.rank).catch(() => null) : null;
  }));
  if (gen !== S.gen) return null;

  return { hubs, partners, edges: list, hubRank, possible: partners.length * (partners.length - 1) / 2 };
}

/** Andrew's monotone chain, then one polygon whose equal-coloured stroke dilates and rounds it. */
function hull(points) {
  const p = points.slice().sort((u, v) => u[0] - v[0] || u[1] - v[1]);
  if (p.length < 3) return p;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop();
    lower.push(q);
  }
  const upper = [];
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop();
    upper.push(q);
  }
  lower.pop(); upper.pop();
  return lower.concat(upper);
}

/* --------------------------------------------------------------------------------- the drawing
 * Drawn the way the top-predictions network of the paper is drawn, so that a reader who has seen
 * one recognises the other: every gene once, as a WHITE circle fitted to its own italic name, the
 * name inside it; the genes of a GO category on a soft grey area with the category's name in bold
 * on top of it; straight lines between circle centres, clipped at the circles.
 *
 * The published figure places all that with 70,000 annealing steps over 16 seeds and a set of hard
 * constraints.  That does not belong in a click handler, so the positions here come from a small
 * deterministic force layout instead: springs on the drawn pairs, a pull to the centroid of the
 * gene's own category, repulsion everywhere, and a hard separation that is wider between two
 * categories than inside one (which is what keeps the grey areas apart).  No random numbers --
 * the seed positions are a golden-angle spiral per category -- so a gene's drawing is the same on
 * every visit.
 */
const NET_FS = 9.5;          // gene name, px, italic
const NET_CAP = 6.9;         // cap height of the name at NET_FS
const NET_INK_PAD = 3.6;     // white between the name and the inner edge of the outline
const AREA_FS = 11;          // category name, bold
const AREA_HALO = 9;         // grey around the circles and the category name
const AREA_PAD = 5;          // category name box -> the highest circle of its area
const GENE_GAP = 8;          // between two circles of one category
const PAIR_GAP = 17;         // spring target between the two circles of a drawn pair
const CAT_GAP = 24;          // between circles of different categories
const CAT_SEP = 26;          // white between two grey areas (enforced on the areas, not the circles)

/* Text has to be measured before anything can be placed, and getBBox needs the element in the
 * document.  A canvas measures the same glyphs at the same size without one. */
let _mctx = null, _mfam = '';
function measure(s, size, weight, style) {
  if (!_mctx) {
    _mctx = document.createElement('canvas').getContext('2d');
    _mfam = getComputedStyle(document.body).fontFamily || 'Helvetica, Arial, sans-serif';
  }
  _mctx.font = `${style || 'normal'} ${weight || 'normal'} ${size}px ${_mfam}`;
  return _mctx.measureText(s).width;
}

/** Circle radius: the name's own ink, NET_INK_PAD of white, then the outline. */
function netRadius(sym) {
  const w = measure(sym, NET_FS, 'normal', 'italic');
  return Math.max(12.5, Math.hypot(w / 2, NET_CAP / 2) + NET_INK_PAD);
}

/* One pen per screen-label class, used for a line, a gene's outline and a strip circle alike.
 * PURPLE is a pair no screen of the dataset has tested -- a prediction and nothing else, which is
 * what this page exists to show.  What a screen already settled is green (it reported SL) or grey
 * (it reported not SL), and recedes.  A robust label is the DOUBLE line: it is rare enough in a
 * drawing of thirty partners that doubling it costs nothing, and rare enough to be worth pointing
 * at.  The order is the precedence used for a gene's outline: a reported SL first, then untested,
 * then a reported not SL. */
// w / dbl: the LINE.  cw: the gene's outline, which carries the colour only -- robust and lenient
// share a width, because the outline says what a gene's neighbourhood holds, not how firmly.
const DBL_SEP = 2.6;            // between the two strokes of a double line
const NET_PEN = [
  { col: 'var(--green)',  w: 1.2, dbl: true,  cw: 1.6, key: 'screened SL, robust' },
  { col: 'var(--green)',  w: 1.5, dbl: false, cw: 1.6, key: 'screened SL' },
  { col: 'var(--purple)', w: 1.3, dbl: false, cw: 1.5, key: 'never tested \u2014 prediction only' },
  { col: 'var(--grey)',   w: 1.0, dbl: true,  cw: 1.2, key: 'screened not SL, robust' },
  { col: 'var(--grey)',   w: 1.1, dbl: false, cw: 1.2, key: 'screened not SL' },
  { col: 'var(--rule)',   w: 0.8, dbl: false, cw: 0.9, key: 'not recorded here' },
];
// reading order of the key: the prediction first, then what a screen settled, each rare robust
// label right after the lenient one it qualifies
const KEY_ORDER = [2, 1, 0, 4, 3, 5];

/** A line in a pen: one stroke, or two parallel ones DBL_SEP apart for a robust label. */
function penStroke(pen, x1, y1, x2, y2, ux, uy) {
  const base = { stroke: pen.col, 'stroke-width': pen.w, 'stroke-linecap': 'round' };
  if (!pen.dbl) return sv('line', { x1, y1, x2, y2, ...base });
  const ox = -uy * DBL_SEP / 2, oy = ux * DBL_SEP / 2;
  return [
    sv('line', { x1: x1 + ox, y1: y1 + oy, x2: x2 + ox, y2: y2 + oy, ...base }),
    sv('line', { x1: x1 - ox, y1: y1 - oy, x2: x2 - ox, y2: y2 - oy, ...base }),
  ];
}

function penOf(cls) {
  const c = D.classInfo(cls);
  // No class byte means "no screen tested it" ONLY when the payload can answer at all: without
  // pred_prefix.bin or class.bin every rank reads null, and calling that an untested pair would
  // turn a missing file into a positive claim.
  if (!c) return D.classAvailable() ? 2 : 5;
  if (c.sl) return c.robust ? 0 : 1;
  return c.robust ? 3 : 4;
}
/** The full sentence, for a tooltip: the key has no room for "not used in training". */
function lineSays(cls) {
  const c = D.classInfo(cls);
  if (!c) {
    return D.classAvailable() ? 'no screen of the dataset tested this pair \u2014 a prediction only'
                              : 'this copy of the data does not say whether a screen tested it';
  }
  return `a screen reported ${c.sl ? 'SL' : 'not SL'} (${c.robust ? 'robust' : 'lenient'} label)`
    + (c.trained || (cls & 8) ? '' : ', not used in training');
}

/**
 * Positions, deterministic, radii fixed.  Four things act at once:
 *   * a spring on each drawn pair INSIDE a category, pulling its two genes to a readable gap;
 *   * a pull of every gene to the centroid of its own category, strong, so an area stays a blob;
 *   * a pull between two CATEGORIES for every line that runs between them -- on the categories as
 *     wholes, never on the two genes, or one gene with a far partner drags its whole area across
 *     the drawing and leaves a sliver of grey behind it (it did);
 *   * hard separation, between two circles and, treating each category as one disc that has to
 *     hold its genes AND its name, between two areas.
 * Everything cools to zero, and the last pass separates only, so no circle ends up under another.
 */
function netLayout(nodes, rad, catOf, groups, edges, labHalf) {
  const N = nodes.length;
  const ix = new Map(nodes.map((g, i) => [g, i]));
  const X = new Float64Array(N), Y = new Float64Array(N);
  const R = nodes.map((g) => rad.get(g));
  const C = nodes.map((g) => catOf.get(g));
  const gk = [...groups.keys()];
  const gi = new Map(gk.map((k, i) => [k, i]));
  const member = gk.map((k) => groups.get(k).map((g) => ix.get(g)));
  const labR = gk.map((k) => labHalf.get(k) || 0);

  // seed: the categories on a ring, their members on a golden-angle spiral inside it
  const ring = gk.length < 2 ? 0 : 46 + 26 * Math.sqrt(N);
  gk.forEach((k, j) => {
    const a = -Math.PI / 2 + (2 * Math.PI * j) / gk.length;
    const ms = groups.get(k);
    const gx = ring * Math.cos(a), gy = ring * Math.sin(a);
    const spread = 14 + 14 * Math.sqrt(ms.length);
    ms.forEach((g, i) => {
      const t = i * 2.39996323;
      const rr = spread * Math.sqrt((i + 0.6) / ms.length);
      X[ix.get(g)] = gx + rr * Math.cos(t);
      Y[ix.get(g)] = gy + rr * Math.sin(t);
    });
  });

  const inLinks = [], between = new Map();
  for (const e of edges) {
    const i = ix.get(e.a), j = ix.get(e.b);
    if (i === undefined || j === undefined) continue;
    if (C[i] === C[j]) { inLinks.push([i, j]); continue; }
    const u = gi.get(C[i]), v = gi.get(C[j]);
    const k = u < v ? u * 1000 + v : v * 1000 + u;
    between.set(k, (between.get(k) || 0) + 1);
  }
  const pull = [...between].map(([k, w]) => [Math.floor(k / 1000), k % 1000, Math.min(6, w)]);

  /** Every category as one disc: centre, and the radius that holds its genes and its own name. */
  const discs = () => member.map((ms, mi) => {
    let sx = 0, sy = 0;
    for (const i of ms) { sx += X[i]; sy += Y[i]; }
    sx /= ms.length; sy /= ms.length;
    let rr = 0;
    for (const i of ms) rr = Math.max(rr, Math.hypot(X[i] - sx, Y[i] - sy) + R[i]);
    return [sx, sy, Math.max(rr, labR[mi]) + AREA_HALO + AREA_FS];
  });
  const shift = (mi, dx, dy) => { for (const i of member[mi]) { X[i] += dx; Y[i] += dy; } };

  const IT = 560;
  for (let it = 0; it <= IT; it++) {
    const a = it < IT ? 1 - it / IT : 0;              // the last pass separates only
    if (a > 0) {
      for (const [i, j] of inLinks) {
        const dx = X[j] - X[i], dy = Y[j] - Y[i];
        const L = Math.hypot(dx, dy) || 0.01;
        const f = 0.08 * a * (L - (R[i] + R[j] + PAIR_GAP)) / L;
        X[i] += dx * f; Y[i] += dy * f; X[j] -= dx * f; Y[j] -= dy * f;
      }
      const c0 = discs();
      for (let mi = 0; mi < member.length; mi++) {
        const [sx, sy] = c0[mi];
        for (const i of member[mi]) { X[i] += (sx - X[i]) * 0.11 * a; Y[i] += (sy - Y[i]) * 0.11 * a; }
      }
      for (const [u, v, w] of pull) {
        const dx = c0[v][0] - c0[u][0], dy = c0[v][1] - c0[u][1];
        const L = Math.hypot(dx, dy) || 0.01;
        const want = c0[u][2] + c0[v][2] + CAT_SEP;
        if (L > want) {
          const f = 0.013 * a * w * (L - want) / L;
          shift(u, dx * f, dy * f); shift(v, -dx * f, -dy * f);
        }
      }
    }
    for (let i = 0; i < N; i++) {
      for (let j = i + 1; j < N; j++) {
        let dx = X[j] - X[i], dy = Y[j] - Y[i];
        let L = Math.hypot(dx, dy);
        if (L < 1e-6) { dx = (i % 2 ? 1 : -1) * 0.8; dy = ((i + j) % 2 ? 1 : -1) * 0.8; L = 1.13; }
        const want = R[i] + R[j] + (C[i] === C[j] ? GENE_GAP : CAT_GAP);
        if (L < want) {
          const p = (want - L) / L / 2;
          X[i] -= dx * p; Y[i] -= dy * p; X[j] += dx * p; Y[j] += dy * p;
        } else if (a > 0 && C[i] === C[j] && L < want + 150) {
          const f = 22 * a / (L * L);                 // spread one category's own genes
          X[i] -= dx * f; Y[i] -= dy * f; X[j] += dx * f; Y[j] += dy * f;
        }
      }
    }
    for (let p = 0; p < 2; p++) {
      const c = discs();
      for (let u = 0; u < c.length; u++) {
        for (let v = u + 1; v < c.length; v++) {
          let dx = c[v][0] - c[u][0], dy = c[v][1] - c[u][1];
          let L = Math.hypot(dx, dy);
          if (L < 1e-6) { dx = 1; dy = 0.31; L = 1.047; }
          const want = c[u][2] + c[v][2] + CAT_SEP;
          if (L < want) {
            const sh = (want - L) / L / 2;
            shift(u, -dx * sh, -dy * sh); shift(v, dx * sh, dy * sh);
          }
        }
      }
    }
  }
  const pos = new Map();
  nodes.forEach((g, i) => pos.set(g, [X[i], Y[i]]));
  return pos;
}


function rectsHit(a, b, pad) {
  return a.x0 - pad < b.x1 && b.x0 - pad < a.x1 && a.y0 - pad < b.y1 && b.y0 - pad < a.y1;
}

function networkSvg(d, W) {
  const nodes = d.hubs.concat(d.partners);
  const rad = new Map(nodes.map((g) => [g, netRadius(D.sym(g))]));

  // the outline of a gene is the strongest class among the lines that touch it
  const strongest = new Map(nodes.map((g) => [g, NET_PEN.length - 1]));
  for (const e of d.edges) {
    const p = penOf(e.cls);
    for (const g of [e.a, e.b]) if (p < strongest.get(g)) strongest.set(g, p);
  }

  const catOf = new Map(), groups = new Map();
  for (const g of nodes) {
    const c = D.goCat(g);
    const k = c ? c.i : -2;
    catOf.set(g, k);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(g);
  }
  // biggest category first, and a stable order inside it, so the seed never depends on insertion
  const order = [...groups.entries()].sort((u, v) => v[1].length - u[1].length || u[0] - v[0]);
  const G = new Map(order.map(([k, ms]) => [k, ms.slice().sort(
    (u, v) => (d.hubRank.get(u) || 0) - (d.hubRank.get(v) || 0) || D.sym(u).localeCompare(D.sym(v)))]));

  // the category names are measured before the layout: an area has to hold its own name, and a
  // name is routinely wider than the genes under it ("Cell cycle & signaling" over two circles)
  const areaName = new Map([...G.keys()].map((k) =>
    [k, k === -2 ? 'not annotated' : ((D.goCat(G.get(k)[0]) || {}).name || 'category')]));
  const labHalf = new Map([...areaName].map(([k, nm]) => [k, measure(nm, AREA_FS, 'bold', 'normal') / 2]));

  const pos = netLayout(nodes, rad, catOf, G, d.edges, labHalf);

  // ----- the areas and their names, placed in the layout's own coordinates
  const areas = [];
  for (const [k, ms] of G) {
    let minx = Infinity, maxx = -Infinity, miny = Infinity, maxy = -Infinity, sx = 0;
    const pts = [], discs = [];
    for (const g of ms) {
      const [x, y] = pos.get(g), rr = rad.get(g) + AREA_HALO;
      sx += x;
      minx = Math.min(minx, x - rr); maxx = Math.max(maxx, x + rr);
      miny = Math.min(miny, y - rr); maxy = Math.max(maxy, y + rr);
      discs.push({ x0: x - rr, x1: x + rr, y0: y - rr, y1: y + rr });
      for (let i = 0; i < 16; i++) {
        const t = (2 * Math.PI * i) / 16;
        pts.push([x + rr * Math.cos(t), y + rr * Math.sin(t)]);
      }
    }
    const tw = labHalf.get(k) * 2;
    // keep the name over its own genes, unless it is wider than they are: then centre it
    const mx = sx / ms.length;
    const cx = tw >= maxx - minx ? mx : clamp(mx, minx + tw / 2, maxx - tw / 2);
    areas.push({ k, name: areaName.get(k), ms, pts, discs, tw, cx, minx, maxx, miny, maxy });
  }
  const labBox = (A, base) => ({ x0: A.cx - A.tw / 2, x1: A.cx + A.tw / 2,
                                 y0: base - AREA_FS * 0.76, y1: base + 2 });
  /* The figure puts a category's name on top of its area, and arranges the areas so that there is
   * room for it.  Here the areas are placed first, so for an area that sits under another one the
   * top is taken and the name would land on a neighbour's grey.  Each name therefore goes on
   * whichever of the two sides of its own area is freer, and only then is nudged clear. */
  const crowding = (A, box) => {
    let c = 0;
    for (const B of areas) {
      if (B === A) continue;
      for (const r of B.discs) {
        const w = Math.min(box.x1, r.x1) - Math.max(box.x0, r.x0);
        const h = Math.min(box.y1, r.y1) - Math.max(box.y0, r.y0);
        if (w > 0 && h > 0) c += w * h;
      }
    }
    return c;
  };
  for (const A of areas) {
    const up = A.miny - AREA_PAD, down = A.maxy + AREA_PAD + AREA_FS * 0.76;
    const cu = crowding(A, labBox(A, up)), cd = crowding(A, labBox(A, down));
    A.up = cu <= cd;                                   // ties go to the top, as the figure does
    A.base = A.up ? up : down;
    A.box = labBox(A, A.base);
  }
  // then clear of another area's genes, and of another name, in that same direction
  for (let pass = 0; pass < 8; pass++) {
    let moved = false;
    for (const A of areas) {
      const dir = A.up ? -1 : 1;
      let step = 0;
      for (const B of areas) {
        if (B === A) continue;
        for (const r of B.discs) {
          if (rectsHit(A.box, r, 2)) {
            step = Math.max(step, A.up ? A.box.y1 - r.y0 + 4 : r.y1 - A.box.y0 + 4);
          }
        }
        if (rectsHit(A.box, B.box, 3)) {
          step = Math.max(step, A.up ? A.box.y1 - B.box.y0 + 4 : B.box.y1 - A.box.y0 + 4);
        }
      }
      if (step > 0.5) {
        A.base += dir * step; A.box.y0 += dir * step; A.box.y1 += dir * step; moved = true;
      }
    }
    if (!moved) break;
  }
  for (const A of areas) {
    const p = 4;
    A.pts.push([A.box.x0 - p, A.box.y0 - p], [A.box.x1 + p, A.box.y0 - p],
               [A.box.x1 + p, A.box.y1 + p], [A.box.x0 - p, A.box.y1 + p]);
    A.hull = hull(A.pts);
  }

  // ----- the box: the drawing keeps its own scale, the viewBox follows it
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const A of areas) for (const [x, y] of A.hull) {
    x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
  }
  const M = 8;
  x0 -= M; y0 -= M; x1 += M; y1 += M;
  const bw = Math.max(1, x1 - x0), bh = Math.max(1, y1 - y0);

  const kids = [];

  // 1. the grey areas, under everything
  for (const A of areas) {
    const common = { fill: 'var(--area)', stroke: 'var(--area)', 'stroke-width': 7,
                     'stroke-linejoin': 'round', 'paint-order': 'stroke' };
    kids.push(A.hull.length >= 3
      ? sv('polygon', { points: A.hull.map((q) => q[0].toFixed(1) + ',' + q[1].toFixed(1)).join(' '), ...common },
          sv('title', { text: A.name }))
      : sv('circle', { cx: pos.get(A.ms[0])[0], cy: pos.get(A.ms[0])[1],
                       r: rad.get(A.ms[0]) + AREA_HALO, ...common }, sv('title', { text: A.name })));
  }
  // 2. the lines, the commonest class of THIS drawing first, so whatever is rare in it ends up on
  //    top: in a screened gene's neighbourhood that is the untested pair, in an unscreened one the
  //    opposite, and a fixed order would bury one of the two
  const freq = NET_PEN.map(() => 0);
  for (const e of d.edges) freq[penOf(e.cls)]++;
  for (const e of d.edges.slice().sort((u, v) => freq[penOf(v.cls)] - freq[penOf(u.cls)])) {
    const p1 = pos.get(e.a), p2 = pos.get(e.b);
    if (!p1 || !p2) continue;
    const pen = NET_PEN[penOf(e.cls)];
    const dx = p2[0] - p1[0], dy = p2[1] - p1[1], len = Math.hypot(dx, dy) || 1;
    const ux = dx / len, uy = dy / len;
    const r1 = rad.get(e.a) + 1, r2 = rad.get(e.b) + 1;
    if (len <= r1 + r2 + 2) continue;
    // a double line is two elements, so the whole pair goes in one group and the group carries
    // the tooltip: a title on one of the two strokes answers only half the hovers
    kids.push(sv('g', null,
      penStroke(pen, p1[0] + ux * r1, p1[1] + uy * r1, p2[0] - ux * r2, p2[1] - uy * r2, ux, uy),
      sv('title', {
        text: `${D.sym(e.a)} — ${D.sym(e.b)}`
          + (e.tip ? ' · ' + e.tip : e.rank ? ` · non-CE rank ${INT.format(e.rank)}` : '') + ' · ' + lineSays(e.cls),
      })));
  }

  // 3. the category names, over the lines: the published figure forbids an edge from crossing one
  //    outright, which a search of 70,000 steps can do and a click handler cannot, so the name
  //    carries a halo of its own grey instead and the lines stop at it
  for (const A of areas) {
    kids.push(sv('text', { x: A.cx, y: A.base, 'text-anchor': 'middle', class: 'ar', text: A.name }));
  }

  // 4. the genes: white, the name inside, the outline carrying the strongest class it is part of
  for (const g of nodes) {
    const [x, y] = pos.get(g);
    const isHub = d.hubs.includes(g);
    const pen = NET_PEN[strongest.get(g)];
    const rr = rad.get(g);
    const cat = D.goCat(g);
    const rank = d.hubRank.get(g);
    const description = isHub ? '' : d.table ? tableDescription(d.table.get(g))
      : rank ? 'non-CE rank ' + INT.format(rank) : '';
    const node = sv('g', { class: 'nd' + (isHub ? ' hub' : ''), tabindex: isHub ? null : '0',
      role: isHub ? null : 'button',
      'aria-label': isHub ? null
        : `open ${D.sym(g)} with ${D.sym(d.hubs[0])}${description ? ', ' + description : ''}` },
      sv('circle', { cx: x, cy: y, r: rr, fill: 'var(--paper)',
                     stroke: isHub ? 'var(--ink)' : pen.col,
                     'stroke-width': isHub ? 2.2 : pen.cw }),
      sv('text', { x, y: y + NET_CAP / 2, 'text-anchor': 'middle', class: 'gn', text: D.sym(g) }),
      sv('title', { text: `${D.sym(g)}${cat ? ' · ' + cat.name : ''}`
        + (isHub ? ' · the gene you opened'
                 : (description ? ' · ' + description : '')) }));
    if (!isHub) {
      const open = () => {
        if (document.fullscreenElement) document.exitFullscreen().catch(reportError);
        showPair(d.hubs[0], g, d.table ? undefined : rank || undefined).catch(reportError);
      };
      node.addEventListener('click', open);
      node.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); open(); }
      });
    }
    kids.push(node);
  }

  // The drawing keeps its own scale: the circles are fitted to 9.5 px names and blowing a small
  // network up to the full pane would blow the names up with it.  Only a drawing wider than the
  // pane is scaled, and then only down.
  const k = Math.min(1, W / bw);
  return sv('svg', { class: 'net', viewBox: `${x0.toFixed(1)} ${y0.toFixed(1)} ${bw.toFixed(1)} ${bh.toFixed(1)}`,
    width: Math.round(bw * k), height: Math.round(bh * k), role: 'img',
    'aria-label': `${nodes.length} genes and ${d.edges.length} lines` }, kids);
}

/** The key: a sample of each line the drawing actually holds, and how many of them there are. */
function networkKey(d) {
  const n = NET_PEN.map(() => 0);
  for (const e of d.edges) n[penOf(e.cls)]++;
  const kids = [el('span', { class: 'kh', text: 'Colour, on the lines and the gene outlines:' })];
  for (const i of KEY_ORDER) {
    if (!n[i]) continue;
    const pen = NET_PEN[i];
    kids.push(el('span', { class: 'ki' },
      sv('svg', { width: '26', height: '10', 'aria-hidden': 'true' },
        penStroke(pen, 1, 5, 25, 5, 1, 0)),
      `${pen.key} (${n[i]})`));
  }
  return el('div', { class: 'netkey' }, kids);
}

async function loadNetwork(genes, n, gen) {
  const box = $('partners');
  const d = await networkData(genes, n, gen);
  if (!d || gen !== S.gen) return;
  const W = Math.max(320, Math.min(760, Math.round(box.getBoundingClientRect().width) || 600));
  const recip = d.edges.filter((e) => !e.star).length;
  const nodes = d.hubs.length + d.partners.length;
  const svg = networkSvg(d, W);
  box.replaceChildren(
    el('div', { class: 't' }, 'Best-ranked non-CE partners'),
    el('div', { class: 'dim' },
      `${partnersLead(genes)} · ${nodes} genes, each drawn once, grouped by what they do · `
      + `click a gene to open its pair`),
    svg,
    el('div', { class: 'key' },
      `every line is a pair SLeigh ranks high, never a known interaction · `
      + `${d.edges.length - recip} run to the best-ranked partners, ${recip} more join two partners `
      + `that are among each other's ${NET_PARTNER_K} best · hover a line for its rank`),
    networkKey(d),
    partnerSwitch(genes, n, gen, 'network'));
}

function includeCE() {
  S.noCE = $('f-ce').checked = false;
  S.top = 1;
  S.cursorRank = null;
  updateCounts();
  note('Common-essential genes included to show this result.');
}

async function showGene(g, restore = false) {
  $('q').value = D.sym(g);
  S.cursorRank = null;
  S.pgen++;
  if (D.isCE(g) && S.noCE) includeCE();
  $('f-ce').disabled = D.isCE(g);
  if (restore) partnerList.select(null,null);
  else partnerList.show(g, Number(S.noCE)+2*Number(S.pred)).catch(reportError);
  D.warmPairPath();
  const gen = ++S.gen;
  S.sel = null;
  setHash(`#gene=${D.sym(g)}`);
  const head = el('span', null, el('i', { class: 'gene', text: D.sym(g) }),
    D.isCE(g) ? el('span', { class: 'chip ce', text: 'common-essential' }) : null);
  const topBox = el('div', { class: 'block' });
  const labBox = el('div', { class: 'block' });
  panel(head, [topBox, labBox]);
  if (matchMedia('(max-width: 1040px)').matches) {
    $('gene-ranking').scrollIntoView({block:'start'});
  }

  repaint();

  topBox.replaceChildren(el('div', { class: 't' }, 'Non-CE ranks · including measured pairs'),
    el('span', { class: 'dim' }, 'reading…'));
  const top = D.isCE(g) ? [] : await D.geneTop(g);
  if (gen !== S.gen) return;
  if (!top.length) {
    topBox.replaceChildren(el('div', { class: 't' }, 'Partner ranking'),
      el('span', { class: 'dim' }, D.isCE(g)
        ? 'See the full partner list for this common-essential gene.'
        : 'none stored for this gene'));
  }

  // the gene's screen labels, which also say which of its best partners were already measured
  const labs = await D.geneLabels(g);
  if (gen !== S.gen) return;
  const measured = new Set(labs.map((r) => r.partner));

  if (top.length) {
    // No logit column here: a gene's 25 best partners are spread over as many 65,536-rank gzip
    // blocks, and pulling them all would cost ~775 KB for one panel.  Rank is the useful number;
    // the pair panel gives the logit for the one pair you open.
    const shown = top.slice(0, 25);
    const rows = shown.map((rec) => el('li', null,
      el('span', null,
        el('button', {
          class: 'link', type: 'button',
          onclick: () => showPair(g, rec.partner, rec.rank).catch(reportError),
        },
          el('i', { class: 'gene', text: D.sym(rec.partner) })),
        measured.has(rec.partner)
          ? el('span', { class: 'chip', title: 'a screen of the dataset measured this pair, as SL '
              + 'or as not-SL; open the pair to see what it reported and whether the ensemble was '
              + 'fitted on it', text: 'measured' })
          : null),
      el('span', null, INT.format(rec.rank))));
    topBox.replaceChildren(
      el('div', { class: 't' }, 'Non-CE ranks · including measured pairs'),
      el('div', { class: 'dim', style: 'margin-bottom:3px' },
        `top ${shown.length} of ${INT.format(top.length)} stored \u00b7 by rank`),
      el('ul', { class: 'nbr' }, rows));
  }

  const sl = labs.filter((r) => r.label).length;
  labBox.replaceChildren(
    el('div', { class: 't' }, 'Screen labels'),
    labs.length
      ? el('div', null, dl([
        ['pairs measured', INT.format(labs.length)],
        ['reported SL', INT.format(sl)],
      ]))
      : el('span', { class: 'dim' }, 'this gene appears in no screen label'));
}

/* -------------------------------------------------------------------------------------- search */

/* The hyphen is the ONLY non-alphanumeric character in any of the 20,058 symbols, and 284 of
 * them use it (CENPS-CORT, HLA-DQB1, KRTAP5-4, ...).  So '-' must not be a separator: splitting
 * on it used to open the pair CENPS + CORT for someone who typed the single gene CENPS-CORT.
 * Resolve the whole string first, and only fall back to a hyphen split when the whole string is
 * not a symbol and both halves are. */
const SPLIT = /[\s,;/|+]+/;                      // every separator except the hyphen

function parseQuery(s) {
  const q = String(s).trim().toUpperCase();
  if (!q) return { kind: 'none', parts: [], ids: [] };

  const id = (t) => (D.M.bySymbol.has(t) ? D.M.bySymbol.get(t) : null);
  const parts = q.split(SPLIT).filter(Boolean);
  const ids = parts.map(id);

  // Two names for one gene is not a pair.  tri(a, a) is triOff[a] - 1, a VALID triangle index
  // belonging to somebody else -- "BRCA2 BRCA2" used to show PALM3-Q9BXE9's rank and score under
  // a BRCA2 . BRCA2 heading, and every shared-neighbour panel listed the gene's own neighbours as
  // shared with itself.  Send it to the gene page instead.
  if (parts.length >= 2 && ids[0] !== null && ids[1] !== null) {
    return ids[0] === ids[1] ? { kind: 'gene', g: ids[0] } : { kind: 'pair', a: ids[0], b: ids[1] };
  }
  if (parts.length === 1) {
    if (ids[0] !== null) return { kind: 'gene', g: ids[0] };     // whole string wins
    const t = parts[0];
    for (let i = t.indexOf('-'); i > 0; i = t.indexOf('-', i + 1)) {
      const a = id(t.slice(0, i)), b = id(t.slice(i + 1));
      if (a !== null && b !== null) return a === b ? { kind: 'gene', g: a } : { kind: 'pair', a, b };
    }
  }
  return { kind: 'none', parts, ids };
}

function suggestions(s) {
  const q = String(s).trim().toUpperCase();
  if (!q) return [];
  // complete the last token, but a hyphen does not start a new one (HLA-D... is one symbol)
  const last = q.split(SPLIT).filter(Boolean).pop() || '';
  if (last.length < 1) return [];
  const out = [];
  for (const g of D.M.sortedIds) {
    const sym = D.M.symbols[g].toUpperCase();
    if (sym.startsWith(last)) { out.push(g); if (out.length >= 12) break; }
  }
  return out;
}

function setupSearch() {
  const q = $('q'), ul = $('sugg');
  let cur = -1, items = [];

  const close = () => {
    ul.hidden = true; ul.replaceChildren(); cur = -1; items = [];
    q.setAttribute('aria-expanded', 'false');
    q.removeAttribute('aria-activedescendant');
  };

  const draw = (keepCursor) => {
    if (!keepCursor) cur = -1;                  // the list is rebuilt; an old index is meaningless
    items = suggestions(q.value);
    if (!items.length) return close();
    ul.replaceChildren(...items.map((g, i) =>
      el('li', {
        role: 'option', 'aria-selected': i === cur, id: 'sg' + i,
        onmousedown: (e) => { e.preventDefault(); pick(i); },
      }, el('i', { class: 'gene', text: D.sym(g) }),
        D.isCE(g) ? el('span', { class: 'ce', text: 'common-essential' }) : null)));
    ul.hidden = false;
    q.setAttribute('aria-expanded', 'true');
    q.setAttribute('aria-activedescendant', cur >= 0 ? 'sg' + cur : '');
  };

  const pick = (i) => {
    const g = items[i];
    if (g === undefined) return;
    const head = q.value.trim().split(/[\s,;/_\-+|]+/).filter(Boolean);
    head.pop();
    head.push(D.sym(g));
    q.value = head.join(' ');
    close();
    run();
  };

  const run = () => {
    const r = parseQuery(q.value);
    if (r.kind === 'pair') { showPair(r.a, r.b).catch(reportError); note(''); }
    else if (r.kind === 'gene') { showGene(r.g).catch(reportError); note(''); }
    else if (q.value.trim()) {
      const bad = r.parts.filter((p, i) => r.ids[i] === null);
      note(bad.length ? `not a gene in this map: ${bad.join(', ')}` : 'type a gene, or two genes for a pair');
    }
  };

  q.addEventListener('input', draw);
  q.addEventListener('blur', () => setTimeout(close, 120));
  q.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (ul.hidden) return draw();
      cur = clamp(cur + (e.key === 'ArrowDown' ? 1 : -1), 0, items.length - 1);
      draw(true);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (!ul.hidden && cur >= 0) pick(cur); else { close(); run(); }
    } else if (e.key === 'Escape') { close(); }
  });

  // same idea, a keystroke earlier
  $('jump').addEventListener('input', () => {
    const v = Number(String($('jump').value).replace(/[^0-9]/g, ''));
    if (v) warmViewRank(v);
  });

  $('jump').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const v = Number(String($('jump').value).replace(/[^0-9]/g, ''));
    if (!v) return;
    const total = viewTotal();
    if (v > total) return note(`the ${viewName()} view ends at ${INT.format(total)}`);
    goView(v);
  });
}

/* --------------------------------------------------------------------------------- navigation */

function setHash(h) { S.lastHash = h; if (location.hash !== h) history.replaceState(null, '', h || location.pathname); }

function fromHash() {
  const h = decodeURIComponent(location.hash || '');
  let m;
  if ((m = /^#pair=(.+)$/i.exec(h))) {
    // parseQuery handles both the comma form this page writes and the older A-B form
    const r = parseQuery(m[1]);
    if (r.kind === 'pair') {
      $('q').value = `${D.sym(r.a)} ${D.sym(r.b)}`;
      showPair(r.a, r.b).catch(reportError);
      return true;
    }
    // #pair=X,X is one gene twice; parseQuery turns it into a gene, and the link must still land
    // somewhere rather than leaving the pane blank
    if (r.kind === 'gene') {
      $('q').value = D.sym(r.g);
      showGene(r.g).catch(reportError);
      return true;
    }
  } else if ((m = /^#gene=(\S+)$/i.exec(h))) {
    const g = D.M.bySymbol.get(m[1].toUpperCase());
    if (g !== undefined) { $('q').value = m[1]; showGene(g).catch(reportError); return true; }
  } else if ((m = /^#rank=(\d+)$/.exec(h))) {
    goView(Number(m[1])); return true;
  }
  return false;
}

function wire() {
  window.addEventListener('resize', partnerList.refresh);
  const sc = $('scroller');
  sc.addEventListener('wheel', (e) => {
    e.preventDefault();
    const unit = e.deltaMode === 1 ? S.rowH : e.deltaMode === 2 ? S.rowH * S.visible : 1;
    move(Math.round(e.deltaY * unit / S.rowH) || (e.deltaY > 0 ? 1 : -1));
  }, { passive: false });

  // The list is virtual and #scroller has overflow:hidden, so a touch drag does nothing unless
  // we move it ourselves.  Without this the ranking cannot be scrolled on a phone at all.
  let touchY = null, touchAcc = 0;
  sc.addEventListener('touchstart', (e) => {
    touchY = e.touches[0].clientY; touchAcc = 0;
  }, { passive: true });
  sc.addEventListener('touchmove', (e) => {
    if (touchY === null) return;
    const y = e.touches[0].clientY;
    touchAcc += touchY - y;                     // drag up, move down the ranking
    touchY = y;
    const rows = Math.trunc(touchAcc / S.rowH);
    if (rows) { touchAcc -= rows * S.rowH; move(rows); }
    e.preventDefault();                         // and do not drag the page with it
  }, { passive: false });
  for (const ev of ['touchend', 'touchcancel']) {
    sc.addEventListener(ev, () => { touchY = null; }, { passive: true });
  }

  // The slider fires while it is still being dragged, so the order file the thumb is over can be
  // pulled to the edge during the gesture instead of after it: a cold 56 MB object costs 1.6-2.0 s
  // on its first range, and that is the whole stall the reader would otherwise see on release.
  $('pos').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    goView(v);
    warmViewRank(v);
  });

  // One handler for the page.  The arrows always act on the list -- stepping the open pair to
  // the next one, or scrolling when nothing is open -- and never scroll the document.
  document.addEventListener('keydown', (e) => {
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) {
      if (e.key === 'Escape') t.blur();
      return;                                  // the search box owns its own arrows
    }
    if (partnerList.active()) {
      if (e.key === 'Escape') dismissPanel();
      if (e.key === '/') { e.preventDefault(); $('q').focus(); $('q').select(); }
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (t && t.tagName === 'BUTTON' && e.key === ' ') return;
    const page = Math.max(1, S.visible - 1);
    switch (e.key) {
      case 'ArrowDown': case 'j': e.preventDefault(); step(1); return;
      case 'ArrowUp': case 'k': e.preventDefault(); step(-1); return;
      case 'PageDown': case ' ': e.preventDefault(); step(page); return;
      case 'PageUp': e.preventDefault(); step(-page); return;
      case 'Home': e.preventDefault(); S.cursorRank = null; goView(1); return;
      case 'End': e.preventDefault(); S.cursorRank = null; goView(viewTotal()); return;
      case '/': e.preventDefault(); $('q').focus(); $('q').select(); return;
      case 'Escape': if (S.sel) closeDetail(); return;
      default: return;
    }
  });

  let rt = 0;
  window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => { measureRows(); repaint(); }, 150); });
  window.addEventListener('hashchange', () => { if (location.hash !== S.lastHash) fromHash(); });
}

/* --------------------------------------------------------------------------------------- boot */

function reportError(e) {
  console.error(e);
  note('Something went wrong reading the data: ' + (e && e.message ? e.message : e), true);
}

async function main() {
  try {
    await D.init();
  } catch (e) { return reportError(e); }

  // head.bin and pred_prefix.bin are independent of each other and both were started in <head>;
  // awaiting them together costs one wait, not two.
  const [hasPred] = await Promise.all([
    D.loadPredIndex().catch((e) => { console.warn(e); return false; }),
    D.loadHead().catch((e) => { console.warn(e); return false; }),
  ]);
  S.hasPred = hasPred;
  S.pred = S.hasPred;

  document.querySelector('main').classList.add('solo');
  buildFilters();
  updateCounts();
  measureRows();
  setupSearch();
  wire();

  $('prov').textContent =
    `${INT.format(D.M.nGenes)} genes · ${D.M.graphs.length} support graphs · an ensemble of `
    + `3 models · CE marks genes essential in most cell lines`;

  if (!fromHash()) repaint();

  // The page is usable now.  Warm what the LIST can reach, and nothing else: a visitor who only
  // reads the first screenful should not make the origin push 900 MB to the edge.  The files a
  // selected gene or pair reaches are warmed when one is opened (see showPair / showGene).
  if ('requestIdleCallback' in window) requestIdleCallback(() => D.warmScrollPath(), { timeout: 2500 });
  else setTimeout(() => D.warmScrollPath(), 800);

  if (D.notes.rangeIgnored) {
    note('This server ignored the byte-range request, so the whole file was downloaded. '
      + 'On GitHub Pages ranges work and a visit costs a few hundred kilobytes.', true);
  }
}

main();
