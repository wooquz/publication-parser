"""Public metadata adapters, raw response journal and resumable collection."""
import hashlib
import json
import os
import re
import time
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen
from uuid import uuid4

from ingest import ROOT, VERSION, doi, dump, key, norm, observation
from sources_extra import LANGUAGE, NORMALIZERS, PAGINATORS, RECENT, URLS as EXTRA_URLS, cyrillic, in_scope, named

DATA = ROOT/'data'
URLS = {
    'Crossref': 'https://api.crossref.org',
    'OpenAlex': 'https://api.openalex.org',
    **EXTRA_URLS,
}
SOURCES = tuple(URLS)
MODES = ('topic','doi','author','ru','recent','recent-en','recent-all','recent-ai')
AI_OPENALEX_FILTER = 'primary_topic.subfield.id:1702,is_retracted:false,primary_location.source.is_core:true'
OPENALEX_FIELDS = ('id,doi,display_name,publication_year,publication_date,publication_date_precision,language,type,'
                   'authorships,primary_location,best_oa_location,topics,referenced_works')
JOURNALS = ('0134-2452','0236-235X','1992-2264','0002-3264','0374-0641','0869-5652','0044-457X',
            '0032-874X','2307-3489','0869-5873','0869-6802','0368-4814','1995-2732','0869-6047')

def stamp():
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds')

def normalize(source, payload, evidence):
    if source == 'Crossref':
        message = payload['message']
        items = message.get('items', [message])
        for item in items:
            title = next(iter(item.get('title', [])), '')
            identifier = doi(item.get('DOI'))
            if not title or not identifier:
                continue
            authors = [[a.get('ORCID','').rsplit('/',1)[-1],
                        a.get('name') or ' '.join(filter(None,[a.get('given'),a.get('family')]))]
                       for a in item.get('author', [])]
            affiliations = {a['name'] for p in item.get('author', []) for a in p.get('affiliation', []) if a.get('name')}
            parts = (item.get('published') or {}).get('date-parts', [[]])[0]
            year = parts[0] if parts else None
            published = '-'.join(f'{part:02d}' for part in parts) if parts and all(isinstance(part,int) for part in parts) else ''
            venue = next(iter(item.get('container-title', [])), '')
            versions = [[kind, doi(link.get('id'))] for kind, links in item.get('relation', {}).items()
                        if kind in ('is-preprint-of','has-preprint','is-version-of','has-version')
                        for link in links if link.get('id-type') == 'doi' and doi(link.get('id'))]
            yield observation(source, identifier, title, year, identifier,
                              url='https://doi.org/'+quote(identifier,safe='/'), evidence=evidence, published=published,
                              kind=item.get('type',''), language=item.get('language') or ('ru' if cyrillic(title) else ''),
                              authors=[[a or key(identifier,b),b] for a,b in authors if b],
                              institutions=[named(label) for label in sorted(affiliations)],
                              venues=[named(venue,next(iter(item.get('ISSN',[])),''))] if venue else [],
                              topics=[named(label) for label in item.get('subject', []) if label],
                              citations=sorted({doi(r.get('DOI')) for r in item.get('reference',[]) if doi(r.get('DOI'))}),
                              versions=versions)
    elif source == 'OpenAlex':
        for item in payload.get('results', [payload]):
            if not item.get('id') or not item.get('display_name'):
                continue
            authors = [[author['id'].rsplit('/',1)[-1],author['display_name']] for author in
                       (record['author'] for record in item.get('authorships',[])) if author.get('id') and author.get('display_name')]
            institutions = {tuple(named(org['display_name'],org['id'].rsplit('/',1)[-1]))
                            for rec in item.get('authorships',[]) for org in rec.get('institutions',[]) if org.get('id') and org.get('display_name')}
            location = item.get('primary_location') or {}
            open_location = item.get('best_oa_location') or {}
            venue = location.get('source') or {}
            published = item.get('publication_date') or ''
            precision = item.get('publication_date_precision')
            if precision == 'year':
                published = published[:4]
            elif precision == 'month':
                published = published[:7]
            field = ((item.get('topics') or [{}])[0].get('field') or {}).get('display_name','')
            yield observation(source,item['id'].rsplit('/',1)[-1],item['display_name'],item.get('publication_year'),item.get('doi'),
                              url=item['id'], evidence=evidence, kind=item.get('type',''),language=item.get('language') or '',
                              published=published, field=field,
                              landing=location.get('landing_page_url') or '',
                              full_text=open_location.get('pdf_url') or open_location.get('landing_page_url') or '',
                              authors=authors, institutions=sorted(institutions),
                              venues=[named(venue['display_name'],venue['id'].rsplit('/',1)[-1])] if venue.get('id') and venue.get('display_name') else [],
                              topics=[named(t['display_name'],t['id'].rsplit('/',1)[-1]) for t in item.get('topics',[]) if t.get('display_name')],
                              citations_oa=[uri.rsplit('/',1)[-1] for uri in item.get('referenced_works',[])])
    else:
        for item in NORMALIZERS[source](payload):
            yield dict(item, evidence=evidence)


