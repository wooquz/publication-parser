"""Canonical catalog, fixed title projection, exports and verification."""
import csv
import gzip
import json
import math
import re
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone
from functools import lru_cache
from urllib.parse import quote

from collect import DATA, manifests, replay
from ingest import ROOT, challenge, dump, frozen, key, norm, observation

RESULTS = ROOT/'results'
INPUT = ROOT/'input'
SCHEMA = 'https://kgatlas.example/vocab/'
BASE = 'https://kgatlas.example/id/'
RELATIONS = {'authors':'authoredBy','institutions':'researchInstitution','topics':'hasTopic','venues':'publishedAt'}
TYPES = {'authors':'Author','institutions':'Organization','topics':'Topic','venues':'Venue'}
CATEGORIES = [
    ('Графы и онтологии', r'knowledge graph|ontology|онтологи|граф знаний|linked data'),
    ('Машинное обучение', r'neural network|machine learning|deep learning|language model|нейросет|машинн.{0,6} обучен|языков.{0,6} модел'),
    ('Компьютерные науки', r'comput|algorithm|software|алгоритм|вычислен|программ|графов'),
    ('Математика', r'equation|theorem|математик|теорем|уравнени'),
    ('Физика и оптика', r'quantum|physics|optic|laser|физик|квант|оптик|лазер|дифракц'),
    ('Химия и материалы', r'chemical|polymer|хим|полимер|материал'),
    ('Инженерия и энергетика', r'engineering|энергетик|инженер|машиностроен'),
    ('Земля и экология', r'environment|geology|экологи|геологи|климат'),
    ('Биология и сельское хозяйство', r'biology|agricultur|биологи|сельск|растени|генетик'),
    ('Медицина и здоровье', r'clinical|medicine|patient|клинич|медицин|пациент|лечени'),
    ('Экономика и управление', r'econom|business|экономик|финанс|управлен'),
    ('Общество и право', r'social|society|социал|правов|законодатель'),
    ('История, культура и языки', r'history|linguist|historical|истори|литератур|культур|язык'),
    ('Образование и психология', r'education|psycholog|образован|педагог|психолог')]
FIELD_GROUPS = {
    'Computer Science':'Компьютерные науки', 'Mathematics':'Математика',
    'Physics and Astronomy':'Физика и оптика',
    'Chemistry':'Химия и материалы', 'Materials Science':'Химия и материалы', 'Chemical Engineering':'Химия и материалы',
    'Engineering':'Инженерия и энергетика', 'Energy':'Инженерия и энергетика',
    'Earth and Planetary Sciences':'Земля и экология', 'Environmental Science':'Земля и экология',
    'Agricultural and Biological Sciences':'Биология и сельское хозяйство',
    'Biochemistry, Genetics and Molecular Biology':'Биология и сельское хозяйство',
    'Immunology and Microbiology':'Биология и сельское хозяйство', 'Veterinary':'Биология и сельское хозяйство',
    'Medicine':'Медицина и здоровье', 'Health Professions':'Медицина и здоровье',
    'Nursing':'Медицина и здоровье', 'Dentistry':'Медицина и здоровье', 'Neuroscience':'Медицина и здоровье',
    'Pharmacology, Toxicology and Pharmaceutics':'Медицина и здоровье',
    'Economics, Econometrics and Finance':'Экономика и управление',
    'Business, Management and Accounting':'Экономика и управление', 'Decision Sciences':'Экономика и управление',
    'Social Sciences':'Общество и право', 'Arts and Humanities':'История, культура и языки',
    'Psychology':'Образование и психология'
}
# The same topic keeps its center for every filter and refresh.
ANCHORS = [( .64,-.48),( .64,-.18),( .47, .12),( .17, .70),( .46, .54),
           ( .08, .42),(-.32, .44),(-.64, .22),(-.65,-.35),(-.30,-.24),
           ( .28,-.48),(-.03,-.07),( .25, .17),(-.07,-.60),( .73, .40)]
