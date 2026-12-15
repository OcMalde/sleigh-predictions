/* data.js — range-request data access for the SLeigh prediction dashboard.
 *
 * Every byte offset in this file follows dashboard/FORMAT.md v2 literally.  Nothing here
 * re-derives a rank or a score: ranks and logits are read out of order*.bin / logit.bin, which
 * are copies of the deposit.  Only the 12 per-graph contributions are recomputed in the browser,
 * from the int8 embeddings, and those are flagged as approximate everywhere they are shown.
 *
 * No external requests, no storage, no telemetry.  Only fetches below `base`.
 */
'use strict';

/* ------------------------------------------------------------------ constants / configuration */

// The shipped meta.json carries the graph names, so this list is defensive only: it is the order
// recorded in run.json, which is the order of the embedding keys g0..g10 and of
// decoder_weights_support.0..10.  k = 11 is the main SL graph.
export const GRAPH_FALLBACK = [
  'gosim_bp', 'gosim_cc', 'biogrid_ppi', 'coessentiality', 'coexpression', 'cocomplex',
  'phylo_coevolution', 'ppi_string', 'coexpression_anti', 'coessentiality_anti',
  'phylo_complementary',
];
export const MAIN_GRAPH_LABEL = 'main (SL graph)';

export const FLAG_CE = 1, FLAG_A1 = 2, FLAG_A2 = 4;

// Tunables.  All are bounds on how much the browser may pull; none changes a displayed value.
export const CFG = {
  orderChunkRanks: 1024,     // ranks per cached order window  -> 3584-byte range request
  orderChunkCap: 2048,       // cached order windows (~8 MB)
  logitBlockCap: 48,         // cached decompressed logit blocks (~12 MB)
  rankScanDefault: 1048576,   // ranks walked for an exact pair rank before we give up
  rankScanMore: 1048576,     // ranks added by the "keep scanning" button (~3.7 MB of order*.bin)
  scanSpanRanks: 32768,      // ranks per range request while scanning (114,688 bytes)
  bigRun: 4096,              // a tie run at least this long is binary searched, not walked
  // Bound on |reconstructed logit - deposit logit|, used only to decide when to stop scanning.
  // The error of a single contribution is small; the logit is their sum, so its error is larger,
  // and it is NOT uniform over the ranking -- the head is about 20x worse than the tail, because
  // the contributions there are large and the int8 rounding scales with them.  Measured by band:
  //     rank 1-1e3     median 1.8e-3   max 8.3e-3
  //     rank 1e3-1e4   median 1.4e-3   max 8.2e-3
  //     rank 1e4-1e5                   max 4.1e-3
  //     rank 1e7-end   median 9.8e-5   max 1.2e-3
  // A uniform sample is dominated by the tail and reads far better than the head really is, so
  // this is set from the head: 2e-2 clears the measured 8.3e-3 with room. (The very top is also
  // covered by top.bin, which answers without scanning at all.)  exactRank() widens it on retry.
  logitEps: 2e-2,
};

/* -------------------------------------------------------------------------------- byte plumbing */

let base = 'data/';
export function setBase(b) { base = b; }

export const notes = { rangeIgnored: false, bytes: 0, requests: 0 };

/**
 * index.html starts a handful of fetches from an inline script in <head>, before this module graph
 * has even been parsed.  On GitHub Pages that matters more than request count: measured there, the
 * FIRST byte-range request against a large object costs 1.6-2.0 s while the edge pulls the whole
 * object from origin, and every later range on it costs about 0.12 s.  Those early responses are
 * handed over here once, matched by name and Range header, so nothing is fetched twice.  A
 * prefetch that failed is simply refetched.
 */
function prefetched(name, headers) {
  const m = globalThis.__sleighPrefetch;
  if (!m) return null;
  const key = name + '|' + ((headers && headers.Range) || '');
  const p = m.get(key);
  if (!p) return null;
  m.delete(key);                                 // a Response body may only be read once
  return p;
}

async function rawFetch(name, headers) {
  let res = null;
  const early = prefetched(name, headers);
  if (early) { try { res = await early; } catch (e) { res = null; } }
  if (!res) res = await fetch(base + name, headers ? { headers } : undefined);
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status} ${res.statusText}`);
  return res;
}

/**
 * Bytes [start, end) of `name`, as an ArrayBuffer.
 *
 * A 206 may come back SHORT: seen once on GitHub Pages seconds after a deploy, when the CDN was
 * still filling the object ("asked for 3584 bytes at 3584, got 512").  It is legal for a server to
 * return less of a range than was asked for, so the reader asks for the remainder instead of
 * throwing -- it threw before, and the throw reached paint() and left the list blank.  A response
 * that makes no progress ends the loop rather than spinning, and the attempt cap stops a server
 * that truncates EVERY response from turning one 142 KB read into hundreds of requests: against
 * such a server the page is unusable anyway, and failing loudly beats hammering it.
 */
export async function range(name, start, end) {
  if (end <= start) return new ArrayBuffer(0);
  const want = end - start;
  let parts = null, got = 0;
  for (let attempt = 0; got < want && attempt < 32; attempt++) {
    const from = start + got;
    const res = await rawFetch(name, { Range: `bytes=${from}-${end - 1}` });
    let buf = await res.arrayBuffer();
    if (res.status !== 206) {
      // Server ignored the Range header and sent the whole file.  Correct, but ruinous.
      notes.rangeIgnored = true;
      buf = buf.slice(from, end);
    }
    notes.requests++; notes.bytes += buf.byteLength;
    if (buf.byteLength === 0) break;
    if (got === 0 && buf.byteLength === want) return buf;      // the ordinary case, one request
    notes.shortReads = (notes.shortReads || 0) + 1;
    (parts || (parts = [])).push(new Uint8Array(buf));
    got += buf.byteLength;
  }
  if (got !== want) {
    throw new Error(`${name}: asked for ${want} bytes at ${start}, got ${got}`);
  }
  const out = new Uint8Array(want);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out.buffer;
}

/**
 * Whole file.  meta.json, meta_studies.json, genes.bin, logit_index.bin, pred_prefix.bin,
 * head.bin, gocat.bin, decoder.bin.
 *
 * NO FILE MAY BE FETCHED BOTH WHOLE AND BY RANGE.  GitHub Pages serves two representations of
 * one URL and lets a cache confuse them: an unranged GET of decoder.bin comes back
 * `content-encoding: gzip` under the WEAK etag `W/"6b107416-240098"`, a ranged GET of the same
 * URL comes back identity under the STRONG etag of the same base, and both carry the same
 * `vary: accept-encoding`, so to a cache they are one variant.  Measured on ocmalde.github.io,
 * both ways round: a stored 206 answering an unranged GET with 512 bytes (the error the pair
 * panel showed), and a stored gzip entry answering `bytes=0-511` by slicing the COMPRESSED body
 * and decoding it to 466 bytes of nonsense -- which no status code reports, so it is the worse
 * of the two.  warmPairPath no longer ranges decoder.bin; what follows is the belt to that
 * braces, and makes the mistake self-healing if it is ever made again.
 */
export async function whole(name, fresh) {
  // this URL has been byte-ranged, so a cache may be holding a partial of it
  if (!fresh && warmed.has(name)) fresh = true;
  let res;
  if (fresh) {
    res = await fetch(base + name, { cache: 'reload' });
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status} ${res.statusText}`);
  } else {
    res = await rawFetch(name);
    if (res.status === 206) {                  // a cached byte range, served as the whole file
      notes.partialForWhole = (notes.partialForWhole || 0) + 1;
      return whole(name, true);
    }
  }
  const buf = await res.arrayBuffer();
  notes.requests++; notes.bytes += buf.byteLength;
  return buf;
}

