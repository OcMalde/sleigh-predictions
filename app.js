/* app.js — SLeigh prediction browser.
 *
 * The page shows one thing: the ranking.  Everything else (search, filters, the detail pane)
 * exists to get you to a row of it.  Ranks and logits are read verbatim from the deposit; only
 * the per-graph contributions are reconstructed in the browser, and they are labelled as
 * approximate wherever they appear.
 */
'use strict';

import * as D from './data.js';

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

function geneSpan(g) {
  const s = el('span', { class: 'g' });
  s.appendChild(el('i', { class: 'gene', text: D.sym(g) }));
  if (D.isCE(g)) s.appendChild(el('span', { class: 'mark', text: ' CE' }));
  return s;
}

/* ------------------------------------------------------------------------------------- state */

const S = {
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
function viewTotal() { return (S.pred && S.hasPred) ? D.nPred() : D.M.nNonCE; }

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
  const gen = ++S.pgen;
  const total = viewTotal();
  S.top = clamp(S.top, 1, Math.max(1, total - S.visible + 1));

  const filtered = S.pred && S.hasPred;
  const r0 = filtered ? await D.rankOfPredRank(S.top) : S.top;
  if (gen !== S.pgen || r0 === null) return;

  const win = await D.viewWindow(r0, S.visible, filtered);
  if (gen !== S.pgen) return;

  if (win.length) {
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
  // Both rank columns are always drawn (the narrow layout keeps one).  The jump box names the one
  // the current view is ordered by: with the filter on that is the prediction rank, so typing 1
  // goes to prediction 1, which is overall rank 106.
  $('jumplabel').textContent = filtered ? 'prediction' : 'overall';
  // the visible label is not the accessible name: without this the box stays "jump to a rank"
  // while its meaning flips between two numberings that both accept every value typed into it
  $('jump').setAttribute('aria-label',
    filtered ? 'jump to a prediction rank' : 'jump to an overall rank');
  // a screen reader hears the list's name; with the filter off it is not the prediction ranking
  $('scroller').setAttribute('aria-label', filtered ? 'prediction ranking' : 'full ranking');

  const box = $('rows');
  const frag = document.createDocumentFragment();
  for (const { rank, pred, screened } of win) {
    const t = D.triAtRankCached(rank);
    const lg = D.logitAtRankCached(rank);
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
    if (screened) said.push('measured in one of our screens');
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
            screened ? el('span', { class: 'yes', title: 'one of our screens measured this pair' }) : null)
        : null);
    if (pair) {
      row.addEventListener('click', () => {
        S.cursorRank = rank;
        showPair(a, b, rank).catch(reportError);       // a throw here used to freeze the pane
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

  // the slider carries 171M positions over ~900 px, so it is a coarse seek; the rank box is exact
  const slider = $('pos');
  slider.max = String(Math.max(1, total - S.visible + 1));
  slider.value = String(S.top);
  $('posinfo').textContent =
    `${INT.format(S.top)}–${INT.format(Math.min(total, S.top + win.length - 1))} of ${INT.format(total)}`;

  // pairs that were still being fetched: redraw once the bytes land
  if (win.some(({ rank }) => D.triAtRankCached(rank) === null)) {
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
      const here = filtered ? await D.predRankOf(S.cursorRank) : S.cursorRank;
      if (here !== null) cur = here;
    }

    const v = clamp(cur + delta, 1, total);
    if (v < S.top) S.top = v;
    else if (v > S.top + S.visible - 1) S.top = v - S.visible + 1;
    S.top = clamp(S.top, 1, Math.max(1, total - S.visible + 1));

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

/** Centre the list on a RAW rank, converting to the current view's numbering. */
async function goRaw(rank) {
  let v = rank;
  if (S.pred && S.hasPred) {
    const pr = await D.predRankOf(rank);
    if (pr === null) {
      // the pair is a measured pair, so it has no row in this view — drop the filter for it
      $('f-pred').checked = false; S.pred = false;
      note('This pair was measured in a screen, so the predictions-only filter was turned off.');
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
  // Only one filter is offered.  The ranking itself covers the non-common-essential pairs, so
  // there is no common-essential toggle to give: a second ranking over all 201,151,653 pairs
  // would cost ~120 MB of the Pages budget to show a list that is 59-82% common-essential.
  $('filters').replaceChildren(
    mk('f-pred', 'predictions only', S.pred, !S.hasPred,
      S.hasPred ? 'Hide every pair any screen measured, as SL or as not-SL'
                : 'This payload has no screen-label index'));

  $('f-pred').addEventListener('change', (e) => {
    const anchorRaw = S.pred && S.hasPred ? null : S.top;
    S.pred = e.target.checked;
    // keep the reader roughly where they were, in raw-rank terms
    (async () => {
      if (S.top === 1) { repaint(); }                   // at the top, stay at the top
      else if (anchorRaw !== null) {
        // turning the filter ON: land on the first label-free row at or after where we were.
        // Never route this through goRaw(), which drops the filter again when the row it is
        // given is a measured pair -- which, near the top of the ranking, it almost always is.
        const w = await D.viewWindow(anchorRaw, 1, true);
        S.top = w.length ? w[0].view : 1;
        repaint();
      } else { const r = await D.rankOfPredRank(S.top); S.top = r || 1; repaint(); }
      updateCounts();
    })().catch(reportError);
  });
}

function updateCounts() {
  $('universe').textContent = `${INT.format(viewTotal())} ${viewName()}`;
}

/* ------------------------------------------------------------------------------- detail pane */

function closeDetail() {
  S.sel = null;
  S.cursorRank = null;
  $('detail').replaceChildren();
  document.querySelector('main').classList.add('solo');
  setHash('');
  repaint();
}

function panel(title, body) {
  const h = el('h2', null, title,
    el('button', { class: 'x', type: 'button', title: 'close', onclick: closeDetail }, '×'));
  $('detail').replaceChildren(h, ...body);
  document.querySelector('main').classList.remove('solo');
  // narrow layout puts the detail above the list, so a tap further down the list would otherwise
  // change something the reader cannot see
  if (window.matchMedia('(max-width: 860px)').matches) {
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

function labelChip(rec) {
  if (!rec) return null;
  const studies = D.studyNames(rec.studies);
  const txt = (rec.label ? 'SL' : 'not SL') + ' · ' + (rec.weight === 100 ? 'robust' : 'lenient');
  return el('span', null,
    el('span', { class: 'chip ' + (rec.label ? 'sl' : 'nsl'), text: txt }),
    studies && studies.length ? el('span', { class: 'dim', text: ' ' + studies.join(', ') }) : null);
}

async function showPair(a, b, knownRank) {
  if (a > b) { const t = a; a = b; b = t; }
  const gen = ++S.gen;
  S.sel = { a, b };
  setHash(`#pair=${encodeURIComponent(D.sym(a))},${encodeURIComponent(D.sym(b))}`);

  const head = el('span', null, el('i', { class: 'gene', text: D.sym(a) }), ' · ',
    el('i', { class: 'gene', text: D.sym(b) }));
  const facts = el('div', { class: 'block' });
  const contribBox = el('div', { class: 'block' });
  const labelBox = el('div', { class: 'block' });
  const nbrBox = el('div', { class: 'block' });
  panel(head, [facts, contribBox, labelBox, nbrBox]);
  repaint();

  facts.replaceChildren(el('span', { class: 'dim', text: 'locating…' }));

  // 1. the exact rank, from the ranking itself — never from the reconstruction
  let res;
  if (knownRank) res = { kind: 'exact', rank: knownRank, via: 'list' };
  else res = await D.exactRank(a, b, D.CFG.rankScanDefault, null,
    (n) => { if (gen === S.gen) facts.replaceChildren(el('span', { class: 'dim', text: `scanning… ${INT.format(n)} ranks` })); });
  if (gen !== S.gen) return;

  const rows = [];
  if (res.kind === 'exact') {
    const lg = await D.logitAtRank(res.rank);
    if (gen !== S.gen) return;
    const pr = S.hasPred ? await D.predRankOf(res.rank) : null;
    if (gen !== S.gen) return;
    const pct = (res.rank / D.M.nNonCE) * 100;
    rows.push(['rank', INT.format(res.rank)]);
    rows.push(['of', INT.format(D.M.nNonCE) + ' pairs']);
    rows.push(['top', (pct < 0.01 ? pct.toPrecision(2) : pct.toFixed(2)) + '%']);
    if (S.hasPred) {
      rows.push(['among predictions', pr === null ? 'measured in a screen' : INT.format(pr) + ' of ' + INT.format(D.nPred())]);
    }
    rows.push(['score', fScore(D.sigmoid(lg))]);
    rows.push(['log-odds', fLogit(lg)]);
    facts.replaceChildren(dl(rows), el('div', { class: 'dim', style: 'margin-top:4px' },
      'read from the deposited predictions'));
    // a pair reached by search is not on screen; bring the list to it (a click already is)
    if (!knownRank) goRaw(res.rank).catch(reportError);
  } else if (res.kind === 'ce') {
    rows.push(['rank', 'not ranked']);
    facts.replaceChildren(dl(rows), el('div', { class: 'dim', style: 'margin-top:4px' },
      'One of these genes is common-essential, so the pair is outside the ranked universe. '
      + 'Its score below is still the model’s.'));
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

  // 3. screen label, if any
  const rec = await D.pairLabel(a, b);
  if (gen !== S.gen) return;
  labelBox.replaceChildren(el('div', { class: 't' }, 'Screen label'),
    rec ? labelChip(rec) : el('span', { class: 'dim' }, 'no screen reports this pair'));

  // 4. where the two genes meet in the support graphs
  await renderShared(nbrBox, a, b, gen);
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

/* Data types and their colours, copied verbatim from the figures' palette
   (rerun_v2/figures/fig5/data/palette.json, which prepare_data.py builds from
   individual_evaluation/scripts/feature_config.py CATEGORY_COLOR, the main graph's grey from
   slugmae_experiments/scripts/plot_ablation_dots.py, and the graph -> type map from
   slugmae_experiments/scripts/plot_ablation_scatter.py CAT_OF).  A data type must wear the same
   colour here as in Figures 1C, 3E and 5; colouring the bars by SIGN instead, as this panel used
   to, made the eleven support graphs look like two kinds of thing. */
const TYPE_COLOUR = {
  'Main SL graph': '#BDBDBD',
  'Co-essentiality': '#332288',
  'Expression': '#117733',
  'PPI & complexes': '#DDCC77',
  'Functional annotation': '#CC6677',
  'Phylogenetic profile': '#AA4499',
};
// the figures' own order (palette.json type_order); the node of a neighbour shared in several
// data types takes the first of them in this order, so the picture never depends on meta.json
const TYPE_ORDER = ['Main SL graph', 'Co-essentiality', 'Expression', 'PPI & complexes',
                    'Functional annotation', 'Phylogenetic profile'];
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
      + `type, as in the paper's figures; hatched bars, left of the line, pull the score down`),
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

const SHARED_DRAWN = 12;            // rows the picture holds before it stops being readable

/**
 * The two genes, the neighbours they have in common, and the two-hop paths through them.
 *
 * This costs no extra payload: counting shared neighbours already reads both genes' adjacency in
 * all eleven support graphs out of graphs.bin, so the picture is drawn from bytes the panel had
 * anyway.  What it cannot do is draw them all -- BRCA2 and PARP1 share 247 neighbours in STRING
 * alone -- so it draws the most supported ones and says how many it left out.
 *
 * Layout is a double fan: gene A on the left, gene B on the right, one row per shared neighbour
 * down the middle, one line per supporting data type, coloured as in the paper's figures.  A line
 * per type rather than one line for the strongest keeps it honest: nothing is hidden behind a
 * "best" graph.  Labels carry a white halo (paint-order) so the lines may pass under them.
 */
function sharedSvg(a, b, items, drawn) {
  const W = 300, ROW = 20, PAD_T = 15, PAD_B = 12;
  const n = Math.max(1, drawn.length);
  const H = PAD_T + n * ROW + PAD_B;
  const xa = 20, xm = 150, xb = W - 20;
  const ymid = PAD_T + (n * ROW) / 2;
  const kids = [];

  // direct A-B edges first, so they sit behind everything: an arc dipping below the last row
  for (let j = 0; j < items.direct.length; j++) {
    const { colour } = typeOf(items.direct[j]);
    const apex = H - 5 - j * 3;
    kids.push(sv('path', {
      d: `M ${xa} ${ymid} Q ${xm} ${2 * apex - ymid} ${xb} ${ymid}`,
      fill: 'none', stroke: colour, 'stroke-width': 1.4, opacity: 0.9,
    }, sv('title', { text: `${D.sym(a)} and ${D.sym(b)} are joined directly in ${D.M.graphs[items.direct[j]]}` })));
  }

  drawn.forEach((e, i) => {
    const y = PAD_T + i * ROW + ROW / 2;
    const types = [...e.types.entries()];
    types.forEach(([name, t], j) => {
      const colour = TYPE_COLOUR[name] || 'var(--ink)';
      const off = (j - (types.length - 1) / 2) * 2.4;      // fan the bundle at the two hubs
      const tip = sv('title', { text: `${D.sym(a)} — ${D.sym(e.g)} — ${D.sym(b)} in ${name}` });
      kids.push(sv('path', { d: `M ${xa} ${ymid + off} L ${xm - 4} ${y}`, fill: 'none',
        stroke: colour, 'stroke-width': 1.1, opacity: 0.85 }, tip));
      kids.push(sv('path', { d: `M ${xm + 4} ${y} L ${xb} ${ymid + off}`, fill: 'none',
        stroke: colour, 'stroke-width': 1.1, opacity: 0.85 }));
    });
    const names = types.map((x) => x[0]);
    const first = TYPE_ORDER.find((n) => names.includes(n)) || names[0];
    const lead = TYPE_COLOUR[first] || 'var(--ink)';
    const node = sv('g', { class: 'nd', tabindex: '0', role: 'button',
      'aria-label': `open ${D.sym(e.g)}` },
      // the lead type still colours the node; several supporting types show as an ink outline,
      // so a multiply-supported neighbour never wears a colour no data type owns
      sv('rect', { x: xm - 3.5, y: y - 3.5, width: 7, height: 7, fill: lead,
        stroke: types.length > 1 ? 'var(--ink)' : null, 'stroke-width': types.length > 1 ? 1.2 : null }),
      sv('text', { x: xm + 8, y: y + 3.4, class: 'lb', text: D.sym(e.g) }),
      sv('title', { text: `${D.sym(e.g)} · shared in ${names.join(', ')}` }));
    node.addEventListener('click', () => showGene(e.g).catch(reportError));
    node.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); showGene(e.g).catch(reportError); }
    });
    kids.push(node);
  });

  for (const [x, g, anchor] of [[xa, a, 'start'], [xb, b, 'end']]) {
    kids.push(sv('circle', { cx: x, cy: ymid, r: 4.5, fill: 'var(--purple)' }));
    kids.push(sv('text', { x, y: ymid - 9, 'text-anchor': anchor, class: 'hb', text: D.sym(g) }));
  }
  return sv('svg', { class: 'gv', viewBox: `0 0 ${W} ${H}`, role: 'img',
    'aria-label': `${D.sym(a)} and ${D.sym(b)} with ${drawn.length} shared neighbours` }, kids);
}

async function renderShared(box, a, b, gen) {
  box.replaceChildren(el('div', { class: 't' }, 'Shared neighbours'),
    el('span', { class: 'dim' }, 'reading graphs…'));

  const shared = new Map();                 // neighbour -> { g, types: Map(type -> true), sum }
  const direct = [];                        // support graphs in which A and B are joined directly
  for (let k = 0; k < D.M.graphs.length; k++) {
    const [na, nb] = await Promise.all([D.graphNeighbors(k, a), D.graphNeighbors(k, b)]);
    if (gen !== S.gen) return;
    const wa = new Map();
    for (let i = 0; i < na.idx.length; i++) wa.set(na.idx[i], na.w[i]);
    if (wa.has(b)) direct.push(k);
    const name = typeOf(k).name;
    for (let i = 0; i < nb.idx.length; i++) {
      const x = nb.idx[i];
      if (x === a || x === b || !wa.has(x)) continue;
      let e = shared.get(x);
      if (!e) { e = { g: x, types: new Map(), sum: 0 }; shared.set(x, e); }
      e.types.set(name, true);
      e.sum += Math.min(wa.get(x), nb.w[i]);   // the weaker of the two hops bounds the path
    }
  }

  // most data types first, then the strongest two-hop support.  Ties are broken by gene index so
  // that the same pair always draws the same picture.
  const all = [...shared.values()].sort((p, q) =>
    q.types.size - p.types.size || q.sum - p.sum || p.g - q.g);
  const drawn = all.slice(0, SHARED_DRAWN);

  const kids = [el('div', { class: 't' }, 'Shared neighbours')];
  if (drawn.length) {
    kids.push(sharedSvg(a, b, { direct }, drawn));
    kids.push(el('div', { class: 'dim' },
      all.length > drawn.length
        ? `${INT.format(drawn.length)} of ${INT.format(all.length)} shared neighbours drawn, `
          + 'the ones supported by the most data types · click one to open it'
        : `${INT.format(all.length)} shared neighbour${all.length === 1 ? '' : 's'}`
          + ' · click one to open it'));
  } else {
    kids.push(el('span', { class: 'dim' }, 'the two genes share no neighbour in any support graph'));
  }
  if (direct.length) {
    kids.push(el('div', { class: 'dim', style: 'margin-top:3px' },
      `joined directly in ${direct.map((k) => D.M.graphs[k]).join(', ')}`));
  }
  box.replaceChildren(...kids);
}

async function showGene(g) {
  const gen = ++S.gen;
  S.sel = null;
  setHash(`#gene=${D.sym(g)}`);
  const head = el('span', null, el('i', { class: 'gene', text: D.sym(g) }),
    D.isCE(g) ? el('span', { class: 'chip ce', text: 'common-essential' }) : null);
  const topBox = el('div', { class: 'block' });
  const labBox = el('div', { class: 'block' });
  panel(head, [topBox, labBox]);
  repaint();

  topBox.replaceChildren(el('div', { class: 't' }, 'Best predicted partners'),
    el('span', { class: 'dim' }, 'reading…'));
  const top = await D.geneTop(g);
  if (gen !== S.gen) return;
  if (!top.length) {
    topBox.replaceChildren(el('div', { class: 't' }, 'Best predicted partners'),
      el('span', { class: 'dim' }, D.isCE(g)
        ? 'common-essential genes are not in the ranked universe'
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
        measured.has(rec.partner) ? el('span', { class: 'chip', text: 'measured' }) : null),
      el('span', null, INT.format(rec.rank))));
    topBox.replaceChildren(
      el('div', { class: 't' }, 'Best predicted partners'),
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

  if (parts.length >= 2 && ids[0] !== null && ids[1] !== null) {
    return { kind: 'pair', a: ids[0], b: ids[1] };
  }
  if (parts.length === 1) {
    if (ids[0] !== null) return { kind: 'gene', g: ids[0] };     // whole string wins
    const t = parts[0];
    for (let i = t.indexOf('-'); i > 0; i = t.indexOf('-', i + 1)) {
      const a = id(t.slice(0, i)), b = id(t.slice(i + 1));
      if (a !== null && b !== null) return { kind: 'pair', a, b };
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
  } else if ((m = /^#gene=(\S+)$/i.exec(h))) {
    const g = D.M.bySymbol.get(m[1].toUpperCase());
    if (g !== undefined) { $('q').value = m[1]; showGene(g).catch(reportError); return true; }
  } else if ((m = /^#rank=(\d+)$/.exec(h))) {
    goView(Number(m[1])); return true;
  }
  return false;
}

function wire() {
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

  $('pos').addEventListener('input', (e) => goView(Number(e.target.value)));

  // One handler for the page.  The arrows always act on the list -- stepping the open pair to
  // the next one, or scrolling when nothing is open -- and never scroll the document.
  document.addEventListener('keydown', (e) => {
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) {
      if (e.key === 'Escape') t.blur();
      return;                                  // the search box owns its own arrows
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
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

  try { S.hasPred = await D.loadPredIndex(); } catch (e) { console.warn(e); S.hasPred = false; }
  S.pred = S.hasPred;

  document.querySelector('main').classList.add('solo');
  buildFilters();
  updateCounts();
  measureRows();
  setupSearch();
  wire();

  $('prov').textContent =
    `${INT.format(D.M.nGenes)} genes · ${D.M.graphs.length} support graphs · an ensemble of `
    + `3 models · genes essential in most cell lines are not ranked`;

  if (!fromHash()) repaint();

  if (D.notes.rangeIgnored) {
    note('This server ignored the byte-range request, so the whole file was downloaded. '
      + 'On GitHub Pages ranges work and a visit costs a few hundred kilobytes.', true);
  }
}

main();
