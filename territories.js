// For larger networks, refine group compactness using incremental updates
// of the within-group sums of squares. Each exchange touches only the
// memberships of its endpoints, independent of the number of links.
function compact(items,dx,dy,random){
  const stats=new Map();
  const memberships=items.map(s=>{
    if(!s.groups)return [];
    const key='set'+[...s.groups].sort().join(',');
    return [...s.groups,key].map(id=>{
      if(!stats.has(id))stats.set(id,{n:0,x:0,y:0,weight:id===key ? .48 : 1});
      const g=stats.get(id);
      g.n++;g.x+=s.x/dx;g.y+=s.y/dy;
      return g;
    });
  });
  const steps=items.length*135;
  for(let turn=0;turn<steps;turn++){
    const i=Math.floor(random()*items.length),j=Math.floor(random()*items.length);
    if(i===j)continue;
    const a=items[i],b=items[j],u=memberships[i],v=memberships[j];
    const x=(b.x-a.x)/dx,y=(b.y-a.y)/dy;
    if(turn>steps*.75&&x*x+y*y>12)continue;
    const delta=x*x+y*y;
    let cost=0;
    for(const g of u)if(!v.includes(g)){
      cost+=g.weight*(2*(x*(a.x/dx-g.x/g.n)+y*(a.y/dy-g.y/g.n))+delta*(1-1/g.n));
    }
    for(const g of v)if(!u.includes(g)){
      cost+=g.weight*(2*(x*(g.x/g.n-b.x/dx)+y*(g.y/g.n-b.y/dy))+delta*(1-1/g.n));
    }
    if(cost>=0&&random()>=Math.exp(-cost/(.55*(1-turn/steps)**2)))continue;
    for(const g of u){g.x+=x;g.y+=y;}
    for(const g of v){g.x-=x;g.y-=y;}
    [a.x,b.x]=[b.x,a.x];[a.y,b.y]=[b.y,a.y];
  }
}

// Allocate the longest common GO frontier first. Shared membership determines
// the neighbourhood of each slot. Prediction edges break ties between layouts.
function place(nodes,edges,terms,seed){
  const n=nodes.length,byId=new Map(nodes.map(s=>[s.id,s]));
  const links=edges.map(pair=>pair.map(id=>byId.get(id)));
  const pairs=[];
  for(const a of terms)for(const b of terms){
    if(a.id>=b.id)continue;
    const shared=a.members.filter(s=>s.groups.includes(b.id));
    if(shared.length)pairs.push({a,b,shared,weight:shared.length+.001*(a.members.length+b.members.length)});
  }
  const main=pairs.sort((a,b)=>b.weight-a.weight)[0];
  const cols=Math.min(n,Math.max(Math.ceil(Math.sqrt(n*1.65)),Math.min(main?.shared.length||0,Math.ceil(Math.sqrt(n)*1.95))));
  const rows=Math.max(main&&n>=7?3:1,Math.ceil(n/cols));
  const radius=Math.max(...nodes.map(s=>s.r));
  const dx=Math.ceil(radius*2+24),dy=Math.ceil(radius*2+58);
  const width=Math.max(360,(cols-1)*dx+210),height=Math.max(240,(rows-1)*dy+210);
  const slots=[];
  for(let j=0;j<rows;j++)for(let i=0;i<cols;i++){
    slots.push({x:width/2+(i-(cols-1)/2)*dx,y:height/2+(j-(rows-1)/2)*dy});
  }
  const centre=height/2;
  const mid=rows%2?centre:centre+dy/2;
  const ordered=[...nodes].sort((a,b)=>b.groups.length-a.groups.length);
  const free=new Set(slots);
  for(const s of ordered){
    let best=Infinity,chosen;
    for(const q of free){
      let cost=Math.abs(q.x-width/2)*.6+Math.abs(q.y-centre);
      if(main){
        const a=s.groups.includes(main.a.id),b=s.groups.includes(main.b.id);
        if(a&&b)cost+=4*Math.abs(q.y-mid);
        else if(a||b)cost+=3*Math.max(0,dy+(q.y-mid)*(a?1:-1));
      }
      if(cost<best){best=cost;chosen=q;}
    }
    s.x=chosen.x;s.y=chosen.y;free.delete(chosen);
  }
  const items=nodes.concat([...free]);
  const cross=(a,b,c)=>(b.x-a.x)*(c.y-a.y)-(b.y-a.y)*(c.x-a.x);
  const count=Math.min(links.length,100);
  function score(){
    let cost=0;
    for(const t of terms){
      const m=t.members;
      let x=0,y=0;
      for(const s of m){x+=s.x;y+=s.y;}
      x/=m.length;y/=m.length;
      // Penalise isolated pockets, especially in small secondary groups.
      if(m.length>1&&m.length<16){
        for(const s of m){
          let near=Infinity;
          for(const q of m)if(q!==s)near=Math.min(near,((q.x-s.x)/dx)**2+((q.y-s.y)/dy)**2);
          cost+=Math.max(0,near-1)*.8;
        }
      }
      for(const s of m){
        cost+=((s.x-x)**2+(s.y-y)**2)/(dx*dx*Math.sqrt(m.length));
      }
    }
    for(const s of nodes){
      const x=(s.x-width/2)/dx,y=(s.y-centre)/dy;
      cost+=.14*(s.groups.length-1)*(x*x+y*y);
      if(main){
        const a=s.groups.includes(main.a.id),b=s.groups.includes(main.b.id);
        const d=(s.y-mid)/dy;
        if(a&&b){
          cost+=7*Math.abs(d);
          // Third territories need an open end of the common frontier.
          if(s.groups.length>2)cost+=Math.max(0,main.shared.length/2-.5-Math.abs(x))*2.2;
        }
        else if((a||b)&&rows>=3)cost+=4*Math.max(0,1+d*(a?1:-1));
      }
    }
    for(let i=0;i<links.length;i++){
      const [a,b]=links[i];
      cost+=.12*Math.hypot(a.x-b.x,a.y-b.y)/dx;
      for(let j=0;j<i&&i<count;j++){
        const [u,v]=links[j];
        if(cross(a,b,u)*cross(a,b,v)<0&&cross(u,v,a)*cross(u,v,b)<0)cost+=.33;
      }
    }
    return cost;
  }

  function random(){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;}
  function swap(a,b){
    [a.x,b.x]=[b.x,a.x];[a.y,b.y]=[b.y,a.y];
  }
  let current=score(),best=current;
  const save=()=>items.map(s=>[s.x,s.y]);
  let result=save();
  const budget=Math.min(1800,Math.floor(6000000/(count*count+10*n)));
  for(let i=0;i<budget;i++){
    const a=nodes[Math.floor(random()*n)],b=items[Math.floor(random()*items.length)];
    if(a===b)continue;
    swap(a,b);
    const next=score();
    if(next<current||random()<Math.exp((current-next)/(.85*(1-i/budget)**2))){
      current=next;
      if(next<best){best=next;result=save();}
    }else swap(a,b);
  }
  items.forEach((s,i)=>[s.x,s.y]=result[i]);
  if(n>28)compact(items,dx,dy,random);
  return {width,height,dx,dy,main:n<=28?main:null};
}