TOPIC_CENTERS = dict(zip([name for name,_ in CATEGORIES]+['Другие области'], ANCHORS))
PROJECTION = 'topic-anchors-v2'
STOP = set('the an a of on in by use and for from with to using based study new is as для при под над как или это его про использования исследование'.split())

def read(path, default):
    return json.loads(path.read_text(encoding='utf-8')) if path.exists() else default

def canonical(observations):
    records, decisions, ownership = {}, [], {}
    memory = defaultdict(set)
    sources = defaultdict(set)
    order = {'OpenAlex B0':0,'OpenAlex':1,'Crossref':2,'DataCite':3,'DOAJ':4,'HAL':5,
             'Europe PMC':6,'HTML':7,'TXT':8,'Ручной ввод':9}
    latest = defaultdict(list)
    for row in observations:
        if row.get('title'):
            latest[row['source'],row['sid']].append(row)
    current = [history[-1] for history in latest.values()]
    for row in current:
        if row['doi']:
            memory[norm(row['title']),row['year']].add(row['doi'])
        if row['source'] in ('OpenAlex','OpenAlex B0') and row['doi']:
            sources[row['sid']].add(row['doi'])
    ordered = sorted(current,key=lambda r:(order.get(r['source'],99),r['sid']))
    for row in ordered:
        title_key = norm(row['title']),row['year']
        claimed = row['doi']
        possible = memory[title_key]
        stable = sources[row['sid']] if row['source'] in ('OpenAlex','OpenAlex B0') else set()
        if claimed:
            docid = 'doi:'+claimed
            why = 'Нормализованный DOI'
            status = 'confirmed'
        elif len(stable)==1:
            docid = 'doi:'+next(iter(stable))
            why = 'Один идентификатор OpenAlex'
            status = 'confirmed'
        elif len(possible)==1 and row['year'] and row['source'] in ('TXT','HTML') and len(title_key[0])>=24:
            docid = 'doi:'+next(iter(possible))
            why = 'Точное длинное название и год учебного списка, единственный DOI'
            status = 'confirmed'
        else:
            family = 'OpenAlex' if row['source']=='OpenAlex B0' else row['source']
            docid = 'work:'+key(family,row['sid'])
            status = 'ambiguous' if possible else 'unresolved'
            why = 'Кандидат с совпадающим названием требует подтверждения' if possible else 'У исходной записи отсутствует DOI'
        if len(possible)>1:
            decisions.append(dict(record=row['sid'],source=row['source'],status='ambiguous' if not claimed else 'rejected',
                                  reason='Разные DOI при одинаковом названии и годе. Автоматическое объединение запрещено.',
                                  candidates=sorted(possible)))
        elif status=='ambiguous' or docid in records or (not claimed and status=='confirmed'):
            decisions.append(dict(record=row['sid'],source=row['source'],status=status,reason=why,id=docid))
        ownership[row['source'],row['sid']] = docid
        entry = records.setdefault(docid,dict(id=docid,title=row['title'],year=row['year'],
                                            doi=docid[4:] if docid.startswith('doi:') else '',language='',kind='',
                                            observations=[], sources=[], conflicts={}, relations={}))
        history = latest[row['source'],row['sid']]
        refs = sorted({old['evidence'] for old in history if old.get('evidence')})
        obs = {k:v for k,v in row.items() if k not in {*RELATIONS,'citations','citations_oa','versions'}}
        times = [old['observed_at'] for old in history if old.get('observed_at')]
        if times:
            obs['first_seen'] = min(times)
        if refs:
            obs['responses']=refs
        entry['observations'].append(obs)
        for field in ('year','kind','language'):
            if not entry[field]:
                entry[field]=row.get(field) or (None if field=='year' else '')
        if not entry['language'] and re.search(r'[а-яё]{3}',row['title'],re.I):
            entry['language']='ru'
    for entry in records.values():
        entry['sources'] = sorted({o['source'] for o in entry['observations']})
        observed = [o.get('first_seen') for o in entry['observations']]
        # A later network match must not make an older imported entry look new.
        entry['first_seen'] = min(observed) if all(observed) else None
        for field in ('title','year','kind','language'):
            values = list(dict.fromkeys(o[field] for o in entry['observations'] if o.get(field)))
            if len(values)>1:
                entry['conflicts'][field]=values
    for row in ordered:
        item=records[ownership[row['source'],row['sid']]]
        source = {'source':row['source'],'sid':row['sid'],'url':row.get('url',''),'evidence':row.get('evidence','') or row.get('fragment','')}
        candidates = [(RELATIONS[field],TYPES[field],nameid,label) for field in RELATIONS
                      for nameid,label in row.get(field,[]) if nameid and label]
        candidates += [('cites','Publication','doi:'+d,records['doi:'+d]['title'])
                       for d in row.get('citations',[]) if 'doi:'+d in records and 'doi:'+d!=item['id']]
        candidates += [('cites','Publication',target,records[target]['title'])
                       for sid in row.get('citations_oa',[]) if (target:=ownership.get(('OpenAlex',sid),ownership.get(('OpenAlex B0',sid))))
                       and target!=item['id']]
        candidates += [(kind,'Publication','doi:'+d,records['doi:'+d]['title']) for kind,d in row.get('versions',[])
                       if 'doi:'+d in records and 'doi:'+d!=item['id']]
        candidates += [('hasVersion','Version','record:'+key(item['id'],row['kind']),row['kind'])] if row.get('kind') else []
        for relation, clazz, target, label in candidates:
            if clazz not in ('Publication','Version'):
                family = 'OpenAlex' if row['source'] in ('OpenAlex','OpenAlex B0') else row['source']
                target = clazz.lower()+':'+family+':'+target
            item['relations'].setdefault((relation,target),dict(type=relation,target=target,clazz=clazz,label=label,evidence=[]))['evidence'].append(source)
    return records, decisions

