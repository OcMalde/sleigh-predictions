# SLeigh — genome-wide synthetic lethality predictions

The complete SLeigh ranking of human gene pairs, browsable in the page served from this
repository. Nothing here is computed on a server: the page reads the ranking with HTTP range
requests, so a visit costs a few hundred kilobytes rather than the 0.89 GB the payload weighs.

**Browse it:** https://ocmalde.github.io/sleigh-predictions/

## What is in the ranking

| | |
|---|---|
| gene pairs ranked | 171,763,845 |
| of which label-free predictions | 168,370,606 |
| measured by one of the 7 published screens of the dataset | 3,393,239 |
| of those, in the training data of at least one ensemble member | 1,082,484 |
| genes | 20,058 |
| model | 3-seed mean-logit ensemble |
| support graphs | 11 |

The ranking covers every pair of genes in which neither gene is common-essential. Pairs involving
a common-essential gene can still be searched and scored, but they are not ranked: they dominate
the top of any genome-wide ranking for a reason that has nothing to do with a genetic interaction.

`sigmoid(logit)` orders pairs. It is not a calibrated probability and should not be read as one.

## Files

`FORMAT.md` is the byte contract for everything under `data/`, written so that the payload can be
read by something other than this page. Ranks and logits are copied verbatim from the deposited
predictions; the per-graph contributions shown in the page are reconstructed in the browser from
int8 embeddings and are approximate.

## Code

The model, the graph and label construction, and the analysis and figure scripts are in a separate
repository, so that cloning the code does not pull this payload.
