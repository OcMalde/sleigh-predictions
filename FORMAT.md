# Dashboard data format v3

The prediction payload behind the **SLeigh** dashboard. Static files served by GitHub Pages and read
with HTTP range requests. Pages answers `206` with `accept-ranges: bytes` and
`access-control-allow-origin: *`, so every file below is random-access from JavaScript; a visitor
downloads a few hundred KB, never the whole payload.

All integers little-endian. Genes are `unified_idx` in `[0, 20058)`. A pair is always `A < B` and is
identified by its **upper-triangle index**

```
tri(A, B) = A*(2N - A - 1)/2 + (B - A - 1)        N = 20058,  tri in [0, 201151653)
```

which fits in 28 bits. `tri_off[A] = A*(2N-A-1)/2` is shipped in `genes.bin` so the browser inverts
`tri` with one binary search.

Original non-CE backbone: **171,763,845** pairs with no common-essential gene (the deposit's `rank_nonCE`, 1-based
and dense). The 29,387,808 pairs touching a common-essential gene are merged by the full-rank overlay below. In the source ranking, **82.4%** of the global top-1M of `rank_all` is common-essential and
buries everything else (measured over the whole deposit: 81.600% of the top 1e3, 58.710% of 1e4,
66.475% of 1e5, 82.438% of 1e6, 70.069% of 1e7). Source deposit:
`outputs/predictions/slugmae14gmdronmic4s566ep250nbv2e123/deposit` (3-seed mean-logit ensemble; see
its `README.md`). The deposit directory and some build comments still carry the model's old name,
`slug-mae` — those are real paths and are not renamed.

| file | bytes | content |
|---|---|---|
| `meta.json` | 671 | sizes, chunk parameters, graph names, graph weight exponents, provenance |
| `meta_studies.json` | 727 | study names behind the label bitmask, graph names, symbol-fallback note |
| `order{00..10}.bin` | 601,173,461 | rank → pair |
| `logit.bin` + `logit_index.bin` | 81,687,406 | rank → logit |
| `emb.bin` | 95,315,616 | int8 gene embeddings, gene-major |
| `decoder.bin` | 2,359,448 | decoder weights and per-graph scales |
| `genes.bin` | 392,546 | symbols, common-essential flags, triangle offsets |
| `graphs.bin` + `graphs_index.bin` | 30,021,236 | 11 support graphs, CSR, gene-major |
| `labels.bin` + `labels_index.bin` | 25,758,560 | screen labels, gene-major, every pair under both genes |
| `pred.bin` + `pred_prefix.bin` | 21,638,225 | which backbone ranks a screen measured, and the filtered-rank index |
| `class.bin` | 3,393,239 | per labelled rank, what the screens said and whether a member trained on it |
| `top.bin` | 32,092,800 | per gene, its 200 best-ranked partners |
| `head.bin` | 62,464 | the first 8,192 ranks, so first paint touches no large object |
| `gocat.bin` | 20,058 | primary Gene Ontology category per gene |
| `go_membership.bin` | 20,058 | bit set for every matching named GO category |
| **total** | **893,916,671** | 106,083,329 B under the Pages 1 GB limit |

Per file: `order00.bin`–`order09.bin` 58,720,256 each, `order10.bin` 13,970,901; `logit.bin`
81,666,430 and `logit_index.bin` 20,976; `graphs.bin` 29,138,552 and `graphs_index.bin` 882,684;
`labels.bin` 25,598,088 and `labels_index.bin` 160,472; `pred.bin` 21,470,481 and `pred_prefix.bin`
167,744; `meta.json` 793. 28 files.

Two numbers sit close to hard ceilings. `emb.bin` at 95,315,616 B is **95.3%** of GitHub's
100,000,000-byte per-file push limit, so any rebuild that adds genes or a 13th graph must split it.
The payload leaves **106,083,329 B** under the Pages 1,000,000,000-byte published-site limit, before
git history: narrowing `labels.bin` to 3-byte and `graphs.bin` to 4-byte records bought more room
than `pred.bin`, `class.bin` and `head.bin` together spend.

