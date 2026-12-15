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
import { csv, download, figure, initHelp } from './ui.js';
import { buildNetwork, describe } from './network.js';
import { createBrowser, partners } from './partners.js';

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
  $('jumplabel').textContent = filtered ? 'unlabelled rank' : S.noCE ? 'non-CE rank' : 'all-pair rank';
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
              ? (record.full && !record.nonRank ? el('span', {class:'chip',title:'Labelled CE pair'},'Labelled') : trainChip(cls)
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
      note('Showing labelled pairs to include this result.');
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
    const lab = el('label', { for: id, class: disabled ? 'off' : null, 'data-tip':title || null },
      cb, el('span', { text: label }));
    return lab;
  };
  $('filters').replaceChildren(
    mk('f-ce','Exclude CE',S.noCE,false,'Exclude pairs containing a common-essential gene'),
    mk('f-pred','Unlabelled only',S.pred,!S.hasPred,'Exclude pairs measured in the seven training screens'));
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
  $('head').querySelector('.p').textContent = 'Unlabelled';
  $('head').querySelector('.r').dataset.tip = 'Rank among pairs ' + scope + ', including measured pairs';
  $('head').querySelector('.p').dataset.tip = 'Rank among label-free pairs ' + scope;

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
  document.querySelector('main').classList.add('solo');
  note('');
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
const graphNames=['Biological process','Cellular component','PPI (BioGRID)','Co-essentiality','Co-expression','Co-complex','Co-evolution','PPI (STRING)','Negative co-expression','Negative co-essentiality','Complementary evolution','Synthetic lethality'];
const graphTips=['Similarity in GO biological processes','Similarity in GO cellular components','Protein interactions from BioGRID','Similar dependency profiles','Positively correlated expression','Membership in the same protein complex','Similar presence across species','Protein associations in STRING, which may be indirect','Negatively correlated expression','Negatively correlated dependency profiles','Complementary presence across species','Main synthetic lethality graph'];
const graphInfo=k=>graphTips[k]+' · '+D.M.graphLabels[k];
const btn=(text,onclick,active)=>el('button',{class:'action',type:'button',onclick,'aria-pressed':active},text);
const info=text=>el('button',{type:'button',class:'info','data-tip':text,'aria-label':text},'i');
function trainSaid(cls){
  const c=D.classInfo(cls);
  return c?(c.sl?'SL':'Non-SL'):'Labelled';
}
function trainChip(cls){
  return el('span',{class:'chip '+(D.classInfo(cls)?.sl?'sl':'nsl')},trainSaid(cls));
}
function metrics(rows){
  return el('div',{class:'metrics'},rows.map(([key,v])=>el('div',null,el('small',null,key),el('strong',null,v))));
}
function pairTools(a,b,gen,rows,rec,approx,overview,nbrBox,contribBox,labelBox){
  const name=D.sym(a)+'-'+D.sym(b);
  const state=S.sel;
  const label=rec?(rec.label?'SL':'Non-SL'):'Unlabelled';
  const ce=D.isCE(a)||D.isCE(b);
  const mode=Number(S.noCE&&!ce)+2*Number(S.pred&&!rec);
  const scope=(mode&1?'CE excluded':'CE included')+' · '+(mode&2?'Unlabelled only':'All labels');
  const numericRows=rows.map(([key,v])=>[key,key.includes('rank')||key.includes('excluding CE')?String(v).replaceAll(',',''):v]);
  const more=[['gene_A',D.sym(a)],['gene_B',D.sym(b)],['label',label],['specificity_scope',scope],...numericRows,
    ...Array.from(approx.contrib,(v,i)=>['approx_'+D.M.graphLabels[i],v])];
  const save=btn('Pair CSV',()=>csv(name,[more.map(r=>r[0]),more.map(r=>r[1])]));
  save.disabled=true;
  const tabs=el('div',{class:'tabs'});
  const net=el('div',{id:'partners',hidden:true});
  labelBox.replaceChildren(el('div',{class:'toolbar'},el('span',{class:'badge '+(rec?(rec.label?'sl':'nsl'):'')},label),
    ce?el('span',{class:'essential'},'CE'):null,save),tabs);
  labelBox.after(net);
  const specific=el('div',{class:'block'},'Loading reciprocal ranks…');
  overview.prepend(specific);
  let loaded,networkReady=false;
  function activate(idx,k){
    state.tab=idx; syncURL();
    [overview,nbrBox,net].forEach((item,i)=>{item.hidden=i!==idx;tabs.children[i].setAttribute('aria-pressed',String(i===idx));});
    if(idx===1){
      if(!loaded)loaded=loadShared(nbrBox,a,b,gen).catch(e=>{loaded=null;nbrBox.replaceChildren('Could not load evidence. ',btn('Retry',()=>activate(1,k)));console.warn(e);});
      loaded.then(()=>{if(k!==undefined)nbrBox.reveal?.(k);});
    }
    if(idx===2 && !networkReady)net.textContent='Loading partners…';
    if(idx===2 && networkReady)networkReady();
  }
  ['Overview','Shared neighbours','Network'].forEach((t,i)=>tabs.append(btn(t,()=>activate(i),i===0)));
  renderContributions(contribBox,approx,k=>activate(1,k));
  if(state.tab)activate(state.tab);
  Promise.all([partners(a,mode),partners(b,mode)]).then(([left,right])=>{
    if(gen!==S.gen)return;
    const x=left.rows.find(r=>r.id===b),y=right.rows.find(r=>r.id===a);
    if(!x||!y)throw new Error('Missing reciprocal rank');
    const data=[['Partner rank',x.raw,y.raw],['Eligible partners',left.rows.length,right.rows.length],
      ['Z-score',x.queryZ,y.queryZ],['Hub frequency',y.frequency,x.frequency]];
    for(const [key,u,v] of data)more.push([key+'_A',u],[key+'_B',v]);
    const line=items=>el('div',{class:'specific'},items.map(v=>el('span',null,v)));
    specific.replaceChildren(el('div',{class:'t'},'Partner specificity ',info('Each column ranks the other gene among its eligible partners. Hub frequency counts top-50 lists containing the column gene. Labelled or CE pairs include their own category here.')),
      el('small',{class:'dim'},scope),line(['',geneLink(a),geneLink(b)]),
      line(['Partner rank',...data[0].slice(1).map((v,i)=>INT.format(v)+' / '+INT.format(data[1][i+1]))]),
      line(['Z-score',x.queryZ.toFixed(2),y.queryZ.toFixed(2)]),
      line(['Hub frequency',INT.format(y.frequency),INT.format(x.frequency)]));
    save.disabled=false;
    for(const r of [left,right])r.rows.sort((u,v)=>u.raw-v.raw||u.id-v.id);
    const opts=state.options;
    let count=state.count;
    networkReady=()=>{
      state.count=count;syncURL();
      net.replaceChildren(el('div',{class:'toolbar'},'Per gene',...[10,20,30].map(n=>btn(n,()=>{count=n;networkReady();},count===n)),el('small',{class:'dim'},scope)));
      const source=(g,r,exclude)=>({g,mode,meta:r.meta,all:r.rows,rows:r.rows.filter(v=>v.id!==exclude)});
      drawExplorer(net,{...source(a,left,b),other:source(b,right,a)},count,opts,networkReady);
    };
    if(!net.hidden)networkReady();
  }).catch(err=>{
    specific.textContent=net.textContent='Partner rankings unavailable.';
    save.disabled=false;
    console.warn(err);
  });
}
async function showPair(a, b, knownRank, initial) {
  note('');
  if (a === b) return showGene(a);            // the last line of defence; see parseQuery
  if (a > b) { const t = a; a = b; b = t; }
  D.warmPairPath();
  const gen = ++S.gen;
  S.sel={a,b,tab:initial?.tab??0,count:initial?.count??10,
    options:initial?.options??{two:false,k:5,cap:100,shared:false,size:'hub',expand:new Set()}};
  if (partnerList.active()) {
    if (partnerList.current() === a || partnerList.current() === b) partnerList.select(a,b);
    else { partnerList.reset(); $('f-ce').disabled = false; measureRows(); }
  }
  syncURL();

  if (!partnerList.active()) $('q').value = D.sym(a) + ' ' + D.sym(b);
  const head = el('span', null, geneLink(a), ' × ', geneLink(b));
  const facts = el('div', { class: 'block' });
  const contribBox = el('div', { class: 'block' });
  const labelBox = el('div', { class: 'block' });
  const nbrBox = el('div', { class: 'block' });
  const overview=el('div',null,contribBox);
  nbrBox.hidden=true;
  panel(head,[facts,labelBox,overview,nbrBox]);
  if(partnerList.active())$('detail').prepend(el('button',{class:'link back-partners',onclick:dismissPanel},'← '+D.sym(partnerList.current())+' network'));
  repaint();

  facts.replaceChildren(el('span', { class: 'dim', text: 'Loading pair…' }));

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
      rows.push(['all-pair rank',rank(all.rank)],['unlabelled rank',rank(all.pred)]);
      const pct = 100 * all.rank / D.M.nAll;
      rows.push(['top, all pairs', (pct < 0.01 ? pct.toPrecision(2) : pct.toFixed(2)) + '%']);
    }
    if (!ce) {
      rows.push(['excluding CE',rank(res.rank)]);
      if (S.hasPred) rows.push(['unlabelled, excluding CE',rank(pr)]);
    }
    rows.push(['score',fScore(D.sigmoid(lg))],['log-odds',fLogit(lg)]);
    facts.replaceChildren(metrics([['SLeigh score',fScore(D.sigmoid(lg))],
      [all?'Global rank':'Non-CE rank',rank(all?all.rank:res.rank)],
      ...(all?[['Top',rows[2][1]]]:[])]),
      el('details',null,el('summary',null,'Rank details'),dl(rows)));
    if (!knownRank && !partnerList.active()) {
      if (ce && S.noCE) includeCE();
      if (S.noCE) await goRaw(res.rank);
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
  const rec=await D.pairLabel(a,b);
  if(gen!==S.gen)return;
  syncURL();
  pairTools(a,b,gen,rows,rec,approx,overview,nbrBox,contribBox,labelBox);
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

function exportContributions(order,vals,scale){
  const pair=[S.sel.a,S.sel.b].map(D.sym);
  const height=92+order.length*27;
  const chart=sv('svg',{viewBox:'0 0 760 '+height,width:760,height,
    'font-family':'Arial, sans-serif','font-size':14,fill:'#24283c'},
    sv('rect',{width:760,height,fill:'white'}),
    sv('text',{x:18,y:29,'font-size':18,'font-weight':700,text:pair.join(' × ')+' · Model contributions'}),
    sv('text',{x:18,y:52,fill:'#60657a',text:'Approximate contributions to log-odds'}),
    sv('text',{x:458,y:52,'text-anchor':'middle',text:'−          0          +'}),
    sv('line',{x1:458,x2:458,y1:65,y2:height-16,stroke:'#bfc3d0'}));
  order.forEach((k,i)=>{
    const y=70+i*27,v=vals[k],w=Math.abs(v)*195/scale,c=graphColour(k);
    if(v<0)chart.append(sv('pattern',{id:'hatch'+k,patternUnits:'userSpaceOnUse',width:5,height:5,
      patternTransform:'rotate(45)'},sv('rect',{width:2,height:5,fill:c})));
    chart.append(sv('rect',{x:18,y:y+4.5,width:8,height:8,fill:c}),
      sv('text',{x:36,y:y+13.5,text:graphNames[k]}),
      sv('rect',{x:v<0?458-w:458,y,width:w,height:17,fill:v<0?'url(#hatch'+k+')':c,stroke:c,'stroke-width':v<0?0.65:0}),
      sv('text',{x:738,y:y+13.5,'text-anchor':'end',text:fLogit(v)}));
  });
  download(pair.join('-')+'-contributions.svg',new XMLSerializer().serializeToString(chart),'image/svg+xml');
}

function renderContributions(box, approx, openGraph) {
  const labels = D.M.graphLabels;
  const vals = Array.from(approx.contrib);
  const order = vals.map((v, k) => k).sort((p, q) => Math.abs(vals[q]) - Math.abs(vals[p]));
  const scale = Math.max(1e-9, ...vals.map(Math.abs));
  const rows = order.map((k) => {
    const v = vals[k];
    const w = Math.abs(v) / scale * 50;      // 50% of the 64 px track either side of zero
    return el('div', { class: 'contrib' + (k === labels.length - 1 ? ' main' : '') },
      el('button', {class:'nm',type:'button','data-tip':graphInfo(k),onclick:k<labels.length-1?()=>openGraph(k):null},
        el('i',{class:'sw',style:'background:'+graphColour(k)}),graphNames[k]),
      el('span', { class: 'bar' },
        el('i', { class: v < 0 ? 'n' : 'p', style: `width:${w}%;--c:${graphColour(k)}` })),
      el('span', { class: 'v', text: fLogit(v) }));
  });
  box.replaceChildren(
    el('div',{class:'t'},'Model contributions ',info('Approximate contributions to log-odds. Hatched bars decrease the score. Colours group evidence types. Select a support graph to see shared neighbours.'),btn('SVG',()=>exportContributions(order,vals,scale))),
    el('div',{class:'axis'},'← Decreases   ·   Increases →'),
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
    kids.push(sv('circle', { cx: x, cy: ymid, r: 4, fill: 'var(--accent)' }));
    kids.push(sv('text', { x, y: LABEL_Y, 'text-anchor': anchor, class: 'hb', text: D.sym(g) }));
  }
  return sv('svg', { class: 'gv', viewBox: `0 0 ${W} ${H}`, role: 'img',
    'aria-label': `${D.M.graphs[p.k]}: ${D.sym(a)} and ${D.sym(b)} with `
      + `${drawn.length} shared neighbour${drawn.length === 1 ? '' : 's'} drawn`
      + (p.direct ? ', joined directly' : '') }, kids);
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

  const byGene=new Map();
  for(const p of panels)for(const r of p.shared){
    if(!byGene.has(r.g))byGene.set(r.g,new Set());
    byGene.get(r.g).add(p.k);
  }
  const rows=[...byGene].sort((a,b)=>b[1].size-a[1].size||D.sym(a[0]).localeCompare(D.sym(b[0])));
  const graphs=panels.filter(p=>p.shared.length);
  const grid=el('div',{class:'matrix'});
  const details=el('div',{hidden:true});
  const headings=['Gene','Graphs',...graphs.map(p=>graphNames[p.k])];
  const exportRows=()=>csv(D.sym(a)+'-'+D.sym(b)+'-shared',[
    headings,...rows.map(([id,set])=>[D.sym(id),set.size,...graphs.map(p=>+set.has(p.k))])]);
  const group=el('div',{class:'toolbar'});
  const show=byGraph=>{
    details.hidden=!byGraph;grid.hidden=byGraph;
    group.children[0].setAttribute('aria-pressed',String(!byGraph));
    group.children[1].setAttribute('aria-pressed',String(byGraph));
  };
  group.append(btn('Shared genes ('+rows.length+')',()=>show(false),true),
    btn('By evidence',()=>show(true),false),btn('CSV',exportRows),
    info('A dot means both genes connect to this neighbour in the same graph. Counts indicate breadth of evidence. Graphs may overlap.'));
  const sections=new Map();
  for(const p of panels){
    const sec=el('details',null,el('summary',null,graphNames[p.k]+' · '+p.shared.length+' shared'+(p.direct?' · Direct link':'')));
    sec.addEventListener('toggle',()=>{
      if(sec.open&&sec.children.length===1){
        sec.append(panelBlock(a,b,p,PANEL_ROWS),btn('SVG',()=>figure(D.sym(a)+'-'+D.sym(b)+'-'+D.M.graphs[p.k],sec.querySelector('svg'))));
      }
    });
    details.append(sec);sections.set(p.k,sec);
  }
  const msg=el('div',{class:'dim'});
  box.reveal=k=>{
    show(true);
    for(const [idx,sec] of sections)sec.open=idx===k;
    msg.textContent=sections.has(k)?'':graphNames[k]+' · no direct link or shared neighbour';
    sections.get(k)?.scrollIntoView({block:'nearest'});
  };
  const pageSize=75;
  let page=0;
  function paintMatrix(){
    const table=el('table',null,el('thead',null,el('tr',null,
      headings.map((h,i)=>el('th',null,i<2?h:btn(h,()=>box.reveal(graphs[i-2].k)))))));
    for(const [id,set] of rows.slice(page*pageSize,(page+1)*pageSize)){
      table.append(el('tr',null,el('td',null,geneLink(id)),el('td',null,set.size),
        graphs.map(p=>el('td',{'aria-label':graphNames[p.k]+(set.has(p.k)?' shared':' absent')},
          set.has(p.k)?el('span',{style:'color:'+graphColour(p.k)},'●'):'·'))));
    }
    grid.replaceChildren();
    if(rows.length>pageSize)grid.append(el('div',{class:'toolbar'},page?btn('Previous',()=>{page--;paintMatrix();}):null,
      (page+1)+' / '+Math.ceil(rows.length/pageSize),(page+1)*pageSize<rows.length?btn('Next',()=>{page++;paintMatrix();}):null));
    grid.append(rows.length?table:el('p',null,'No shared genes.'));
  }
  paintMatrix();
  const direct=panels.filter(p=>p.direct).map(p=>graphNames[p.k]);
  box.replaceChildren(group,el('p',{class:'dim'},direct.length?'Direct links · '+direct.join(', '):'No direct links'),msg,grid,details);
  if(!rows.length)show(true);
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
    graphNames[p.k],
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

let tableView=null, limit=20, revision=0, pendingDraw;
const config={two:false,k:5,cap:100,shared:false,size:'hub',expand:new Set()};
function tableChanged(view){
  tableView=view;
  // Editing the table while viewing a pair must not cancel its network.
  if(view && S.sel){syncURL();return;}
  revision++;
  clearTimeout(pendingDraw);
  if(view)renderTablePartners();
}
function renderTablePartners(){
  if(!tableView || S.sel)return;
  const box=$('partners');
  if(!box)return;
  const n=Math.min(limit,tableView.rows.length);
  const out=el('output',{for:'network-limit'},n);
  const slider=el('input',{id:'network-limit',type:'range',min:1,max:Math.max(1,tableView.rows.length),
    value:Math.max(1,n),disabled:n<2,'aria-label':'Direct partners',oninput:()=>out.textContent=slider.value,
    onchange:()=>{limit=+slider.value;renderTablePartners();$('network-limit').focus({preventScroll:true});}});
  const row=el('div',{class:'toolbar'},el('label',{class:'network-limit'},'Partners',slider,out),
    ...[10,30,100].filter(i=>i<=tableView.rows.length).map(i=>btn(i,()=>{limit=i;renderTablePartners();})),
    info('First rows in the current table. Additional solid links indicate reciprocal top-ten partners by score. Grey regions group genes by biological process.'));
  box.replaceChildren(row);
  syncURL();
  if(!n){box.append('No partners match the filters.');return;}
  drawExplorer(box,tableView,n,config,renderTablePartners);
}
function drawExplorer(box,view,n,opts,refresh){
  const ticket=++revision;
  clearTimeout(pendingDraw);
  const change=patch=>{Object.assign(opts,patch);refresh();};
  const select=(name,values,current,fn)=>el('label',null,name+' ',el('select',{'aria-label':name,onchange:e=>fn(e.target.value)},
    Object.entries(values).map(([v,text])=>el('option',{value:v,selected:String(current)===v},text))));
  const controls=el('div',{class:'toolbar'},
    btn('Direct',()=>change({two:false,expand:new Set(),shared:false}),!opts.two&&!opts.expand.size),
    btn('Two hops',()=>change({two:true,expand:new Set()}),opts.two),
    select('Size',{hub:'Hub frequency',local:'Local degree',score:'Score',equal:'Equal'},opts.size,v=>change({size:v})),
    info('Hub frequency counts other genes whose score top 50 contains this gene. Local degree counts visible links. Score uses the query score or the higher score for two queries. A common minimum radius fits the longest gene name.'));
  box.append(controls);
  if(opts.two||opts.expand.size){
    box.append(el('div',{class:'toolbar'},
      select('Top per partner',Object.fromEntries(Array.from({length:10},(_,i)=>[i+1,i+1])),opts.k,v=>change({k:+v})),
      select('Gene cap',{50:50,100:100,150:150,200:200},opts.cap,v=>change({cap:+v})),
      el('label',null,el('input',{type:'checkbox',checked:opts.shared,onchange:e=>change({shared:e.target.checked})}),' Shared only'),
      info('Second hops use raw score under the same CE and label filters. Shared requires two or more direct partners. The cap limits additions and always keeps direct partners.')));
  }
  const status=el('div',{class:'dim',role:'status'},'Drawing network…');
  box.append(status);
  pendingDraw=setTimeout(async()=>{
    try{
      const d=await buildNetwork(view,n,opts);
      if(ticket!==revision||!box.isConnected)return;
      const menu=el('div',{class:'actions',hidden:true});
      d.inspect=id=>{
        const secondary=d.secondary.has(id);
        const parent=d.edges.find(e=>e.b===id)?.a??view.g;
        const expanded=opts.expand.has(id);
        menu.hidden=false;
        menu.replaceChildren(el('strong',null,D.sym(id)),d.freq(id)+' top-50 lists · '+d.degree.get(id)+' links',
          btn('Pair with '+D.sym(parent),()=>showPair(parent,id).catch(reportError)),
          btn('Re-centre',()=>showGene(id).catch(reportError)),
          !secondary&&!opts.two?btn(expanded?'Collapse':'Expand gene',()=>{
            if(expanded)opts.expand.delete(id);else opts.expand.add(id);
            opts.shared=false;refresh();
          }):'',btn('×',()=>menu.hidden=true));
      };
      const svg=networkSvg(d,Math.max(320,box.clientWidth));
      const frame=networkViewport(svg);
      const prefix=d.hubs.map(D.sym).join('-')+'-network';
      frame.prepend(menu);
      frame.querySelector('.net-zoom').append(btn('SVG',()=>figure(prefix,svg)),
        btn('Edges CSV',()=>csv(prefix,[['source','target','type','label','detail','source_top50_count','target_top50_count'],
          ...d.edges.map(e=>[D.sym(e.a),D.sym(e.b),e.kind,lineSays(e.cls),e.tip,d.freq(e.a),d.freq(e.b)])])));
      const extra=opts.two||opts.expand.size?' · '+d.secondary.size+' new genes'+(d.omitted?' ('+d.omitted+' omitted)':'')+' · dashed = second hop by score':'';
      status.replaceWith(el('div',{class:'dim'},(view.order||'Score ↓')+extra),frame,networkKey(d));
    }catch(error){
      if(ticket===revision){status.replaceChildren('Network unavailable. ',btn('Retry',refresh)); console.warn(error);}
    }
  },100);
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


const NET_PEN=[
  {col:'var(--green)',w:1.55,cw:1.6,key:'SL'},
  {col:'var(--accent)',w:1.3,cw:1.5,key:'Unlabelled'},
  {col:'var(--grey)',w:1.15,cw:1.25,key:'Non-SL'}
];
const KEY_ORDER=[1,0,2];
function penOf(cls){return cls==null?1:cls&1?0:2;}
function lineSays(cls){return NET_PEN[penOf(cls)].key;}
function penStroke(pen,x1,y1,x2,y2){
  return sv('line',{x1,y1,x2,y2,stroke:pen.col,'stroke-width':pen.w,'stroke-linecap':'round'});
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
  const baseRadius=Math.max(...nodes.map(g=>netRadius(D.sym(g))));
  const rad=new Map(nodes.map(g=>[g,baseRadius+d.radius(g)]));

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
  kids.push(sv('g', e.kind==='Second hop'?{'stroke-dasharray':'4 4'}:null,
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

  // Draw genes above the links.
  for (const g of nodes) {
    const [x, y] = pos.get(g);
    const isHub = d.hubs.includes(g);
    const pen = NET_PEN[strongest.get(g)];
    const rr = rad.get(g);
    const cat = D.goCat(g);

    const description=(d.table.has(g)?describe(d.table.get(g)):isHub?'Query':'Second hop')+
      ' · '+d.freq(g)+' top-50 lists · '+d.degree.get(g)+' links';
    const node = sv('g', { class: 'nd' + (isHub ? ' hub' : ''), tabindex: isHub ? null : '0',
      role: isHub ? null : 'button',
      'aria-label': isHub ? null
        : `Explore ${D.sym(g)}${description ? ', ' + description : ''}` },
      sv('circle',{cx:x,cy:y,r:rr,fill:isHub?'var(--accent)':d.secondary.has(g)?'var(--shade)':'var(--paper)',
        stroke:isHub?'var(--accent)':pen.col,'stroke-width':isHub?2.2:pen.cw}),
      sv('text', { x, y: y + NET_CAP / 2, 'text-anchor': 'middle', class: 'gn', text: D.sym(g) }),
      sv('title', { text: `${D.sym(g)}${cat ? ' · ' + cat.name : ''}`
        +' · '+description }));
    if (!isHub) {
      const open = () => {
        d.inspect(g);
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
  const kids = [el('span', { class: 'kh', text: 'Links' })];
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

function includeCE() {
  S.noCE = $('f-ce').checked = false;
  S.top = 1;
  S.cursorRank = null;
  updateCounts();
  note('Common-essential genes included to show this result.');
}


async function showGene(g,restore=false,initial){
  note('');
  $('q').value=D.sym(g);
  S.cursorRank=null;
  S.pgen++;S.gen++;S.sel=null;
  if(D.isCE(g)&&S.noCE)includeCE();
  $('f-ce').disabled=D.isCE(g);
  if(!initial&&partnerList.current()!==g) config.expand.clear();
  const box=el('div',{id:'partners'},'Loading network…');
  panel(el('span',null,geneLink(g),' · Network'),[box]);
  if(restore){partnerList.select(null,null);renderTablePartners();}
  else partnerList.show(g,Number(S.noCE)+2*Number(S.pred),initial).catch(reportError);
  syncURL();
  repaint();
  if(matchMedia('(max-width: 1040px)').matches)(restore?box:$('gene-ranking')).scrollIntoView({block:'start'});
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

function writeConfig(p,prefix,opts){
  for(const k of ['k','cap','size'])p.set(prefix+k,opts[k]);
  for(const k of ['two','shared'])if(opts[k])p.set(prefix+k,1);
  if(opts.expand.size)p.set(prefix+'expand',[...opts.expand].map(D.sym).join(','));
}
function readConfig(p,prefix){
  const get=k=>p.get(prefix+k);
  return {two:get('two')==='1',shared:get('shared')==='1',k:clamp(parseInt(get('k'))||5,1,10),
    cap:[50,100,150,200].includes(+get('cap'))?+get('cap'):100,
    size:['hub','local','equal','score'].includes(get('size'))?get('size'):'hub',
    expand:new Set((get('expand')||'').split(',').map(s=>D.M.bySymbol.get(s.toUpperCase())).filter(Number.isInteger))};
}
function syncURL(){
  const p=new URLSearchParams();
  if(S.sel){
    p.set('pair',[S.sel.a,S.sel.b].map(D.sym).join(','));
    if(S.sel.tab)p.set('tab',S.sel.tab);
    if(S.sel.tab===2){
      p.set('per',S.sel.count);
      writeConfig(p,'p_',S.sel.options);
    }
  }
  if(partnerList.active())p.set('gene',D.sym(partnerList.current()));
  p.set('mode',Number(S.noCE)+2*Number(S.pred));
  if(tableView){
    const t=tableView.settings;
    p.set('sort',t.key);p.set('asc',Number(t.asc));
    for(const k of ['text','score','minZ'])if(t[k])p.set(k,t[k]);
    if(t.rise)p.set('rise',1);
    p.set('columns',t.columns.join(','));
    p.set('n',limit);
    writeConfig(p,'',config);
  }
  if(!partnerList.active()&&!S.sel)p.set('rank',S.top);
  setHash('#'+p.toString().replaceAll('%2C',','));
}
function fromHash(){
  const p=new URLSearchParams(location.hash.slice(1));
  if(!location.hash)return false;
  const mode=['0','1','2','3'].includes(p.get('mode'))?+p.get('mode'):3;
  S.pred=$('f-pred').checked=!!(mode&2)&&S.hasPred;
  S.noCE=$('f-ce').checked=!!(mode&1);
  updateCounts();
  const id=name=>D.M.bySymbol.get(name.toUpperCase());
  const g=id(p.get('gene')||'');
  if(g!==undefined){
    const fields=['name','score','raw','minZ','adjusted','gain','queryZ','partnerZ','harmonicZ','frequency'];
    const settings={key:fields.includes(p.get('sort'))?p.get('sort'):'raw',asc:p.get('asc')!=='0',
      text:p.get('text')||'',score:p.get('score')||'',minZ:p.get('minZ')||'',rise:p.has('rise'),
      columns:p.has('columns')?fields.filter(k=>k==='name'||p.get('columns').split(',').includes(k)):undefined};
    limit=clamp(parseInt(p.get('n'))||20,1,100);
    Object.assign(config,readConfig(p,''));
    showGene(g,false,settings).catch(reportError);
  }
  if(p.has('pair')){
    const r=parseQuery(p.get('pair'));
    if(r.kind==='pair'){
      if(g===undefined && partnerList.active()){partnerList.reset();$('f-ce').disabled=false;measureRows();}
      showPair(r.a,r.b,null,{tab:[1,2].includes(+p.get('tab'))?+p.get('tab'):0,
        count:[10,20,30].includes(+p.get('per'))?+p.get('per'):10,options:readConfig(p,'p_')}).catch(reportError);
      return true;
    }
    if(r.kind==='gene'){showGene(r.g).catch(reportError);return true;}
  }
  if(g!==undefined)return true;
  if(/^\d+$/.test(p.get('rank'))){if(partnerList.active()||S.sel)closeDetail();goView(Number(p.get('rank')));return true;}
  return false;
}
function setupHeader(){
  initHelp();
  $('examples').append('Try ',...['CDH1','ARID1A','BRCA2 PARP1'].map(s=>btn(s.replace(' ',' × '),()=>{
    const r=parseQuery(s);
    (r.kind==='gene'?showGene(r.g):showPair(r.a,r.b)).catch(reportError);
  })));
  const copy=btn('Copy link',async()=>{
    syncURL();
    try{await navigator.clipboard.writeText(location.href);copy.textContent='Copied';setTimeout(()=>copy.textContent='Copy link',1500);}
    catch{window.prompt('Copy this link',location.href);}
  });
  $('head').removeAttribute('aria-hidden');
  for(const span of $('head').querySelectorAll('span[title]')){
    span.dataset.tip=span.title;span.removeAttribute('title');span.tabIndex=0;
  }
  $('nav').append(btn('Methods',()=>$('methods').showModal()),copy);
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
    if($('methods').open)return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) {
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
  setupHeader();updateCounts();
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