/** Whole file, or null if it is not there.  For files FORMAT.md does not promise. */
export async function wholeOptional(name) {
  try { return await whole(name); } catch (e) { return null; }
}

/* ------------------------------------------------------------------------------- meta + genes */

export const M = {           // filled by init()
  ready: false,
  nGenes: 0, nNonCE: 0, nAll: 0, tag: '',
  rankChunk: 0, logitChunk: 0, orderFiles: 0, logitBlocks: 0,
  graphs: GRAPH_FALLBACK, graphLabels: [], graphsFrom: 'run.json (hard-coded fallback)',
  graphExp: [], graphRec: 8,
  studies: null, symbolFallback: null,
  symbols: [], flags: null, triOff: null, bySymbol: new Map(), sortedIds: [],
};

function orderFileName(c) { return 'order' + String(c).padStart(2, '0') + '.bin'; }

/** Ranks held by order file c (the last one is short). */
function ranksInOrderFile(c) {
  return Math.min(M.rankChunk, M.nNonCE - c * M.rankChunk);
}

export async function init() {
  const meta = JSON.parse(new TextDecoder().decode(await whole('meta.json')));
  M.nGenes = meta.n_genes; M.nNonCE = meta.n_nonce; M.nAll = meta.n_all; M.tag = meta.tag;
  M.rankChunk = meta.rank_chunk; M.logitChunk = meta.logit_chunk;
  M.orderFiles = meta.order_files; M.logitBlocks = meta.logit_blocks;
  if (meta.order_bits !== 28) throw new Error(`meta.order_bits = ${meta.order_bits}, expected 28`);

  // FORMAT.md says meta.json carries the graph names; the file 01_backbone.py writes does not.
  // Take them from meta.json if they appear, else from the sidecar meta_studies.json that the
  // labels build wrote, else from the order recorded in run.json.
  const ok11 = (a) => Array.isArray(a) && a.length === 11;
  let side = null;
  const sideBuf = await wholeOptional('meta_studies.json');
  if (sideBuf) {
    try { side = JSON.parse(new TextDecoder().decode(sideBuf)); } catch (e) { side = null; }
  }
  if (ok11(meta.graphs)) { M.graphs = meta.graphs; M.graphsFrom = 'meta.json'; }
  else if (side && ok11(side.graphs)) { M.graphs = side.graphs; M.graphsFrom = 'meta_studies.json'; }
  M.graphLabels = M.graphs.concat([MAIN_GRAPH_LABEL]);
  // gocat.bin's bytes 0..6 index this list; 255 means the rule had nothing to read.
  M.goCategories = Array.isArray(meta.go_categories) && meta.go_categories.length
    ? meta.go_categories : null;
  // graphs.bin v2: 4-byte records whose float16 weight was scaled by 2**graph_weight_exp[k]
  // before rounding, so that no graph's smallest weight lands in float16's subnormal range.
  M.graphRec = meta.graph_record_bytes === 4 ? 4 : 8;
  M.graphExp = Array.isArray(meta.graph_weight_exp) && meta.graph_weight_exp.length === M.graphs.length
    ? meta.graph_weight_exp : new Array(M.graphs.length).fill(0);
  if (side) {
    if (Array.isArray(side.studies) && side.bit) M.studies = side;
    if (side.symbol_fallback) {
      M.symbolFallback = side.symbol_fallback;
      const m = /(\d+)\s*\.\.\s*(\d+)/.exec(String(side.symbol_fallback.genes || ''));
      M.symbolFallbackRange = m ? [Number(m[1]), Number(m[2])] : null;
    }
  }

  await loadGenes();
  M.ready = true;
  return M;
}

async function loadGenes() {
  const buf = await whole('genes.bin');
  const dv = new DataView(buf);
  const n = dv.getInt32(0, true);
  if (n !== M.nGenes) throw new Error(`genes.bin says ${n} genes, meta.json says ${M.nGenes}`);

  const triOff = new Float64Array(n);                 // max 201,151,653 — exact in a double
  for (let i = 0; i < n; i++) triOff[i] = Number(dv.getBigInt64(4 + i * 8, true));

  const flagsOff = 4 + n * 8;
  const flags = new Uint8Array(buf.slice(flagsOff, flagsOff + n));

  const symOff = flagsOff + n;                        // not 4-byte aligned; read via DataView
  const blobStart = symOff + n * 4;
  const pos = new Int32Array(n);
  for (let i = 0; i < n; i++) pos[i] = dv.getInt32(symOff + i * 4, true);

  // FORMAT.md: "byte offset of the gene's symbol in the blob", i.e. relative to blobStart.
  // Tolerate a builder that wrote absolute file offsets instead.
  const relative = n === 0 || pos[0] < blobStart;
  const blob = new Uint8Array(buf, blobStart);
  const dec = new TextDecoder();
  const symbols = new Array(n);
  for (let i = 0; i < n; i++) {
    let p = relative ? pos[i] : pos[i] - blobStart;
    if (p < 0 || p > blob.length) { symbols[i] = ''; continue; }
    let q = p; while (q < blob.length && blob[q] !== 0) q++;
    symbols[i] = dec.decode(blob.subarray(p, q));
  }

  M.triOff = triOff; M.flags = flags; M.symbols = symbols;
  M.bySymbol = new Map();
  for (let i = 0; i < n; i++) if (symbols[i]) M.bySymbol.set(symbols[i].toUpperCase(), i);
  M.sortedIds = Array.from({ length: n }, (_, i) => i)
    .filter((i) => symbols[i])
    .sort((a, b) => (symbols[a] < symbols[b] ? -1 : symbols[a] > symbols[b] ? 1 : 0));

  // tri_off is also an analytic function of the gene index; check the shipped table against it.
  const N = n;
  for (const g of [0, 1, (n / 2) | 0, n - 2, n - 1]) {
    const want = (g * (2 * N - g - 1)) / 2;
    if (triOff[g] !== want) throw new Error(`genes.bin tri_off[${g}] = ${triOff[g]}, expected ${want}`);
  }
}

export function isCE(g) { return (M.flags[g] & FLAG_CE) !== 0; }
export function sym(g) { return M.symbols[g] || `gene${g}`; }