## order{NN}.bin — rank → pair

`rank_chunk = 2^24` ranks per file, so rank `r` (1-based) lives in file `(r-1) >> 24` at entry
`j = (r-1) & 0xFFFFFF`. Two 28-bit triangle indices are packed into every 7 bytes:

```js
const off = (j >> 1) * 7;                  // fetch 7 bytes at off
const tri = (j & 1) ? (u32_at(off + 3) >>> 4) & 0x0FFFFFFF    // bits 28..55 of the 56-bit group
                    :  u32_at(off)           & 0x0FFFFFFF;    // bits  0..27
```

A 100-row scroll window starting at an even `j` costs one 350-byte range request.

Files 00–09 hold 16,777,216 entries each; `order10.bin` holds the remaining 3,991,685. A file is
always `ceil(entries / 2) * 7` bytes, so the odd trailing entry of `order10.bin` is padded out to a
full 7-byte group (13,970,901 B, not 13,970,898) and a reader may always fetch 7 bytes at
`(j >> 1) * 7`.

## logit.bin — rank → logit

`logit_chunk = 2^16` ranks per gzip block, `logit_blocks = 2621`. `logit_index.bin` is
`logit_blocks + 1 = 2622` int64 byte offsets into `logit.bin`; the last equals the file size,
81,666,430. Block `b = (r-1) >> 16` decompresses (`DecompressionStream('gzip')`) to 65,536 float32
in rank order; take element `(r-1) & 0xFFFF`. 81,666,430 / 2621 = 31,158.5 B per block on average.

Because rank order is logit order, this file is also the **rank ↔ logit index**: binary search it to
turn a logit into the first rank of its tie block. Ties, measured on this payload: the top 1,000
logits are all distinct, the top 10,000 are 99.82% distinct, the top 100,000 are 99.27%, the top
1,000,000 are 91.17% (88,267 ranks tie with the rank above), and ranks 1e6–1e7 are 54.1% distinct.
Deeper, the median tie run inside a sampled 65,536-rank block ranges from 12 pairs around rank 59M
to 1 pair past rank 157M. One mega block of pairs shares logit `0.000000`: **4,469,123 pairs at
`rank_nonCE` 162,818,831–167,287,953** in this backbone, the range `meta.json` publishes as
`logit0_block_nonce` (the deposit README's largest tie block, 4,837,689 pairs, is this same block
counted over the full 201M universe, where it spans `rank_all` 191.65M–196.5M; the README gives the
count, not the range). A pair's **exact** rank is always recovered by scanning its tie block in
`order`, which is contiguous.

**Guarantee the builder maintains:** within a tie block, pairs are ordered by ascending triangle
index, because the deposit breaks logit ties by `(unified_id_A, unified_id_B)`. Re-verified on this
payload over 57,136 tie runs covering 280,816 ranks in five sampled blocks, and over the whole
4,469,123-rank mega block, which is strictly triangle-ascending end to end; no violation. The app
binary-searches tie runs on this assumption, so a rebuild that broke it would silently stop finding
pairs in long runs.

## pred.bin, pred_prefix.bin — the "predictions only" filter

Which backbone ranks were **measured** in a CRISPR screen. Measured means the pair appears in
`input/preprocessed_data_v2/study_specific_sl_dataset_20k.csv.gz` **at all** — SL or not-SL, robust
(weight 1.0) or lenient (weight 0.2). An unsampled lenient not-SL pair is a measured pair and is
hidden by the filter too. Membership cannot be derived from the pair itself, so it ships as a bitmap
over the ranking backbone.

That file holds 4,266,348 labelled pairs. **3,393,239** of them are in the non-CE backbone and are
the set bits here; the other **873,109** touch a common-essential gene and are outside this ranking
altogether. The filtered view therefore holds **168,370,606** label-free pairs
(171,763,845 − 3,393,239).