def apply_corrections(records, corrections):
    log=[]
    for identifier, change in sorted(corrections.items()):
        if identifier not in records:
            continue
        item=records[identifier]
        for field in ('title','year'):
            if field in change:
                item[field]=change[field]
        for field in ('authors','institutions'):
            if field not in change:
                continue
            relation=RELATIONS[field]
            item['relations']={k:v for k,v in item['relations'].items() if k[0]!=relation}
            for label in change[field]:
                target=TYPES[field].lower()+':manual:'+key(identifier,label)
                item['relations'][relation,target]=dict(type=relation,target=target,clazz=TYPES[field],label=label,
                    evidence=[dict(source='Ручная проверка',sid=identifier,url='data/corrections.json',evidence=change['reason'])])
        log.append(dict(id=identifier,status='confirmed',reason=change['reason'],fields=sorted(k for k in change if k!='reason')))
    return log

def topic_assignment(item):
    title=norm(item['title'])
    for name,pattern in CATEGORIES[:2]:
        if re.search(pattern,title):
            return name, 'По ключевым словам в заголовке'
    for obs in item.get('observations',[]):
        field=obs.get('field')
        if category:=FIELD_GROUPS.get(field):
            return category, f'Область из OpenAlex · {field}'
    for name,pattern in CATEGORIES[2:]:
        if re.search(pattern,title):
            return name, 'По ключевым словам в заголовке'
    return 'Другие области', 'Нет достаточных метаданных или ключевых слов для определения области'

def group(item):
    return topic_assignment(item)[0]

def publication_date(item):
    for obs in item['observations']:
        value=obs.get('published','')
        if len(value) not in (4,7,10) or (item['year'] and value[:4]!=str(item['year'])):
            continue
        try:
            date.fromisoformat(value if len(value)==10 else value+'-01' if len(value)==7 else value+'-01-01')
        except ValueError:
            continue
        return value
    return ''


@lru_cache(maxsize=50000)
def direction(term,axis):
    return (int(key(term,axis)[:8],16)/0xffffffff)*2-1

