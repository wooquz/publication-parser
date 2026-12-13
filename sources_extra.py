"""Public bibliographic APIs beyond OpenAlex and Crossref."""
from datetime import timedelta
import re
from urllib.parse import parse_qs, quote, urlsplit

from ingest import doi, key, observation

URLS = {
    'Europe PMC': 'https://www.ebi.ac.uk/europepmc/webservices/rest',
    'DataCite': 'https://api.datacite.org',
    'DOAJ': 'https://doaj.org/api/v4',
    'HAL': 'https://api.archives-ouvertes.fr',
}
HAL_FIELDS = ('docid,halId_s,title_s,doiId_s,producedDate_s,producedDateY_i,language_s,uri_s,'
              'authFullName_s,journalTitle_s,keyword_s,docType_s,structName_s')
RECENT = {'recent', 'recent-en', 'recent-all'}
LANGUAGE = {'ru': 'ru', 'recent': 'ru', 'recent-en': 'en'}


def cyrillic(title):
    letters = [char for char in title if char.isalpha()]
    return bool(letters) and sum('а' <= char.lower() <= 'я' or char.lower() == 'ё' for char in letters) > len(letters)*.65


def language(value, title):
    if cyrillic(title):
        return 'ru'
    value = str(value or '').casefold().replace('_', '-').split('-')[0]
    return {'eng': 'en', 'rus': 'ru', 'fre': 'fr', 'fra': 'fr'}.get(value, value)


def named(label, sid=''):
    return [sid or key(label), label]


def labels(values):
    return [named(text.strip()) for text in dict.fromkeys(values) if text and text.strip()]


def authors(values, identifier):
    return [named(name.strip(), sid.rsplit('/', 1)[-1] if sid else key(identifier, name))
            for name, sid in values if name and name.strip()]


def date_part(value):
    match = re.match(r'^\d{4}(?:-\d{2}(?:-\d{2})?)?', str(value or ''))
    return match[0] if match else ''


def first_title(titles, lang=''):
    usable = [title for title in titles if title.get('title', '').strip()]
    if lang:
        for title in usable:
            if language(title.get('lang'), title['title']) == lang:
                return title['title']
    return next((row['title'] for row in usable if not row.get('titleType')), usable[0]['title'] if usable else '')


def datacite(payload):
    rows = payload['data']
    for row in rows if isinstance(rows, list) else [rows]:
        item = row['attributes']
        kind = item.get('types') or {}
        general = kind.get('resourceTypeGeneral', '')
        if general not in {'JournalArticle', 'Preprint', 'ConferencePaper'} and not (
            general == 'Text' and (kind.get('citeproc') == 'article-journal' or
                                   (kind.get('resourceType') or '').casefold() in {'article','research paper','journal article','preprint'})
        ):
            continue
        identifier = doi(item.get('doi') or row.get('id'))
        info = item.get('titles') or []
        reported = language(item.get('language'), '')
        title = first_title(info, reported)
        if not title or not identifier:
            continue
        year = item.get('publicationYear')
        issued = next((date_part(row.get('date')) for row in item.get('dates') or []
                       if row.get('dateType') == 'Issued' and date_part(row.get('date'))[:4] == str(year)), '')
        creators = item.get('creators') or []
        names = [(person.get('name'), next((x.get('nameIdentifier','') for x in person.get('nameIdentifiers') or []
                                          if x.get('nameIdentifierScheme') == 'ORCID'), '')) for person in creators]
        organizations = [entry.get('name') if isinstance(entry, dict) else entry
                         for person in creators for entry in person.get('affiliation') or []]
        subjects = [entry.get('subject') for entry in item.get('subjects') or []]
        yield observation('DataCite', identifier, title, year, identifier,
                          url='https://doi.org/'+quote(identifier,safe='/'), landing=item.get('url') or '',
                          published=issued, language=language(reported, title), kind='preprint' if general=='Preprint' else 'article',
                          authors=authors(names, identifier), institutions=labels(organizations), topics=labels(subjects))