def request(source, path, params):
    headers = {'User-Agent':'KGAtlas/1.0 (academic metadata, sequential requests)', 'Accept':'application/json'}
    token = os.environ.get('OPENALEX_API_KEY')
    if source == 'OpenAlex' and token:
        headers['Authorization'] = 'Bearer '+token
    repeats = 0
    while True:
        try:
            with urlopen(Request(URLS[source]+path+'?'+urlencode(params),headers=headers),timeout=14) as response:
                return response.read()
        except HTTPError as exc:
            if exc.code not in {429,500,502,503,504} or repeats >= 2:
                raise
            delay = exc.headers.get('Retry-After','')
            try:
                delay = int(delay) if delay.isdigit() else (parsedate_to_datetime(delay)-datetime.now(timezone.utc)).total_seconds()
            except (TypeError,ValueError):
                delay = 2**repeats
            if delay > 45:
                raise
            time.sleep(max(1,delay))
        except (URLError,TimeoutError):
            if repeats >= 1:
                raise
            time.sleep(2)
        repeats += 1

def replay(folder=DATA, *, settled_only=False):
    for runfile in sorted((folder/'raw').glob('*/manifest.json')):
        manifest = json.loads(runfile.read_text())
        if settled_only and manifest['status']=='running':
            continue
        kept = {}
        for entry in manifest['responses'].values():
            path = runfile.parent/entry['file']
            raw = path.read_bytes()
            if hashlib.sha256(raw).hexdigest() != entry['sha256']:
                raise ValueError(f'Некорректный SHA-256: {path}')
            evidence = f'{runfile.parent.name}/{entry["file"]}'
            source = entry['source']
            mode = manifest['input']['mode']
            through = collection_day(manifest)
            for item in normalize(source,json.loads(raw),evidence):
                if source in NORMALIZERS and 'sources' in manifest['input']:
                    apply_source_language(item,mode)
                    if kept.get(source,0) >= manifest['input']['limit'] or not in_scope(item,mode,through):
                        continue
                elif mode in RECENT | {'ru'}:
                    max_items=manifest['input']['limit']
                    if source=='Crossref' and mode in ('ru','recent'):
                        max_items=min(220,max_items)
                        if item.get('language')!='ru':
                            continue
                    if source in ('OpenAlex','Crossref') and kept.get(source,0)>=max_items:
                        continue
                kept[source]=kept.get(source,0)+1
                yield {**item,'run':runfile.parent.name,'observed_at':entry.get('fetched')}

def manifests(folder=DATA):
    return [json.loads(p.read_text()) for p in sorted((folder/'raw').glob('*/manifest.json'))]

def collection_day(manifest):
    if end := manifest['input'].get('until'):
        return datetime.fromisoformat(end).date()
    return datetime.fromisoformat(manifest['started']).astimezone(timezone(timedelta(hours=3))).date()

def apply_source_language(item,mode):
    if item['source']=='Europe PMC' and not item['language'] and mode in LANGUAGE:
        item['language']=LANGUAGE[mode]