def coordinates(item):
    words=[w for w in norm(item['title']).split() if w not in STOP and len(w)>2]
    grams=set(words+[w[i:i+3] for w in words for i in range(len(w)-2)])
    center=TOPIC_CENTERS[item['group']]
    offsets=[sum(direction(g,axis) for g in sorted(grams))/math.sqrt(max(1,len(grams))) for axis in (0,1)]
    radius=math.hypot(*offsets)
    scale=.44*math.tanh(radius)/radius if radius else 0
    return [round(mid+off*scale+direction(item['id'],axis)*.026,4)
            for axis,(mid,off) in enumerate(zip(center,offsets))]

def compact(item):
    return {k:item[k] for k in ('id','title','year','published','first_seen','doi','language','kind','group','x','y','sources')} | {
        'source_url':next((o['url'] for o in item['observations'] if o.get('url','').startswith('https://')),''),
        'institutions':sorted({e['label'] for e in item['relations'].values() if e['type']=='researchInstitution'}),
        'topics':sorted({e['label'] for e in item['relations'].values() if e['type']=='hasTopic'})} | (
        {'ai':True} if item.get('ai') else {})

def write_csv(path, records):
    with path.open('w',encoding='utf-8-sig',newline='') as handle:
        fields=['id','title','year','doi','language','sources','provenance','missing','conflicts']
        writer=csv.DictWriter(handle,fieldnames=fields)
        writer.writeheader()
        for item in records.values():
            writer.writerow({k:item[k] for k in fields[:5]} | dict(sources='; '.join(item['sources']),
               provenance=json.dumps(item['observations'],ensure_ascii=False),conflicts=json.dumps(item['conflicts'],ensure_ascii=False),
               missing='; '.join(k for k in ('doi','year') if not item[k])+(' | authors' if not any(k[0]=='authoredBy' for k in item['relations']) else '')))

def base_run():
    source=list(challenge(INPUT/'challenge'))
    records, decisions=canonical(source)
    folder=RESULTS/'2A'
    folder.mkdir(parents=True,exist_ok=True)
    write_csv(folder/'summary.csv',records)
    dump(folder/'observations.json',source)
    dump(folder/'duplicates.json',dict(input=len(source),unique=len(records),merged=len(source)-len(records),decisions=decisions))
    return records

def snapshots(active, runs, decisions, folder):
    current={k:{'title':v['title'],'year':v['year'],'language':v['language'],'sources':v['sources'],
                'published':v.get('published',''),'conflicts':v['conflicts'],'relations':sorted((r,t) for r,t in v['relations'])} for k,v in active.items()}
    snapshot={'version':key(current,decisions,PROJECTION),'records':current,'decisions':decisions,
              'projection':PROJECTION,'run':runs[-1]['id'] if runs else None}
    previous=read(folder/'snapshot.json',{})
    if previous.get('version')==snapshot['version'] and previous.get('run')==snapshot['run']:
        return read(folder/'diff.json',{})
    before={k:({'published':''}|v) for k,v in previous.get('records',{}).items()}
    additions=[dict(id=k,title=current[k]['title']) for k in sorted(current.keys()-before.keys())]
    removed=[dict(id=k,title=before[k]['title']) for k in sorted(before.keys()-current.keys())]
    changed=[dict(id=k,title=current[k]['title'],fields={f:{'before':before[k].get(f),'after':value} for f,value in current[k].items() if
             json.dumps(before[k].get(f),sort_keys=True)!=json.dumps(value,sort_keys=True)})
             for k in current.keys()&before.keys() if json.dumps(before[k],sort_keys=True)!=json.dumps(current[k],sort_keys=True)]
    absent=[]
    def signature(m):
        return json.dumps(m['input'],sort_keys=True)
    if len(runs)>=2:
        after=runs[-1]
        earlier=next((m for m in reversed(runs[:-1]) if signature(m)==signature(after)),None)
        if earlier:
            groups=defaultdict(set)
            for item in active.values():
                for obs in item['observations']:
                    for response in obs.get('responses',[]):
                        groups[response.split('/')[0],obs['source']].add(item['id'])
            for source in after['sources'].keys()-after['errors'].keys()-earlier['errors'].keys():
                for identifier in sorted(groups[earlier['id'],source]-groups[after['id'],source]):
                    absent.append(dict(id=identifier,source=source,title=current[identifier]['title']))
    decision_ids=lambda items:{json.dumps(x,ensure_ascii=False,sort_keys=True) for x in items}
    diff=dict(before=previous.get('version'),after=snapshot['version'],added=additions,changed=sorted(changed,key=lambda x:x['id']),
        removed=removed,not_returned=absent,revised=[json.loads(x) for x in sorted(decision_ids(decisions)-decision_ids(previous.get('decisions',[])))],
        projection=snapshot['projection'])
    if previous:
        dump(folder/'previous_snapshot.json',previous)
    dump(folder/'snapshot.json',snapshot)
    dump(folder/'diff.json',diff)
    return diff

