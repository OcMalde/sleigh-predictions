export function download(name, body, type) {
  const url = URL.createObjectURL(new Blob([body], {type}));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
export function csv(name, rows) {
  const cell = v => '"' + String(v ?? '').replaceAll('"','""') + '"';
  download(name+'.csv', rows.map(row => row.map(cell).join(',')).join('\r\n'), 'text/csv;charset=utf-8');
}
export function figure(name, svg) {
  const copy = svg.cloneNode(true);
  const items = [svg,...svg.querySelectorAll('*')];
  [copy,...copy.querySelectorAll('*')].forEach((node,i) => {
    const styles = getComputedStyle(items[i]);
    for (const prop of ['fill','stroke','stroke-width','stroke-dasharray','stroke-opacity','fill-opacity','stroke-linecap','font-family','font-size','font-weight','font-style','paint-order','opacity','stroke-linejoin']) {
      node.style.setProperty(prop,styles.getPropertyValue(prop));
    }
  });
  copy.removeAttribute('style');
  const {width,height} = svg.viewBox.baseVal;
  copy.setAttribute('width',width);
  copy.setAttribute('height',height);
  download(name+'.svg', new XMLSerializer().serializeToString(copy), 'image/svg+xml');
}
export function initHelp() {
  const bubble = document.createElement('div');
  bubble.id='tooltip';
  bubble.role='tooltip';
  bubble.hidden=true;
  document.body.append(bubble);
  let current;
  function hide() {
    current?.removeAttribute('aria-describedby');
    current=null;
    bubble.hidden=true;
  }
  function show(e) {
    const t=e.target.closest('[data-tip]');
    if (!t) return;
    hide();
    current=t;
    bubble.textContent=t.dataset.tip;
    t.setAttribute('aria-describedby',bubble.id);
    bubble.hidden=false;
    const r=t.getBoundingClientRect();
    bubble.style.left=Math.max(8,Math.min(innerWidth-bubble.offsetWidth-8,r.left))+'px';
    bubble.style.top=(r.bottom+bubble.offsetHeight+12>innerHeight ? r.top-bubble.offsetHeight-6 : r.bottom+6)+'px';
  }
  for(const name of ['focusin','pointerover','click']) document.addEventListener(name,show);
  for(const name of ['focusout','pointerout']) document.addEventListener(name,e=>{
    if(current?.contains(e.target) && !current.contains(e.relatedTarget)) hide();
  });
  document.addEventListener('pointerdown',e=>{if(!current?.contains(e.target)) hide();});
  document.addEventListener('keydown',e=>{if(e.key==='Escape') hide();});
  document.addEventListener('scroll',hide,true);
}
