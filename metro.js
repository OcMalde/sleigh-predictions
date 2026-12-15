// One horizontal station lane per membership set. Split long lanes to keep the
// map near the aspect ratio of the explorer. Circles are obstacles.
export function arrange(stations, edges) {
  const groups=new Map();
  const degree=new Map(stations.map(s=>[s.id,0]));
  for(const [a,b] of edges) for(const id of [a,b])degree.set(id,degree.get(id)+1);
  const target=Math.max(380,Math.sqrt(stations.length)*128);
  for(const s of stations){
    const key=s.cats.map(c=>c.id).join(',');
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key).push(s);
  }
  const lanes=[];
  for(const group of groups.values()){
    const maxR=Math.ceil(Math.max(...group.map(s=>s.r)));
    const pitch=maxR*2+24;
    const perRow=Math.max(1,Math.floor(target/pitch));
    const cols=Math.ceil(group.length/Math.ceil(group.length/perRow));
    const width=cols*pitch;
    group.sort((a,b)=>degree.get(b.id)-degree.get(a.id));
    for(let i=0;i<group.length;i+=cols){
      const members=group.slice(i,i+cols);

      const offset=maxR+14;
      const height=offset*2;
      const ids=[];
      members.forEach((s,j)=>j%2?ids.push(s.id):ids.unshift(s.id));
      lanes.push({width,height,offset,ids,pitch,weight:members.reduce((n,s)=>n+degree.get(s.id),0)});
    }
  }
  lanes.sort((a,b)=>b.width-a.width||b.weight-a.weight);
  const bands=[];
  for(const lane of lanes){
    let band=bands.find(b=>b.width+lane.width+22<=target);
    if(!band){band={width:0,height:0,lanes:[],weight:0};bands.push(band);}
    band.lanes.push(lane);
    band.width+=lane.width+(band.lanes.length>1?22:0);
    band.height=Math.max(band.height,lane.height);
    band.weight+=lane.weight;
  }
  const width=Math.max(...bands.map(b=>b.width))+52;
  const order=[];
  bands.sort((a,b)=>b.weight-a.weight).forEach((band,i)=>i%2?order.push(band):order.unshift(band));
  // Minimise prospective straight-line crossings before the more expensive
  // grid pass. Swaps stay inside bands or membership sets. Bound the number
  // of edge comparisons so dense networks stay interactive.
  const positions=new Map(stations.map(s=>[s.id,[0,0]]));
  const links=edges.map(([a,b])=>[positions.get(a),positions.get(b)]);
  const orient=(a,b,c)=>(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
  function penalty(){
    let y=0,score=0;
    for(const band of order){
      let x=(width-band.width)/2;
      for(const lane of band.lanes){
        for(let i=0;i<lane.ids.length;i++){
          const q=positions.get(lane.ids[i]);
          q[0]=x+lane.width/2+(i-(lane.ids.length-1)/2)*lane.pitch;
          q[1]=y+(band.height-lane.height)/2+lane.offset;
        }
        x+=lane.width+22;
      }
      y+=band.height+28;
    }
    for(let i=0;i<links.length;i++){
      const [a,b]=links[i];
      score+=Math.hypot(a[0]-b[0],a[1]-b[1])/480;
      for(let j=0;j<i;j++){
        const [c,d]=links[j];
        if(a===c||a===d||b===c||b===d)continue;
        if(orient(a,b,c)*orient(a,b,d)<0&&orient(c,d,a)*orient(c,d,b)<0)score++;
      }
    }
    return score;
  }
  const sets=[order,...bands.map(b=>b.lanes),...lanes.map(l=>l.ids)].filter(v=>v.length>1);
  let seed=42;
  function pick(n){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return Math.floor(n*seed/4294967296);}
  const budget=Math.min(440,Math.floor(2400000/(1+edges.length**2)));
  let best=penalty();
  for(let turn=0;turn<budget&&sets.length;turn++){
    const items=sets[pick(sets.length)],i=pick(items.length),j=(i+1+pick(items.length-1))%items.length;
    [items[i],items[j]]=[items[j],items[i]];
    const cost=penalty();
    if(cost<best)best=cost;
    else [items[i],items[j]]=[items[j],items[i]];
  }
  let y=24;
  const pos=new Map();
  for(const band of order){
    let x=(width-band.width)/2;
    for(const lane of band.lanes){
      const top=y+(band.height-lane.height)/2;
      const cx=x+lane.width/2;
      const cy=top+lane.offset;
      lane.ids.forEach((id,i)=>pos.set(id,[cx+(i-(lane.ids.length-1)/2)*lane.pitch,cy]));
      x+=lane.width+22;
    }
    y+=band.height+28;
  }
  return {pos,width,height:y-4};
}