```
pred.bin         21,470,481 B = ceil(171763845 / 8), one bit per backbone rank, LSB-first:
                 bit (r-1) of 1-based rank r is byte (r-1)>>3, bit (r-1)&7.
                     measured = (pred[(r-1) >> 3] >> ((r-1) & 7)) & 1
                 SET   = the pair at that rank HAS a screen label  -> the filter SKIPS it
                 CLEAR = label-free -> a true prediction, shown by the filter
                 popcount = 3,393,239.  The last byte holds 5 live bits; its 3 padding bits are 0.

pred_prefix.bin  167,744 B = 41,936 uint32.  nBlocks = ceil(171763845 / 4096) = 41,935 block
                 entries b = 0..41934, then one trailing uint32 = the grand total, 168,370,606.
                 Entry b = the number of LABEL-FREE pairs at ranks strictly before 4096*b + 1.
                 entry0 = 0, entry1 = 83, entry2 = 196.
```

Backbone rank → filtered rank, for a label-free rank `r` (returns nothing for a measured rank):

```js
const b = (r - 1) >> 12;
const filteredRank = predPrefix[b] + clearBitsInBlock(b, /* ranks < r */) + 1;
```

Filtered rank → backbone rank: binary search `pred_prefix` for the largest `b` with
`predPrefix[b] < p`, fetch that block's 512 bytes, and walk its clear bits until the running count
reaches `p`. Both directions are exact; neither interpolates.

Scroll cost: because the measured pairs are concentrated at the top of the ranking (98.200% of the
top 1e3 is labelled, 97.410% of 1e4, 62.679% of 1e5, 21.545% of 1e6, 7.666% of 1e7, 1.976% of the
whole backbone), a 100-row filtered page is not 100 consecutive `order` rows near the top. Measured
over every start position: the worst 100-row page in the whole backbone reads **4,756** consecutive
`order` rows, at backbone rank 337. Median page cost by depth, each from one sampled window:

| window | labelled share | median page | p99 | max |
|---|---|---|---|---|
| ranks 1 – 200,000 | 44.659% | 141 rows | 981 | 4,756 |
| ranks 1.0M – 1.4M | 11.476% | 113 rows | 123 | 134 |
| ranks 10.0M – 10.4M | 3.704% | 104 rows | 109 | 114 |
| ranks 100.0M – 100.4M | 0.979% | 101 rows | 104 | 108 |
| the last 400,000 ranks | 36.932% | 148 rows | 251 | 508 |

The tail is dense a second time: the model ranks a large share of the screened not-SL pairs at the
very bottom of the backbone, so the filter works hardest at both ends and barely at all in between.

## class.bin — what the screens said, and whether the ensemble was fitted on it

One byte per **labelled** backbone rank, in rank order: 3,393,239 bytes, the popcount of `pred.bin`.
Entry `i` describes the pair at the `(i+1)`-th SET bit of `pred.bin`, so a reader indexes it with a
count it already has while scrolling:

```
labelled_before(r) = (r - 1) - label_free_before(r)        label_free_before from pred_prefix + pred
```

```
  bit 0    1 = SL, 0 = not-SL                 (the same bit as labels.bin bit 15)
  bit 1    1 = robust (weight 1.0), 0 = lenient (weight 0.2)
  bit 2    1 = at least one of the three ensemble members was fitted on this pair
  bits 3-7 zero
```

Bit 2 is **not** derivable from the label file. Training takes every non-CE SL pair (51,793) and
every robust non-CE not-SL pair (23,149) whole, then fills the rest of `MAX_NEG = 400,000` with a
`RandomState(7 + seed)` draw of 376,851 from the 3,318,297 lenient non-CE not-SL pairs
(`basic_classifier_challenge/scripts/train_slugmae_3graph.py`, `_edges(..., robust_first=True)`).
The union over the deployed seeds 1, 2 and 3 is **1,082,484** pairs, so 171,763,845 − 1,082,484 =
**170,681,361** pairs in the backbone were seen by no member. So the only class that can be labelled and untrained is lenient not-SL, and
**2,310,755** of the 3,393,239 labelled backbone pairs are exactly that.