/** True when this gene has no HGNC symbol and is shown under a UniProt accession instead. */
export function hasFallbackSymbol(g) {
  const r = M.symbolFallbackRange;
  return !!r && g >= r[0] && g <= r[1];
}

/* ------------------------------------------------------------------------- triangle index math */

export function tri(a, b) {                     // a < b
  if (a > b) { const t = a; a = b; b = t; }
  return M.triOff[a] + (b - a - 1);
}

/** Invert a triangle index with one binary search over tri_off. */
export function pairOf(t) {
  const off = M.triOff;
  let lo = 0, hi = off.length - 1;               // largest a with off[a] <= t
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (off[mid] <= t) lo = mid; else hi = mid - 1;
  }
  return [lo, t - off[lo] + lo + 1];
}

/* ------------------------------------------------------------- order*.bin — rank -> pair index */

const orderCache = new Map();                    // `${file}:${chunk}` -> Int32Array of tri

function orderKey(file, chunk) { return file + ':' + chunk; }

function touch(map, key, cap) {
  const v = map.get(key);
  map.delete(key); map.set(key, v);
  while (map.size > cap) map.delete(map.keys().next().value);
  return v;
}

/** Decode one cached window of order file `file`, ranks [chunk*C, chunk*C + len) file-local. */
function decodeOrderChunk(buf, len) {
  const dv = new DataView(buf);
  const out = new Int32Array(len);
  for (let j = 0; j < len; j++) {
    const off = (j >> 1) * 7;                    // chunk starts on an even j, so this is in-buffer
    out[j] = (j & 1) ? ((dv.getUint32(off + 3, true) >>> 4) & 0x0FFFFFFF)
                     : (dv.getUint32(off, true) & 0x0FFFFFFF);
  }
  return out;
}

async function fetchOrderChunk(file, chunk) {
  const C = CFG.orderChunkRanks;                 // even, so j0 is even and groups do not straddle
  const fileRanks = ranksInOrderFile(file);
  const j0 = chunk * C;
  const len = Math.min(C, fileRanks - j0);
  if (len <= 0) throw new Error(`order chunk ${file}:${chunk} is past the end of the file`);
  const byteStart = (j0 >> 1) * 7;
  const byteEnd = byteStart + (((len + 1) >> 1) * 7);
  const buf = await range(orderFileName(file), byteStart, byteEnd);
  const arr = decodeOrderChunk(buf, len);
  orderCache.set(orderKey(file, chunk), arr);
  touch(orderCache, orderKey(file, chunk), CFG.orderChunkCap);
  return arr;
}

const orderInFlight = new Map();
function orderChunk(file, chunk) {
  const key = orderKey(file, chunk);
  if (orderCache.has(key)) return Promise.resolve(touch(orderCache, key, CFG.orderChunkCap));
  if (orderInFlight.has(key)) return orderInFlight.get(key);
  const p = fetchOrderChunk(file, chunk).finally(() => orderInFlight.delete(key));
  orderInFlight.set(key, p);
  return p;
}

function orderChunkCached(file, chunk) {
  const key = orderKey(file, chunk);
  return orderCache.has(key) ? touch(orderCache, key, CFG.orderChunkCap) : null;
}

/** Triangle index at 1-based rank r, or null if it is not cached. */
export function triAtRankCached(r) {
  if (r < 1 || r > M.nNonCE) return null;
  const i = r - 1;
  const file = Math.floor(i / M.rankChunk), j = i % M.rankChunk;
  const arr = orderChunkCached(file, Math.floor(j / CFG.orderChunkRanks));
  return arr ? arr[j % CFG.orderChunkRanks] : null;
}

export async function triAtRank(r) {
  if (r < 1 || r > M.nNonCE) throw new Error(`rank ${r} out of range`);
  const i = r - 1;
  const file = Math.floor(i / M.rankChunk), j = i % M.rankChunk;
  const arr = await orderChunk(file, Math.floor(j / CFG.orderChunkRanks));
  return arr[j % CFG.orderChunkRanks];
}

/**
 * Triangle indices for ranks [r0, r1] fetched directly, in requests of up to scanSpanRanks.
 * The scroll path wants small windows; the pair search wants few, large ones, and must not evict
 * the scroll cache, so this bypasses it.
 */
async function orderSpan(r0, r1) {
  const out = new Int32Array(r1 - r0 + 1);
  let r = r0;
  while (r <= r1) {
    const i = r - 1;
    const file = Math.floor(i / M.rankChunk);
    const j = i % M.rankChunk;
    const take = Math.min(r1 - r + 1, ranksInOrderFile(file) - j, CFG.scanSpanRanks);
    const jEnd = j + take - 1;
    const byteStart = (j >> 1) * 7;
    const buf = await range(orderFileName(file), byteStart, (jEnd >> 1) * 7 + 7);
    const dv = new DataView(buf);
    const base = (j >> 1) * 2;                  // file-local index of the buffer's first entry
    for (let k = 0; k < take; k++) {
      const jj = j + k - base;
      const off = (jj >> 1) * 7;
      out[r - r0 + k] = (jj & 1) ? ((dv.getUint32(off + 3, true) >>> 4) & 0x0FFFFFFF)
                                 : (dv.getUint32(off, true) & 0x0FFFFFFF);
    }
    r += take;
  }
  return out;
}

/** Make sure every order window covering ranks [r0, r0+n) is in cache. */
export async function warmOrder(r0, n) {
  const C = CFG.orderChunkRanks;
  const want = [];
  for (let r = r0; r < r0 + n && r <= M.nNonCE; ) {
    const i = r - 1;
    const file = Math.floor(i / M.rankChunk), j = i % M.rankChunk;
    const chunk = Math.floor(j / C);
    want.push([file, chunk]);
    const consumed = C - (j % C);
    r += consumed;
  }
  await Promise.all(want.map(([f, c]) => orderChunk(f, c)));
}

/* --------------------------------------------------------------------- logit.bin — rank -> logit */

let logitIndex = null;                            // Float64Array of byte offsets, length blocks+1
const blockCache = new Map();                     // b -> Float32Array
const blockFirst = new Map();                     // b -> first logit; kept forever, it is tiny
const blockInFlight = new Map();

async function loadLogitIndex() {
  if (logitIndex) return logitIndex;
  const buf = await whole('logit_index.bin');
  const dv = new DataView(buf);
  const n = buf.byteLength / 8;
  if (n !== M.logitBlocks + 1) {
    throw new Error(`logit_index.bin holds ${n} offsets, expected ${M.logitBlocks + 1}`);
  }
  const a = new Float64Array(n);
  for (let i = 0; i < n; i++) a[i] = Number(dv.getBigInt64(i * 8, true));
  logitIndex = a;
  return a;
}

async function gunzip(buf) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('this browser has no DecompressionStream("gzip"); logit.bin cannot be read');
  }
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
  return await new Response(stream).arrayBuffer();
}

function ranksInBlock(b) {
  return Math.min(M.logitChunk, M.nNonCE - b * M.logitChunk);
}

