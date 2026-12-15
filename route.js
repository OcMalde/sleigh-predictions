// Compatibility entry point for already-open tabs. Older clients load
// this URL as a classic worker, so static imports would fail at parse time.
self.onmessage=async({data})=>{
  try{
    const {drawNetwork}=await import('./network-layout.js?v=2');
    self.postMessage(drawNetwork(data));
  }catch(error){
    setTimeout(()=>{throw error;},0);
  }
};
