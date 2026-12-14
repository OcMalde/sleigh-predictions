"""Write each gene's ten highest-scoring partners under each eligibility filter."""
import gzip
import json
from pathlib import Path
import numpy as np


def build(repo):
    data = repo / 'data'
    meta = json.loads((data / 'meta.json').read_text())
    root = repo / 'partner-data' / meta['tag']
    n = meta['n_genes']
    common = np.fromfile(root / 'stats.bin', '<f8').reshape(n, 4)[:, 0] == 0
    offsets = np.fromfile(data / 'labels_index.bin', '<i8')
    packed = np.fromfile(data / 'labels.bin', 'u1').reshape(-1, 3)
    ids = packed[:, 0] + ((packed[:, 1].astype('<u2') & 127) << 8)
    top = np.full((4, n, 10), 65535, '<u2')
    for i in range(n):
        path = Path(str(i // 100)) / f'{i}.gz'
        measured = np.zeros(n, bool)
        measured[ids[offsets[i] // 3:offsets[i+1] // 3]] = True
        scores = np.full(n, np.nan, '<f4')
        if not common[i]:
            scores[:] = np.frombuffer(gzip.decompress((root / path).read_bytes()), '<f4')
        scores[common | common[i] | measured] = np.frombuffer(
            gzip.decompress((root / 'extra' / path).read_bytes()), '<f4')
        assert np.isnan(scores[i]) and np.isfinite(scores).sum() == n - 1
        ordered = np.argsort(-scores, kind='stable')[:-1]
        for mode in range(4):
            if common[i] and mode & 1:
                continue
            eligible = ordered
            if mode & 1:
                eligible = eligible[~common[eligible]]
            if mode & 2:
                eligible = eligible[~measured[eligible]]
            top[mode, i, :min(10, len(eligible))] = eligible[:10]
    for mode, rows in enumerate(top):
        rows.tofile(data / f'reciprocal{mode}.bin')


if __name__ == '__main__':
    build(Path(__file__).resolve().parent)
