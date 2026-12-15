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

// A station with k memberships has k equidistant Voronoi sites around its
// centre. This pins the region junction to the gene, without duplicating it.
// Orient the sectors towards nearby stations belonging to the same category.
export function districts(stations,pos,width,height){
  const sites=[];
  for(const s of stations){
    const [x,y]=pos.get(s.id), n=s.cats.length;
    if(n===1){sites.push({x,y,id:s.cats[0].id});continue;}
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
    for(const dir of [1,-1])for(let t=0;t<8;t++){
      const trial=s.cats.map((_,k)=>Math.PI*(t/4+dir*2*k/n));
      const score=trial.reduce((v,a,k)=>v+aim[k][0]*Math.cos(a)+aim[k][1]*Math.sin(a),0);
      if(score>best){best=score;angles=trial;}
    }
    s.cats.forEach(({id},k)=>{
      const a=angles[k];
      sites.push({x:x+s.r*.73*Math.cos(a),y:y+s.r*.73*Math.sin(a),id});
    });
  }
  const polygons=[];
  for(const s of sites){
    let poly=[[5,5],[width-5,5],[width-5,height-5],[5,height-5]];
    for(const t of sites){
      if(t===s)continue;
      const dx=t.x-s.x,dy=t.y-s.y,mx=(t.x+s.x)/2,my=(t.y+s.y)/2;
      const dist=p=>(p[0]-mx)*dx+(p[1]-my)*dy;
      if(!poly.some(p=>dist(p)>0))continue;
      const out=[];
      let a=poly.at(-1),u=dist(a);
      for(const b of poly){
        const v=dist(b);
        if((u>0)!==(v>0)){
          const f=u/(u-v);
          out.push([a[0]+(b[0]-a[0])*f,a[1]+(b[1]-a[1])*f]);
        }
        if(v<=0)out.push(b);
        a=b;u=v;
      }
      poly=out;
    }
    polygons.push({id:s.id,points:poly.map(p=>p.map(x=>x.toFixed(2)).join(',')).join(' ')});
  }
  return polygons;
}
