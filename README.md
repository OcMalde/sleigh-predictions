# SLeigh — genome-wide synthetic lethality predictions

Browse any pair or gene in the static SLeigh prediction browser. Select a gene name to see its partners or select the rest of a pair row for its details. Scores order pairs and are not calibrated probabilities.

## Rankings

| Exclude common-essential genes (CE) | Label-free only | Pairs |
|---|---|---:|
| Yes | Yes | 168,370,606 |
| Yes | No | 171,763,845 |
| No | Yes | 196,885,305 |
| No | No | 201,151,653 |

Both filters start enabled. Searching a CE gene automatically includes CE pairs. Of 20,058 genes, 1,523 are common-essential. The seven source screens measured 4,266,348 pairs, including 873,109 involving a CE gene. The three ensemble members together trained on 1,082,484 unique pairs. The pair-only comparison network and overall top-25 sidebar retain the original non-CE reference.

## Partner lists

Each directional Z uses the mean and population standard deviation of that gene's eligible scores, including the displayed pair. A constant profile gets zero. Min Z is the smaller value. The Z rank orders partners by descending Min Z. Gain is raw rank minus Z rank. Top 50s counts the number of query lists in which a partner occurs among the first 50 raw scores. Higher specificity need not imply better predictive precision.

The Unexpected preset keeps scores ≥0.6 with Min Z >2 that enter the Z top 50 from outside the raw top 50. These thresholds are exploratory. Score, Z and partner search filters preserve ranks. Eligibility changes recompute the backgrounds and ranks. Measured pairs can include training examples.

## Partner drawings

Select **Draw as a network** or **Show as a strip** beneath a gene table. Use the Partners slider to draw the first 1 to 100 matches in the current sort order, including search, numeric cutoffs and the Unexpected preset. The slider stops at the available match count. Release it to redraw. Zoom in and scroll to inspect dense networks, or choose Fit to restore the full view. Scrolling does not change the selection. Hover over a partner for its table position, score, raw rank, minimum Z, Z rank and gain. Selecting a partner opens the pair details without losing the drawing.

The network groups the selected genes by function. Each selected partner links to the query. A link between two partners means they are in each other's ten highest raw scores under the same CE and label eligibility settings. The additional links use that fixed criterion even when the table is ordered alphabetically or by rank gain.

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
