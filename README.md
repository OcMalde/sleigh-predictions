# SLeigh — genome-wide synthetic lethality predictions

Browse any pair or gene in the static SLeigh prediction browser. Select a gene name to see its partners or select the rest of a pair row for its details. Scores order pairs and are not calibrated probabilities.

## Rankings

| Exclude common-essential genes (CE) | Unlabelled only | Pairs |
|---|---|---:|
| Yes | Yes | 168,370,606 |
| Yes | No | 171,763,845 |
| No | Yes | 196,885,305 |
| No | No | 201,151,653 |

Both filters start enabled. Searching a CE gene automatically includes CE pairs. Of 20,058 genes, 1,523 are common-essential. The seven source screens measured 4,266,348 pairs, including 873,109 involving a CE gene. The three ensemble members together trained on 1,082,484 unique pairs. Pair details display both reciprocal ranks. Selecting a labelled or common-essential pair includes its category in the comparison. The panel names the eligibility filters used.

## Partner lists

Each directional Z uses the mean and population standard deviation of that gene's eligible scores, including the displayed pair. A constant profile gets zero. Min Z is the smaller value. The Z rank orders partners by descending Min Z. Gain is raw rank minus Z rank. Hub frequency counts the number of query lists in which a partner occurs among the first 50 raw scores. Higher specificity need not imply better predictive precision.

The Unexpected hits preset keeps scores ≥0.6 with Min Z >2 that enter the Z top 50 from outside the raw top 50. These thresholds are exploratory. Score, Z and partner search filters preserve ranks. Eligibility changes recompute the backgrounds and ranks. Measured pairs can include training examples.

Use Columns to display directional Z-scores, hub frequency and Harmonic Z. For two positive Z-scores, Harmonic Z is twice their product divided by their sum. Otherwise it falls back to Min Z. The preset and Z rank always use Min Z.

## Network and shared evidence

Direct partners follow the first 1 to 100 filtered rows in table order. Additional solid links indicate reciprocal raw top-ten partners. In a pair network, each query contributes its highest scoring partners, excluding the other query. Select a node to inspect a pair, re-centre the network or expand a direct partner. Two hops expands all direct partners. Dashed links follow the first 1 to 10 raw scores of each expanded partner under the same CE and label settings. A second hop never duplicates a solid link.

Shared only requires a second-hop target to appear for at least two expanded genes. New genes are prioritised by parent count, best rank and gene ID. The cap limits additions while preserving direct partners. Node radius adds a scaled metric to a common minimum for labels. Hub frequency uses log(1 + count), local degree uses its square root, and score uses the query score (the higher of the two in pair mode). Local degree depends on the displayed selection.

The metro view runs entirely in the browser. A Web Worker finds the two GO groups with the most shared genes and gives their common frontier priority. It places multifunctional genes first, then optimises compactness, link length and crossings. A spatial partition produces the grey territories. White gaps have a nominal width of at least 20% of the mean displayed gene diameter, with a floor of 15 SVG units. Gene circles, names and network links can cover parts of a gap. The worker routes the links around stations and labels on an eight-direction grid.

Check **Colour territories** to give each GO group a consistent colour. Check **Hide territories** for a genes-and-links view. These settings preserve the layout and apply to shared links and SVG downloads. Hover or focus a group name to highlight all its members. Hover or focus a gene to trace its links and select it to read the complete GO list. Membership comes from the annotations. A territory can split into multiple patches, especially in dense views or with many overlapping terms. Region area and distance have no quantitative meaning.

Local degree is the default size. Black edges indicate unlabelled predictions, grey edges indicate Non-SL labels and green edges indicate SL labels. A gene outline is green when at least one displayed link has an SL label. Otherwise it is black. Gene names scale with the circles. Counts depend on the displayed links and the selected filters.

Select a contribution to inspect its support graph. Shared neighbours lists genes connected to both members of the pair within each graph. Graphs may overlap. The matrix counts graphs, not independent confirmations.

Copy link preserves the selected gene or pair, ranking settings, network controls and pair tab. CSV exports cover filtered partner rows, pair statistics, shared genes and displayed edges. SVG exports cover partner networks, contribution charts and individual support graphs.

## Run locally

The site uses two branches. Keep main checked out. In a fresh clone extract the partner-data branch beneath the ignored partner-data directory. Fetching the branch requires access to the private repository before release.

```sh
mkdir -p partner-data
git archive origin/partner-data | tar -xf - -C partner-data
python -m pip install rangehttpserver
python -m RangeHTTPServer 8743 --bind 127.0.0.1
```

Open http://127.0.0.1:8743/. A range-capable server is essential for the original ranking files. The browser requests one gene row and small rank blocks as needed.

## Release layout

Publish only main as the Pages site. Keep the partner-data branch separate. On the public github.io site universe.js reads individual files from the same public repository's raw partner-data branch. Private raw assets require the local layout above. Check cross-origin reads in the deployed browser at release. A separate static data origin can be configured in universe.js if needed. No authentication tokens belong in the site.

See [FORMAT.md](FORMAT.md) for the binary formats and rebuild instructions.

## Code

The model, the graph and label construction, and the analysis and figure scripts are in a separate
repository, so that cloning the code does not pull this payload.
