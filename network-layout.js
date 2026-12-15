// Eight-direction grid search. A cell stores the best arrival direction, a
// bounded-memory approximation to the figure's direction-indexed search.
import {layout} from './territories.js?v=2';

export function drawNetwork(scene){
  // Tabs opened before the territory layout already have their positions
  // and expect only the paths. Current tabs need the complete scene.
  const {stations,edges}=scene;
  const {nodes,width,height,labels=[],areas}=stations?layout(stations,edges):scene;
  const step=edges.length>300?8:edges.length>100?6:4;
  const nx=Math.ceil(width/step)+1,ny=Math.ceil(height/step)+1,n=nx*ny;
  const blocked=new Int32Array(n).fill(-1),used=new Float32Array(n);
  const at=new Map();
  function obstacle(x,y,r,owner){
    for(let j=Math.ceil((y-r)/step);j<=(y+r)/step;j++){
      for(let i=Math.ceil((x-r)/step);i<=(x+r)/step;i++){
        if((i*step-x)**2+(j*step-y)**2<=r*r)blocked[j*nx+i]=owner;
      }
    }
  }
  for(const {id,x,y,r} of nodes){
    at.set(id,Math.round(y/step)*nx+Math.round(x/step));
    obstacle(x,y,r+step*.75+2,id);
  }
  // Reserve text rectangles, including clearance for rounded bends.
  for(const {x,y,w,h} of labels){
    for(let j=Math.ceil((y-h/2)/step);j<=(y+h/2)/step;j++)
      for(let i=Math.ceil((x-w/2)/step);i<=(x+w/2)/step;i++)blocked[j*nx+i]=-2;
  }
  const cost=new Float64Array(n),prev=new Int32Array(n),seen=new Int32Array(n);
  const closed=new Int32Array(n),dir=new Uint8Array(n);
  const heap=new Int32Array(n*8+1),pri=new Float64Array(heap.length);
  let length=0;
  function push(v,p){
    let i=++length;
    while(i>1 && pri[i>>1]>p){
      pri[i]=pri[i>>1];heap[i]=heap[i>>1];i>>=1;
    }
    pri[i]=p;heap[i]=v;
  }
  function pop(){
    const v=heap[1],last=heap[length],p=pri[length--];
    let i=1;
    while(i*2<=length){
      let j=i*2;
      if(j<length&&pri[j+1]<pri[j])j++;
      if(pri[j]>=p)break;
      heap[i]=heap[j];pri[i]=pri[j];i=j;
    }
    heap[i]=last;pri[i]=p;
    return v;
  }
  const dx=[1,1,0,-1,-1,-1,0,1],dy=[0,1,1,1,0,-1,-1,-1];
  const turns=[0,1.3,4,10,50];
  let mark=0;
  function route(a,b){
    const start=at.get(a),end=at.get(b),tx=end%nx,ty=Math.floor(end/nx);
    mark++;length=0;
    push(start,0);cost[start]=0;seen[start]=mark;
    while(length){
      const v=pop();
      if(closed[v]===mark)continue;
      closed[v]=mark;
      if(v===end)break;
      const x=v%nx,y=Math.floor(v/nx);
      for(let k=0;k<8;k++){
        const i=x+dx[k],j=y+dy[k],u=j*nx+i;
        if(i<1||j<1||i>=nx-1||j>=ny-1||closed[u]===mark)continue;
        const owner=blocked[u];
        if(owner!==-1&&owner!==a&&owner!==b)continue;
        const delta=v===start?0:Math.abs(dir[v]-k);
        const turn=turns[Math.min(delta,8-delta)];
        const price=cost[v]+(k%2?1.4142:1)+turn+(owner===-1?used[u]:0);
        if(seen[u]===mark&&price>=cost[u])continue;
        cost[u]=price;prev[u]=v;dir[u]=k;seen[u]=mark;
        const X=Math.abs(tx-i),Y=Math.abs(ty-j);
        push(u,price+(edges.length>250?1.65:1.13)*(Math.max(X,Y)+.4142*Math.min(X,Y)));
      }
    }
    if(closed[end]!==mark)throw Error('No clear route');
    const points=[];
    let last=-1;
    for(let u=end;u!==start;u=prev[u]){
      if(blocked[u]===-1){
        used[u]=Math.min(5,used[u]+2.6);
        for(const v of [u-1,u+1,u-nx,u+nx])used[v]=Math.min(5,used[v]+.35);
      }
      if(dir[u]!==last)points.push([u%nx*step,Math.floor(u/nx)*step]);
      last=dir[u];
    }
    points.push([start%nx*step,Math.floor(start/nx)*step]);
    return smooth(points.reverse());
  }
  function smooth(points){
    let path='M'+points[0];
    for(let i=1;i<points.length-1;i++){
      const p=points[i];
      const towards=q=>{
        const f=Math.min(.46,4/Math.hypot(q[0]-p[0],q[1]-p[1]));
        return p.map((v,k)=>(v+(q[k]-v)*f).toFixed(1));
      };
      path+=' L'+towards(points[i-1])+' Q'+p+' '+towards(points[i+1]);
    }
    return path+' L'+points.at(-1);
  }
  const paths=edges.map(([a,b])=>route(a,b));
  return stations?{paths,nodes,width,height,labels,areas}:paths;
}
