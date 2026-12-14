"""Write the full-rank overlay and additional per-gene score rows from the ensemble."""
import gzip
import json
import argparse
from pathlib import Path
import numpy as np
import pandas as pd
import pyarrow.parquet as pq

BLOCK = 16384
def put(root, key, data):
    path = root/key
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)

def build(parts, labels, root):
    meta = json.loads((Path(__file__).parent/'data/meta.json').read_text())
    root = root/meta['tag']
    n, total = meta['n_genes'], meta['n_all']
    lab = pd.read_csv(labels, usecols=['unified_id_A','unified_id_B'])
    a,b = lab.unified_id_A.to_numpy(),lab.unified_id_B.to_numpy()
    labelled = np.zeros((n,n), bool)
    labelled[a,b] = labelled[b,a] = True
    scores = np.full((n,n),np.nan,'<f4')
    flags = np.zeros(total, 'u1')
    ce = np.zeros(n,bool)
    extra = np.zeros(total, dtype=[('tri','<u4'),('logit','<f4')])
    ce_ranks = {}
    files = sorted(parts.glob('part*.parquet'))
    assert len(files)==51
    for part in files:
        cols = ['unified_id_A','unified_id_B','score','logit','ce_A','ce_B','rank_all','rank_nonCE']
        a,b,s,l,x,y,r,nr = [c.to_numpy() for c in pq.read_table(part,columns=cols).columns]
        assert np.all(a<b) and np.all((r>0)&(r<=total))
        scores[a,b] = s
        ce[a[x]]=True
        ce[b[y]]=True
        h=x|y
        flags[r-1] = 4 + h.astype('u1') + 2*labelled[a,b].astype('u1')
        idx=r[h]-1
        i,j=a[h],b[h]
        extra['tri'][idx]=i*(2*n-i-1)//2+j-i-1
        extra['logit'][idx]=l[h]
        # Verify the original non-CE order against the overlay in a second pass.
        print(part.name,flush=True)
    assert np.all(flags>=4) and ce.sum()==1523
    assert (flags&1).sum()==total-meta['n_nonce']
    assert np.sum((flags&2)>0)==4266348 and (flags==4).sum()==168370606
    free = (flags&2)==0
    non = (flags&1)==0
    prefix = []
    before = np.zeros(2,dtype='<u4')
    for start in range(0,total,BLOCK):
        block=start//BLOCK
        prefix.append(before.copy())
        u=non[start:start+BLOCK];v=free[start:start+BLOCK]
        before += np.array([u.sum(),v.sum()],dtype='<u4')
        bitmaps=np.packbits(np.vstack([u,v]),axis=1,bitorder='little').tobytes()
        data=bitmaps+extra[start:start+BLOCK][~u].tobytes()
        put(root,f'blocks/{block//100}/{block}.bin',data)
    prefix.append(before)
    put(root,'prefix.bin',np.array(prefix,dtype='<u4').tobytes())
    del extra,flags,free
    cumulative=np.cumsum(non,dtype='<u4')
    del non
    ce_ids=np.flatnonzero(ce)
    index=np.zeros(n,int); index[ce_ids]=np.arange(len(ce_ids))
    reverse=np.zeros((len(ce_ids),n),'<u4')
    for part in files:
        a,b,r,nr=[c.to_numpy() for c in pq.read_table(part,columns=['unified_id_A','unified_id_B','rank_all','rank_nonCE']).columns]
        keep=~(ce[a]|ce[b])
        assert np.array_equal(cumulative[r[keep]-1],nr[keep])
        for i,j in [(a,b),(b,a)]:
            use=ce[i]
            reverse[index[i[use]],j[use]]=r[use]
    del cumulative
    for i in ce_ids:
        put(root,f'inverse/{i//100}/{i}.bin',reverse[index[i]].tobytes())
    del reverse
    print('Non-CE ranks verified',flush=True)
    for start in range(0,n,128):
        z=scores[start:start+128]; np.fmax(z,scores.T[start:start+128],out=z)
    stats=np.zeros((4,n,4),dtype='<f8')
    for i,row in enumerate(scores):
        missing=ce|ce[i]|labelled[i]
        put(root,f'extra/{i//100}/{i}.gz',gzip.compress(row[missing].tobytes(),compresslevel=1,mtime=0))
        for mode in range(4):
            keep=np.isfinite(row)
            if mode&1: keep &= ~(ce|ce[i])
            if mode&2: keep &= ~labelled[i]
            ids=np.flatnonzero(keep)
            if not len(ids):continue
            t=row[ids].astype(float)
            stats[mode,i,:3]=len(ids),t.mean(),t.std()
            stats[mode,ids[np.argpartition(-t,49)[:50]],3]+=1
        if not i%2000: print('Gene',i,flush=True)
    for mode in range(3):put(root,f'stats{mode}.bin',stats[mode].tobytes())
    print('Complete',stats[:,:,0].sum(axis=1)/2,flush=True)

if __name__=='__main__':
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument('parts',type=Path)
    cli.add_argument('labels',type=Path)
    cli.add_argument('--out',type=Path,default=Path(__file__).parent/'partner-data')
    args=cli.parse_args()
    build(args.parts,args.labels,args.out)
