"""Rebuild all dashboard category memberships with the same joins as gocat.bin."""
from collections import Counter, defaultdict
from functools import lru_cache
from pathlib import Path
import argparse
import sys

# Category index, namespace, GO root in the dashboard's original priority order.
RULES = [(0,'P','0006281'), (1,'C','0005739'), (2,'C','0005783'),
         (2,'C','0005794'), (2,'P','0016192'), (3,'P','0016070'),
         (3,'P','0050658'), (4,'P','0007049'), (4,'P','0007165'),
         (5,'P','0044281'), (3,'P','0006355')]


def build(args):
    sys.path.insert(0, str(args.src))
    import idmap_v2 as ident
    namespace = {}
    parents = defaultdict(set)
    term = None
    for line in (args.go/'go-basic.obo').read_text().splitlines():
        if line.startswith('['):
            term = None
        elif line.startswith('id: GO:'):
            term = line.split()[1]
        elif term:
            if line.startswith('namespace:'):
                namespace[term] = line.split()[1]
            elif line.startswith('is_a:'):
                parents[term].add(line.split()[1])
            elif line.startswith('relationship: part_of '):
                parents[term].add(line.split()[2])
            elif line.startswith('is_obsolete: true'):
                namespace.pop(term, None)
                term = None

    @lru_cache(None)
    def ancestors(t):
        result = {t}
        for parent in parents[t]:
            if namespace.get(parent) == namespace[t]:
                result.update(ancestors(parent))
        return result

    lookup = ident.uni_lookup(ident.load_mapping(args.mapping))
    hgnc = ident.Hgnc(args.current, args.alias)
    direct = {}
    for asp, name in [('P','biological_process'), ('C','cellular_component')]:
        terms = {t for t, ns in namespace.items() if ns == name}
        direct[asp], _ = ident.gaf_direct_terms_v2(str(args.go/'goa_human.gaf'), asp, terms, lookup, hgnc)

    data = Path(__file__).parent/'data'
    primary = (data/'gocat.bin').read_bytes()
    masks = bytearray()
    for i, old in enumerate(primary):
        terms = {a: set().union(*(ancestors(t) for t in direct[a].get(i, ()))) for a in direct}
        matched = [k for k, a, root in RULES if 'GO:'+root in terms[a]]
        first = matched[0] if matched else (6 if any(terms.values()) else 255)
        if first != old:
            raise ValueError(f'Category mismatch for gene {i}: {first} vs {old}')
        masks.append(sum(1 << k for k in set(matched)))
    print(Counter(m.bit_count() for m in masks))
    (data/'go_membership.bin').write_bytes(masks)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    for arg in ['src','go','mapping','current','alias']:
        parser.add_argument('--'+arg, required=True, type=Path)
    build(parser.parse_args())
