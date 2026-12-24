"""ゲームマスターの公開開始判定と、既存形式への変換。ネットワークには触れない。"""
from __future__ import annotations

from collections import Counter, defaultdict
from copy import deepcopy
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import re
import sys
import unicodedata

# CLI と importlib で同じ変換規則・警告カウンタを共有する。
try:
    import build_dabimas_stream as conversion
except ModuleNotFoundError:
    import importlib.util
    spec = importlib.util.spec_from_file_location('build_dabimas_stream', Path(__file__).with_name('build_dabimas_stream.py'))
    conversion = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = conversion
    spec.loader.exec_module(conversion)

JST = timezone(timedelta(hours=9))
# 画面が全書の馬と同じ「s＋数字」として扱える形。全書の ID は s＋10桁なので重ならない。
MANUAL_ID_PATTERN = r's900\d{3}'
FACTOR_IDS = {short: int(number) for number, short in conversion.FACTOR_SHORT_DICT.items() if short}


def normalize_name(value):
    return unicodedata.normalize('NFKC', str(value or '')).strip('-')


STALLION_ID_PREFIX = 'sg'
BROODMARE_ID_PREFIX = 'bg'
GRADE_CATEGORY_ICON = {'U': 'sale_08', 'V': 'sale_07', 'W': 'sale_06', 'X': 'sale_05', 'Y': 'sale_09'}


def parse_iso_epoch(text: str) -> int:
    stamp = datetime.fromisoformat(text.replace('Z', '+00:00'))
    if stamp.utcoffset() is None:
        raise ValueError('timezone is required')
    return int(stamp.timestamp())


def parse_as_of(text: str) -> int:
    return parse_iso_epoch(text)


def is_eligible(start: int | None, as_of: int) -> bool:
    return not start or start <= as_of


def load_exclusions(path: Path) -> tuple[set[str], set[str]]:
    data = json.loads(path.read_text(encoding='utf-8'))
    return set(map(str, data['game_stallion_ids'])), set(map(str, data['game_broodmare_ids']))


def load_manual_stallions(path: Path) -> list[dict]:
    """R2 に載る前の種牡馬の手入力一覧を読み、書き間違いを弾く。"""
    rows = json.loads(path.read_text(encoding='utf-8'))['stallions']
    for row in rows:
        if not re.fullmatch(MANUAL_ID_PATTERN, row['id']):
            raise ValueError(f'invalid manual stallion id: {row["id"]}')
        if len(row['factors']) != 3 or any(f not in FACTOR_IDS for f in row['factors']):
            raise ValueError(f'invalid manual stallion factors: {row["id"]}')
        datetime.strptime(row['releaseDate'], '%Y-%m-%d')
    for keys in ([r['id'] for r in rows], [name_key(r) for r in rows]):
        if len(set(keys)) != len(keys):
            raise ValueError('duplicate manual stallion')
    return rows


def name_key(entry):
    """馬名と因名の組。R2・全書の馬と手入力の馬が同じかはこれだけで見る。"""
    return tuple(unicodedata.normalize('NFKC', entry[k]) for k in ('name', 'subName'))


def manual_node_id(row):
    return f'{row["pedigreeId"]}-{row["id"]}'


def _real_node(nodes, row):
    target = normalize_name(row['subName'])
    return next((n for n in nodes if n['pedigree_id'] == row['pedigreeId'] and n['node_id'] != manual_node_id(row)
                 and normalize_name(n.get('normalized_subname') or n.get('subname')) == target), None)


def with_manual_nodes(pedigree_game, pedigree_master, rows):
    """手入力の馬の血統番号を足した血統マスターを返す。元の辞書は変えない。

    R2 に本物の番号が届いた後も、保存データが指す番号として残す。その場合は
    名前で引けないようにして、全書の馬が本物の番号へ結び付くようにする。
    """
    pedigrees = {p['pedigree_id'] for p in pedigree_master['pedigrees']}
    added = []
    for row in rows:
        if row['pedigreeId'] not in pedigrees:
            print(f'[warn] manual stallion pedigree missing: {row["id"]} {row["name"]}', file=sys.stderr)
            continue
        retired = _real_node(pedigree_game['nodes'], row) is not None
        added.append(dict(node_id=manual_node_id(row), pedigree_id=row['pedigreeId'],
                          name='' if retired else row['name'], subname=row['subName'],
                          normalized_subname=None if retired else row['subName'],
                          variant_code=row['id'], variant_type='named', is_base_equivalent=False,
                          pedigree_effect_ids=[FACTOR_IDS[f] for f in reversed(row['factors'])],
                          sub_ability_id=0, active=True))
    return {**pedigree_game, 'nodes': pedigree_game['nodes'] + added}


