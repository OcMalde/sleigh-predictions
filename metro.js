// Cancel obsolete layouts when filters or the partner count change.
let running;
export function routeMap(scene){
  running?.cancel();
  return new Promise((resolve,reject)=>{
    let worker;
    const job={cancel:()=>finish(null)};
    running=job;
    function finish(value,error){
      if(running!==job)return;
      worker?.terminate();
      running=null;
      if(error)reject(error);
      else resolve(value);
    }
    async function fallback(){
      if(running!==job)return;
      worker?.terminate();
      // Some browsers and proxies block module workers. Keep the same
      // layout and partner count, with a synchronous draw as a last resort.
      try{
        const {drawNetwork}=await import('./network-layout.js?v=2');
        if(running===job)finish(drawNetwork(scene));
      }catch(error){finish(null,error);}
    }
    try{
      worker=new Worker(new URL('./network-worker.js?v=2',import.meta.url),{type:'module'});
      worker.onmessage=({data})=>{
        if(data?.paths?.length===scene.edges.length&&data?.nodes?.length===scene.stations.length){
          finish(data);
        }else fallback();
      };
      worker.onerror=e=>{e.preventDefault();fallback();};
      worker.onmessageerror=fallback;
      worker.postMessage(scene);
    }catch{fallback();}
  });
}