def doaj(payload):
    for row in payload['results']:
        item = row.get('bibjson') or {}
        title = item.get('title') or ''
        sid = row.get('id')
        if not title.strip() or not sid:
            continue
        identifier = next((value for x in item.get('identifier') or []
                           if (x.get('type') or '').lower() == 'doi' and (value := doi(x.get('id')))), '')
        journal = item.get('journal') or {}
        langs = journal.get('language') or []
        names = [(author.get('name'), author.get('orcid_id') or '') for author in item.get('author') or []]
        month = str(item.get('month') or '')
        year = str(item.get('year') or '')
        published = f'{year}-{int(month):02}' if month.isdigit() and 1 <= int(month) <= 12 else year
        yield observation('DOAJ', sid, title, year, identifier,
                          url='https://doaj.org/article/'+quote(sid, safe=''), published=published,
                          full_text=next((x.get('url') or '' for x in item.get('link') or [] if x.get('type') == 'fulltext'), ''),
                          language=language(item.get('language') or (langs[0] if len(langs)==1 else ''), title),
                          kind='journal-article', authors=authors(names, sid), venues=labels([journal.get('title')]),
                          institutions=labels([author.get('affiliation') for author in item.get('author') or []]),
                          topics=labels([x.get('term') for x in item.get('subject') or []] + (item.get('keywords') or [])))


def hal(payload):
    for item in payload['response']['docs']:
        lang = next(iter(item.get('language_s') or []), '')
        titles = item.get('title_s') or []
        title = next((s for s in titles if lang == 'ru' and cyrillic(s)), titles[0] if titles else '')
        sid = item.get('halId_s')
        if not sid or not title.strip():
            continue
        yield observation('HAL', sid, title, item.get('producedDateY_i'), item.get('doiId_s'),
                          url='https://hal.science/'+quote(sid,safe=''), published=date_part(item.get('producedDate_s')),
                          language=language(lang, title), kind={'ART':'journal-article','COMM':'conference-paper'}.get(item.get('docType_s'),'preprint'),
                          authors=authors([(name,'') for name in item.get('authFullName_s') or []],sid),
                          venues=labels([item.get('journalTitle_s')]), topics=labels(item.get('keyword_s') or []),
                          institutions=labels(item.get('structName_s') or []))


def europe(payload):
    for item in payload.get('resultList', {}).get('result', []):
        title = item.get('title') or ''
        if not title.strip() or not item.get('id') or not item.get('source'):
            continue
        sid = item['source'] + ':' + item['id']
        venue = (item.get('journalInfo') or {}).get('journal', {}).get('title') or item.get('journalTitle')
        names = [a.get('fullName') for a in (item.get('authorList') or {}).get('author', [])]
        if not names:
            names = (item.get('authorString') or '').split(', ')
        reported = (item.get('language') or '').split(';')[0]
        # Europe PMC can fill unknown month/day with January 1; retain year precision.
        published = date_part(item.get('firstPublicationDate'))
        if published.endswith('-01-01'):
            published = published[:4]
        yield observation('Europe PMC', sid, title, item.get('pubYear'), item.get('doi'),
                          url=f"https://europepmc.org/article/{item['source']}/{item['id']}",
                          language=language(reported, title), kind='article', published=published,
                          authors=authors([(name,'') for name in names],sid), venues=labels([venue]))


NORMALIZERS = {'DataCite': datacite, 'DOAJ': doaj, 'HAL': hal, 'Europe PMC': europe}


def in_scope(row, mode, through):
    lang = LANGUAGE.get(mode)
    if lang and row['language'] != lang:
        return False
    if mode not in RECENT:
        return True
    lower = through-timedelta(days=365)
    published = row.get('published','') or str(row.get('year') or '')
    return bool(published) and lower.isoformat()[:len(published)] <= published <= through.isoformat()[:len(published)]