def consortium(records, topic_ids, year_min=None, year_max=None, organizations=None, minimum=1):
    pool=defaultdict(lambda:defaultdict(set))
    labels={}
    for item in records.values():
        if year_min and (item['year'] or 0)<year_min or year_max and (item['year'] or 9999)>year_max:
            continue
        topics={e['target'].rsplit(':',1)[-1] for e in item['relations'].values() if e['type']=='hasTopic'}
        for e in item['relations'].values():
            if e['type']!='researchInstitution':
                continue
            sid=e['target'].rsplit(':',1)[-1]
            if organizations is not None and sid not in organizations:
                continue
            target=organizations.get(sid,sid) if organizations else e['target']
            labels[target]=e['label']
            for topic in topics.intersection(topic_ids):
                pool[target][topic].add(item['id'])
    selection=[]
    uncovered=set(topic_ids)
    while pool and len(selection)<3:
        def score(identifier):
            topics=pool[identifier]
            covering={t for t,works in topics.items() if len(works)>=minimum}
            return (-len(covering&uncovered),-len(covering),-sum(map(len,topics.values())),identifier)
        identifier=min(pool,key=score)
        topics=pool.pop(identifier)
        qualifying={t:sorted(w) for t,w in topics.items() if len(w)>=minimum}
        if not qualifying:
            break
        uncovered.difference_update(qualifying)
        selection.append(dict(id=identifier,name=labels[identifier],topics=qualifying))
    return dict(status='covered' if len(selection)==3 and not uncovered else 'insufficient_evidence',
                selected=selection, uncovered=sorted(uncovered))

def check(records, runs):
    items=list(records.values())
    run_ids={r['id'] for r in runs}
    checks = {
        'unique_publication_ids':len({w['id'] for w in items})==len(items),
        'unique_nonempty_dois':sum(bool(w['doi']) for w in items)==len({w['doi'] for w in items if w['doi']}),
        'canonical_doi_ids':all(w['id']=='doi:'+w['doi'] for w in items if w['doi']),
        'titles_present':all(w['title'].strip() for w in items),
        'years_in_range':all(w['year'] is None or 1200<=w['year']<=2100 for w in items),
        'observations_present':all(w['observations'] for w in items),
        'edge_evidence_present':all(e['evidence'] and all(row['url'] for row in e['evidence']) for w in items for e in w['relations'].values()),
        'publication_targets_exist':all(e['target'] in records for w in items for e in w['relations'].values() if e['clazz']=='Publication'),
        'no_graph_self_edges':all(e['target']!=w['id'] for w in items for e in w['relations'].values()),
        'run_present_for_network':all(o.get('run') in run_ids for w in items for o in w['observations'] if o.get('evidence')),
    }
    return checks