Counted on this file: SL 51,793, robust 23,257 (108 SL + 23,149 not-SL), in training 1,082,484; no
SL pair and no robust pair is outside the training set, and no byte uses a reserved bit.

## gocat.bin — one Gene Ontology category per gene

20,058 bytes, one `uint8` per gene, indexed by the gene's own `unified_idx` — the same index
`genes.bin`, `emb.bin` and the triangle offsets use, so a reader needs no side table:

```
category = gocat[g]          0..6 index meta.json's `go_categories`, 255 = not annotated
```

| byte | category | genes |
|---|---|---|
| 0 | DNA repair | 481 |
| 1 | Mitochondrion | 1,589 |
| 2 | ER, Golgi & trafficking | 3,517 |
| 3 | Transcription & RNA | 2,911 |
| 4 | Cell cycle & signaling | 3,739 |
| 5 | Metabolism | 501 |
| 6 | Other — annotated, but no rule matched | 5,949 |
| 255 | no direct annotation in either namespace the rule reads | 1,371 |

**The rule.** A gene takes the category of the first matching rule in a fixed, ordered list of
eleven (root term, namespace): `GO:0006281` DNA repair (P); `GO:0005739` mitochondrion (C);
`GO:0005783` endoplasmic reticulum (C), `GO:0005794` Golgi apparatus (C), `GO:0016192`
vesicle-mediated transport (P); `GO:0016070` RNA metabolic process (P), `GO:0050658` RNA transport
(P); `GO:0007049` cell cycle (P), `GO:0007165` signal transduction (P); `GO:0044281` small molecule
metabolic process (P); `GO:0006355` regulation of DNA-templated transcription (P). A gene matches a
rule when one of its **direct** GOA annotations is the root term itself or any `is_a` / `part_of`
descendant of it within that namespace. No match, with at least one direct annotation, is `Other`.

255 is a refinement of `Other`, never of a named category: it marks the genes whose direct
biological-process and cellular-component sets are both empty, so the rule can see nothing at all.
Of those 1,371, 375 are annotated in molecular function only and 996 carry no annotation anywhere.
A reader that does not want the distinction treats 255 as 6.

Source: the GOA human annotation file and the basic Gene Ontology, joined to the gene universe by
symbol, else UniProt accession, else a unique previous symbol; NOT-qualified lines are skipped and
every evidence code is accepted.

## go_membership.bin — additional memberships

One byte per unified ID. Bits 0 to 5 indicate all distinct named categories matching the roots above. Several roots can map to one bit. A zero mask uses the original category (Other or not annotated). The original primary assignment is retained first in tooltips and CSV exports. The mask adds 20,058 bytes to a network load. A missing mask falls back to primary assignments.

The six named groups match 9,046 genes once, 3,038 twice, 562 three times, 79 four times, 11 five times and 2 six times. The remaining 7,320 genes have no match. The categories are the dashboard's original definitions. Figure 5 inspired the routing only.

Run `python build_membership.py --src "$SLEIGH/code/sleigh" --go "$GO_DIR" --mapping "$MAPPING" --current "$HGNC_CURRENT" --alias "$HGNC_ALIAS"` using the input releases for gocat.bin. GO_DIR contains go-basic.obo and goa_human.gaf. The mapping is the 20k unified gene CSV. The two HGNC paths are genenames.txt and gene_with_protein_product.txt. The builder checks every primary category against gocat.bin before writing.

## head.bin — the first screenful, in one small object

62,464 bytes, a byte-for-byte copy of the first slice of three files:

```
      0    28,672 B   order00.bin[0 : 28672]    ranks 1..8192, the same 7-byte packing
 28,672    32,768 B   float32 logit of ranks 1..8192, in rank order (logit.bin block 0, first 8192)
 61,440     1,024 B   pred.bin[0 : 1024]        ranks 1..8192, the same bit order
```