// Reserve a real gap for every name before routing. Prefer the interior of
// the group, with a bias to either side of the main shared frontier.
function nameGroups(nodes,terms,{width,height,dy,main}){
  const labels=[];
  for(const t of [...terms].sort((a,b)=>a.members.length-b.members.length||b.width-a.width)){
    const w=Math.ceil(t.width)+14,h=24;
    const centrality=t.members.every(m=>m.groups.length>1)?1.9:.35;
    let best=Infinity,at;
    const mx=t.members.reduce((v,s)=>v+s.x,0)/t.members.length;
    const my=t.members.reduce((v,s)=>v+s.y,0)/t.members.length;
    for(let y=30;y<=height-30;y+=6)for(let x=22+w/2;x<=width-22-w/2;x+=10){
      if(labels.some(l=>Math.abs(l.x-x)<(l.w+w)/2+22&&Math.abs(l.y-y)<46))continue;
      let cost=centrality*Math.hypot(x-mx,y-my);
      let nearest=Infinity,foreign=Infinity;
      for(const s of nodes){
        const u=Math.abs(x-s.x),v=Math.abs(y-s.y);
        if(u<w/2+s.r+14&&v<h/2+s.r+14&&
          Math.hypot(Math.max(0,u-w/2),Math.max(0,v-h/2))<s.r+14){
          cost=Infinity;break;
        }
        const d=u*u+v*v;
        if(s.groups.includes(t.id))nearest=Math.min(nearest,d*(s.groups.length>1?1.6:1));
        else foreign=Math.min(foreign,d);
      }
      if(!Number.isFinite(cost))continue;
      cost+=Math.sqrt(nearest)+Math.max(0,125-Math.sqrt(foreign))*.7;
      if(t===main?.a)cost+=Math.max(0,y-my+dy*.32)*1.5;
      if(t===main?.b)cost+=Math.max(0,my-y+dy*.32)*1.5;
      if(cost<best){best=cost;at={x,y};}
    }
    if(!at){
      at={x:width/2,y:height+24};height+=60;
    }
    const label={...at,w,h,id:t.id,name:t.name};
    labels.push(label);t.label=label;
  }
  return {labels,height};
}

