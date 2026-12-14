import { M, sym, isCE, geneLabels } from './data.js';
import { asset } from './universe.js';

const stats = [];
async function floats(path) {
  const blob = new Blob([await asset(path)]);
  const stream = blob.stream().pipeThrough(new DecompressionStream('gzip'));
  return new Float32Array(await new Response(stream).arrayBuffer());
}

export async function partners(g, mode = 3) {
  const path = Math.floor(g/100) + '/' + g + '.gz';
  const [meta, scores, extra, labels] = await Promise.all([
    stats[mode] ??= asset(mode === 3 ? 'stats.bin' : 'stats'+mode+'.bin')
      .then(b => new Float64Array(b)).catch(e => { stats[mode] = null; throw e; }),
    isCE(g) ? new Float32Array(M.nGenes).fill(NaN) : floats(path),
    mode === 3 ? null : floats('extra/'+path),
    mode === 3 ? [] : geneLabels(g),
  ]);
  if (meta.length !== 4*M.nGenes || scores.length !== M.nGenes) throw new Error('Invalid partner data');
  const measured = new Map(labels.map(r => [r.partner,r]));
  const rows = [];
  let cursor = 0;
  const z = (s, i) => meta[4*i+2] ? (s - meta[4*i+1]) / meta[4*i+2] : 0;
  for (let id = 0; id < scores.length; id++) {
    const ce = isCE(id) || isCE(g);
    const label = measured.get(id);
    const score = extra && (ce || label) ? extra[cursor++] : scores[id];
    if (id === g || (mode & 1 && ce) || (mode & 2 && label)) continue;
    if (!Number.isFinite(score)) continue;
    const queryZ = z(score, g), partnerZ = z(score, id);
    rows.push({ id, label, name: sym(id), score, queryZ, partnerZ,
      minZ: Math.min(queryZ, partnerZ), frequency: meta[4*id+3] });
  }
  if ((extra && cursor !== extra.length) || rows.length !== meta[4*g]) throw new Error('Partner count differs from the index');
  for (const [field, rank] of [['score','raw'], ['minZ','adjusted']]) {
    rows.sort((a,b) => b[field] - a[field] || a.id - b.id);
    rows.forEach((r,i) => {
      r[rank] = i && r[field] === rows[i-1][field] ? rows[i-1][rank] : i+1;
    });
  }
  for (const r of rows) r.gain = r.raw - r.adjusted;
  return rows;
}

const columns = [
  ['name','Partner','Select a row to inspect the pair'],
  ['score','Score','Original SLeigh score'],
  ['raw','Raw rank','Rank by score among all eligible partners'],
  ['minZ','Min Z','Smaller of the two gene-wise z-scores'],
  ['adjusted','Z rank','Rank by minimum z-score'],
  ['gain','Gain','Raw rank minus Z rank. Positive means the partner moved up.'],
  ['queryZ','Query Z','How unusual the score is for the query gene'],
  ['partnerZ','Partner Z','How unusual the score is for the partner gene'],
  ['frequency','Top 50s','Number of genes whose raw top 50 includes this partner'],
];
const fmt = new Intl.NumberFormat('en-US');
const height = 28;
const ascending = key => ['raw','adjusted','name','frequency'].includes(key);