It exists for one measured reason. On GitHub Pages the **first** byte-range request against a large
object costs 1.6–2.0 s while the edge pulls the whole object from origin; a second range on the same
object costs about 0.12 s. First paint needs `order00.bin` (56 MB), `logit.bin` (81 MB) and
`pred.bin` (21 MB), so a cold visitor paid that stall three times before seeing a row. Measured on
the live site, first paint was 4,376 ms, of which one cold `order00.bin` range was 2,036 ms.

8,192 ranks covers the first page of the filtered view with margin: the worst 100-row filtered page
anywhere in the backbone reads 4,756 consecutive `order` rows (see "Scroll cost" above).

The app seeds its order, logit and pred caches from it and falls back to the three real files for
anything beyond rank 8,192; a payload without `head.bin` works unchanged, only slower.

## emb.bin — int8 embeddings, gene-major

Gene `g` occupies **4752 bytes** at offset `g * 4752` (20058 × 4752 = 95,315,616):

```
  144 B   36 × float32 scale   (member m, graph k) in order m*12 + k
 4608 B   36 × 128 int8        same order, row = round(E_m,k[g] / scale) in [-127, 127]
```

`k = 0..10` are the support graphs in `meta.json.graphs` order, `k = 11` is the main SL graph.
Dequantise with `E = int8 * scale`. Scoring a pair costs two 4752-byte range requests.

## decoder.bin — weights

```
    4 B   int32  n_member (3)
    4 B   int32  n_graph  (12, index 11 = main)
  144 B   36 × float32  scale_{m,k} = coe * alpha_{m,k}  (1.0 for the main term)
 2.36 MB  36 × 128 × 128 float32  W_{m,k}, row-major, order m*12 + k
```

8 + 144 + 36·128·128·4 = 2,359,448 B exactly. With float32 embeddings and the float64 `coe*alpha`
the deposit itself used, this reproduces the deposit's logit and all 12 contributions
**bit-for-bit**. `decoder.bin` rounds the 36 scales to float32; `02_embeddings.py` asserts at build
time that this alone stays within 2 ulp of the largest term of the sum. That is far below the int8
quantisation measured below, and invisible at the displayed precision. (This is the builder's own
check, not a number re-measured for this document — it needs the model checkpoints, which are not
part of the payload.)

```
contrib_k(A,B) = (1/3) · Σ_m  scale_{m,k} · ( E_{m,k}[A] · W_{m,k} ) · E_{m,k}[B]
logit(A,B)     = Σ_k contrib_k           score = sigmoid(logit)
```

With the int8 embeddings shipped here, measured on 2,990 non-CE deposit pairs sampled across
`rank_nonCE` 27,758–171,668,129:

| quantity | median error | p99 | max |
|---|---|---|---|
| one contribution | 1.7e-5 | 3.0e-4 | 1.6e-3 |
| the reconstructed logit (their sum) | 1.1e-4 | 9.6e-4 | 3.3e-3 |

That sample starts at `rank_nonCE` 27,758, so it does **not** cover the head of the ranking, which
is where the error is largest: the contributions there are large and the int8 rounding scales with
them. Spot values outside the sampled range: rank 1 is off by 8.0e-3, rank 2 by 3.3e-3, rank 1,000
by 2.1e-3 — all above the 3.3e-3 the table gives as a maximum. Anything that uses this error as a
bound (a rank search, say) must size it from the head, not from a uniform sample.

The same top-driving support graph as the deposit is named for 99.8% of pairs (2,985 of 2,990), and
99.60% of the 35,880 individual contributions round to the deposit's own value at 2 decimals — not
all of them, but **none** of the 35,880 differs from the deposit by more than 0.005, so every
disagreement is a rounding-boundary flip of the last displayed digit, not a visible error.