async function fetchBlock(b) {
  const idx = await loadLogitIndex();
  const buf = await range('logit.bin', idx[b], idx[b + 1]);
  const out = await gunzip(buf);
  const want = ranksInBlock(b);
  const arr = new Float32Array(out, 0, out.byteLength / 4);
  if (arr.length !== want) {
    throw new Error(`logit block ${b} decompressed to ${arr.length} floats, expected ${want}`);
  }
  blockCache.set(b, arr); touch(blockCache, b, CFG.logitBlockCap);
  blockFirst.set(b, arr[0]);
  return arr;
}

function logitBlock(b) {
  if (blockCache.has(b)) return Promise.resolve(touch(blockCache, b, CFG.logitBlockCap));
  if (blockInFlight.has(b)) return blockInFlight.get(b);
  const p = fetchBlock(b).finally(() => blockInFlight.delete(b));
  blockInFlight.set(b, p);
  return p;
}

export function logitAtRankCached(r) {
  if (r < 1 || r > M.nNonCE) return null;
  if (headLogit && r <= HEAD_RANKS) return headLogit[r - 1];
  const b = Math.floor((r - 1) / M.logitChunk);
  const arr = blockCache.has(b) ? touch(blockCache, b, CFG.logitBlockCap) : null;
  return arr ? arr[(r - 1) % M.logitChunk] : null;
}

export async function logitAtRank(r) {
  if (r < 1 || r > M.nNonCE) throw new Error(`rank ${r} out of range`);
  if (headLogit && r <= HEAD_RANKS) return headLogit[r - 1];
  const arr = await logitBlock(Math.floor((r - 1) / M.logitChunk));
  return arr[(r - 1) % M.logitChunk];
}

export async function warmLogit(r0, n) {
  // head.bin already carries ranks 1..8192, so a window inside it needs no 142 KB gzip block
  if (headLogit && r0 >= 1 && r0 + n - 1 <= HEAD_RANKS) return;
  const b0 = Math.floor((r0 - 1) / M.logitChunk);
  const b1 = Math.floor((Math.min(r0 + n - 1, M.nNonCE) - 1) / M.logitChunk);
  const bs = []; for (let b = b0; b <= b1; b++) bs.push(b);
  await Promise.all(bs.map(logitBlock));
}

async function firstLogitOfBlock(b) {
  if (blockFirst.has(b)) return blockFirst.get(b);
  const arr = await logitBlock(b);
  return arr[0];
}

/**
 * Smallest 1-based rank whose logit is <= target.  Rank order is logit order (non-increasing),
 * so this is a plain binary search; it runs over block first-elements, then inside one block.
 * Returns nNonCE + 1 when every logit is > target.
 */
export async function firstRankWithLogitLE(target) {
  const nb = M.logitBlocks;
  if ((await firstLogitOfBlock(0)) <= target) return 1;
  // largest b whose first element is > target
  let lo = 0, hi = nb - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((await firstLogitOfBlock(mid)) > target) lo = mid; else hi = mid - 1;
  }
  const b = lo;
  const arr = await logitBlock(b);
  let i0 = 0, i1 = arr.length;                   // first index in this block with value <= target
  while (i0 < i1) {
    const mid = (i0 + i1) >> 1;
    if (arr[mid] > target) i0 = mid + 1; else i1 = mid;
  }
  if (i0 < arr.length) return b * M.logitChunk + i0 + 1;
  return Math.min((b + 1) * M.logitChunk + 1, M.nNonCE + 1);
}

const f32buf = new ArrayBuffer(4);
const f32 = new Float32Array(f32buf), i32 = new Int32Array(f32buf);
/** The float32 immediately below v (v is already a float32 value). */
export function nextDownF32(v) {
  f32[0] = v;
  if (v === 0) { i32[0] = 0x80000001 | 0; return f32[0]; }
  i32[0] += (v > 0 ? -1 : 1);
  return f32[0];
}

/** [startRank, endRank) of the tie block holding logit value L (an exact float32 from logit.bin). */
export async function tieBlock(L) {
  const start = await firstRankWithLogitLE(L);
  const end = await firstRankWithLogitLE(nextDownF32(L));
  return [start, end];
}

/* ----------------------------------------------------- emb.bin / decoder.bin — contributions */

export const EMB_DIM = 128;
export const EMB_ROWS = 36;                      // 3 members x 12 graphs, row index m*12 + k
export const EMB_STRIDE = 4752;                  // 144 bytes of scales + 36*128 int8

const embCache = new Map();
export async function geneEmb(g) {
  if (embCache.has(g)) return touch(embCache, g, 512);
  const buf = await range('emb.bin', g * EMB_STRIDE, g * EMB_STRIDE + EMB_STRIDE);
  const dv = new DataView(buf);
  const scale = new Float32Array(EMB_ROWS);
  for (let i = 0; i < EMB_ROWS; i++) scale[i] = dv.getFloat32(i * 4, true);
  const q = new Int8Array(buf, 144, EMB_ROWS * EMB_DIM);
  const e = { scale, q };
  embCache.set(g, e); touch(embCache, g, 512);
  return e;
}

async function readDecoder(fresh) {
  const buf = await whole('decoder.bin', fresh);
  const dv = new DataView(buf);
  const nMember = dv.getInt32(0, true), nGraph = dv.getInt32(4, true);
  if (nMember !== 3 || nGraph !== 12) {
    throw new Error(`decoder.bin says ${nMember} members x ${nGraph} graphs, expected 3 x 12`);
  }
  const scale = new Float32Array(buf.slice(8, 8 + nMember * nGraph * 4));
  const wOff = 8 + nMember * nGraph * 4;
  const need = wOff + nMember * nGraph * EMB_DIM * EMB_DIM * 4;
  if (buf.byteLength !== need) {
    throw new Error(`decoder.bin is ${buf.byteLength} bytes, expected ${need}`);
  }
  const W = new Float32Array(buf, wOff);
  return { nMember, nGraph, scale, W };
}

let decoderP = null;
export function decoder() {
  if (!decoderP) {
    decoderP = (async () => {
      try {
        return await readDecoder(false);
      } catch (e) {
        // One retry past the HTTP cache.  A cache can hand an unranged GET a stored byte range of
        // the same URL (see whole()), and the file then reads as 512 bytes; going round the cache
        // is the whole repair.  If the second read fails too, the file really is wrong.
        return await readDecoder(true);
      }
    })().catch((e) => {
      // Never keep a rejected promise here: every later pair reused it, so one bad read made the
      // contributions panel fail for the rest of the session -- only a hard reload cleared it.
      decoderP = null;
      throw e;
    });
  }
  return decoderP;
}

/**
 * contrib_k(A,B) = (1/n_member) * sum_m scale_{m,k} * (E_{m,k}[A] . W_{m,k}) . E_{m,k}[B]
 * computed from the int8 embeddings, so the result is approximate (FORMAT.md: median 2.2e-5,
 * p99 3.9e-4 on the logit scale).  Order of A and B matters: the decoders are not symmetric.
 */