export function createBrowser(root, el, openPair, back, onTableChange) {
  let gene = null, version = 0, selected = null, redraw = () => {};
  let settings = null;
  const active = () => gene !== null;
  function reset() {
    version++;
    gene = selected = settings = null;
    redraw = () => {};
    onTableChange(null);
    root.replaceChildren();
    document.body.classList.remove('gene-mode');
    root.hidden = true;
  }
  async function show(g, mode) {
    const ticket = ++version;
    if (gene !== g) settings = null;
    gene = g;
    selected = null;
    redraw = () => {};
    onTableChange(null);
    document.body.classList.add('gene-mode');
    root.hidden = false;
    const button = (text, onclick, cls = 'link') => el('button', { type:'button', class:cls, onclick }, text);
    const status = el('span', { class:'dim', role:'status' }, 'Loading partners…');
    root.replaceChildren(el('div', {class:'partner-title'},
      el('strong', null, el('i', null, sym(g)), ' partners'), status, button('← All pairs', back)));
    let all;
    try { all = await partners(g, mode); }
    catch (err) {
      if (ticket !== version) return;
      status.replaceChildren('Could not load this ranking. ', button('Retry', () => show(g, mode)));
      console.warn(err);
      return;
    }
    if (ticket !== version) return;
    let key = 'raw', asc = true, rows = all;
    const input = (id, placeholder, attrs) => el('input', { id, placeholder, ...attrs });
    const text = input('partner-find','Find a partner',{ type:'search', 'aria-label':'Find a partner' });
    const score = input('partner-score','0',{ type:'number', step:'any', min:0, max:1 });
    const minZ = input('partner-z','Any',{ type:'number', step:'any' });
    const rise = input('partner-rise','',{type:'checkbox'});
    if (settings) {
      key = settings.key; asc = settings.asc;
      text.value = settings.text; score.value = settings.score;
      minZ.value = settings.minZ; rise.checked = settings.rise;
    }
    const tools = el('div', {class:'partner-tools'}, text,
      el('label',null,'Score ≥ ',score),el('label',null,'Min Z > ',minZ),
      el('label',null,rise,' New to top 50'),
      button('Unexpected', () => {
        text.value = ''; score.value = '0.6'; minZ.value = '2'; rise.checked = true;
        key = 'gain'; asc = false; update();
      }),button('Reset', () => {
        text.value = score.value = minZ.value = ''; rise.checked = false;
        key = 'raw'; asc = true; update();
      }));
    const head = el('div',{class:'partner-grid partner-head',role:'row'});
    for (const [field,label,title] of columns) {
      const ctrl = button(label, () => {
        asc = key === field ? !asc : ascending(field);
        key = field; update();
      }, 'partner-sort');
      ctrl.title = title;
      head.append(el('div',{role:'columnheader'},ctrl));
    }
    const body = el('div',{class:'partner-body',role:'rowgroup'});
    const scroll = el('div',{class:'partner-scroll',tabindex:0,role:'table',
      'aria-label':sym(g)+' partners'},head,body);
    const empty = el('p',{class:'dim'},'No matching partners. Try lower thresholds or reset the filters.');
    const hint = el('details',null,el('summary',null,'How to read these ranks'),
      el('p',null,'Each Z compares the score with one gene’s other eligible scores. Min Z takes the smaller value. ',
        'Z rank orders partners by Min Z. Gain is raw rank minus Z rank. Top 50s counts how often a partner appears in other genes’ raw top 50.'),
      el('p',null,'Unexpected selects score ≥ 0.6 and Min Z > 2, outside the raw top 50 but inside the Z top 50. ',
        'These are exploratory cutoffs. Search and numeric filters preserve ranks. Changing CE or label eligibility recomputes them. Select any row to inspect that pair.'));
    root.append(tools,scroll,empty,el('div',{class:'partner-note'},
      (mode & 2 ? 'Label-free only' : 'Measured pairs marked SL or not SL') +
        (mode & 1 ? ' · CE excluded' : ' · CE included') + ' · ranks and Z use this selection', hint));
    redraw = () => {
      const start = Math.max(0, Math.floor(scroll.scrollTop / height) - 6);
      const end = Math.min(rows.length, start + Math.ceil(scroll.clientHeight / height) + 14);
      const frag = document.createDocumentFragment();
      for (let k = start; k < end; k++) {
        const r = rows[k];
        const node = el('div',{role:'row','aria-rowindex':k+2,class:'partner-grid partner-line' +
          (selected === r.id ? ' chosen' : ''), style:'top:'+k*height+'px',
          onclick:() => openPair(g,r.id)});
        for (const [f] of columns) {
          const v = r[f];
          const value = f === 'name' ? el('span', {class:'partner-symbol'},
            button(v, null, 'link'),
            isCE(r.id) ? el('small',{class:'essential'},'CE') : null,
            r.label ? el('small',{class:r.label.label ? 'positive' : 'negative'},r.label.label ? 'SL' : 'not SL') : null) : f === 'score' ? v.toFixed(4)
            : f.endsWith('Z') ? v.toFixed(2) : (f === 'gain' && v > 0 ? '+' : '') + fmt.format(v);
          node.append(el('div',{role:'cell',class:f === 'gain' && v > 0 ? 'up' : '',title:f==='name'?v:null},value));
        }
        frag.append(node);
      }
      body.replaceChildren(frag);
    };
    function update() {
      settings = {key, asc, text:text.value, score:score.value, minZ:minZ.value, rise:rise.checked};
      const q = text.value.trim().toUpperCase();
      rows = all.filter(r => (!q || r.name.toUpperCase().includes(q))
        && (!score.value || r.score >= score.valueAsNumber)
        && (!minZ.value || r.minZ > minZ.valueAsNumber)
        && (!rise.checked || (r.raw > 50 && r.adjusted <= 50)));
      rows.sort((a,b) => (asc ? 1 : -1) * (key === 'name'
        ? a.name.localeCompare(b.name) : a[key] - b[key]) || a.raw-b.raw || a.id-b.id);
      columns.forEach(([f],i) => head.children[i].setAttribute('aria-sort',
        f !== key ? 'none' : asc ? 'ascending' : 'descending'));
      status.textContent = fmt.format(rows.length) + ' of ' + fmt.format(all.length);
      empty.hidden = !!rows.length;
      scroll.classList.toggle('no-results', !rows.length);
      scroll.setAttribute('aria-rowcount',rows.length+1);
      body.style.height = rows.length*height+'px';
      scroll.scrollTop = 0;
      const title = columns.find(([f]) => f === key)[1];
      onTableChange({g, mode, rows:rows.slice(0,100), order:title + (asc ? ' ↑' : ' ↓')});
      redraw();
    }
    tools.addEventListener('input',update);
    // Avoid replacing the focused button for horizontal scrolling.
    let lastY = 0;
    scroll.addEventListener('scroll',() => {
      if (lastY !== scroll.scrollTop) { lastY = scroll.scrollTop; redraw(); }
    });
    update();
  }
  return {show,reset,active,refresh:() => redraw(),current:() => gene,
    select(a,b) { selected = a === gene ? b : b === gene ? a : null; redraw(); }};
}