The **logit** error is the one that matters for search: it is what brackets a pair's rank. Measured
on the same sample, the bracket lands a median of 67,452 ranks from the truth, and 2,881 of 2,990
pairs bracket within 2^20 ranks, which is why `exactRank` walks up to 2^20 (`CFG.rankScanDefault =
1048576`) before giving up and offering to keep scanning. The long tail is the zero-logit mega block:
a pair whose logit rounds into it brackets at the block's first rank and can be millions of ranks
away.

**Ranks never come from this computation** — they come from `order`/`logit`, so display precision
cannot make a rank wrong. The search either returns the deposit's own rank or says it could not
resolve one; it never returns an approximate rank.

## genes.bin

```
    4 B   int32 n_genes (20058)
  20058 × int64   tri_off[g]                       (tri_off[20057] = 201151653)
  20058 × uint8   flags: bit0 common-essential, bit1 in the A1 set, bit2 in the A2 set
  20058 × int32   offset of the gene's symbol, RELATIVE TO THE BLOB (so offset[0] = 0)
  blob            UTF-8 symbols, NUL-separated (131,788 B)
```

4 + 160,464 + 20,058 + 80,232 + 131,788 = 392,546 B. 1,523 genes carry the common-essential flag,
3,089 the A1 flag and 5,048 the A2 flag. 684 genes (`unified_idx` 19374–20057) have no symbol in the
gene map and ship under their UniProt accession instead (gene 20057 is `Q9BXE9`); the app marks
those. Fields are not naturally aligned — read with a `DataView`.

## graphs.bin — 11 support graphs, CSR, gene-major

`graphs_index.bin`: for each graph `k` (meta order), an int64 base offset into `graphs.bin`, then
`20059` int32 `indptr` values — 11 × (8 + 20059·4) = 882,684 B. Its layout is unchanged from v1;
only the base offsets moved, because a record is now 4 bytes and not 8.

**A record is 4 bytes**, one 32-bit little-endian value `v`:

```
  bits  0..14   partner gene index      (15 bits; the largest partner id in this file is 20057)
  bit   15      always zero
  bits 16..31   float16 of  w * 2**e_k
```

```js
const v = dv.getUint32(off, true);
const partner = v & 0x7FFF;
const w = f16_from_bits(v >>> 16) / 2 ** meta.graph_weight_exp[k];
```

Gene `g`'s neighbours in graph `k` are one range request of `(indptr[g+1] - indptr[g]) * 4` bytes at
`base_k + indptr[g] * 4`. `meta.json` publishes `graph_record_bytes` (4) and `graph_weight_exp` (11
ints) so the format stays self-describing; a reader that finds `graph_record_bytes` absent or equal
to 8 is looking at a v1 payload.

**Why the exponent exists.** Plain float16 is not safe here. 94 of the 7,283,956 non-zero edge
weights are below float16's smallest *normal* value, 6.103515625e-05, and land in its subnormal
range where fewer than 11 mantissa bits survive; the worst of them came back with 9.2e-03 relative
error. `e_k` is the smallest exponent that lifts graph `k`'s smallest non-zero `|w|` to
6.103515625e-05 or above. Multiplying by a power of two is exact, so only the mantissa rounds, and
every graph then rounds at float16's normal-range bound, 2^-11 = 4.88e-04 relative. The 94 offenders
are 2 edges in `coessentiality`, 32 in `coexpression` and 60 in `coexpression_anti` — exactly the
graphs with a non-zero `e_k`.

| k | graph | records | e_k | worst relative error |
|---|---|---|---|---|
| 0 | `gosim_bp` | 538,800 | 0 | 4.860e-04 |
| 1 | `gosim_cc` | 586,094 | 0 | 4.846e-04 |
| 2 | `biogrid_ppi` | 1,622,626 | 0 | 4.755e-04 |
| 3 | `coessentiality` | 44,546 | 1 | 4.824e-04 |
| 4 | `coexpression` | 1,362,728 | 5 | 4.876e-04 |
| 5 | `cocomplex` | 95,938 | 0 | 4.476e-04 |
| 6 | `phylo_coevolution` | 566,594 | 0 | 4.863e-04 |
| 7 | `ppi_string` | 1,833,118 | 0 | 4.595e-04 |
| 8 | `coexpression_anti` | 74,916 | 5 | 4.861e-04 |
| 9 | `coessentiality_anti` | 5,418 | 0 | 4.790e-04 |
| 10 | `phylo_complementary` | 553,860 | 0 | 4.828e-04 |