export function contributions(embA, embB, dec) {
  const D = EMB_DIM, NG = dec.nGraph, NM = dec.nMember, W = dec.W;
  const out = new Float64Array(NG);
  const v = new Float64Array(D);
  for (let m = 0; m < NM; m++) {
    for (let k = 0; k < NG; k++) {
      const row = m * NG + k;
      const wOff = row * D * D, qOff = row * D;
      v.fill(0);
      for (let i = 0; i < D; i++) {
        const a = embA.q[qOff + i];
        if (a === 0) continue;
        const bse = wOff + i * D;
        for (let j = 0; j < D; j++) v[j] += a * W[bse + j];
      }
      let t = 0;
      for (let j = 0; j < D; j++) t += v[j] * embB.q[qOff + j];
      out[k] += dec.scale[row] * embA.scale[row] * embB.scale[row] * t;
    }
  }
  for (let k = 0; k < NG; k++) out[k] /= NM;
  return out;
}

export async function approxScore(a, b) {
  if (a > b) { const t = a; a = b; b = t; }      // the deposit always scores A < B
  const [eA, eB, dec] = await Promise.all([geneEmb(a), geneEmb(b), decoder()]);
  const contrib = contributions(eA, eB, dec);
  let logit = 0; for (let k = 0; k < contrib.length; k++) logit += contrib[k];
  return { a, b, contrib, logit, score: sigmoid(logit) };
}

export function sigmoid(x) {
  return x >= 0 ? 1 / (1 + Math.exp(-x)) : Math.exp(x) / (1 + Math.exp(x));
}

/* ------------------------------------------------------------------------- top.bin — best partners */

export async function geneTop(g) {
  const buf = await range('top.bin', g * 200 * 8, g * 200 * 8 + 1600);
  const dv = new DataView(buf);
  const out = [];
  for (let i = 0; i < 200; i++) {
    const partner = dv.getInt32(i * 8, true);
    if (partner < 0) break;                      // padded tail
    out.push({ partner, rank: dv.getInt32(i * 8 + 4, true) });
  }
  return out;
}

/* ------------------------------------------------------------------- labels.bin — screen labels */

const labelCache = new Map();
export async function geneLabels(g) {
  if (labelCache.has(g)) return touch(labelCache, g, 256);
  const hdr = await range('labels_index.bin', g * 8, g * 8 + 16);
  const hv = new DataView(hdr);
  const o0 = Number(hv.getBigInt64(0, true)), o1 = Number(hv.getBigInt64(8, true));
  let out = [];
  if (o1 > o0) {
    if ((o1 - o0) % 3 !== 0) throw new Error(`labels.bin slice for gene ${g} is not a multiple of 3`);
    const buf = await range('labels.bin', o0, o1);
    const u = new Uint8Array(buf);
    const n = (o1 - o0) / 3;
    out = new Array(n);
    for (let i = 0; i < n; i++) {
      // FORMAT.md v2: 24-bit little-endian record
      //   bits 0..14 partner | bit 15 label | bit 16 robust | bits 17..23 studies bitmask
      const v = u[i * 3] | (u[i * 3 + 1] << 8) | (u[i * 3 + 2] << 16);
      out[i] = {
        partner: v & 0x7fff,
        label: (v >> 15) & 1,
        weight: ((v >> 16) & 1) ? 100 : 20,
        studies: (v >> 17) & 0x7f,
      };
    }
  }
  labelCache.set(g, out); touch(labelCache, g, 256);
  return out;
}

/** Names behind a studies bitmask, when meta_studies.json told us what the bits mean. */
export function studyNames(mask) {
  if (!M.studies) return null;
  const out = [];
  for (const [name, bit] of Object.entries(M.studies.bit)) {
    if (mask & (1 << bit)) out.push(name);
  }
  return out;
}

export async function pairLabel(a, b) {
  const recs = await geneLabels(a);
  for (const r of recs) if (r.partner === b) return r;
  return null;
}

/* ------------------------------------------------------------- graphs.bin — support-graph edges */

const graphBaseCache = new Map();
function giStride() { return 8 + (M.nGenes + 1) * 4; }

async function graphBase(k) {
  if (graphBaseCache.has(k)) return graphBaseCache.get(k);
  const buf = await range('graphs_index.bin', k * giStride(), k * giStride() + 8);
  const v = Number(new DataView(buf).getBigInt64(0, true));
  graphBaseCache.set(k, v);
  return v;
}

const nbrCache = new Map();
/** Neighbours of gene g in support graph k (0..10): {idx: Int32Array, w: Float32Array}. */
export async function graphNeighbors(k, g) {
  const key = k + ':' + g;
  if (nbrCache.has(key)) return touch(nbrCache, key, 512);
  const o = k * giStride() + 8 + g * 4;
  const [bse, ptrBuf] = await Promise.all([graphBase(k), range('graphs_index.bin', o, o + 8)]);
  const pv = new DataView(ptrBuf);
  const p0 = pv.getInt32(0, true), p1 = pv.getInt32(4, true);
  let res;
  if (p1 <= p0) {
    res = { idx: new Int32Array(0), w: new Float32Array(0) };
  } else {
    const rec = M.graphRec;
    const buf = await range('graphs.bin', bse + p0 * rec, bse + p1 * rec);
    const dv = new DataView(buf);
    const n = p1 - p0;
    const idx = new Int32Array(n), w = new Float32Array(n);
    if (rec === 4) {
      const inv = Math.pow(2, -M.graphExp[k]);     // exact: the scale is a power of two
      for (let i = 0; i < n; i++) {
        const v = dv.getUint32(i * 4, true);
        idx[i] = v & 0x7fff;
        w[i] = fromHalf((v >>> 16) & 0xffff) * inv;
      }
    } else {
      for (let i = 0; i < n; i++) { idx[i] = dv.getInt32(i * 8, true); w[i] = dv.getFloat32(i * 8 + 4, true); }
    }
    res = { idx, w };
  }
  nbrCache.set(key, res); touch(nbrCache, key, 512);
  return res;
}

/* ------------------------------------------------------------------------ IEEE-754 binary16 */

/** float16 bits -> Number.  DataView.getFloat16 is too new to rely on, so decode by hand. */
export function fromHalf(h) {
  const sgn = (h & 0x8000) ? -1 : 1, exp = (h >> 10) & 0x1f, man = h & 0x3ff;
  if (exp === 0) return sgn * man * 5.960464477539063e-8;          // subnormal: 2^-24
  if (exp === 31) return man ? NaN : sgn * Infinity;
  return sgn * Math.pow(2, exp - 15) * (1 + man / 1024);
}

/* ------------------------------------------------- pred.bin — which ranks were measured in a screen */

/* A pair is a PREDICTION only if no screen ever reported it, as SL or as not-SL, robustly or
 * leniently: an unsampled lenient not-SL pair is still a measured pair.  That cannot be derived
 * from the pair itself, so the build ships it as one bit per rank.
 *   pred.bin         bit (r-1), LSB-first in byte (r-1)>>3; SET = this rank WAS measured
 *   pred_prefix.bin  uint32 per PRED_BLOCK ranks = label-free pairs strictly before the block,
 *                    plus one trailing uint32 holding the grand total
 * Both are optional: without them the filter is simply not offered. */