def split_name(name):
    match = conversion.SUB_NAME_RE.search(name)
    subname = match.group(0) if match else ''
    return (name.replace(subname, '').replace('-', '') if match else name), subname


def ability_type(record, abilities):
    ability_id = str(record['nonordinary_ability_id'])
    if ability_id == '0':
        return 'none'
    group = abilities[ability_id]['effect_group_id_raw']
    if group not in (99, 98, 97):
        raise ValueError(f'unknown effect_group_id_raw: {group}')
    return {99: 'normal', 98: 'focused', 97: 'double'}[group]


def nature_name(record, abilities):
    nature_id = str(record['sub_ability_id'])
    return '' if nature_id == '0' else abilities[nature_id]['name']


def build_name_hints(entries) -> dict[str, str]:
    counts = defaultdict(Counter)
    for entry in entries:
        for ancestor in entry['descendants']:
            if ancestor.get('pedigreeId') and ancestor.get('name'):
                counts[ancestor['pedigreeId']][ancestor['name']] += 1
    return {pid: values.most_common(1)[0][0] for pid, values in counts.items()}


@dataclass
class Selection:
    selected: list = field(default_factory=list)
    skipped_future: list = field(default_factory=list)
    skipped_duplicate_node: list = field(default_factory=list)
    excluded: list = field(default_factory=list)
    skipped_inactive: list = field(default_factory=list)


def _select(records, id_key, start_epoch, as_of, known, exclusions, stallions=False):
    selection = Selection()
    groups = {}
    for record in sorted(records, key=lambda r: int(r[id_key])):
        item = (str(record[id_key]), record['name'], record.get('display_start_at'))
        if not record['active']:
            selection.skipped_inactive.append(item)
        elif not is_eligible(start_epoch(record), as_of):
            selection.skipped_future.append(item)
        elif str(record[id_key]) in exclusions:
            selection.excluded.append(item)
        elif record['node_id'] not in known:
            key = (record['node_id'],)
            if stallions:
                key += (record['rarity'], record['nonordinary_ability_id'], record['sub_ability_id'])
            if key in groups:
                selection.skipped_duplicate_node.append(item)
            else:
                groups[key] = record
    selected = sorted(groups.values(), key=lambda r: (start_epoch(r) or 0, int(r[id_key])))
    selection.selected = [(str(r[id_key]), r['name'], r.get('display_start_at')) for r in selected]
    return selection


def empty_ancestor():
    return dict(name='', parentLine='', parentLineId=None, son='', sonId=None,
                factors=['', '', ''], nodeId=None, pedigreeId=None)


