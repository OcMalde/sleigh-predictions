// Cancel obsolete layouts when filters or the partner count change.
let running;
export function routeMap(scene){
  running?.cancel();
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL('./route.js',import.meta.url),{type:'module'});
    function stop(){worker.terminate();running=null;}
    running={cancel(){stop();resolve(null);}};
    worker.onmessage=e=>{stop();resolve(e.data);};
    worker.onerror=e=>{stop();reject(new Error(e.message));};
    worker.postMessage(scene);
  });
}
