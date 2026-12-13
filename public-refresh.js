'use strict';

const browserCollection = (() => {
  const storageKey = 'parser-public-catalog-v1';
  const keep = 450;
  const strip = value => String(value ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g,' ').trim();
  const iso = value => String(value ?? '').match(/^\d{4}(?:-\d{2}(?:-\d{2})?)?/)?.[0] ?? '';
  const cyrillic = value => {
    const letters = value.match(/\p{L}/gu) ?? [];
    return letters.length > 0 && letters.filter(c => /[а-яё]/i.test(c)).length/letters.length > .65;
  };
  const cleanLanguage = value => ({rus:'ru',eng:'en',fra:'fr',fre:'fr'}[value] ?? value);
  const localRecords = new Map();
  try {
    for (const record of JSON.parse(localStorage.getItem(storageKey) || '[]')) {
      if (record?.id && record?.title) localRecords.set(record.id, record);
    }
  } catch {
    // The catalog remains usable when storage is disabled.
  }

  function link(value) {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password ? url.origin+url.pathname : '';
    } catch { return ''; }
  }

  function doi(value) {
    return String(value ?? '').trim().match(/10\.\d{4,9}\/[^\s<>"\]]+/i)?.[0].toLowerCase().replace(/[.,;)]+$/, '') ?? '';
  }

  function dateFromParts(parts) {
    return parts?.map((value,index) => index ? String(value).padStart(2,'0') : String(value)).join('-') || '';
  }

  function prepare(source, entry, seen, firstDay, lastDay) {
    const title = strip(entry.title).slice(0,1000);
    const identifier = doi(entry.doi);
    const published = iso(entry.published);
    const year = Number(entry.year || published.slice(0,4));
    if (!title || !entry.sid || !year || year > Number(lastDay.slice(0,4)) || year < Number(firstDay.slice(0,4))) return null;
    if (published.length === 10 && (published > lastDay || published < firstDay)) return null;
    const sourceUrl = link(entry.url) || (identifier ? 'https://doi.org/'+identifier.split('/').map(encodeURIComponent).join('/') : '');
    if (!sourceUrl) return null;
    const id = identifier ? 'doi:'+identifier : 'browser:'+source+':'+entry.sid;
    const names = values => [...new Set((values || []).map(strip).filter(Boolean))].slice(0,25);
    const topics = names(entry.topics);
    const institutions = names(entry.institutions);
    const proof = {source,sid:String(entry.sid),url:sourceUrl};
    const edge = (type,clazz,label) => ({type,clazz,label,target:'browser:'+source+':'+type+':'+label,evidence:[proof]});
    const relations = [
      ...names(entry.authors).map(name=>edge('authoredBy','Author',name)),
      ...institutions.map(name=>edge('researchInstitution','Organization',name)),
      ...topics.map(name=>edge('hasTopic','Topic',name)),
      ...names([entry.venue]).map(name=>edge('publishedAt','Venue',name))
    ];
    const [group,x,y] = projectBrowserTitle(title,topics,id);
    return {id,title,doi:identifier,year,published,language:cleanLanguage(entry.language) || (cyrillic(title)?'ru':''),
      kind:entry.kind || 'article',group,x,y,first_seen:seen,sources:[source],source_url:sourceUrl,institutions,
      topics,relations,observations:[{...proof,landing:link(entry.landing),full_text:link(entry.fullText)}],conflicts:{},similar:[]};
  }

  const providers = [
    {
      name:'Crossref',
      request:(term,limit,from,to)=>new URL('https://api.crossref.org/works?'+new URLSearchParams({
        rows:String(limit),filter:'type:journal-article,from-pub-date:'+from+',until-pub-date:'+to,
        sort:'published',order:'desc',select:'DOI,title,type,published,author,container-title,subject',
        ...(term ? {'query.bibliographic':term} : {})
      })),
      items:data=>data.message.items.map(item=>({
        sid:item.DOI,doi:item.DOI,title:item.title?.[0],language:item.language,kind:item.type,
        published:dateFromParts(item.published?.['date-parts']?.[0]),
        authors:item.author?.map(person=>person.name || [person.given,person.family].filter(Boolean).join(' ')),
        institutions:item.author?.flatMap(person=>(person.affiliation || []).map(org=>org.name)),
        venue:item['container-title']?.[0],topics:item.subject
      }))
    },
    {
      name:'DataCite',
      request:(term,limit,from,to)=>new URL('https://api.datacite.org/dois?'+new URLSearchParams({
        'page[size]':String(limit),'resource-type-id':'journal-article,preprint,conference-paper','sort':'-published',
        query:'publicationYear:['+from.slice(0,4)+' TO '+to.slice(0,4)+']'+(term ? ' AND titles.title:"'+term+'"' : '')
      })),
      items:data=>data.data.map(({id,attributes:item})=>({
        sid:id,doi:item.doi || id,title:item.titles?.find(title=>!title.titleType)?.title || item.titles?.[0]?.title,
        language:item.language,year:item.publicationYear,published:item.dates?.find(date=>date.dateType==='Issued')?.date,
        authors:item.creators?.map(person=>person.name),
        institutions:item.creators?.flatMap(person=>(person.affiliation || []).map(org=>typeof org==='string'?org:org.name)),
        topics:item.subjects?.map(subject=>subject.subject),landing:item.url,
        kind:item.types?.resourceTypeGeneral==='Preprint'?'preprint':'article'
      }))
    },
    {
      name:'HAL',
      request:(term,limit,from,to)=>new URL('https://api.archives-ouvertes.fr/search/?'+new URLSearchParams({
        q:term?'title_t:"'+term+'"':'*:*',fq:'docType_s:(ART OR COMM) AND producedDateY_i:['+from.slice(0,4)+' TO '+to.slice(0,4)+']',
        sort:'producedDate_tdate desc,docid asc',wt:'json',rows:String(limit),
        fl:'halId_s,uri_s,title_s,doiId_s,producedDate_s,producedDateY_i,language_s,authFullName_s,journalTitle_s,keyword_s'
      })),
      items:data=>data.response.docs.map(item=>({
        sid:item.halId_s,doi:item.doiId_s,title:item.title_s?.[0],year:item.producedDateY_i,
        published:item.producedDate_s,language:item.language_s?.[0],url:item.uri_s,
        authors:item.authFullName_s,venue:item.journalTitle_s,topics:item.keyword_s
      }))
    }
  ];

  const aiProvider = {
    name:'OpenAlex',
    request:(term,limit,from,to)=>new URL('https://api.openalex.org/works?'+new URLSearchParams({
      filter:'primary_topic.subfield.id:1702,is_retracted:false,primary_location.source.is_core:true,from_publication_date:'+from+',to_publication_date:'+to,
      sort:'publication_date:desc',
      per_page:String(limit),
      select:'id,doi,display_name,publication_year,publication_date,language,type,authorships,primary_location,topics',
      ...(term ? {search:term} : {})
    })),
    items:data=>data.results.map(item=>({
      sid:item.id,doi:item.doi,title:item.display_name,year:item.publication_year,
      published:item.publication_date,language:item.language,kind:item.type,url:item.id,
      landing:item.primary_location?.landing_page_url,fullText:item.primary_location?.pdf_url,
      authors:item.authorships?.map(person=>person.author?.display_name),
      institutions:item.authorships?.flatMap(person=>(person.institutions||[]).map(org=>org.display_name)),
      venue:item.primary_location?.source?.display_name,topics:item.topics?.map(topic=>topic.display_name)
    }))
  };

  function combine(first, second) {
    const edges = new Map();
    for (const edge of [...first.relations,...second.relations]) {
      const key=edge.type+'\u0000'+edge.label;
      const previous=edges.get(key);
      edges.set(key,previous ? {...previous,evidence:[...previous.evidence,...edge.evidence]} : edge);
    }
    const observations=new Map([...first.observations,...second.observations].map(row=>[row.source+':'+row.sid,row]));
    return {...first,sources:[...new Set([...first.sources,...second.sources])],
      institutions:[...new Set([...first.institutions,...second.institutions])],
      topics:[...new Set([...first.topics,...second.topics])],relations:[...edges.values()],observations:[...observations.values()]};
  }

  async function collect(catalog,rawQuery,limit,mode) {
    const term = strip(rawQuery).replaceAll('"',' ').replaceAll('\\',' ').slice(0,160);
    const now = new Date();
    const seen = now.toISOString();
    const from = moscowDay.format(now.getTime()-30*DAY), to = moscowDay.format(now);
    const selected = mode==='recent-ai'? [aiProvider] : providers;
    const sourceResults = await Promise.allSettled(selected.map(async provider=>{
      const response=await fetch(provider.request(term,limit,from,to),{credentials:'omit',signal:AbortSignal.timeout(14000)});
      if (!response.ok) throw new Error('HTTP '+response.status);
      const data=await response.json();
      return provider.items(data).map(entry=>prepare(provider.name,entry,seen,from,to)).filter(Boolean);
    }));
    const publishedWorks=new Set(catalog.map(work=>work.id));
    const publishedLinks=new Set(catalog.map(work=>work.source_url).filter(Boolean));
    const known=new Set(localRecords.keys());
    const candidates=new Map();
    const counts=[], failures=[];
    for (const [index,result] of sourceResults.entries()) {
      const source=selected[index].name;
      if (result.status==='rejected') { failures.push(source); continue; }
      counts.push(source+' · '+result.value.length);
      for (const item of result.value) {
        if (mode==='recent-ai') item.ai=true;
        if (publishedWorks.has(item.id) || publishedLinks.has(item.source_url)) continue;
        candidates.set(item.id,candidates.has(item.id)?combine(candidates.get(item.id),item):item);
      }
    }
    if (!counts.length) throw new Error('Ни один API не ответил. Попробуйте позже.');
    for (const [id,item] of candidates) {
      const previous=localRecords.get(id);
      if (previous) {
        item.first_seen=previous.first_seen;
        if (previous.ai) item.ai=true;
      }
      localRecords.set(id,item);
    }
    const ordered=[...localRecords.values()].sort((a,b)=>b.first_seen.localeCompare(a.first_seen) || b.published.localeCompare(a.published));
    localRecords.clear();
    for (const item of ordered.filter(item=>!publishedWorks.has(item.id)).slice(0,keep)) localRecords.set(item.id,item);
    let saved=true;
    try { localStorage.setItem(storageKey,JSON.stringify([...localRecords.values()])); }
    catch { saved=false; }
    return {added:[...localRecords.keys()].filter(id=>!known.has(id)),counts,failures,saved};
  }

  return {collect,records:localRecords};
})();

function projectBrowserTitle(title,topics,id) {
  const terms=lower([title,...topics].join(' '));
  const patterns=[
    /knowledge graph|ontology|онтологи|граф знаний/,/neural|learning|нейросет|машинн.{0,6} обучен/,
    /comput|algorithm|software|алгоритм|вычислен|программ/,/equation|theorem|математик|теорем/,
    /quantum|physics|optic|laser|физик|квант|оптик/,/chemical|polymer|хим|полимер|материал/,
    /engineering|энергетик|инженер/,/environment|geology|экологи|геологи|климат/,
    /biology|agricultur|биологи|растени|генетик/,/clinical|medicine|patient|клинич|медицин|пациент/,
    /econom|business|экономик|финанс|управлен/,/social|society|социал|правов|законодатель/,
    /history|linguist|historical|истори|литератур|культур/,/education|psycholog|образован|педагог/
  ];
  const centers=[[.64,-.48],[.64,-.18],[.47,.12],[.17,.70],[.46,.54],[.08,.42],[-.32,.44],[-.64,.22],
    [-.65,-.35],[-.30,-.24],[.28,-.48],[-.03,-.07],[.25,.17],[-.07,-.60],[.73,.40]];
  const position=patterns.findIndex(pattern=>pattern.test(terms));
  const index=position<0?centers.length-1:position;
  const [x,y]=centers[index];
  const shift=value=>{
    let hash=2166136261;
    for (const char of value) hash=Math.imul(hash^char.codePointAt(0),16777619);
    return ((hash>>>0)/4294967295-.5)*.30;
  };
  return [clusterNames[index],x+shift(title+id),y+shift(id+title)];
}