class PedigreeFields:
    """両性で共通の血統展開。表示名索引は種牡馬から一度だけ設定する。"""
    def __init__(self, source, abilities=None):
        self.source = source
        self.abilities = abilities if abilities is not None else {}
        self.names_by_node = defaultdict(Counter)
        self.names_by_pedigree = defaultdict(Counter)
        self.game_records = {'0': defaultdict(list), '1': defaultdict(list)}

    def set_stallions(self, records):
        for r in records:
            self.game_records['0'][r['node_id']].append(r)
            name = split_name(r['name'])[0]
            self.names_by_node[r['node_id']][name] += 1
            self.names_by_pedigree[r['pedigree_id']][name] += 1

    def set_broodmares(self, records):
        for record in records:
            self.game_records['1'][record['node_id']].append(record)

    def game_id(self, entry):
        """ゲームID既知なら維持。同一nodeの別能力版は根の属性で絞る。"""
        sex = entry['sex']
        records = self.game_records[sex].get(entry.get('nodeId'), [])
        key = 'game_stallion_id' if sex == '0' else 'game_broodmare_id'
        prefix = STALLION_ID_PREFIX if sex == '0' else BROODMARE_ID_PREFIX
        prior = entry['id'][2:] if entry['id'].startswith(prefix) else entry.get('gameId')
        if prior is not None and any(str(r[key]) == str(prior) for r in records):
            return str(prior)
        if sex == '0' and len(records) > 1:
            target_name = tuple(unicodedata.normalize('NFKC', s) for s in (entry['name'], entry['subName']))
            records = [r for r in records if tuple(unicodedata.normalize('NFKC', s) for s in split_name(r['name'])) == target_name
                       and r['rarity'] == entry['rare']
                       and ability_type(r, self.abilities) == entry['abilityType']
                       and nature_name(r, self.abilities) == entry['nature']]
            # 公開項目では非凡名までは分からない。別能力の候補を推測しない。
            signatures = {(r['rarity'], str(r['nonordinary_ability_id']), str(r['sub_ability_id'])) for r in records}
            if len(signatures) > 1:
                return None
        return str(min(records, key=lambda r: int(r[key]))[key]) if records else None

    def attach_game_id(self, entry):
        game_id = self.game_id(entry)
        # dict の順序を保ち、gameId だけを nodeId の直前に差し込む。
        ordered = {}
        for key, value in entry.items():
            if key == 'gameId':
                continue
            if key == 'nodeId':
                ordered['gameId'] = game_id
            ordered[key] = value
        entry.clear()
        entry.update(ordered)

    def ancestor_name(self, node, hints):
        pid = node['pedigree_id']
        for names in (self.names_by_node[node['node_id']], self.names_by_node[f'{pid}-00'],
                      self.names_by_pedigree[pid]):
            if names:
                return names.most_common(1)[0][0]
        return hints.get(pid) or self.source.pedigree(pid).get('canonical_name', '')

    def line(self, pid, identifier):
        line = self.source.sire_line(pid)
        name = line.get('name', '') if line else ''
        resolved = conversion.resolve_sire_line(name, identifier)
        return dict(parentLine=resolved['abbr'] if resolved else '',
                    parentLineId=resolved['parentLineId'] if resolved else None,
                    son=name if resolved else '', sonId=resolved['sonId'] if resolved else None)

    def factors(self, node):
        effects = node.get('pedigree_effect_ids', [])
        if not effects and node.get('variant_type') == 'year':
            base = self.source.base_node(node['pedigree_id'])
            effects = base.get('pedigree_effect_ids', []) if base else []
        if len(effects) > 3:
            raise ValueError(f'{node["node_id"]}: more than 3 pedigree_effect_ids')
        values = [conversion.FACTOR_SHORT_DICT[int(e)] for e in reversed(effects)]
        return [''] * (3 - len(values)) + values

    def rebuild(self, entry, hints):
        node = self.source.node(entry.get('nodeId'))
        if node is None:
            conversion.attach_pedigree_ids(entry, self.source)
            node = self.source.node(entry.get('nodeId'))
        if node is None:
            self.attach_game_id(entry)
            return
        pid = node['pedigree_id']
        entry['nodeId'], entry['pedigreeId'] = node['node_id'], pid
        # 自身の因子もマスターから取り直す。既存馬へ後から因子が足されることがある。
        entry['factors'] = self.factors(node)
        entry['mares'] = self.source.mare_slots(pid)
        for old, nid in zip(entry['descendants'], self.source.sire_slots(pid)):
            ancestor = self.source.node(nid)
            if ancestor is None:
                old['nodeId'], old['pedigreeId'] = None, None
                continue
            apid = ancestor['pedigree_id']
            old.update(name=self.ancestor_name(ancestor, hints), **self.line(apid, entry['id']),
                       factors=self.factors(ancestor), nodeId=nid, pedigreeId=apid)
        self.attach_game_id(entry)

    def entry(self, record, *, identifier, name, subname, sex, rare, ability, nature, category, factors, hints):
        entry = dict(id=identifier, name=name, ruby=conversion.to_hiragana_ruby(name), subName=subname,
                     nature=nature, sex=sex, rare=rare, abilityType=ability, categoryIcon=category,
                     **self.line(record['pedigree_id'], identifier), factors=factors,
                     descendants=[empty_ancestor() for _ in range(15)],
                     nodeId=record['node_id'], pedigreeId=record['pedigree_id'], mares=None)
        self.rebuild(entry, hints)
        return entry


