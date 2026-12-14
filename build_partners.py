"""Generate gene rows for a static data origin from the ensemble Parquet and label table."""
import argparse
import gzip
import json
from pathlib import Path
import numpy as np


def assemble(parts, labels, n):
    import pandas as pd
    import pyarrow.parquet as pq
    scores = np.full((n, n), np.nan, '<f4')
    for part in sorted(parts.glob('part*.parquet')):
        table = pq.read_table(part, columns=['unified_id_A','unified_id_B','score','ce_pair'])
        a, b, s, ce = [col.to_numpy() for col in table.columns]
        scores[a[~ce], b[~ce]] = s[~ce]
    labels = pd.read_csv(labels, usecols=['unified_id_A','unified_id_B'])
    scores[labels.unified_id_A, labels.unified_id_B] = np.nan
    scores[labels.unified_id_B, labels.unified_id_A] = np.nan
    for start in range(0, n, 128):
        block = scores[start:start+128]
        np.fmax(block, scores.T[start:start+128], out=block)
    return scores


def build(matrix, root, meta):
    n = meta['n_genes']
    assert matrix.shape == (n, n) and matrix.dtype == '<f4'
    stats = np.zeros((n, 4), dtype='<f8')
    for i, row in enumerate(matrix):
        ids = np.flatnonzero(np.isfinite(row))
        if not len(ids):
            continue
        x = row[ids].astype(float)
        assert i not in ids and x.min() >= 0 and x.max() <= 1
        stats[i,:3] = len(ids), x.mean(), x.std()
        # Ties at the top-50 boundary go to the lower unified ID.
        stats[ids[np.argsort(-x, kind='stable')[:50]], 3] += 1
    assert stats[:,0].sum() == 2 * 168370606
    root.mkdir(exist_ok=True, parents=True)
    stats.tofile(root/'stats.bin')
    for i, row in enumerate(matrix):
        if not stats[i,0]:
            continue
        folder = root/str(i//100)
        folder.mkdir(exist_ok=True)
        blob = gzip.compress(row.tobytes(), compresslevel=1, mtime=0)
        (folder/f'{i}.gz').write_bytes(blob)
    print(int(np.count_nonzero(stats[:,0])), 'gene rows written to', root)


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--matrix', type=Path, help='cached symmetric float32 matrix with excluded pairs set to NaN')
    cli.add_argument('--parts', type=Path)
    cli.add_argument('--labels', type=Path)
    args = cli.parse_args()
    if not args.matrix and not (args.parts and args.labels):
        cli.error('Supply --parts and --labels, or --matrix')
    repo = Path(__file__).resolve().parent
    meta = json.loads((repo/'data/meta.json').read_text())
    matrix = np.load(args.matrix, mmap_mode='r') if args.matrix else assemble(args.parts, args.labels, meta['n_genes'])
    build(matrix, repo/'partner-data'/meta['tag'], meta)
