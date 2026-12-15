import {drawNetwork} from './network-layout.js?v=2';

self.onmessage=({data})=>self.postMessage(drawNetwork(data));