class StallionMasterSource:
    def __init__(self, stallion_master, ability_master, pedigree_source):
        self.records = {str(r['game_stallion_id']): r for r in stallion_master['stallions']}
        self.abilities = {str(r['game_ability_id']): r for r in ability_master['abilities']}
        self.fields = PedigreeFields(pedigree_source, self.abilities)
        self.fields.set_stallions(stallion_master['stallions'])

    def find_record(self, game_stallion_id):
        return self.records.get(str(game_stallion_id))

    @staticmethod
    def start_epoch(record):
        return record['display_start_at_raw']

    def select_new(self, as_of, known_node_ids, exclusions):
        return _select(self.records.values(), 'game_stallion_id', self.start_epoch, as_of,
                       known_node_ids, exclusions, stallions=True)

    def rebuild_pedigree_fields(self, entry, name_hints):
        self.fields.rebuild(entry, name_hints)

    def build_entry(self, record, name_hints):
        name, subname = split_name(record['name'])
        nature = nature_name(record, self.abilities)
        ability = ability_type(record, self.abilities)
        asset = (record.get('header_badge') or {}).get('asset_key')
        if not asset:
            print(f'[warn] categoryIcon missing: sg{record["game_stallion_id"]}', file=sys.stderr)
        return self.fields.entry(
            record, identifier=STALLION_ID_PREFIX + str(record['game_stallion_id']),
            name=name, subname=subname, sex='0', rare=record['rarity'], ability=ability,
            nature=nature, category=conversion.parse_category_icon(asset or ''),
            factors=self.fields.factors(self.fields.source.node(record['node_id'])), hints=name_hints)


class BroodmareMasterSource:
    def __init__(self, broodmare_master, pedigree_source):
        self.master = broodmare_master
        self.records = {str(r['game_broodmare_id']): r for r in broodmare_master['broodmares']}
        self.fields = PedigreeFields(pedigree_source)
        self.fields.set_broodmares(broodmare_master['broodmares'])

    def start_dates_available(self):
        return self.master['schema_version'] >= 6 and bool(self.master.get('display_start_at_field_map'))

    def find_record(self, game_broodmare_id):
        return self.records.get(str(game_broodmare_id))

    @staticmethod
    def start_epoch(record):
        return parse_iso_epoch(record['display_start_at']) if 'display_start_at' in record else None

    def select_new(self, as_of, known_node_ids, exclusions):
        if not self.start_dates_available():
            raise ValueError('broodmare start dates unavailable')
        return _select(self.records.values(), 'game_broodmare_id', self.start_epoch, as_of, known_node_ids, exclusions)

    def rebuild_pedigree_fields(self, entry, name_hints):
        self.fields.rebuild(entry, name_hints)

    def build_entry(self, record, name_hints):
        grade = record['broodmare_grade']
        if grade.get('mapping_status') != 'verified' or grade.get('code') not in GRADE_CATEGORY_ICON:
            raise ValueError(f'broodmare_grade unverified or unknown: {grade}')
        return self.fields.entry(
            record, identifier=BROODMARE_ID_PREFIX + str(record['game_broodmare_id']),
            name=record['name'], subname='', sex='1', rare=None, ability=None, nature='',
            category=GRADE_CATEGORY_ICON[grade['code']], factors=['', '', ''], hints=name_hints)


def insert_in_reading_order(entries, entry):
    """馬を、同じ性別の並びの中でよみ順の位置へ差し込む。

    一覧は種牡馬→繁殖牝馬の順で、それぞれよみ（ruby）の昇順に並んでいて、
    馬を選ぶ画面はこの並びのまま出す。末尾に足すと、金曜の週次で並べ直される
    までよみ順から外れて一覧の最後に出てしまう。よみが同じ馬の後ろに入れる。
    """
    ruby = entry.get('ruby') or ''
    same_sex = [i for i, e in enumerate(entries) if e['sex'] == entry['sex']]
    if not same_sex:
        entries.insert(0 if entry['sex'] == '0' else len(entries), entry)
        return
    position = same_sex[0]
    for i in same_sex:
        if (entries[i].get('ruby') or '') <= ruby:
            position = i + 1
    entries.insert(position, entry)