// Run the path search off the UI thread, cancelling obsolete slider requests.
let running;
export function routeMap(scene){
  running?.cancel();
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL('./route.js',import.meta.url));
    function stop(){worker.terminate();running=null;}
    running={cancel(){stop();resolve(null);}};
    worker.onmessage=e=>{stop();resolve(e.data);};
    worker.onerror=e=>{stop();reject(new Error(e.message));};
    worker.postMessage(scene);
  });
}

// Figure 5-style halos with a sector for each membership. Aim each sector
// toward nearby genes in its group so short channels can meet the halo.
export function districts(stations,pos){
  const halos=[],channels=[],nodes=[];
  for(const s of stations){
    const [x,y]=pos.get(s.id), n=s.cats.length;
    const r=s.r+11;
    const node={x,y,r,sectors:new Map()};
    nodes.push(node);
    if(n===1){
      node.sectors.set(s.cats[0].id,()=>true);
      halos.push({id:s.cats[0].id,x,y,r});
      continue;
    }
    const aim=s.cats.map(({id},k)=>{
      let u=0,v=k<Math.ceil(n/2)?-1:1;
      for(const other of stations){
        if(other===s||!other.cats.some(c=>c.id===id))continue;
        const [a,b]=pos.get(other.id),dx=a-x,dy=b-y;
        const weight=135/(dx*dx+dy*dy)/other.cats.length;
        u+=dx*weight;v+=dy*weight;
      }
      return [u,v];
    });
    let best=-Infinity,angles;
    // Give identical two-group neighbours a continuous two-colour lane.
    const paired=n===2&&stations.some(b=>b!==s&&pos.get(b.id)[1]===y&&
      b.cats.length===2&&b.cats.every((c,i)=>c.id===s.cats[i].id));
    if(paired)angles=[-Math.PI/2,Math.PI/2];
    else for(const dir of [1,-1])for(let t=0;t<8;t++){
      const trial=s.cats.map((_,k)=>Math.PI*(t/4+dir*2*k/n));
      const score=trial.reduce((v,a,k)=>v+aim[k][0]*Math.cos(a)+aim[k][1]*Math.sin(a),0);
      if(score>best){best=score;angles=trial;}
    }
    s.cats.forEach(({id},k)=>{
      const a=angles[k],half=Math.PI/n;
      const point=t=>[x+r*Math.cos(t),y+r*Math.sin(t)];
      halos.push({id,d:`M${x},${y} L${point(a-half)} A${r},${r} 0 0 1 ${point(a+half)} Z`});
      node.sectors.set(id,t=>Math.cos(t-a)>=Math.cos(half-.16));
    });
  }

  // Join close neighbours only. Keep the centre of a channel narrow and
  // leave a white gap wherever a channel would cut through another group.
  const candidates=[];
  for(const [i,a] of nodes.entries())for(const b of nodes.slice(i+1)){
    const dx=b.x-a.x,dy=b.y-a.y,len=Math.hypot(dx,dy);
    if(len>a.r+b.r+86)continue;
    if(!dy&&a.sectors.size===2&&b.sectors.size===2&&
       [...a.sectors.keys()].every(id=>b.sectors.has(id))){
      candidates.push({a,b,split:[...a.sectors.keys()],len,u:dx/len,v:0});
      continue;
    }
    const t=Math.atan2(dy,dx);
    for(const [id,faces] of a.sectors){
      if(!faces(t)||!b.sectors.get(id)?.(t+Math.PI))continue;
      candidates.push({a,b,id,len,u:dx/len,v:dy/len});
    }
  }
  const joins=[];
  for(const {a,b,id,split,len,u,v} of candidates.sort((a,b)=>a.len-b.len)){
    if(nodes.some(c=>{
      if(c===a||c===b)return false;
      const dx=c.x-a.x,dy=c.y-a.y,t=dx*u+dy*v;
      return t>0&&t<len&&Math.abs(dx*v-dy*u)<c.r+12;
    }))continue;
    const side=c=>(c.x-a.x)*v-(c.y-a.y)*u;
    if(joins.some(j=>j.side(a)*j.side(b)<0&&side(j.a)*side(j.b)<0&&
      a!==j.a&&a!==j.b&&b!==j.a&&b!==j.b))continue;
    joins.push({a,b,side});
    const p=(t,w)=>[a.x+t*u-w*v,a.y+t*v+w*u];
    const l=a.r*.66,h=len-b.r*.66,m=(l+h)/2;
    const w=Math.min(a.r,b.r)*.65;
    if(split){
      split.forEach((group,i)=>{
        const k=(i?1:-1)*u*w;
        channels.push({id:group,d:`M${p(l,0)} L${p(l,k)} Q${p(m,0)} ${p(h,k)} L${p(h,0)} Z`});
      });
      continue;
    }
    channels.push({id,d:`M${p(l,w)} Q${p(m,0)} ${p(h,w)} L${p(h,-w)} Q${p(m,0)} ${p(l,-w)} Z`});
  }
  return channels.concat(halos);
}