export const PRED_BLOCK = 4096;
const PRED_BYTES = PRED_BLOCK / 8;               // 512 bytes of bitmap per block
let predPrefix = null;                           // Uint32Array(nBlocks + 1)
const predCache = new Map();

export function hasPredIndex() { return predPrefix !== null; }
export function nPred() { return predPrefix ? predPrefix[predPrefix.length - 1] : 0; }
export function predBlocks() { return predPrefix ? predPrefix.length - 1 : 0; }

/** Load pred_prefix.bin once (≈168 KB).  Returns false if the payload has no filter index. */
export async function loadPredIndex() {
  if (predPrefix !== null) return true;
  const buf = await wholeOptional('pred_prefix.bin');
  if (!buf) return false;
  if (buf.byteLength % 4 !== 0) throw new Error('pred_prefix.bin is not a whole number of uint32');
  const want = Math.ceil(M.nNonCE / PRED_BLOCK) + 1;
  const got = buf.byteLength / 4;
  if (got !== want) throw new Error(`pred_prefix.bin has ${got} entries, expected ${want}`);
  const a = new Uint32Array(buf);
  if (a[0] !== 0) throw new Error('pred_prefix.bin does not start at 0');
  predPrefix = a;
  return true;
}

async function predBits(b) {
  if (predCache.has(b)) return touch(predCache, b, 512);
  const start = b * PRED_BYTES;
  const end = Math.min(start + PRED_BYTES, Math.ceil(M.nNonCE / 8));
  const u = new Uint8Array(await range('pred.bin', start, end));
  predCache.set(b, u); touch(predCache, b, 512);
  return u;
}

/** True when the pair at 1-based rank r was measured in a screen. */
export async function screenedAt(r) {
  const i = r - 1;
  const u = await predBits(Math.floor(i / PRED_BLOCK));
  const j = i % PRED_BLOCK;
  return ((u[j >> 3] >> (j & 7)) & 1) === 1;
}

/** Exact 1-based rank within the predictions-only view, for a pair at raw rank r.
 *  Returns null when that pair is itself a measured pair (it has no place in that view). */
export async function predRankOf(r) {
  if (!predPrefix) return null;
  const i = r - 1, b = Math.floor(i / PRED_BLOCK);
  const u = await predBits(b);
  const j = i % PRED_BLOCK;
  if (((u[j >> 3] >> (j & 7)) & 1) === 1) return null;
  let n = 0;
  for (let k = 0; k < j; k++) if (((u[k >> 3] >> (k & 7)) & 1) === 0) n++;
  return predPrefix[b] + n + 1;
}

/** Raw 1-based rank of the p-th (1-based) pair of the predictions-only view. */
export async function rankOfPredRank(p) {
  if (!predPrefix) return null;
  const total = nPred();
  if (p < 1 || p > total) return null;
  let lo = 0, hi = predPrefix.length - 2;        // largest b with predPrefix[b] < p
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (predPrefix[mid] < p) lo = mid; else hi = mid - 1;
  }
  const u = await predBits(lo);
  let n = predPrefix[lo];
  const span = Math.min(PRED_BLOCK, M.nNonCE - lo * PRED_BLOCK);
  for (let k = 0; k < span; k++) {
    if (((u[k >> 3] >> (k & 7)) & 1) === 0) {
      n++;
      if (n === p) return lo * PRED_BLOCK + k + 1;
    }
  }
  throw new Error(`pred_prefix.bin and pred.bin disagree at pred-rank ${p}`);
}

/* ----------------------------------------------------- head.bin — the first screenful, in one file */

export const HEAD_RANKS = 8192;
export const HEAD_BYTES = 62464;
let headLogit = null;
let headTried = false;

/**
 * Seed the order, logit and pred caches for ranks 1..8192 from one 62 KB file.
 *
 * Without it the first paint has to touch order00.bin (56 MB), logit.bin (81 MB) and pred.bin
 * (21 MB).  On GitHub Pages the first byte-range request against each of those costs 1.6-2.0 s
 * while the CDN pulls the whole object to the edge; a second range on the same object costs about
 * 0.12 s.  Measured repeatedly, on objects that had not been asked for recently.  head.bin holds a
 * byte-for-byte copy of the first slice of each of the three files (FORMAT.md), so the first
 * screenful comes out of a small object and the big ones warm up behind it.
 *
 * Failure is not fatal and is not reported: every reader below falls back to the real files.
 */
export async function loadHead() {
  if (headTried) return headLogit !== null;
  headTried = true;
  const buf = await wholeOptional('head.bin');
  if (!buf || buf.byteLength !== HEAD_BYTES) return false;
  const C = CFG.orderChunkRanks;
  for (let c = 0; c * C < HEAD_RANKS; c++) {
    const j0 = c * C, len = Math.min(C, HEAD_RANKS - j0);
    const start = (j0 >> 1) * 7;
    orderCache.set(orderKey(0, c), decodeOrderChunk(buf.slice(start, start + (((len + 1) >> 1) * 7)), len));
  }
  headLogit = new Float32Array(buf.slice(28672, 28672 + HEAD_RANKS * 4));
  const bits = new Uint8Array(buf, 61440, 1024);
  for (let b = 0; b * PRED_BYTES < bits.length; b++) {
    predCache.set(b, bits.slice(b * PRED_BYTES, (b + 1) * PRED_BYTES));
  }
  return true;
}

/**
 * Pull a big file to the CDN edge with a tiny range, so the read that needs it does not pay the
 * cold-object stall.  ONE range warms the WHOLE object (measured: a cold range at offset 0 and one
 * at the last 3,584 bytes cost the same, and either one leaves every other offset at ~0.03 s), so
 * 512 bytes buys the file.
 *
 * It is deliberately split by intent rather than fired all at once.  The edge fill is real work for
 * the origin -- 56 MB per order file, 95 MB for emb.bin -- so a visitor who only reads the first
 * screenful should not trigger 900 MB of it.  Fire and forget; a failure here changes nothing.
 */
const warmed = new Set();
function warm(name) {
  if (warmed.has(name)) return;
  warmed.add(name);
  range(name, 0, 512).catch(() => {});
}

/** Everything the list itself can reach: scrolling and the score column. */
export function warmScrollPath() {
  warm(orderFileName(0)); warm('logit.bin'); warm('pred.bin'); warm('class.bin');
}

/** Everything a selected gene or pair reaches, warmed when the first one is opened. */
export function warmPairPath() {
  warm('top.bin'); warm('emb.bin'); warm('graphs.bin'); warm('labels.bin');
  // decoder.bin is NOT warmed with a byte range.  It is the one file read whole as well, and
  // mixing the two on a single URL is exactly what broke the pair panel (see whole()).  Starting
  // the real read IS the warm: 2.3 MB, one request, gzipped to 2.1 on the wire, and decoder()
  // memoises it, so the panel that needs it a moment later awaits this same promise.
  decoder().catch(() => {});
}