class GameUpdate:
    """日次の追記と金曜のID引き継ぎ・持ち越しを、監査記録と一緒に扱う。"""
    def __init__(self, bundle, source, previous, mode, as_of, exclusions, manual=()):
        self.source, self.previous, self.mode, self.as_of = source, previous, mode, as_of
        self.stallions = StallionMasterSource(bundle.stallion, bundle.ability, source)
        self.mares = BroodmareMasterSource(bundle.broodmare, source) if bundle.broodmare else None
        if self.mares:
            self.stallions.fields.set_broodmares(bundle.broodmare['broodmares'])
            self.mares.fields = self.stallions.fields
        self.exclusions = exclusions
        self.manual = {name_key(r): r for r in manual if source.node(manual_node_id(r))}
        self.manual_done = set()
        self.hints = build_name_hints(previous)
        reason = ('broodmare master not supplied' if self.mares is None else
                  'broodmare schema lacks verified start dates' if not self.mares.start_dates_available() else None)
        self.mares_enabled = reason is None
        if reason:
            print(f'[warn] mares: {reason}', file=sys.stderr)
        self.audit = dict(mode=mode, as_of_utc=datetime.fromtimestamp(as_of, timezone.utc).isoformat(),
                          as_of_jst=datetime.fromtimestamp(as_of, JST).isoformat(),
                          dataset_version=source.dataset_version, previous_count=len(previous), output_count=0,
                          added=[], skipped_future={'stallion': [], 'broodmare': []},
                          skipped_duplicate_node=[], excluded=[], adopted_ids=[], carried_sg=[], carried_bg=[],
                          dropped=[], mares_disabled_reason=reason, ancestor_name_updates=[],
                          manual_added=[], manual_replaced=[])
        self.adopted = set()
        self.id_index = {}
        if mode == 'weekly':
            for entry in previous:
                if entry['id'].startswith(('sg', 'bg')):
                    self.rebuild(entry)
                    key = self.match_key(entry)
                    if entry.get('nodeId'):
                        self.id_index[key] = entry['id']

    @staticmethod
    def match_key(entry):
        return (('1', entry.get('nodeId')) if entry['sex'] == '1' else
                ('0', entry.get('nodeId'), entry['name'], entry['subName']))

    def rebuild(self, entry):
        old = deepcopy(entry['descendants'])
        self.stallions.rebuild_pedigree_fields(entry, self.hints)
        for before, after in zip(old, entry['descendants']):
            if before['name'] != after['name']:
                self.audit['ancestor_name_updates'].append(dict(pedigree_id=after['pedigreeId'],
                                                               old=before['name'], new=after['name']))

    def daily_entries(self):
        entries = deepcopy(self.previous)
        for entry in entries:
            self.rebuild(entry)
        # 以前の日次が末尾に足した馬（全書の馬より後ろにある sg/bg）も、よみ順の位置へ移す。
        tail = len(entries)
        while tail and entries[tail - 1]['id'].startswith(('sg', 'bg')):
            tail -= 1
        if tail:
            appended, entries = entries[tail:], entries[:tail]
            for entry in appended:
                insert_in_reading_order(entries, entry)
        for entry in entries:
            self.link_manual(entry)
        for entry in self.pending_manual():
            insert_in_reading_order(entries, entry)
        # 本物が届いた馬の手入力版は外す（link_manual が印を付けた後に見る）。
        replaced = {e['replaces']['id'] for e in entries if e.get('replaces')}
        entries = [e for e in entries if e['id'] not in replaced]
        known = {e['nodeId'] for e in entries if e.get('nodeId')}
        for kind, source, excluded in [('stallion', self.stallions, self.exclusions[0]),
                                       ('broodmare', self.mares, self.exclusions[1])]:
            if kind == 'broodmare' and not self.mares_enabled:
                continue
            selection = source.select_new(self.as_of, known, excluded)
            self.audit['skipped_future'][kind] = selection.skipped_future[:50]
            for key in ('skipped_duplicate_node', 'excluded'):
                self.audit[key].extend(dict(kind=kind, game_id=i[0], name=i[1], display_start_at=i[2])
                                       for i in getattr(selection, key))
            for game_id, _, start in selection.selected:
                entry = source.build_entry(source.find_record(game_id), self.hints)
                insert_in_reading_order(entries, entry)
                known.add(entry['nodeId'])
                self.audit['added'].append(dict(id=entry['id'], kind=kind, name=entry['name'],
                                               subName=entry['subName'], game_id=game_id, display_start_at=start))
        return entries

    def manual_record(self, row):
        """手入力の馬と馬名・因名が同じ R2 の馬。公開済みの馬なので開始日は見ない。"""
        records = [r for r in self.stallions.records.values()
                   if r['active'] and str(r['game_stallion_id']) not in self.exclusions[0]
                   and name_key(dict(zip(('name', 'subName'), split_name(r['name'])))) == name_key(row)]
        return min(records, key=lambda r: int(r['game_stallion_id']), default=None)

    def link_manual(self, entry):
        """手入力の馬に当たる行へ印を付ける。R2・全書の行なら手入力版と置き換わる。"""
        row = self.manual.get(name_key(entry)) if entry['sex'] == '0' else None
        if row is None or name_key(entry) in self.manual_done:
            return
        entry['releaseDate'] = row['releaseDate']
        if entry['id'] == row['id']:
            return  # 手入力版。本物が届いていないかは pending_manual で見る。
        self.manual_done.add(name_key(entry))
        node = _real_node(self.source.nodes_of(row['pedigreeId']), row)
        if node and entry.get('nodeId') == manual_node_id(row):
            entry['nodeId'] = node['node_id']
            self.rebuild(entry)
        self.mark_replaced(entry, row)

    def mark_replaced(self, entry, row):
        first = any(e['id'] == row['id'] for e in self.previous)
        entry['replaces'] = dict(id=row['id'], nodeId=manual_node_id(row))
        if first:
            differs = entry['factors'] != row['factors']
            self.audit['manual_replaced'].append(dict(old=row['id'], new=entry['id'], name=row['name'],
                subName=row['subName'], old_factors=row['factors'], new_factors=entry['factors']))
            if differs:
                print(f'[warn] manual factors differ: {row["name"]}-{row["subName"]}- '
                      f'{row["factors"]} -> {entry["factors"]}', file=sys.stderr)

    def pending_manual(self):
        """まだ出力に無い手入力の馬を返す。R2 にあれば R2 の内容で作る。"""
        result = []
        previous = {e['id']: e for e in self.previous}
        for key, row in self.manual.items():
            if key in self.manual_done:
                continue
            record = self.manual_record(row)
            if record:
                entry = self.stallions.build_entry(record, self.hints)
                self.mark_replaced(entry, row)
            elif self.mode == 'daily' and row['id'] in previous:
                continue  # 前回の手入力版がそのまま並んでいる。
            else:
                fields = self.stallions.fields
                entry = fields.entry(dict(node_id=manual_node_id(row), pedigree_id=row['pedigreeId']),
                                     identifier=row['id'], name=row['name'], subname=row['subName'], sex='0',
                                     rare=row['rare'], ability=row['abilityType'], nature='',
                                     category=row['categoryIcon'], factors=list(row['factors']), hints=self.hints)
                if row['id'] not in previous:
                    self.audit['manual_added'].append(dict(id=row['id'], name=row['name'], subName=row['subName']))
            entry['releaseDate'] = row['releaseDate']
            self.manual_done.add(key)
            result.append(entry)
        return result

    def weekly_entry(self, entry):
        self.rebuild(entry)
        identifier = self.id_index.get(self.match_key(entry))
        if identifier and identifier not in self.adopted:
            self.audit['adopted_ids'].append(dict(old=entry['id'], new=identifier))
            entry['id'] = identifier
            self.stallions.fields.attach_game_id(entry)
            self.adopted.add(identifier)
        self.link_manual(entry)

    def carried_entries(self):
        result = []
        for old in self.previous:
            identifier = old['id']
            if not identifier.startswith(('sg', 'bg')) or identifier in self.adopted:
                continue
            is_mare = identifier.startswith('bg')
            source = self.mares if is_mare else self.stallions
            excluded = self.exclusions[int(is_mare)]
            record = source.find_record(identifier[2:]) if source else None
            if is_mare and not self.mares_enabled:
                entry = old
            elif (record is not None and record['active'] and identifier[2:] not in excluded
                  and (is_eligible(source.start_epoch(record), self.as_of) or old.get('replaces'))):
                entry = source.build_entry(record, self.hints)
            else:
                self.audit['dropped'].append(dict(id=identifier, reason='missing, inactive, future or excluded'))
                continue
            if not is_mare:
                self.link_manual(entry)
            result.append(entry)
            self.audit['carried_bg' if is_mare else 'carried_sg'].append(identifier)
        return result + self.pending_manual()

    def pedigree_ids(self, entries):
        touched = set()
        for entry in entries:
            ids = [entry.get('pedigreeId')] + [a.get('pedigreeId') for a in entry['descendants']]
            ids += [self.source.node_pedigree_id(nid) for nid in (entry.get('mares') or [])]
            touched.update(pid for pid in ids if pid is not None)
        return touched

    def finish(self, entries, audit_path):
        self.audit['output_count'] = len(entries)
        if audit_path:
            path = Path(audit_path)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(self.audit, ensure_ascii=False, indent=2) + '\n', encoding='utf-8', newline='\n')
        print(f'mode={self.mode} as_of={self.audit["as_of_jst"]} ' + ' '.join(
            f'{key}={len(self.audit[key])}' for key in ('added', 'carried_sg', 'carried_bg', 'adopted_ids', 'manual_added', 'manual_replaced')))
