import * as D from './data.js';

const indices=new Map();
export async function buildNetwork(view, limit, config) {
  const {g,mode,meta,other}=view;
  if (!indices.has(mode)) {
    indices.set(mode,D.whole('reciprocal'+mode+'.bin').then(buf=>{
      if(buf.byteLength!==D.M.nGenes*20) throw new Error('Invalid neighbourhood index');
      return new Uint16Array(buf);
    }).catch(e=>{indices.delete(mode);throw e;}));
  }
  const [index]=await Promise.all([indices.get(mode),D.loadGoCat().catch(()=>false)]);
  const neighbors=id=>index.subarray(id*10,id*10+10);
  const hubs=other?[g,other.g]:[g];
  const direct=new Set(), links=new Map(), table=new Map(), secondary=new Set();
  const key=(a,b)=>a<b?a+':'+b:b+':'+a;
  function link(a,b,kind,tip='',label=null){
    if(a===b || links.has(key(a,b)))return;
    links.set(key(a,b),{a,b,kind,star:kind==='Direct',tip,cls:label?8|label.label:null});
  }
  if(other) {
    const focus=view.all.find(r=>r.id===other.g);
    link(g,other.g,'Direct','Selected pair',focus.label);
  }
  for(const list of other?[view,other]:[view]){
    list.rows.slice(0,limit).forEach((r,i)=>{
      if(hubs.includes(r.id))return;
      direct.add(r.id);
      const row={...r,rank:i+1};
      if(!table.has(r.id)) table.set(r.id,row);
      link(list.g,r.id,'Direct',describe(row),r.label);
    });
  }
  for(const a of direct) for(const b of neighbors(a)){
    if(direct.has(b)&&neighbors(b).includes(a))link(a,b,'Mutual','Reciprocal top 10 by score');
  }
  // Aggregate before truncating so that neighbours shared by many parents survive the cap.
  const candidates=new Map();
  for(const a of direct){
    if(!config.two && !config.expand.has(a))continue;
    neighbors(a).slice(0,config.k).forEach((b,i)=>{
      if(b>=D.M.nGenes||hubs.includes(b))return;
      if(!candidates.has(b))candidates.set(b,[]);
      candidates.get(b).push({a,rank:i+1});
    });
  }
  const offered=[...candidates].filter(([,parents])=>!config.shared||parents.length>1)
    .sort((a,b)=>b[1].length-a[1].length ||
      Math.min(...a[1].map(p=>p.rank))-Math.min(...b[1].map(p=>p.rank)) || a[0]-b[0]);
  let omitted=0;
  for(const [b,parents] of offered){
    if(!direct.has(b)){
      if(hubs.length+direct.size+secondary.size>=config.cap){omitted++;continue;}
      secondary.add(b);
    }
    for(const {a,rank} of parents) link(a,b,'Second hop',D.sym(a)+' partner #'+rank+' by score');
  }
  const edges=[...links.values()];
  if(!(mode&2)){
    const sources=new Map();
    for(const edge of edges.filter(e=>!e.star)){
      if(!sources.has(edge.a))sources.set(edge.a,D.geneLabels(edge.a).then(rows=>new Map(rows.map(r=>[r.partner,8|r.label]))));
    }
    await Promise.all(edges.filter(e=>!e.star).map(async edge=>{
      const labels=await sources.get(edge.a);
      edge.cls=labels.get(edge.b)??null;
    }));
  }
  const partners=[...direct,...secondary], nodes=[...hubs,...partners];
  const degree=new Map(nodes.map(id=>[id,0]));
  for(const e of edges)for(const id of [e.a,e.b])degree.set(id,degree.get(id)+1);
  const scores=new Map(view.all.map(r=>[r.id,r.score]));
  if(other)for(const r of other.all)scores.set(r.id,Math.max(scores.get(r.id)??0,r.score));
  const freq=id=>meta[4*id+3];
  const value=id=>({hub:Math.log1p(freq(id)),local:Math.sqrt(degree.get(id)),score:hubs.includes(id)?0:scores.get(id)??0,equal:0}[config.size]);
  const max=Math.max(...nodes.map(value))||1;
  return {hubs,partners,table,edges,secondary,omitted,degree,freq,config,
    radius:id=>(config.size==='local'?23:16)*value(id)/max,
    hubRank:new Map([...table].map(([id,r])=>[id,r.rank]))};
}
export function describe(r){
  return 'Row '+r.rank+' · score '+r.score.toFixed(4)+' · rank '+r.raw+' · Min Z '+r.minZ.toFixed(2)+' · Z rank '+r.adjusted;
}