def export_rdf(path, records, runs):
    def uri(identifier):
        return '<'+BASE+quote(identifier,safe='')+'>'
    def literal(val):
        return json.dumps(str(val),ensure_ascii=False)
    def prop(name):
        return '<'+SCHEMA+name+'>'
    rdf='http://www.w3.org/1999/02/22-rdf-syntax-ns#'
    def emit(s,p,o):
        handle.write(f'{s} {p} {o} .\n')
    seen=set()
    with gzip.open(path,'wt',encoding='utf-8',compresslevel=5) as handle:
        def entity(identifier,clazz,label=None):
            subject=uri(identifier)
            if identifier not in seen:
                emit(subject,'<'+rdf+'type>',prop(clazz))
                if label:
                    emit(subject,'<http://www.w3.org/2000/01/rdf-schema#label>',literal(label))
                seen.add(identifier)
            return subject
        for run in runs:
            subject=entity('run:'+run['id'],'CollectionRun',run['id'])
            emit(subject,prop('runStatus'),literal(run['status']))
        for item in records.values():
            subject=entity(item['id'],'Publication',item['title'])
            if item['doi']:
                emit(subject,prop('doi'),literal(item['doi']))
            if item['year']:
                emit(subject,prop('year'),f'"{item["year"]}"^^<http://www.w3.org/2001/XMLSchema#integer>')
            row_ids={}
            for obs in item['observations']:
                rowkey='obs:'+key(obs['source'],obs['sid'])
                evidence=entity(rowkey,'Observation',obs['sid'])
                source=entity('source:'+obs['source'],'Source',obs['source'])
                emit(subject,prop('hasObservation'),evidence)
                emit(evidence,prop('fromSource'),source)
                emit(evidence,prop('sourceLocator'),literal(obs.get('url','')))
                if obs.get('run'):
                    emit(evidence,prop('duringRun'),uri('run:'+obs['run']))
            has_author=any(e['clazz']=='Author' for e in item['relations'].values())
            published_venue=any(e['clazz']=='Venue' for e in item['relations'].values())
            if has_author:
                emit(subject,'<'+rdf+'type>',prop('AuthoredPublication'))
            if published_venue:
                emit(subject,'<'+rdf+'type>',prop('VenuePublication'))
            for edge in item['relations'].values():
                target=entity(edge['target'],edge['clazz'],edge['label'])
                predicate=prop(edge['type'])
                emit(subject,predicate,target)
                assertion=entity('edge:'+key(item['id'],edge['type'],edge['target']),'Assertion')
                emit(assertion,'<'+rdf+'subject>',subject)
                emit(assertion,'<'+rdf+'predicate>',predicate)
                emit(assertion,'<'+rdf+'object>',target)
                for obs in edge['evidence']:
                    rowkey='obs:'+key(obs['source'],obs['sid'])
                    evidence=entity(rowkey,'Observation',obs['sid'])
                    if obs['source']=='Ручная проверка' and rowkey not in row_ids:
                        emit(evidence,prop('fromSource'),entity('source:'+obs['source'],'Source',obs['source']))
                        emit(evidence,prop('sourceLocator'),literal(obs['url']))
                        row_ids[rowkey]=True
                    emit(assertion,prop('supportedBy'),evidence)

def verified_versions(folder):
    for pair in read(folder/'version_evidence.json',[]):
        manuscript='10.48550/arxiv.'+pair['preprint']
        yield observation('arXiv',pair['preprint'],pair['title'],pair['year'],manuscript,kind='preprint',
                          url='https://arxiv.org/abs/'+pair['preprint'],fragment=pair['proof'],
                          versions=[['is-preprint-of',pair['published']]])
        yield observation('Сверка издателя',pair['published'],pair['title'],pair['published_year'],pair['published'],
                          url='https://doi.org/'+pair['published'],fragment=pair['proof'],
                          versions=[['has-preprint',manuscript]])