/**
 * The order file holding `r`, warmed on INTENT -- while a slider is still being dragged or a rank
 * is still being typed -- so its fill overlaps the gesture instead of following it.  Cheap enough
 * to call on every keystroke: the second call for a file is a no-op.
 */
export function warmOrderFor(r) {
  if (!M.ready || r < 1 || r > M.nNonCE) return;
  warm(orderFileName(Math.floor((r - 1) / M.rankChunk)));
}

/* --------------------------------------------- gocat.bin — a coarse GO category per gene */

let goCats = null;
let goLoad, memberships;
export function loadGoCat() {
  return goLoad ??= Promise.all(['gocat.bin','go_membership.bin'].map(name=>wholeOptional(name)))
    .then(([primary,mask])=>{
      if(primary?.byteLength!==M.nGenes)return false;
      goCats=new Uint8Array(primary);
      if(mask?.byteLength===M.nGenes)memberships=new Uint8Array(mask);
      return true;
    }).catch(err=>{goLoad=null;throw err;});
}

export function goGroups(g) {
  const primary=goCat(g);
  if(!primary)return [{i:-1,name:'GO unavailable'}];
  const groups=[primary];
  for(let i=0;i<6;i++)if(i!==primary.i && (memberships?.[g] & (1<<i))){
    groups.push({i,name:M.goCategories[i]});
  }
  return groups;
}

export function hasGoCat() { return goCats !== null; }

/** { i, name } for gene g, or null.  i === 255 is "the rule had nothing to read", not a category. */
export function goCat(g) {
  if (!goCats || g < 0 || g >= M.nGenes) return null;
  const i = goCats[g];
  if (i === 255) return { i: 255, name: 'not annotated' };
  return { i, name: (M.goCategories && M.goCategories[i]) || `category ${i}` };
}

/* ---------------------------------------------- class.bin — what a screen said about a labelled pair */

const CLASS_WINDOW = 4096;
const classCache = new Map();
let classGone = false;

/** Bytes of class.bin = labelled pairs in the backbone = backbone ranks minus label-free ranks. */
export function classLength() { return predPrefix ? M.nNonCE - nPred() : 0; }

/**
 * Byte `i` of class.bin, or null when the payload has no class.bin.  Entry i describes the pair at
 * the (i+1)-th labelled rank, so the caller indexes it with a count it already has:
 * labelled_before(r) = (r - 1) - label_free_before(r).
 */
export async function classAt(i) {
  const len = classLength();
  if (classGone || !len || i < 0 || i >= len) return null;
  const w = Math.floor(i / CLASS_WINDOW);
  let u = classCache.has(w) ? touch(classCache, w, 64) : null;
  if (!u) {
    try {
      u = new Uint8Array(await range('class.bin', w * CLASS_WINDOW,
                                     Math.min((w + 1) * CLASS_WINDOW, len)));
    } catch (e) { classGone = true; return null; }
    classCache.set(w, u); touch(classCache, w, 64);
  }
  const j = i - w * CLASS_WINDOW;
  return j < u.length ? u[j] : null;
}

/** False when this payload cannot answer "what did a screen say about this pair?" at all, so that
 *  a caller does not read a missing index as "no screen measured it", which is a positive claim. */
export function classAvailable() { return predPrefix !== null && !classGone && classLength() > 0; }

/** { sl, robust, trained } for a class byte, or null. */
export function classInfo(c) {
  if (c === null || c === undefined) return null;
  return { sl: (c & 1) === 1, robust: (c & 2) === 2, trained: (c & 4) === 4 };
}

/** The class byte of 1-based rank r, or null when no screen of the dataset measured that pair. */
export async function classAtRank(r) {
  if (!predPrefix || r < 1 || r > M.nNonCE) return null;
  const b = Math.floor((r - 1) / PRED_BLOCK), k = (r - 1) % PRED_BLOCK;
  const u = await predBits(b);
  if (((u[k >> 3] >> (k & 7)) & 1) === 0) return null;        // label-free: no class byte exists
  let free = predPrefix[b];
  for (let i = 0; i < k; i++) if (((u[i >> 3] >> (i & 7)) & 1) === 0) free++;
  return classAt((r - 1) - free);
}

/** The next `count` raw ranks from r0 upward that belong to the view, with their view ranks and,
 *  when the filter index is present, whether a screen measured each one.
 *  filtered = false simply returns consecutive ranks.  Stops at the end of the ranking. */
export async function viewWindow(r0, count, filtered) {
  const out = [];
  if (!filtered || !predPrefix) {
    for (let r = r0; r < r0 + count && r <= M.nNonCE; r++) {
      out.push({ rank: r, view: r, screened: null, pred: null, cls: null });
    }
    if (predPrefix) {
      // One or two cached 512-byte blocks for the whole window.  predPrefix[b] is the number of
      // label-free pairs before block b, so a running count gives every row its prediction rank
      // without rescanning the block per row.  Rows here are consecutive ranks; the k !== prevK+1
      // guard recomputes from scratch if that ever stops being true.
      let b = -1, u = null, before = 0, prevK = -2;
      for (const row of out) {
        const nb = Math.floor((row.rank - 1) / PRED_BLOCK);
        const k = (row.rank - 1) % PRED_BLOCK;
        if (nb !== b || k !== prevK + 1) {
          b = nb; u = await predBits(b); before = predPrefix[b];
          for (let i = 0; i < k; i++) if (((u[i >> 3] >> (i & 7)) & 1) === 0) before++;
        }
        const measured = ((u[k >> 3] >> (k & 7)) & 1) === 1;
        row.screened = measured;
        row.pred = measured ? null : before + 1;   // a measured pair has no prediction rank
        // (rank-1) - label-free-before is the pair's index into class.bin, which is written in
        // rank order over the labelled ranks only.  The count is already running here.
        if (measured) row.cls = await classAt((row.rank - 1) - before);
        if (!measured) before++;
        prevK = k;
      }
    }
    return out;
  }
  let view = await predRankOf(r0);
  if (view === null) {                            // r0 itself is a measured pair
    const b = Math.floor((r0 - 1) / PRED_BLOCK);
    view = predPrefix[b];
    const u = await predBits(b);
    for (let k = 0; k < (r0 - 1) % PRED_BLOCK; k++) if (((u[k >> 3] >> (k & 7)) & 1) === 0) view++;
    view += 1;                                    // the next label-free pair takes this view rank
  }
  let r = r0;
  while (out.length < count && r <= M.nNonCE) {
    const b = Math.floor((r - 1) / PRED_BLOCK);
    const u = await predBits(b);
    const span = Math.min(PRED_BLOCK, M.nNonCE - b * PRED_BLOCK);
    for (let k = (r - 1) % PRED_BLOCK; k < span && out.length < count; k++) {
      if (((u[k >> 3] >> (k & 7)) & 1) === 0) {
        const v = view++;
        out.push({ rank: b * PRED_BLOCK + k + 1, view: v, pred: v, screened: false });
      }
    }
    r = (b + 1) * PRED_BLOCK + 1;
  }
  return out;
}