def collect(query, mode='topic', limit=200, resume=False, progress=lambda m:None, folder=DATA,
            fetch=request, include_europe=True, sources=None, until=None):
    query = query.strip()
    if not query and mode not in RECENT | {'ru', 'recent-ai'}:
        query = 'knowledge graph'
    signature = dict(query=query,mode=mode,limit=limit)
    if sources is not None:
        unknown = set(sources)-set(SOURCES)
        if unknown:
            raise ValueError(f'Неизвестные источники: {sorted(unknown)}')
        signature['sources'] = [source for source in SOURCES if source in sources]
    if until is not None:
        signature['until'] = until.isoformat()
    unfinished = [m for m in manifests(folder) if m['input']==signature and m['status']!='complete']
    manifest = unfinished[-1] if resume and unfinished else dict(
        id=stamp().replace(':','-')+'-'+uuid4().hex[:8], input=signature, started=stamp(), status='running',
        responses={}, errors={}, sources={}, processor=VERSION)
    run = folder/'raw'/manifest['id']
    run.mkdir(parents=True,exist_ok=True)
    file = run/'manifest.json'
    manifest.update(status='running',errors={})
    dump(file,manifest)

    def get(source,path,params,page_number=None):
        rid = key(source,path,params) if page_number is None else key(source,path,params,page_number)
        existing = manifest['responses'].get(rid)
        if existing:
            saved = (run/existing['file']).read_bytes()
            if hashlib.sha256(saved).hexdigest() != existing['sha256']:
                raise ValueError(f'Повреждён ответ {rid}')
            return json.loads(saved)
        raw = fetch(source,path,params)
        payload = json.loads(raw)
        rawfile = run/f'{rid}.json'
        temporary = rawfile.with_suffix('.tmp')
        temporary.write_bytes(raw)
        temporary.replace(rawfile)
        manifest['responses'][rid] = dict(source=source,path=path,params=params,file=rawfile.name,
                                          fetched=stamp(),sha256=hashlib.sha256(raw).hexdigest(),processor=VERSION)
        dump(file,manifest)
        progress(f'{source} · получено ответов: {len(manifest["responses"])}')
        if fetch is request:
            time.sleep(.28)
        return payload

    obtained = {}
    through = until or collection_day(manifest)
    since = (through-timedelta(days=365)).isoformat()
    def crossref():
        if mode=='doi':
            for value in dict.fromkeys(doi(x) for x in re.split(r'[\n,]+',query)):
                if value:
                    payload = get('Crossref','/works/'+quote(value,safe=''),{})
                    yield payload['message']
            return
        journals = JOURNALS if mode in ('ru','recent') else (None,)
        total = 0
        cross_limit = min(limit,220) if mode in ('ru','recent') else limit
        for journal in journals:
            cursor = '*'
            path = f'/journals/{journal}/works' if journal else '/works'
            page_number=0
            while total < cross_limit:
                page_number+=1
                if page_number>80:
                    break
                params = {'rows':min(350 if journal else 200,cross_limit-total),'cursor':cursor,'sort':'deposited','order':'desc',
                          'filter':'type:journal-article,from-pub-date:1990-01-01,until-pub-date:'+manifest['started'][:10]}
                if mode in RECENT:
                    params['filter'] = f'type:journal-article,from-pub-date:{since},until-pub-date:{through}'
                    if query:
                        params['query.bibliographic'] = query
                if mode=='recent-all':
                    params.update(sort='deposited',order='desc')
                    params['filter']=f'type:journal-article,from-pub-date:{through-timedelta(days=89)},until-pub-date:{through}'
                    params['select']='DOI,title,author,container-title,ISSN,type,published,subject,reference,relation'
                elif not journal:
                    params['query.author' if mode=='author' else 'query.bibliographic'] = query
                    params['sort'] = 'score'
                    params.pop('order')
                try:
                    page = get('Crossref',path,params,page_number if mode=='recent-all' else None)['message']
                except HTTPError as exc:
                    if journal and exc.code==404:
                        break
                    raise
                items = page['items']
                if not items:
                    break
                for item in items:
                    if journal:
                        title=next(iter(item.get('title',[])),'')
                        if not doi(item.get('DOI')) or not title or (item.get('language') or ('ru' if cyrillic(title) else ''))!='ru':
                            continue
                    if total==cross_limit:
                        break
                    if mode=='recent-all' and (not doi(item.get('DOI')) or not next(iter(item.get('title',[])),'')):
                        continue
                    total += 1
                    yield item
                following = page.get('next-cursor')
                if not following or (following == cursor and mode!='recent-all') or len(items)<params['rows']:
                    break
                cursor = following

    def openalex():
        select=OPENALEX_FIELDS
        if mode in RECENT | {'ru', 'recent-ai'}:
            amount = 0
            for number in range(1, (limit+199)//200+1):
                size = min(200,limit)  # Keep the page size fixed so offsets are stable.
                lang = LANGUAGE.get(mode)
                filters = f'language:{lang},type:article' if lang else 'type:article'
                params = {'filter':filters,'per_page':size,'page':number,'sort':'cited_by_count:desc','select':select}
                if mode in RECENT or mode=='recent-ai':
                    if mode=='recent-ai':
                        params['filter'] = AI_OPENALEX_FILTER
                    params['filter'] += f',from_publication_date:{since},to_publication_date:{through}'
                    params['sort'] = 'publication_date:desc'
                    if query:
                        params['search'] = query
                result = get('OpenAlex','/works',params)['results']
                yield from result[:limit-amount]
                amount += len(result)
                if len(result)<size:
                    break
            return
        identifiers = list(dict.fromkeys([doi(x.get('DOI')) for x in obtained.get('Crossref',[]) if doi(x.get('DOI'))]))[:100]
        if mode=='doi':
            identifiers = list(dict.fromkeys([doi(x) for x in re.split(r'[\n,]+',query) if doi(x)]))
        if identifiers:
            for start in range(0,len(identifiers),25):
                batch = identifiers[start:start+25]
                yield from get('OpenAlex','/works',{'filter':'doi:'+'|'.join('https://doi.org/'+d for d in batch),
                                                    'per_page':len(batch),'select':select})['results']
        if mode in ('doi','ru'):
            return
        params = {'search':query,'select':select,'per_page':min(100,limit)}
        if mode=='author':
            authors = get('OpenAlex','/authors',{'search':query,'per_page':5})['results']
            if not authors:
                return
            params.pop('search')
            params['filter']='author.id:'+'|'.join(a['id'].rsplit('/',1)[-1] for a in authors)
        yield from get('OpenAlex','/works',params)['results']

    def europe():
        if mode == 'ru':
            search = 'LANG:rus AND HAS_DOI:Y'
        elif mode == 'doi':
            search = ' OR '.join(f'DOI:"{doi(x)}"' for x in re.split(r'[\n,]+',query) if doi(x))
        elif mode == 'author':
            search = 'AUTH:"'+query.replace('"','')+'"'
        else:
            search = 'TITLE_ABS:"'+query.replace('"','')+'"'
        if not search:
            return
        page = get('Europe PMC','/search',{'query':search,'format':'json','resultType':'core','pageSize':min(100,limit)})
        yield from page.get('resultList',{}).get('result',[])

    def extra(source):
        phrase=query.replace('"',' ').replace(chr(92),' ').strip()
        if mode=='doi':
            phrase=tuple(dict.fromkeys(value for piece in re.split(r'[\n,]+',query) if (value:=doi(piece))))
            if not phrase:
                return
        emitted=0
        for payload in PAGINATORS[source](get,mode,phrase,through):
            for record in NORMALIZERS[source](payload):
                apply_source_language(record,mode)
                if not in_scope(record,mode,through):
                    continue
                yield record
                emitted+=1
                if emitted==limit:
                    return

    adapters = [('Crossref',crossref),('OpenAlex',openalex)]
    if mode=='recent-ai':
        if sources is not None and 'OpenAlex' not in sources:
            raise ValueError('Для режима «Свежие по ИИ» включите OpenAlex.')
        adapters = [('OpenAlex',openalex)]
        sources = ['OpenAlex']
    elif mode=='recent-en':
        adapters = [('OpenAlex',openalex)]
    elif mode in ('ru','recent'):
        adapters.reverse()
    if sources is None:
        if include_europe and mode!='recent-en':
            adapters.append(('Europe PMC',europe))
    else:
        adapters = [(source,adapter) for source,adapter in adapters if source in sources]
        adapters.extend((source,lambda source=source:extra(source)) for source in PAGINATORS if source in sources)
    for source,adapter in adapters:
        obtained[source] = []
        try:
            obtained[source].extend(adapter())
            manifest['sources'][source] = len(obtained[source])
        except (OSError,ValueError,KeyError) as exc:
            manifest['errors'][source] = str(exc)
            manifest['sources'][source] = len(obtained[source])
            progress(f'{source} · {exc}')
        dump(file,manifest)
    manifest.update(status='partial' if manifest['errors'] else 'complete', finished=stamp())
    dump(file,manifest)
    return manifest
