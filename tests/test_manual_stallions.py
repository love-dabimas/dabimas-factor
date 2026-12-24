"""手入力の種牡馬の追加と、R2・全書の馬への置き換え。"""
from collections import defaultdict
from copy import deepcopy
import json
from pathlib import Path
import sys

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
import game_master_source as game
from pedigree_master_fetch import validate_game_masters
from pedigree_master_source import PedigreeMasterSource
from test_pedigree_master_fetch import game_documents

NOW = 2000000000
ROWS = game.load_manual_stallions(ROOT / 'scripts/data/manual_stallions.json')


def setup(previous=(), mode='daily', r2=False, future=False, factors=(2, 4, 13)):
    docs = game_documents()
    stallion = docs[2]['stallions'][0]
    stallion['header_badge'] = {'asset_key': 'list_icn_cat_12.png'}
    pid = stallion['pedigree_id']
    row = dict(id='s900001', name='テスト', subName='巌燕', pedigreeId=pid, factors=['強', '長', '速'],
               rare=5, abilityType='normal', categoryIcon='12', releaseDate='2033-05-20')
    if r2:
        docs[1]['nodes'].append(dict(next(n for n in docs[1]['nodes'] if n['pedigree_id'] == pid),
                                     node_id=f'{pid}-77', name='テスト', subname='巌燕', normalized_subname='巌燕',
                                     variant_code='77', variant_type='named', is_base_equivalent=False,
                                     pedigree_effect_ids=list(factors)))
        docs[1]['node_count'] = len(docs[1]['nodes'])
        docs[2]['stallions'].append(dict(deepcopy(stallion), game_stallion_id='777', game_key='stallions/777',
                                         name='テスト-巌燕-', node_id=f'{pid}-77',
                                         display_start_at_raw=NOW + 1 if future else 1))
    bundle = validate_game_masters(*game_documents())
    source = PedigreeMasterSource(docs[0], game.with_manual_nodes(docs[1], docs[0], [row]))
    bundle = type(bundle)(**{**bundle.__dict__, 'stallion': docs[2], 'broodmare': None})
    return game.GameUpdate(bundle, source, deepcopy(list(previous)), mode, NOW, (set(), set()), [row]), row


def named(entries):
    return [e for e in entries if (e['name'], e['subName']) == ('テスト', '巌燕')]


def test_added_once_and_stable():
    first, row = setup()
    entries = first.daily_entries()
    [entry] = named(entries)
    assert entry['id'] == 's900001' and entry['factors'] == row['factors'] and entry['gameId'] is None
    assert len(first.audit['manual_added']) == 1
    assert entry.pop('releaseDate') == '2033-05-20'  # 項目が無い前回データにも付け直す
    second, _ = setup(entries)
    entry['releaseDate'] = '2033-05-20'
    again = second.daily_entries()
    assert again == entries and not second.audit['manual_added']


@pytest.mark.parametrize('future', [False, True])
def test_r2_replaces_even_before_start(future, capsys):
    previous = setup()[0].daily_entries()
    update, _ = setup(previous, r2=True, future=future, factors=(1, 4, 13))
    entries = update.daily_entries()
    [entry] = named(entries)
    assert entry['id'] == 'sg777' and entry['nodeId'].endswith('-77') and entry['factors'] == ['強', '長', '短']
    assert entry['replaces'] == {'id': 's900001', 'nodeId': entry['pedigreeId'] + '-s900001'}
    assert update.audit['manual_replaced'][0]['old'] == 's900001'
    assert entry['releaseDate'] == '2033-05-20'
    assert 'manual factors differ' in capsys.readouterr().err
    assert update.source.node(entry['replaces']['nodeId'])  # 保存データが指す番号は残る
    later, _ = setup(entries, r2=True, future=future, factors=(1, 4, 13))
    assert later.daily_entries() == entries and not later.audit['manual_replaced']


def test_weekly_keeps_manual_and_carries_r2():
    previous = setup()[0].daily_entries()
    update, _ = setup(previous, 'weekly')
    assert [e['id'] for e in named(update.carried_entries())] == ['s900001']
    replaced = setup(previous, r2=True, future=True)[0].daily_entries()
    update, _ = setup(replaced, 'weekly', r2=True, future=True)
    [entry] = named(update.carried_entries())
    assert entry['id'] == 'sg777' and entry['replaces']['id'] == 's900001'


def test_encyclopedia_replaces_then_r2_does_not_duplicate():
    manual = named(setup()[0].daily_entries())[0]
    update, _ = setup([manual], 'weekly')
    official = dict(deepcopy(manual), id='s1234567890', nature='飛燕')
    update.weekly_entry(official)
    assert official['id'] == 's1234567890' and official['replaces']['id'] == 's900001'
    assert not named(update.carried_entries())
    update, _ = setup([official], r2=True)
    [entry] = named(update.daily_entries())
    assert entry['id'] == 's1234567890' and entry['nodeId'].endswith('-77') and entry['nature'] == '飛燕'


def test_shipped_rows_match_factor_rule():
    """同じ因名の公開中の馬と因子が食い違う手入力を通さない。"""
    known = defaultdict(set)
    for horse in json.loads((ROOT / 'json/dabimasFactor.summary.json').read_text(encoding='utf-8'))['horseLists']:
        known[horse['subName']].add(tuple(horse['factors']))
    for row in ROWS:
        assert known.get(row['subName'], {tuple(row['factors'])}) == {tuple(row['factors'])}, row