// Give each incident term a different sector around a shared gene. Match
// sectors to neighbours so shared genes line up along the same frontier.
function sites(nodes,terms,main){
  const points=[];
  for(const s of nodes){
    const groups=terms.filter(t=>s.groups.includes(t.id));
    const k=groups.length;
    if(k===1){points.push({x:s.x,y:s.y,id:groups[0].id});continue;}
    if(k===2&&main&&groups.includes(main.a)&&groups.includes(main.b)){
      points.push({x:s.x,y:s.y-34,id:main.a.id},{x:s.x,y:s.y+34,id:main.b.id});
      continue;
    }
    const aim=groups.map(t=>{
      let x=0,y=0;
      function pull(p,weight){
        const a=p.x-s.x,b=p.y-s.y,m=a*a+b*b||1;
        x+=weight*a/m;y+=weight*b/m;
      }
      pull(t.label,130);
      for(const p of t.members)if(p!==s)pull(p,92/p.groups.length);
      if(main&&groups.includes(main.a)&&groups.includes(main.b)){
        if(t===main.a)y-=4;
        if(t===main.b)y+=4;
      }
      return {id:t.id,x,y,angle:Math.atan2(y,x)};
    }).sort((a,b)=>a.angle-b.angle);
    // Look ahead at which sectors can continue across the next junction.
    // Avoid squeezing both dominant terms onto the same side of a gene.
    if(main&&k>=3&&groups.includes(main.a)&&groups.includes(main.b)){
      const north=aim.find(p=>p.id===main.a.id),south=aim.find(p=>p.id===main.b.id);
      const others=aim.filter(p=>p!==north&&p!==south).sort((a,b)=>a.x-b.x);
      const east=k===3?(others[0].x>=0?1:0):Math.floor((k-2)/2);
      const west=others.splice(0,others.length-east);
      aim.splice(0,k,north,...others,south,...west);
    }
    let best=-Infinity,angle=0;
    for(let i=0;i<32;i++){
      const a=i*Math.PI/16;
      const score=aim.reduce((v,p,j)=>v+p.x*Math.cos(a+j*2*Math.PI/k)+p.y*Math.sin(a+j*2*Math.PI/k),0);
      if(score>best){best=score;angle=a;}
    }
    if(s.reverse)aim.reverse();
    angle+=s.rotation||0;
    aim.forEach(({id},i)=>{
      const a=angle+i*2*Math.PI/k;
      points.push({x:s.x+32*Math.cos(a),y:s.y+32*Math.sin(a),id});
    });
  }
  return points;
}

// Vectorise the partition by tracing clockwise boundary edges, then
// simplify and round them. Adjacent terms share the same white gutter.
function outlines(grid,nx,ny,step,terms){
  const areas={};
  for(const {id} of terms){
    const next=new Map();
    function add(a,b){
      if(next.has(a))next.get(a).push(b);else next.set(a,[b]);
    }
    for(let j=1;j<ny-1;j++)for(let i=1;i<nx-1;i++){
      const u=j*nx+i;
      if(grid[u]!==id)continue;
      if(grid[u-nx]!==id)add(u,u+1);
      if(grid[u+1]!==id)add(u+1,u+1+nx);
      if(grid[u+nx]!==id)add(u+1+nx,u+nx);
      if(grid[u-1]!==id)add(u+nx,u);
    }
    let path='';
    while(next.size){
      const start=next.keys().next().value,ring=[];
      let u=start;
      do{
        ring.push([u%nx*step,Math.floor(u/nx)*step]);
        const list=next.get(u),v=list.pop();
        if(!list.length)next.delete(u);
        u=v;
      }while(u!==start);
      if(ring.length<8)continue;
      const points=[];
      for(let i=0;i<ring.length;i+=4){
        let x=0,y=0;
        for(let j=-4;j<=4;j++){
          const p=ring[(i+j+ring.length)%ring.length];x+=p[0];y+=p[1];
        }
        points.push([Math.round(x/9),Math.round(y/9)]);
      }
      const mid=(p,q)=>[(p[0]+q[0])/2,(p[1]+q[1])/2];
      path+='M'+mid(points.at(-1),points[0]);
      points.forEach((p,i)=>path+='Q'+p+' '+mid(p,points[(i+1)%points.length]));
      path+='Z';
    }
    areas[id]=path;
  }
  return areas;
}

