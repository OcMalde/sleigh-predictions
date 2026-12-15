// One horizontal station lane per membership set. Split long lanes to keep the
// map near the aspect ratio of the explorer. Circles are obstacles.
export function arrange(stations, edges) {
  const groups=new Map();
  const degree=new Map(stations.map(s=>[s.id,0]));
  for(const [a,b] of edges) for(const id of [a,b])degree.set(id,degree.get(id)+1);
  const target=Math.max(380,Math.sqrt(stations.length)*165);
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
    const cats=group[0].cats;
    group.sort((a,b)=>degree.get(b.id)-degree.get(a.id));
    for(let i=0;i<group.length;i+=cols){
      const members=group.slice(i,i+cols);

      const width=Math.ceil(Math.max(members.length*pitch,...cats.map(c=>c.width+32)));
      const above=Math.ceil(cats.length/2);
      const offset=maxR+17+above*16;
      const height=2*maxR+34+cats.length*16;
      const ids=[];
      members.forEach((s,j)=>j%2?ids.push(s.id):ids.unshift(s.id));
      lanes.push({cats,above,maxR,width,height,offset,ids,pitch,weight:members.reduce((n,s)=>n+degree.get(s.id),0)});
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
  const pos=new Map(),regions=[],labels=[];
  for(const band of order){
    let x=(width-band.width)/2;
    for(const lane of band.lanes){
      const top=y+(band.height-lane.height)/2;
      const cx=x+lane.width/2;
      const cy=top+lane.offset;
      // Each lane contains one exact membership set. Place names on
      // opposite sides of the stations for shared genes.
      const {cats,above,maxR}=lane;
      regions.push({x:x+2,y:top+2,w:lane.width-4,h:lane.height-4,cats});
      cats.forEach((c,i)=>{
        const dy=i<above ? -maxR-19-16*(above-1-i) : maxR+19+16*(i-above);
        labels.push({x:cx,y:cy+dy,w:c.width+8,h:16,name:c.name});
      });
      lane.ids.forEach((id,i)=>pos.set(id,[cx+(i-(lane.ids.length-1)/2)*lane.pitch,cy]));
      x+=lane.width+22;
    }
    y+=band.height+28;
  }
  return {pos,width,height:y-4,regions,labels};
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

// A short, tapered neck can join facing sides of nearby GO regions.
// Use only the straight section of each side, clear of the rounded corners.
export function extensions(regions){
  const options=[];
  for(const vertical of [true,false]){
    const boxes=regions.map(({x,y,w,h,cats},i)=>vertical
      ? {i,cats,lo:x,hi:x+w,start:y,end:y+h}
      : {i,cats,lo:y,hi:y+h,start:x,end:x+w});
    for(const a of boxes)for(const b of boxes){
      const gap=b.start-a.end;
      if(gap<1||gap>78||a.cats.length+b.cats.length<3)continue;
      const lo=Math.max(a.lo+26,b.lo+26),hi=Math.min(a.hi-26,b.hi-26);
      if(hi-lo<32)continue;
      const c=(lo+hi)/2;
      if(boxes.some(o=>o.start<b.start&&o.end>a.end&&o.lo<c+24&&o.hi>c-24))continue;
      for(const cat of a.cats){
        if(!b.cats.some(other=>other.id===cat.id))continue;
        options.push({a,b,vertical,c,gap,cat,r:Math.min(23,(hi-lo)/2)});
      }
    }
  }
  const paths=[],used=new Set();
  for(const {a,b,vertical,c,gap,cat,r} of options.sort((x,y)=>x.gap-y.gap)){
    const keys=[a.i+':'+cat.id,b.i+':'+cat.id,a.i+'-'+b.i];
    if(keys.some(k=>used.has(k)))continue;
    keys.forEach(k=>used.add(k));
    const p=(u,v)=>vertical?[c+u,a.end+v]:[a.end+v,c+u];
    const m=gap/2;
    const d=`M${p(-r,-1)} Q${p(-8,0)} ${p(-8,m)} Q${p(-8,gap)} ${p(-r,gap+1)}
      L${p(r,gap+1)} Q${p(8,gap)} ${p(8,m)} Q${p(8,0)} ${p(r,-1)} Z`;
    paths.push({d,name:cat.name});
  }
  return paths;
}