def build(include_live=True, folder=DATA, out=RESULTS, make_rdf=True, persist=True, supplemental=()):
    seed=list(challenge(INPUT/'challenge'))
    b0=list(frozen(INPUT/'openalex'))
    manual=read(folder/'manual.json',[])
    incoming=seed+b0
    runs=[]
    if include_live:
        incoming+=list(replay(folder))+list(verified_versions(folder))+manual
        runs=manifests(folder)
        for extra in supplemental:
            incoming+=list(replay(extra, settled_only=True))
            runs+= [run for run in manifests(extra) if run['status']!='running']
        runs.sort(key=lambda run:run['started'])
    records, decisions=canonical(incoming)
    decisions+=apply_corrections(records,read(folder/'corrections.json',{}) if include_live else {})
    ai_runs = {run['id'] for run in runs if run['input']['mode']=='recent-ai'}
    for item in records.values():
        if any(obs.get('run') in ai_runs for obs in item['observations']):
            item['ai'] = True
        item['published']=publication_date(item)
        item['group'],item['group_basis']=topic_assignment(item)
        item['x'],item['y']=coordinates(item)
    metrics=dict(input=len(incoming),distinct_observations=len({(r['source'],r['sid']) for r in incoming}),
                 unique=len(records),merged=len(incoming)-len(records),
                 russian=sum(w['language']=='ru' for w in records.values()),
                 english=sum(w['language']=='en' for w in records.values()),
                 sourced=sum(bool(w['observations']) for w in records.values()),
                 live_observed=len({(r['source'],r['sid']) for r in incoming if r.get('run')}),
                 live_crossref_openalex=sum({'Crossref','OpenAlex'}.issubset(w['sources']) for w in records.values()),
                 authored=sum(any(e['clazz']=='Author' for e in w['relations'].values()) for w in records.values()),
                 venue=sum(any(e['clazz']=='Venue' for e in w['relations'].values()) for w in records.values()),
                 source_counts=dict(Counter(r['source'] for r in incoming if r.get('run'))))
    today=datetime.now(timezone(timedelta(hours=3))).date()
    cutoff=(today-timedelta(days=89)).isoformat()
    exact=[w for w in records.values() if len(w['published'])==10 and cutoff<=w['published']<=today.isoformat()]
    this_year=[w for w in records.values() if w['year']==today.year and
               (len(w['published'])!=10 or w['published']<=today.isoformat())]
    metrics['freshness']=dict(as_of=today.isoformat(),year=today.year,year_count=len(this_year),
                              year_ru=sum(w['language']=='ru' for w in this_year),
                              days_90=len(exact),days_90_ru=sum(w['language']=='ru' for w in exact),
                              days_7=sum(w['published']>=(today-timedelta(days=6)).isoformat() for w in exact),
                              today_count=sum(w['published']==today.isoformat() for w in exact),
                              newest=max((w['published'] for w in exact),default=None))
    checks = check(records,runs)
    if not all(checks.values()):
        raise ValueError(f'Проверки целостности: {checks}')
    diff=snapshots(records,runs,decisions,out) if persist else {}
    if persist:
        dump(out/'metrics.json',metrics)
        dump(out/'checks.json',checks)
        if make_rdf:
            export_rdf(out/'graph.nt.gz',records,runs)
    return dict(records=records, catalog=[compact(w) for w in records.values()], metrics=metrics, runs=runs,diff=diff,checks=checks)

def detail(item, records):
    result={k:v for k,v in item.items() if k!='relations'}
    edges=list(item['relations'].values())
    order={'authoredBy':0,'researchInstitution':1,'hasTopic':2,'hasVersion':3,'publishedAt':4,'cites':9}
    result['relations']=sorted(edges,key=lambda v:(order.get(v['type'],5),v['label']))
    words=set(norm(item['title']).split())-STOP
    if len(words)>=3:
        candidates=[]
        for other in records.values():
            if other['id']==item['id'] or item['group']!=other['group']:
                continue
            terms=set(norm(other['title']).split())-STOP
            score=len(terms&words)/len(terms|words)
            if score>=.43:
                candidates.append((score,other['id'],other['title']))
        result['similar']=[dict(score=round(score,2),id=i,title=t) for score,i,t in sorted(candidates,reverse=True)[:5]]
    return result