/* ------------------------------------------------------------------- exact rank for a typed pair */

/**
 * Every rank in [s, e) carries the same logit, and the deposit breaks those ties by
 * (unified_id_A ASC, unified_id_B ASC) -- which is exactly ascending triangle index.  So a tie
 * run is sorted and can be binary searched: ~log2(e-s) small range requests instead of a walk.
 * Verified empirically over every tie run of six logit blocks and 2,000,000 ranks of the
 * logit-0 block (dashboard/build/04_check_app.py, PART 2d).
 */
async function findInTieRun(target, s, e) {
  let lo = s, hi = e - 1, probes = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;                 // lo + hi < 2^31 for any rank here
    const t = await triAtRank(mid);
    probes++;
    if (t === target) return { rank: mid, probes };
    if (t < target) lo = mid + 1; else hi = mid - 1;
  }
  return { rank: 0, probes };
}

/**
 * The exact rank_nonCE of a pair.
 *
 *  - a pair touching a common-essential gene has no rank_nonCE at all (FORMAT.md);
 *  - if either gene lists the other among its 200 best partners, top.bin gives the rank outright;
 *  - otherwise bracket the rank with a binary search on logit.bin using the *approximate* logit,
 *    then walk order.bin outwards from there looking for the pair's triangle index, binary
 *    searching any long tie run rather than walking it.  Ranks found this way are exact; the
 *    approximation only decides where to start looking.
 *
 * `budget` caps how many ranks may be walked.  `state` lets the caller resume with a bigger budget.
 */
export async function exactRank(a, b, budget = CFG.rankScanDefault, state = null, onProgress = null) {
  if (a > b) { const t = a; a = b; b = t; }
  if (isCE(a) || isCE(b)) return { kind: 'ce' };
  const target = tri(a, b);

  if (!state) {
    for (const g of [a, b]) {
      const top = await geneTop(g);
      const other = g === a ? b : a;
      for (const rec of top) {
        if (rec.partner === other) {
          return { kind: 'exact', rank: rec.rank, via: 'top.bin', scanned: 0 };
        }
      }
    }
    const approx = await approxScore(a, b);
    // Start at the best guess and walk outwards in both directions: the reconstructed logit can
    // land on either side of the true one, and starting at logit+eps would only add ranks to cross.
    const start = await firstRankWithLogitLE(approx.logit);
    state = {
      approx, start, eps: CFG.logitEps,
      fwd: Math.min(start, M.nNonCE), bwd: Math.min(start, M.nNonCE + 1) - 1,
      fwdDone: start > M.nNonCE, bwdDone: start <= 1,
      scanned: 0, bsRuns: 0, bsRanks: 0, lo: start, hi: start,
    };
  } else if (state.fwdDone && state.bwdDone) {
    // Resuming after both directions hit the logit window: the window was too tight for the
    // int8 approximation on this pair, so widen it and carry on from where we stopped.
    state.eps *= 8;
    state.fwdDone = state.fwd > M.nNonCE;
    state.bwdDone = state.bwd < 1;
  }

  const spent0 = state.scanned;
  while (state.scanned - spent0 < budget && !(state.fwdDone && state.bwdDone)) {
    if (!state.fwdDone) {
      const hit = await stepForward(target, state);
      if (hit) return { kind: 'exact', rank: hit, via: 'scan', scanned: state.scanned, state };
    }
    if (state.scanned - spent0 >= budget) break;
    if (!state.bwdDone) {
      const hit = await stepBackward(target, state);
      if (hit) return { kind: 'exact', rank: hit, via: 'scan', scanned: state.scanned, state };
    }
    if (onProgress) onProgress(state.scanned);
  }

  const L = await logitAtRank(Math.min(state.start, M.nNonCE));
  const [ts, te] = await tieBlock(L);
  return {
    kind: state.fwdDone && state.bwdDone ? 'exhausted' : 'tied',
    state, approx: state.approx, scanned: state.scanned,
    tieLogit: L, tieStart: ts, tieEnd: te, tieSize: te - ts,
    lo: state.lo, hi: state.hi,
  };
}

/** Is rank r the start of a tie run of at least CFG.bigRun ranks in direction `dir`? */
async function inLongRun(r, dir) {
  const far = dir > 0 ? Math.min(r + CFG.bigRun - 1, M.nNonCE) : Math.max(r - CFG.bigRun + 1, 1);
  if (far === r) return false;
  return (await logitAtRank(r)) === (await logitAtRank(far));
}

async function stepForward(target, state) {
  const r0 = state.fwd;
  if (r0 > M.nNonCE) { state.fwdDone = true; return 0; }
  const L0 = await logitAtRank(r0);
  let next;
  if (await inLongRun(r0, +1)) {
    const [s, e] = await tieBlock(L0);          // the whole run, which may start before r0
    const { rank, probes } = await findInTieRun(target, Math.max(s, 1), Math.min(e, M.nNonCE + 1));
    state.bsRuns++; state.bsRanks += e - s; state.scanned += probes;
    if (rank) return rank;
    next = e;
  } else {
    const r1 = Math.min(r0 + CFG.scanSpanRanks - 1, M.nNonCE);
    const span = await orderSpan(r0, r1);
    state.scanned += r1 - r0 + 1;
    for (let k = 0; k < span.length; k++) if (span[k] === target) return r0 + k;
    next = r1 + 1;
  }
  state.fwd = next; state.hi = next;
  if (next > M.nNonCE) { state.fwdDone = true; return 0; }
  if ((await logitAtRank(next)) < state.approx.logit - state.eps) state.fwdDone = true;
  return 0;
}

async function stepBackward(target, state) {
  const r1 = state.bwd;
  if (r1 < 1) { state.bwdDone = true; return 0; }
  const L1 = await logitAtRank(r1);
  let prev;
  if (await inLongRun(r1, -1)) {
    const [s, e] = await tieBlock(L1);
    const { rank, probes } = await findInTieRun(target, Math.max(s, 1), Math.min(e, M.nNonCE + 1));
    state.bsRuns++; state.bsRanks += e - s; state.scanned += probes;
    if (rank) return rank;
    prev = s - 1;
  } else {
    const r0 = Math.max(r1 - CFG.scanSpanRanks + 1, 1);
    const span = await orderSpan(r0, r1);
    state.scanned += r1 - r0 + 1;
    for (let k = span.length - 1; k >= 0; k--) if (span[k] === target) return r0 + k;
    prev = r0 - 1;
  }
  state.bwd = prev; state.lo = prev + 1;
  if (prev < 1) { state.bwdDone = true; return 0; }
  if ((await logitAtRank(prev)) > state.approx.logit + state.eps) state.bwdDone = true;
  return 0;
}