7,284,638 records in all (682 of them explicit zeros, which stay exactly zero), × 4 B = 29,138,552.
Worst relative error over the whole file **4.876e-04**, in `coexpression`; **zero** edges exceed
1e-3. Re-measured here against the source `<name>_sparse_graph_20k.npz` files: every partner id and
every `indptr` is identical, and bit 15 is zero in every record.

## labels.bin — screen labels, gene-major

Every labelled pair appears under **both** of its genes: 4,266,348 pairs → 8,532,696 records.
`labels_index.bin` is `20059` int64 **byte** offsets (160,472 B); the last equals the file size,
25,598,088. Records inside a gene block are strictly partner-ascending.

**A record is 3 bytes**, one 24-bit little-endian value `v` stored as
`v & 255`, `(v >> 8) & 255`, `(v >> 16) & 255`:

```
  bits  0..14   partner gene index
  bit   15      label           1 = SL, 0 = not-SL
  bit   16      weight class    1 = robust (weight 100), 0 = lenient (weight 20)
  bits 17..23   studies bitmask (7 bits, the 7 studies in meta_studies.json)
```

```js
const v = u[i*3] | (u[i*3 + 1] << 8) | (u[i*3 + 2] << 16);
const partner = v & 0x7FFF, label = (v >> 15) & 1,
      weight  = ((v >> 16) & 1) ? 100 : 20, studies = (v >> 17) & 0x7F;
```

A gene's block is `labels_index[g] .. labels_index[g+1]`, always a multiple of 3. Record order and
the gene-major layout are unchanged from v1's 8-byte record; only the width changed, so new
record `i` is old record `i` and every index offset is the old one `// 8 * 3`. Decoded here, the
whole file gives partner ids in [0, 19372], labels in {0,1}, weight classes in {0,1}, a studies
bitmask never above 114 and never zero, and this pair cross-tab:

| | lenient | robust |
|---|---|---|
| **SL = 0** | 4,145,436 | 49,619 |
| **SL = 1** | 71,047 | 246 |

Source: `input/preprocessed_data_v2/study_specific_sl_dataset_20k.csv.gz`.

## top.bin — per-gene best partners

Gene `g` at offset `g * 200 * 8`, 200 records of 8 bytes: `int32 partner`, `int32 rank_nonCE`,
sorted by rank ascending. 20058 × 200 × 8 = 32,092,800 B. Every non-common-essential gene has 18,534
possible partners and fills all 200 slots. Only the 1,523 common-essential genes are padded, and
their rows are padding end to end because they appear in no non-CE pair at all; the padding is
`partner = -1, rank = 0`. Counted here: exactly 1,523 × 200 = 304,600 padding records.

## meta.json

The payload's self-description, 671 B. Keys:

| key | value here | meaning |
|---|---|---|
| `n_genes` | 20058 | gene count; `tri` and every index are built on it |
| `n_nonce` | 171763845 | ranks in the backbone |
| `n_all` | 201151653 | pairs in the full triangle |
| `tag` | `slugmae14gmdronmic4s566ep250nbv2e123` | deposit tag (the model's old name) |
| `rank_chunk` | 16777216 | ranks per `order{NN}.bin` |
| `logit_chunk` | 65536 | ranks per gzip block of `logit.bin` |
| `order_files` | 11 | number of `order{NN}.bin` |
| `order_bits` | 28 | packed triangle-index width |
| `logit_blocks` | 2621 | gzip blocks; `logit_index.bin` has one more entry |
| `graphs` | 11 names | support-graph order for `k = 0..10`, everywhere |
| `n_graph` | 12 | graphs plus the main SL graph at `k = 11` |
| `n_member` | 3 | ensemble members `m` |
| `logit0_block_nonce` | [162818831, 167287953] | first and last rank of the zero-logit mega block |
| `graph_weight_exp` | [0,0,0,1,5,0,0,0,5,0,0] | per-graph `e_k` for `graphs.bin` |
| `graph_record_bytes` | 4 | `graphs.bin` record width (8 means a v1 payload) |
| `payload_bytes` | 893916671 | total bytes of the payload; matches the sum of the 28 files exactly |
| `head_ranks` | 8192 | ranks covered by `head.bin` |
| `go_categories` | 7 names | what bytes 0..6 of `gocat.bin` mean |
| `class_bytes` | 3393239 | bytes of `class.bin`; equals the popcount of `pred.bin` |

## meta_studies.json

The only machine-readable source for the 7 study names behind `labels.bin`'s `studies_bitmask`, the
11 graph names (also in `meta.json.graphs`), the unit of `labels_index.bin` (byte offsets), the
record ordering inside a gene block, the pair and record counts (4,266,348 and 8,532,696) and the
UniProt symbol fallback. Without it the bitmask cannot be read.


## Partner data and the all-pairs overlay

The second branch contains one directory named by the model tag in data/meta.json. Keep it outside the Pages tree. File paths below are relative to that directory. Integers and floats use little-endian encoding.

- prefix.bin has a pair of uint32 cumulative counts at each 16,384-rank boundary plus a final sentinel. The counts are non-CE and label-free pairs, respectively.
- blocks/{block // 100}/{block}.bin starts with two bitmaps in the same order. Each uses ceil(actual rows / 8) bytes, low bit first. For every zero in the non-CE bitmap, in order, read a uint32 triangle ID and float32 logit. Set bits address the original non-CE backbone by cumulative rank. Block numbers start at zero.
- inverse/{id // 100}/{id}.bin holds one uint32 rank_all per possible partner of a CE gene. The self slot is zero.
- {id // 100}/{id}.gz holds one gzip member containing 20,058 float32 scores for a non-CE query. NaN marks excluded positions. extra/{id // 100}/{id}.gz supplies scores for the union of measured and CE positions in ascending partner ID order. A CE query uses only the extra row, including its NaN self slot. Serve these gzip members as binary files without HTTP Content-Encoding.
- stats0.bin, stats1.bin, stats2.bin and stats.bin cover all, non-CE, label-free, and non-CE label-free respectively. Each holds four float64 values per gene, in order of ID. Fields are count, mean, population SD and raw top-50 appearance count. Equal scores share a rank. The recurrence statistic selects exactly 50 partners per eligible query, so boundary ties can have different membership under different selection algorithms.

To regenerate locally with NumPy, pandas and PyArrow, run both commands from the site root with the ensemble Parquet directory and the complete 20k study table. Both builders write under partner-data. The first builds the default gene rows. The second verifies that deleting all CE rows from rank_all yields the original rank_nonCE for every non-CE pair.

```sh
python build_partners.py --parts "$ENSEMBLE" --labels "$LABELS"
python build_universe.py "$ENSEMBLE" "$LABELS"
```

## Reciprocal links in the gene table network

After both index builders, run `python build_reciprocal.py` from the repository root. This writes data/reciprocal0.bin through data/reciprocal3.bin. The mode uses bit 0 for CE exclusion and bit 1 for excluding labelled pairs. Each file stores 20,058 rows of ten little-endian uint16 partner IDs in descending score order, breaking ties by lower ID. The sentinel 65535 pads absent partners. Each file is fetched whole on first use and cached for that eligibility mode. The table's visible ordering determines which nodes to draw. Reciprocity determines additional solid edges. Two-hop expansion reads the first K entries of each selected partner’s row and discards padding.