function partition(nodes,terms,frame,step=4){
  const {width,height,dx,dy,main}=frame;
  const nx=Math.ceil(width/step)+1,ny=Math.ceil(height/step)+1;
  const grid=new Int16Array(nx*ny).fill(-1),distance=new Float32Array(nx*ny).fill(Infinity);
  function paint(x,y,w,h,rx,ry,id,offset){
    const left=Math.max(1,Math.floor((x-w-rx)/step)),right=Math.min(nx-2,(x+w+rx)/step);
    const top=Math.max(1,Math.floor((y-h-ry)/step)),bottom=Math.min(ny-2,(y+h+ry)/step);
    for(let j=top;j<=bottom;j++)for(let i=left;i<=right;i++){
      const a=Math.max(0,Math.abs((i+.5)*step-x)-w),b=Math.max(0,Math.abs((j+.5)*step-y)-h);
      const u=j*nx+i,d=a*a+b*b+offset;
      if(d<distance[u]){grid[u]=id;distance[u]=d;}
    }
  }
  const seeds=sites(nodes,terms,main);
  // Limit each frontier to the occupied neighbourhood. Match a common
  // rectangular footprint to the gene, independent of the sector angles.
  const inside=new Uint8Array(grid.length);
  for(const s of nodes){
    const l=Math.max(1,Math.floor((s.x-dx*.79)/step)),r=Math.min(nx-1,Math.ceil((s.x+dx*.79)/step));
    for(let j=Math.max(1,Math.floor((s.y-dy*.68)/step));j<Math.min(ny-1,(s.y+dy*.68)/step);j++){
      inside.fill(1,j*nx+l,j*nx+r);
    }
  }
  for(const {x,y,id} of seeds)paint(x,y,0,0,dx+40,dy+40,id,0);
  for(let i=0;i<grid.length;i++)if(!inside[i]){grid[i]=-1;distance[i]=Infinity;}
  for(const {label:l} of terms)paint(l.x,l.y,l.w/2,13,28,21,l.id,-64);
  // Remove tiny isolated slivers around the corners of label boxes.
  const queue=new Int32Array(grid.length);
  const seen=new Uint8Array(grid.length);
  let pieces=0;
  for(let i=0;i<grid.length;i++){
    if(grid[i]<0||seen[i])continue;
    const id=grid[i];let count=1;
    queue[0]=i;seen[i]=1;
    for(let j=0;j<count;j++){
      const u=queue[j];
      for(const v of [u-1,u+1,u-nx,u+nx]){
        if(!seen[v]&&grid[v]===id){seen[v]=1;queue[count++]=v;}
      }
    }
    if(count*step*step<900){
      for(let j=0;j<count;j++)grid[queue[j]]=-1;
    }else pieces++;
  }
  if(step>4){
    let perimeter=0;
    for(let i=nx;i<grid.length;i++){
      if(grid[i]!==grid[i-1])perimeter++;
      if(grid[i]!==grid[i-nx])perimeter++;
    }
    return pieces*5000+perimeter;
  }
  return outlines(grid,nx,ny,step,terms);
}

export function layout(stations,edges){
  if(!stations.length)return {nodes:[],labels:[],areas:{},width:360,height:240};
  const nodes=stations.map(({id,r,cats})=>({id,r,groups:cats.map(c=>c.id)}));
  const terms=[...new Map(stations.flatMap(s=>s.cats.map(c=>[c.id,{...c}]))).values()];
  for(const t of terms)t.members=nodes.filter(s=>s.groups.includes(t.id));
  // Small views can try several placements. Prefer the one with the
  // fewest disconnected patches, then the shortest combined boundary.
  let best=Infinity,result;
  const attempts=nodes.length<=15?4:nodes.length<=25?3:nodes.length<50?2:1;
  for(let trial=0;trial<attempts;trial++){
    const frame=place(nodes,edges,terms,97+trial*41);
    const {labels,height}=nameGroups(nodes,terms,frame);
    frame.height=height;
    // Rotate difficult junctions on a coarser partition before tracing
    // the final SVG. Try only a bounded number on small diagrams.
    for(const s of nodes){s.rotation=0;s.reverse=false;}
    if(nodes.length<=25){
      let cost=partition(nodes,terms,frame,9);
      const shared=nodes.filter(s=>s.groups.length>2).sort((a,b)=>b.groups.length-a.groups.length);
      for(const s of shared.slice(0,4)){
        let bestAngle=0,reverse=false;
        for(const flip of [true,false])for(const f of [0,-1,1,-2,2,-3,3,4]){
          s.reverse=flip;
          s.rotation=f*Math.PI/4;
          const val=partition(nodes,terms,frame,9);
          if(val<cost){bestAngle=s.rotation;reverse=flip;cost=val;}
        }
        s.rotation=bestAngle;s.reverse=reverse;
      }
    }
    const areas=partition(nodes,terms,frame);
    let loss=0;
    for(const d of Object.values(areas)){
      const pieces=d.split('Z').length-1;
      loss+=pieces?d.split('Q').length+(pieces-1)*5000:100000;
    }
    if(loss<best){
      best=loss;
      result={nodes:nodes.map(({id,r,x,y})=>({id,r,x,y})),labels,areas,width:frame.width,height};
    }
  }
  return result;
}