def datacite_pages(get, mode, query, through):
    if mode == 'doi':
        for identifier in query:
            yield get('DataCite','/dois/'+quote(identifier,safe=''),{})
        return
    lang = LANGUAGE.get(mode)
    filters = []
    if mode in RECENT:
        filters.append(f'publicationYear:[{(through-timedelta(days=365)).year} TO {through.year}]')
    if lang:
        aliases = 'ru OR language:rus' if lang == 'ru' else 'en OR language:eng'
        filters.append('(language:'+aliases+')')
    if query:
        filters.append(f'{"creators.name:" if mode=="author" else ""}"{query}"')
    params = {'resource-type-id':'journal-article,preprint,conference-paper,text','sort':'-published',
              'page[size]':250,'page[cursor]':'1'}
    if filters:
        params['query'] = ' AND '.join(filters)
    while True:
        payload = get('DataCite','/dois',params)
        yield payload
        following = parse_qs(urlsplit(payload.get('links',{}).get('next') or '').query).get('page[cursor]', [''])[0]
        if not following or following == params['page[cursor]'] or not payload['data']:
            return
        params = dict(params, **{'page[cursor]': following})


def doaj_pages(get, mode, query, through):
    lang = LANGUAGE.get(mode)
    clauses = []
    if mode=='doi':
        clauses.append('('+' OR '.join(f'doi:"{identifier}"' for identifier in query)+')')
    elif query:
        clauses.append(f'{"bibjson.author.name" if mode=="author" else "bibjson.title"}:"{query}"')
    if mode in RECENT:
        clauses.append(f'bibjson.year:[{(through-timedelta(days=365)).year} TO {through.year}]')
    if lang:
        clauses.append(f'bibjson.journal.language:{lang.upper()}')
    search = quote(' AND '.join(clauses) or '*:*',safe='')
    for number in range(1,21):
        payload = get('DOAJ','/search/articles/'+search,{'page':number,'pageSize':100,'sort':'created_date:desc'})
        yield payload
        if not payload.get('next') or not payload.get('results'):
            return


def hal_pages(get, mode, query, through):
    filters = ['docType_s:(ART OR COMM OR UNDEFINED)']
    lang = LANGUAGE.get(mode)
    if lang:
        filters.append('language_s:'+lang)
    if mode in RECENT:
        filters.append(f'producedDateY_i:[{(through-timedelta(days=365)).year} TO {through.year}]')
    term = '*:*'
    if mode=='doi':
        term = ' OR '.join(f'doiId_s:"{identifier}"' for identifier in query)
    elif query:
        term = f'{"authFullName_t" if mode=="author" else "title_t"}:"{query}"'
    for offset in range(0,12000,500):
        yield (payload := get('HAL','/search/',{'q':term,'fq':' AND '.join(filters),'fl':HAL_FIELDS,
                 'sort':'producedDate_tdate desc,docid asc','rows':500,'start':offset,'wt':'json'}))
        if offset+500 >= payload['response']['numFound']:
            return


def europe_pages(get, mode, query, through):
    if mode=='doi':
        terms = ['('+' OR '.join(f'DOI:"{identifier}"' for identifier in query)+')']
    elif mode=='author':
        terms = [f'AUTH:"{query}"']
    else:
        terms = ['(SRC:MED OR SRC:PPR)']
        if query:
            terms.append(f'TITLE:"{query}"')
    lang = LANGUAGE.get(mode)
    if lang:
        terms.append('LANG:'+{'ru':'rus','en':'eng'}[lang])
    if mode in RECENT:
        terms.append(f'FIRST_PDATE:[{through-timedelta(days=365)} TO {through}]')
    search=' AND '.join(terms)+(' sort_date:y' if mode in RECENT else '')
    cursor = '*'
    while True:
        payload = get('Europe PMC','/search',{'query':search,'format':'json','resultType':'lite',
                                              'pageSize':250,'cursorMark':cursor})
        yield payload
        following=payload.get('nextCursorMark')
        if not following or following==cursor:
            return
        cursor=following


PAGINATORS = {'DataCite':datacite_pages,'DOAJ':doaj_pages,'HAL':hal_pages,'Europe PMC':europe_pages}
