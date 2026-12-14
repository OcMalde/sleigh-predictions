import * as D from './data.js';

// Each block represents consecutive rank_all values. The first bitmap selects
// ranks already in the original backbone, the second selects unmeasured pairs.
const BLOCK = 16384;
export const FREE = 196885305;
export async function asset(path) {
  const base = location.hostname.endsWith('.github.io')
    ? 'https://raw.githubusercontent.com/OcMalde/sleigh-predictions/partner-data/'
    : 'partner-data/';
  const response = await fetch(base + D.M.tag + '/' + path);
  if (!response.ok) throw new Error('Ranking file unavailable (' + response.status + ')');
  return response.arrayBuffer();
}

let prefix;
const cache = new Map();
async function index() {
  if (!prefix) prefix = asset('prefix.bin').then(buf => {
    const p = new Uint32Array(buf);
    if (p.length !== 2*(Math.ceil(D.M.nAll/BLOCK)+1) ||
        p.at(-2) !== D.M.nNonCE || p.at(-1) !== FREE) throw new Error('Incompatible rank index');
    return p;
  }).catch(err => { prefix = null; throw err; });
  return prefix;
}

function readBlock(b) {
  if (!cache.has(b)) {
    if (cache.size >= 12) cache.delete(cache.keys().next().value);
    const promise = asset('blocks/' + Math.floor(b/100) + '/' + b + '.bin')
      .then(buf => new DataView(buf)).catch(err => { cache.delete(b); throw err; });
    cache.set(b,promise);
  }
  return cache.get(b);
}

// mode 0 = non-CE rank, 1 = full label-free rank, 2 = all pairs.
async function lookup(start, count, mode) {
  const p = await index(), rows = [];
  let b = Math.floor((start-1)/BLOCK);
  if (mode !== 2) {
    let lo = 0, hi = p.length/2-1;
    while (lo+1 < hi) {
      const mid = (lo+hi)>>1;
      if (p[2*mid+mode] < start) lo = mid;
      else hi = mid;
    }
    b = lo;
  }
  for (; rows.length < count && b*BLOCK < D.M.nAll; b++) {
    const dv = await readBlock(b);
    const size = Math.min(BLOCK,D.M.nAll-b*BLOCK), width = Math.ceil(size/8);
    let backbone = p[2*b], free = p[2*b+1], offset = 2*width;
    for (let k=0; k<size && rows.length<count; k++) {
      const bit = 1 << (k&7), rank = b*BLOCK+k+1;
      const non = dv.getUint8(k>>3)&bit, unmeasured = dv.getUint8(width+(k>>3))&bit;
      if (non) backbone++;
      if (unmeasured) free++;
      const pos = mode===0 ? non && backbone : mode===1 ? unmeasured && free : rank;
      if (pos>=start) {
        const row = { rank, pred:unmeasured ? free : null, screened:!unmeasured,
          nonRank:non ? backbone : null, full:true };
        if (!non) {
          row.tri = dv.getUint32(offset,true);
          row.logit = dv.getFloat32(offset+4,true);
        }
        rows.push(row);
      }
      if (!non) offset+=8;
    }
  }
  return rows;
}

export async function windowAt(start,count,filtered) {
  const rows = await lookup(start,count,filtered ? 1 : 2);
  const known = rows.filter(r => r.nonRank);
  if (known.length) {
    const from = known[0].nonRank, span = known.at(-1).nonRank-from+1;
    await Promise.all([D.warmOrder(from,span), D.warmLogit(from,span)]);
    for (const r of known) {
      r.tri = await D.triAtRank(r.nonRank);
      r.logit = await D.logitAtRank(r.nonRank);
      if (r.screened) r.cls = await D.classAtRank(r.nonRank);
    }
  }
  return rows;
}

export async function fromNonCE(r) { return (await lookup(r,1,0))[0]; }
export async function fromAll(r) { return (await lookup(r,1,2))[0]; }
export async function cePair(a,b) {
  if (!D.isCE(a)) [a,b]=[b,a];
  const ranks = new Uint32Array(await asset('inverse/'+Math.floor(a/100)+'/'+a+'.bin'));
  if (!ranks[b]) throw new Error('Missing CE pair rank');
  const r = await fromAll(ranks[b]);
  const ids = D.pairOf(r.tri);
  if (!ids.includes(a) || !ids.includes(b)) throw new Error('CE rank mismatch');
  return r;
}
