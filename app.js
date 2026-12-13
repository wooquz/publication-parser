'use strict';

const $ = id => document.getElementById(id);
const fmt = new Intl.NumberFormat('ru-RU');
const n = value => fmt.format(value);
const plural = new Intl.PluralRules('ru');
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
})[char]);
const lower = value => String(value ?? '').toLocaleLowerCase('ru').replace(/ё/g, 'е');
const searchWords = value => lower(value).replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const attr = value => esc(value);
const theme=document.documentElement.dataset.theme;
const light=theme==='index';
const published=document.documentElement.hasAttribute('data-static');
const browserUpdates=published && typeof browserCollection!=='undefined' ? browserCollection : null;
const DAY=86400000;
const PAGE=14;
const ranges={hour:{hours:1},'ten-hours':{hours:10},day:{days:1},week:{days:7},month:{days:30}};
const moscowDay=new Intl.DateTimeFormat('sv-SE',{
  timeZone:'Europe/Moscow',year:'numeric',month:'2-digit',day:'2-digit'
});
const shortDate=new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Moscow',day:'numeric',month:'short'});
const shortTime=new Intl.DateTimeFormat('ru-RU',{
  timeZone:'Europe/Moscow',day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'
});
const AI_GROUP='AI';
const UNCLASSIFIED='Другие темы';
const SOCIETY_GROUP='Общество и право';
const clusterNames=['Графы и онтологии','Машинное обучение','Компьютерные науки','Математика',
  'Физика и оптика','Химия и материалы','Инженерия и энергетика','Земля и экология',
  'Биология и сельское хозяйство','Медицина и здоровье','Экономика и управление',
  SOCIETY_GROUP,'История, культура и языки','Образование и психология',UNCLASSIFIED,AI_GROUP];
const clusterColors=light
  ? ['#754f73','#406b94','#2f7b78','#7e6a51','#4e618d','#ae7446','#86605b','#52714c','#598b75','#a9515d','#967644','#695995','#8b6376','#326c83','#8d9198','#6342b4']
  : ['#a29dd7','#79d9cc','#6cccf6','#a9bef0','#d3acdb','#e4c384','#e9ba8b','#9bcdb9','#acba7b','#e4909e','#b8a78d','#ac9bda','#d5a4ba','#7195b4','#8198af','#c5a5fd'];
const colors=Object.fromEntries(clusterNames.map((name,i)=>[name,clusterColors[i]]));
const labels = {
  authoredBy:'Автор', researchInstitution:'Организация', hasTopic:'Тема', publishedAt:'Площадка',
  hasVersion:'Версия', cites:'Цитирует', 'is-preprint-of':'Препринт к', 'has-preprint':'Есть препринт',
  'is-version-of':'Версия работы', 'has-version':'Есть версия'
};
const pages = {
  map:[theme==='signal'?'Публикации в фокусе':light?'Научные публикации на одной карте':'Карта научных публикаций','Находите близкие по теме работы и прослеживайте связи с авторами и организациями.','Карта по заголовкам'],
  graph:['Граф связей','Авторы, организации, темы и другие подтверждённые связи выбранной публикации.','До 8 связей на экране'],
  catalog:['Каталог','Поиск научных работ и сверка метаданных по источникам.','Экспорт учитывает текущие фильтры'],
  changes:['Обновления','Изменения публикаций и результаты последних запусков сбора.','Координаты рассчитываются по фиксированной проекции']
};
const state = {
  all:[], byId:new Map(), filtered:[], selected:null, detail:null,
  loading:true, error:'', view:'map', page:0, edgePage:0, years:[], labels:[],
  x:0, y:0, zoom:1, points:[], compare:{}, request:0, version:null, range:'', mapMode:'topics'
};

async function api(path, body) {
  if (published) {
    const url=new URL(path,location.origin);
    const id=url.searchParams.get('id');
    if (url.pathname==='/api/catalog') return snapshot('catalog');
    if (url.pathname==='/api/detail' && state.byId.has(id)) {
      if (state.byId.get(id).localDiscovery) return browserUpdates.records.get(id);
      const {detailShard}=state.byId.get(id);
      return (await snapshot('detail-'+detailShard))[id];
    }
    if (url.pathname==='/api/neighbors') {
      if (id?.startsWith('browser:')) {
        const items=[...browserUpdates.records.values()].filter(item=>item.relations.some(edge=>edge.target===id));
        return {total:items.length,items:items.slice(0,12)};
      }
      const records=(await snapshot('neighbors'))[id];
      return records ? {total:records.total,items:records.ids.map(work=>state.byId.get(work))} : {total:0,items:[]};
    }
    throw new Error('В публичной версии доступен просмотр снимка.');
  }
  const options = body ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)} : {};
  const response = await fetch(path,options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Ошибка соединения');
  return data;
}

const snapshotCache=new Map();
function snapshot(name) {
  if (!snapshotCache.has(name)) {
    const pending=fetch(name+'.bin').then(response=>{
      if (!response.ok) throw new Error('Не удалось загрузить данные снимка.');
      return new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).json();
    }).catch(error=>{
      snapshotCache.delete(name);
      throw error;
    });
    snapshotCache.set(name,pending);
  }
  return snapshotCache.get(name);
}

function safeLink(url) {
  try {
    const target = new URL(url);
    return target.protocol==='https:' ? target.href : '';
  } catch {
    return '';
  }
}

function optionList(element, values, placeholder) {
  const previous = element.value;
  element.replaceChildren(new Option(placeholder,''));
  for (const value of values) element.add(new Option(value,value));
  if (values.map(String).includes(previous)) element.value=previous;
}

async function load({initial=false}={}) {
  try {
    const [snapshotData,detectedLanguages]=await Promise.all([
      api('/api/catalog'), snapshot('languages').catch(()=>({}))
    ]);
    const {version}=snapshotData;
    const seen=new Set(snapshotData.catalog.map(item=>item.id));
    const additions=browserUpdates ? [...browserUpdates.records.values()].filter(item=>!seen.has(item.id)) : [];
    const catalog=[...snapshotData.catalog,...additions.map(item=>({...item,localDiscovery:true}))];
    state.version=version;
    state.rdfParts=snapshotData.rdfParts;
    state.all=catalog;
    state.byId=new Map(catalog.map(item=>[item.id,item]));
    for (const item of catalog) {
      if (!item.language && Object.hasOwn(detectedLanguages,item.id)) {
        item.language=detectedLanguages[item.id];
        item.languageInferred=true;
      }
      item.group=item.ai?AI_GROUP:Object.hasOwn(colors,item.group)?item.group:UNCLASSIFIED;
      item.search=searchWords([item.title,item.doi,item.id,item.group,...item.topics].join(' '));
      item.orgSearch=lower(item.institutions.join(' | '));
    }
    const currentYear=Number(moscowDay.format(Date.now()).slice(0,4));
    state.years=[...new Set(catalog.map(item=>item.year).filter(year=>year && year<=currentYear))].sort((a,b)=>b-a);
    optionList($('year'),state.years,'Все годы');
    optionList($('year-archive'),state.years.slice(5),'Архив по годам');
    const sources=[...new Set(catalog.flatMap(item=>item.sources))].sort();
    optionList($('source'),sources,'Все источники');
    $('source-credit').textContent='Метаданные · '+sources.filter(source=>source!=='OpenAlex B0').join(', ');
    optionList($('group'),Object.keys(colors),'Все группы');
    const orgs=[...new Set(catalog.flatMap(item=>item.institutions))].sort((a,b)=>a.localeCompare(b));
    $('orgs').replaceChildren(...orgs.slice(0,2000).map(org=>new Option(org,org)));
    const topics=[...new Set(catalog.flatMap(item=>item.topics))].sort((a,b)=>a.localeCompare(b));
    $('topics').replaceChildren(...topics.slice(0,2000).map(topic=>new Option(topic,topic)));
    if (initial) $('language').value='';
    state.error='';
    state.loading=false;
    filter();
    if (state.selected) await select(state.selected);
    if (state.view==='changes') await changes();
  } catch (error) {
    state.loading=false;
    state.error='Каталог недоступен. '+error.message;
    filter();
  }
}

function yearControl() {
  const selected=$('year').value;
  const years=state.years.slice(0,5);
  $('year-archive').value=selected&&!years.includes(Number(selected))?selected:'';
  const items=[...years.map(y=>[String(y),String(y)]),['','Все годы']];
  const container=$('year-options');
  const signature=years.join(',');
  if (container.dataset.years!==signature) {
    container.dataset.years=signature;
    container.innerHTML=items.map(([value,label])=>
      `<button type="button" class="year-option" data-year="${value}">${label}</button>`).join('');
  }
  for(const button of container.children) {
    const pressed=String(selected===button.dataset.year);
    if(button.getAttribute('aria-pressed')!==pressed) button.setAttribute('aria-pressed',pressed);
  }
}

function periodWindow(id,basis,now=Date.now()) {
  const range=ranges[id];
  if(!range) return null;
  const discovery=Boolean(range.hours) || basis==='first-seen';
  if(discovery) {
    const duration=range.hours ? range.hours*3600000 : range.days*DAY;
    return {discovery,start:now-duration,end:now};
  }
  const end=moscowDay.format(now);
  const midnight=Date.parse(end+'T00:00:00Z');
  const start=new Date(midnight-(range.days-1)*DAY).toISOString().slice(0,10);
  return {discovery,start,end};
}

function inWindow(item,window) {
  if(!window) return true;
  if(window.discovery) {
    const when=Date.parse(item.first_seen);
    return when>=window.start && when<=window.end;
  }
  return item.published?.length===10 && item.published>=window.start && item.published<=window.end;
}

function periodControls(window) {
  const options=document.querySelectorAll('[data-range]');
  for(const button of options) {
    const pressed=String(button.dataset.range===state.range);
    if(button.getAttribute('aria-pressed')!==pressed) button.setAttribute('aria-pressed',pressed);
  }
  const basis=$('range-basis');
  basis.options[0].disabled=Boolean(ranges[state.range]?.hours);
  if(!window) {
    $('range-description').textContent='Для часа и 10 часов используется время появления в каталоге.';
    return;
  }
  const formatDay=day=>shortDate.format(new Date(day+'T12:00:00Z'));
  const dates=window.discovery
    ? shortTime.format(window.start)+' — '+shortTime.format(window.end)
    : window.start===window.end?formatDay(window.end):formatDay(window.start)+' — '+formatDay(window.end);
  const label=window.discovery?'Впервые в каталоге':'Опубликованы';
  $('range-description').textContent=label+' · '+dates+' МСК';
}

function languageGroup(language) {
  return language==='ru' || language==='en' ? language : language ? 'other' : 'unknown';
}

function filter({preservePage=false}={}) {
  const terms=searchWords($('query').value).split(/\s+/).filter(Boolean);
  const y=$('year').value;
  const source=$('source').value;
  const org=lower($('organization').value.trim());
  const topic=lower($('topic').value.trim());
  const lang=$('language').value;
  const group=$('group').value;
  const area=lower($('group-search').value.trim());
  const now=Date.now();
  const today=moscowDay.format(now);
  const window=periodWindow(state.range,$('range-basis').value,now);
  const direction=$('order').value==='old'?1:-1;
  state.filtered=state.all.filter(w=>terms.every(token=>w.search.includes(token)) &&
    (!state.newOnly || state.newOnly.has(w.id)) && inWindow(w,window) &&
    (!y || String(w.year)===y) && (!source || w.sources.includes(source)) &&
    (!org || w.orgSearch.includes(org)) && (!topic || w.topics.some(name=>lower(name).includes(topic))) &&
    (!lang || languageGroup(w.language)===lang) && (!group || w.group===group))
    .sort((a,b)=>compareDates(a,b,window?.discovery,today,direction));
  if (state.selected && state.view!=='graph' && !state.filtered.some(w=>w.id===state.selected)) resetSelection();
  state.page=preservePage?Math.min(state.page,Math.max(0,Math.ceil(state.filtered.length/PAGE)-1)):0;
  yearControl();
  periodControls(window);
  $('map-count').textContent=state.loading?'Загрузка каталога…':n(state.filtered.length)+' публикаций'+(y?' · '+y:'');
  updateStatistics(area,group,today);
  buildMapLayout();
  if(!preservePage) resetZoom();
  if (state.view==='catalog') catalog();
  draw();
}

function updateStatistics(area,group,today) {
  const cutoff=new Date(Date.parse(today)-89*DAY).toISOString().slice(0,10);
  const areas=new Map();
  const counts={ru:0,en:0,other:0,unknown:0,recent:0};
  for (const item of state.filtered) {
    areas.set(item.group,(areas.get(item.group)||0)+1);
    counts[languageGroup(item.language)]++;
    if (item.published?.length===10 && item.published>=cutoff && item.published<=today) counts.recent++;
  }
  const total=state.filtered.length;
  const ready=!state.loading && !state.error;
  const scope=$('selection-total');
  scope.hidden=!ready || total===state.all.length;
  scope.textContent=scope.hidden?'':'из '+n(state.all.length);
  const metrics={total,russian:counts.ru,english:counts.en,'other-language':counts.other,
    'unknown-language':counts.unknown,'recent-total':counts.recent};
  for (const [id,value] of Object.entries(metrics)) $(id).textContent=ready?n(value):'—';

  const visible=Object.entries(colors)
    .filter(([name])=>(areas.has(name) || name===group) && (!area || lower(name).includes(area) || (name===AI_GROUP && area==='ии') ||
      (name===UNCLASSIFIED && 'другие области'.includes(area))))
    .sort(([a],[b])=>Number(b===AI_GROUP)-Number(a===AI_GROUP) ||
      Number(a===UNCLASSIFIED)-Number(b===UNCLASSIFIED) || (areas.get(b)||0)-(areas.get(a)||0));
  const subtotal=visible.reduce((sum,[name])=>sum+(areas.get(name)||0),0);
  const summary=$('groups-total');
  summary.hidden=!ready;
  const areaWord={one:'область',few:'области',many:'областей',other:'областей'}[plural.select(visible.length)];
  summary.textContent=n(visible.length)+' '+areaWord+' · '+
    (subtotal===total?n(total):n(subtotal)+' из '+n(total))+' публикаций';
  $('groups').innerHTML=visible.map(([name,color])=>
    `<button class="group" style="--color:${color}" data-group="${attr(name)}" aria-pressed="${group===name}"${name===UNCLASSIFIED?' title="Тему не удалось определить по метаданным и заголовку"':''}><i></i><span>${esc(name)}</span><b>${n(areas.get(name)||0)}</b></button>`).join('');
}

function compareDates(a,b,discovery,today,direction) {
  const ad=discovery?a.first_seen:a.published || String(a.year??'');
  const bd=discovery?b.first_seen:b.published || String(b.year??'');
  if (!ad || !bd) return Number(!ad)-Number(!bd) || a.title.localeCompare(b.title,'ru');
  const pending=discovery?0:Number(ad>today.slice(0,ad.length))-Number(bd>today.slice(0,bd.length));
  return pending || direction*ad.localeCompare(bd) || a.title.localeCompare(b.title,'ru');
}

function resetSelection() {
  state.request++;
  state.selected=null;
  state.detail=null;
  document.dispatchEvent(new CustomEvent('parser:article',{detail:null}));
  $('inspector').classList.remove('has-article');
  $('article').innerHTML='<p class="quiet">Выберите статью на карте или в каталоге.</p>';
}

function setView() {
  const hash=location.hash.slice(1);
  state.view=Object.hasOwn(pages,hash)?hash:'map';
  const [title,subtitle,note]=pages[state.view];
  const landing=light && (!hash || hash==='home' || hash==='explorer');
  const navigation=landing && hash!=='explorer'?'home':state.view;
  $('workspace').toggleAttribute('data-landing',landing);
  $('workspace').dataset.navigation=navigation;
  $('page-title').textContent=landing?'Научные публикации на одной карте':title;
  $('workspace').dataset.view=state.view;
  $('workspace-title').textContent=state.view==='map'?'Карта публикаций':title;
  $('page-desc').textContent=landing?'Ищите статьи по теме, дате публикации или DOI.':subtitle;
  $('view-note').textContent=state.view==='map'?mapCaption():note;
  for (const name of Object.keys(pages)) $(name+'-panel').hidden=name!==state.view;
  for (const link of document.querySelectorAll('.top nav a')) {
    if (link.hash==='#'+navigation) link.setAttribute('aria-current','page');
    else link.removeAttribute('aria-current');
  }
  $('filters').hidden=state.view==='changes' || state.view==='graph';
  $('result-view').hidden=$('filters').hidden;
  for (const link of $('result-view').querySelectorAll('a')) {
    if (link.hash==='#'+state.view) link.setAttribute('aria-current','page');
    else link.removeAttribute('aria-current');
  }
  $('topic-rail').hidden=state.view==='graph' || state.view==='changes';
  $('export').disabled=state.view==='changes';
  if (state.view==='catalog') catalog();
  if (state.view==='graph') graph();
  if (state.view==='changes') void changes();
  if (landing && hash==='home') window.scrollTo(0,0);
  requestAnimationFrame(draw);
}

async function select(id, switchToGraph=false, openArticle=false, origin=null) {
  if (!state.byId.has(id)) return;
  if (openArticle) setRail(true);
  const seq=++state.request;
  if(origin) document.dispatchEvent(new CustomEvent('parser:article',{detail:{origin}}));
  state.selected=id;
  state.detail=null;
  state.edgePage=0;
  $('article').innerHTML='<p class="quiet" role="status">Загрузка публикации…</p>';
  draw();
  try {
    const details=await api('/api/detail?id='+encodeURIComponent(id));
    if (seq!==state.request) return;
    const {group,language,languageInferred}=state.byId.get(id);
    const item={...details,group,language,languageInferred};
    if (group===AI_GROUP) item.group_basis='Тематический сбор OpenAlex по искусственному интеллекту';
    state.detail=item;
    article(item);
    document.dispatchEvent(new CustomEvent('parser:article',{detail:{panel:$('inspector')}}));
    if(openArticle && matchMedia('(max-width: 750px)').matches) {
      $('inspector').scrollIntoView({block:'start'});
    }
    if (switchToGraph) location.hash='graph';
    if (state.view==='graph') graph();
  } catch (error) {
    if (seq===state.request) $('article').innerHTML=`<p role="alert">${esc(error.message)}</p>`;
  }
}

function displayLanguage(code) {
  try { return new Intl.DisplayNames(['ru'],{type:'language'}).of(code); }
  catch { return code; }
}

function article(item) {
  const language=item.language ? displayLanguage(item.language) : 'Не указан';
  const org=item.relations.filter(edge=>edge.type==='researchInstitution').slice(0,3).map(edge=>edge.label);
  const authors=item.relations.filter(edge=>edge.type==='authoredBy').slice(0,4).map(edge=>edge.label);
  const entries=item.observations.map(row=>{
    const url=safeLink(row.url);
    return `<li>${url?`<a href="${attr(url)}" target="_blank" rel="noopener noreferrer">${esc(row.source)}</a>`:
      esc(row.source)} · ${esc(row.sid)}${row.fragment?`<br><span class="quiet">${esc(row.fragment)}</span>`:''}</li>`;
  }).join('');
  const conflict=Object.entries(item.conflicts).map(([field,values])=>`<li>${esc(field)} · ${values.map(esc).join(' / ')}</li>`).join('');
  const doiUrl=item.doi?'https://doi.org/'+item.doi.split('/').map(encodeURIComponent).join('/'):'';
  const site=item.observations.map(row=>safeLink(row.landing)).find(Boolean) || doiUrl ||
    item.observations.map(row=>safeLink(row.url)).find(Boolean);
  const text=item.observations.map(row=>safeLink(row.full_text)).find(Boolean);
  $('inspector').classList.add('has-article');
  $('article').innerHTML=`<h3>${esc(item.title)}</h3>
    <dl><dt>Опубликовано</dt><dd>${esc(displayDate(item))}</dd>
    <dt>Язык</dt><dd>${esc(language)}${item.languageInferred?'<small class="classification-note">Определён по заголовку</small>':''}</dd>
    <dt>Область</dt><dd>${esc(item.group)}${item.group_basis?`<small class="classification-note">${esc(item.group_basis)}</small>`:''}</dd>
    ${item.first_seen?`<dt>В каталоге</dt><dd>${esc(shortTime.format(new Date(item.first_seen)))} МСК</dd>`:''}
    <dt>Авторы</dt><dd>${authors.length?authors.map(esc).join(', '):'—'}</dd>
    <dt>Организации</dt><dd>${org.length?org.map(esc).join(', '):'—'}</dd>
    <dt>DOI</dt><dd>${item.doi?`<a href="https://doi.org/${attr(encodeURI(item.doi))}" target="_blank" rel="noopener noreferrer">${esc(item.doi)}</a>`:'—'}</dd></dl>
    <div class="article-actions">${site?`<a class="button accent" href="${attr(site)}" target="_blank" rel="noopener noreferrer">Открыть источник</a>`:''}
      ${text && text!==site?`<a class="button" href="${attr(text)}" target="_blank" rel="noopener noreferrer">Открытый текст</a>`:''}
      <a class="button" href="#graph">Граф связей</a></div>
    <details><summary>Источники (${item.observations.length})</summary><ul>${entries}</ul></details>
    ${conflict?`<details><summary>Расхождения</summary><ul>${conflict}</ul></details>`:''}`;
}

function catalog() {
  const number=Math.ceil(state.filtered.length/PAGE);
  const offset=state.page*PAGE;
  const keywords=searchWords($('query').value).split(/\s+/).filter(Boolean);
  $('catalog-panel').innerHTML=`<div class="catalog-toolbar"><span>${n(state.filtered.length)} публикаций</span>
    ${state.newOnly?`<button class="button" data-all-results>Вернуться ко всем статьям</button>`:''}
    ${(!published||browserUpdates) && $('query').value.trim()?`<button class="button" data-online-search>Собрать по теме</button>`:''}
    <button class="button" data-page="-1" ${state.page===0?'disabled':''}>Назад</button>
    <b>${number?state.page+1:0} / ${n(number)}</b>
    <button class="button" data-page="1" ${state.page+1>=number?'disabled':''}>Далее</button></div>
    ${state.filtered.slice(offset,offset+PAGE).map(item=>{
      const matches=keywords.length ? item.topics.filter(topic=>keywords.some(word=>searchWords(topic).includes(word))).slice(0,3) : [];
      return row(item,[item.sources.join(', '),matches.join(', ')].filter(Boolean).join(' · '),true);
    }).join('') ||
      `<p class="quiet" role="status">${esc(state.error || (state.loading?'Загрузка…':'Нет результатов'))}</p>`}`;
}

function displayDate(item) {
  const value=item.published;
  if (value?.length===10) return value.split('-').reverse().join('.');
  if (value?.length===7) return value.split('-').reverse().join('.');
  return String(item.year ?? '—');
}

function row(item,meta='',direct=false) {
  const source=direct && (item.doi?'https://doi.org/'+item.doi.split('/').map(encodeURIComponent).join('/'):safeLink(item.source_url));
  const seen=direct && state.range && $('range-basis').value==='first-seen' && item.first_seen
    ? 'В каталоге '+shortTime.format(new Date(item.first_seen))+' МСК' : '';
  return `<div class="catalog-row"><button type="button" class="row-button" data-work="${attr(item.id)}">${esc(item.title)}
    <small>${[seen,displayDate(item),meta].filter(Boolean).map(esc).join(' · ')}</small></button>
    ${source?`<a class="row-source button" href="${attr(source)}" target="_blank" rel="noopener noreferrer">Источник</a>`:''}</div>`;
}

const canvas=$('atlas');
const ctx=canvas.getContext('2d');
const viewSize=()=>[canvas.clientWidth,canvas.clientHeight];
let mapLayout={points:[],ticks:[],bounds:null};

function mapCaption() {
  return state.mapMode==='years'
    ? 'Слева направо — годы публикации. Цвет — исследовательская область.'
    : 'Цвет — исследовательская область. Расположение учитывает слова в заголовке.';
}

function aiPosition(id) {
  let hash=2166136261;
  for (const letter of id) hash=Math.imul(hash^letter.codePointAt(0),16777619);
  const angle=(hash>>>0)/4294967296*2*Math.PI;
  const radius=Math.sqrt((Math.imul(hash,1597334677)>>>0)/4294967296);
  return [Math.cos(angle)*radius*.29,Math.sin(angle)*radius*.25];
}

function buildMapLayout() {
  let place=item=>{
    if (item.group===AI_GROUP) return aiPosition(item.id);
    if (item.group===SOCIETY_GROUP) return [item.x-.62,item.y+.02];
    return [item.x,item.y];
  };
  let ticks=[];
  if(state.mapMode==='years') {
    const years=[...new Set(state.filtered.map(item=>item.year).filter(Boolean))].sort((a,b)=>a-b);
    const first=years[0],last=years[years.length-1];
    const undated=state.filtered.some(item=>!item.year);
    const start=undated?-.63:-.91;
    const yearX=year=>first===last?0:start+(year-first)/(last-first)*(.91-start);
    const spread=years.length>1 ? .5/(last-first) : .24;
    ticks=years.map(year=>({label:String(year),x:yearX(year)}));
    if(undated) ticks.unshift({label:'Без года',x:-.95});
    place=item=>{
      const lane=clusterNames.indexOf(item.group);
      return [(item.year?yearX(item.year):- .95)+item.x*spread,
              -.86+1.72*Math.max(0,lane)/(clusterNames.length-1)+item.y*.05];
    };
  }
  const background=[], ai=[];
  for (const item of state.filtered) {
    const [x,y]=place(item);
    (item.group===AI_GROUP ? ai : background).push({item,x,y});
  }
  const points=background.concat(ai);
  let bounds=null;
  for(const {x,y} of points) {
    if(!bounds) bounds={left:x,right:x,top:y,bottom:y};
    else {
      bounds.left=Math.min(bounds.left,x);
      bounds.right=Math.max(bounds.right,x);
      bounds.top=Math.min(bounds.top,y);
      bounds.bottom=Math.max(bounds.bottom,y);
    }
  }
  if (ai.length && state.mapMode==='topics') {
    const x=Math.max(Math.abs(bounds.left),Math.abs(bounds.right));
    const y=Math.max(Math.abs(bounds.top),Math.abs(bounds.bottom));
    bounds={left:-x,right:x,top:-y,bottom:y};
  }
  mapLayout={points,ticks,bounds};
}

function drawYearAxis(w,h) {
  ctx.font='600 11px system-ui, sans-serif';
  ctx.textAlign='center';
  ctx.textBaseline='middle';
  let edge=4;
  for(const {label,x} of mapLayout.ticks) {
    const [px]=locate(x,0,w,h);
    const half=ctx.measureText(label).width/2;
    if(px-half<edge || px+half>w-5) continue;
    edge=px+half+14;
    ctx.strokeStyle=light?'#e1e4e6':'#354356';
    ctx.beginPath();ctx.moveTo(px,44);ctx.lineTo(px,h-26);ctx.stroke();
    ctx.fillStyle=light?'#555963':'#a8b7c8';
    ctx.fillText(label,px,h-13);
  }
}

function restrictPan(w,h) {
  if(!mapLayout.bounds) return;
  const {left,right,top,bottom}=mapLayout.bounds;
  const offset=(current,min,max,size)=>{
    const reach=size*.43*state.zoom;
    const a=size/2+min*reach;
    const b=size/2+max*reach;
    const pad=Math.min(48,size*.13);
    // Keep the entire selection visible when it fits. At higher zoom keep
    // the viewport inside the edges of the available range.
    const low=b-a<=size-2*pad ? pad-a : size-pad-b;
    const high=b-a<=size-2*pad ? size-pad-b : pad-a;
    return Math.max(low,Math.min(current,high));
  };
  state.x=offset(state.x,left,right,w);
  state.y=offset(state.y,top,bottom,h);
}

function locate(x,y,w,h) {
  return [w/2+x*w*.43*state.zoom+state.x,h/2+y*h*.43*state.zoom+state.y];
}

function pointLabel(counts,w,h) {
  const size=w<520?12:14;
  ctx.font=`700 ${size}px ${light?'Manrope, ':''}system-ui, sans-serif`;
  ctx.textAlign='left';
  ctx.textBaseline='middle';
  const visible=[...counts].sort((a,b)=>Number(b[0]===AI_GROUP)-Number(a[0]===AI_GROUP) ||
    b[1].amount-a[1].amount).slice(0,w<520?5:16);
  for (const [name,{sx,sy,amount}] of visible) {
    const [x,y]=name===AI_GROUP && state.mapMode==='topics' ? locate(0,0,w,h) : [sx/amount,sy/amount];
    if (x<0 || y<0 || x>w || y>h) continue;
    const label=name;
    const width=Math.ceil(ctx.measureText(label).width+22);
    const height=size+12;
    const left=Math.round(Math.max(8,Math.min(w-width-8,x-width/2)));
    for (const offset of [0,-height-4,height+4,-2*height-8,2*height+8]) {
      const top=Math.round(y-height/2+offset);
      if (top<43 || top+height>h-(state.mapMode==='years'?27:9) || state.labels.some(r=>left<r.right+4 &&
          left+width>r.left-4 && top<r.bottom+4 && top+height>r.top-4)) continue;
      ctx.fillStyle=light?'#fffffff2':'#141d2df5';
      ctx.strokeStyle=light?'#d8dbdf':'#465465';
      ctx.beginPath();ctx.roundRect(left+.5,top+.5,width,height,5);ctx.fill();ctx.stroke();
      ctx.fillStyle=colors[name];
      ctx.beginPath();ctx.arc(left+10,top+height/2,3,0,Math.PI*2);ctx.fill();
      ctx.fillStyle=light?'#282d34':'#eff3f7';
      ctx.fillText(label,left+17,top+height/2);
      state.labels.push({left,top,right:left+width,bottom:top+height,name,amount});
      break;
    }
  }
}

function draw() {
  if (state.view!=='map' || !ctx) return;
  const [w,h]=viewSize();
  if (!w || !h) return;
  restrictPan(w,h);
  const dpr=Math.min(devicePixelRatio||1,2);
  if (canvas.width!==Math.round(w*dpr) || canvas.height!==Math.round(h*dpr)) {
    canvas.width=Math.round(w*dpr);
    canvas.height=Math.round(h*dpr);
  }
  canvas.dataset.zoom=state.zoom.toFixed(2);
  ctx.setTransform(dpr,0,0,dpr,0,0);
  ctx.fillStyle=light?'#fcfcfb':'#101a27';
  ctx.fillRect(0,0,w,h);
  if(state.mapMode==='years') drawYearAxis(w,h);
  const picked=state.byId.get(state.selected);
  let pickedPoint=null;
  state.points=[];
  state.labels=[];
  const counts=new Map();
  const diameter=state.filtered.length>6500?3.4:state.filtered.length>1200?4.5:6;
  for (const point of mapLayout.points) {
    const {item}=point;
    const [x,y]=locate(point.x,point.y,w,h);
    if (x<0 || y<0 || x>w || y>h) continue;
    const color=colors[item.group] || colors[UNCLASSIFIED];
    const size=diameter*Math.min(1.7,Math.sqrt(state.zoom));
    ctx.fillStyle=color+(item===picked?'ff':light?'b8':'bd');
    ctx.beginPath();ctx.arc(x,y,size/2,0,Math.PI*2);ctx.fill();
    state.points.push([x,y,item]);
    const area=counts.get(item.group)||{sx:0,sy:0,amount:0};
    area.sx+=x;area.sy+=y;area.amount++;
    counts.set(item.group,area);
    if (item===picked) pickedPoint=[x,y];
  }
  pointLabel(counts,w,h);
  if (pickedPoint) {
    const [x,y]=pickedPoint;
    ctx.lineWidth=2;
    ctx.strokeStyle=light?'#2d3340':'#eef7ff';
    ctx.beginPath();ctx.arc(x,y,7,0,Math.PI*2);ctx.stroke();
    ctx.lineWidth=1;
  }
  const message=$('map-message');
  message.textContent=state.error || (state.loading?'Загрузка каталога…':mapLayout.points.length
    ? 'Статьи вне кадра. Нажмите «Вместить все найденные статьи».'
    : 'Публикации по этим фильтрам не найдены.');
  message.hidden=!(state.error || state.loading || state.points.length===0);
}

function closest(x,y) {
  let best=121,result=null;
  for (const [px,py,item] of state.points) {
    const distance=(x-px)**2+(y-py)**2;
    if (distance<best) { best=distance;result=item; }
  }
  return result;
}

let drag=null;
let pinch=null;
let safariScale=1;
let frame=0;
const touches=new Map();
function scheduleDraw() {
  if(frame) return;
  frame=requestAnimationFrame(()=>{frame=0;draw()});
}
function mapLabel(x,y) {
  return state.labels.find(r=>x>=r.left && x<=r.right && y>=r.top && y<=r.bottom);
}
function touchSpan() {
  const [a,b]=touches.values();
  return {x:(a.x+b.x)/2,y:(a.y+b.y)/2,distance:Math.hypot(a.x-b.x,a.y-b.y)};
}
function zoom(delta,x=canvas.clientWidth/2,y=canvas.clientHeight/2) {
  const next=Math.max(.56,Math.min(7,state.zoom*delta));
  const scale=next/state.zoom;
  state.x+=(1-scale)*(x-canvas.clientWidth/2-state.x);
  state.y+=(1-scale)*(y-canvas.clientHeight/2-state.y);
  state.zoom=next;
  $('tooltip').hidden=true;
  scheduleDraw();
}
function resetZoom() {
  const {bounds}=mapLayout;
  const [w,h]=viewSize();
  state.zoom=1;
  state.x=0;
  state.y=0;
  if(bounds && w && h) {
    const padX=Math.min(54,w*.15), padY=Math.min(54,h*.15);
    const rangeX=(bounds.right-bounds.left)*w*.43;
    const rangeY=(bounds.bottom-bounds.top)*h*.43;
    state.zoom=Math.min(1,(w-2*padX)/Math.max(1,rangeX),(h-2*padY)/Math.max(1,rangeY));
    state.x=-(bounds.left+bounds.right)/2*w*.43*state.zoom;
    state.y=-(bounds.top+bounds.bottom)/2*h*.43*state.zoom;
  }
  scheduleDraw();
}
canvas.addEventListener('wheel',event=>{
  if (Math.abs(event.deltaX)>Math.abs(event.deltaY) && !event.ctrlKey) {
    event.preventDefault();
    state.x-=event.deltaX;
    scheduleDraw();
    return;
  }
  const bounds=canvas.getBoundingClientRect();
  const scale=event.deltaMode===1?16:event.deltaMode===2?bounds.height:1;
  if (!event.deltaY) return;
  event.preventDefault();
  zoom(Math.exp(-Math.max(-120,Math.min(120,event.deltaY*scale))*(event.ctrlKey?.009:.0026)),
       event.clientX-bounds.left,event.clientY-bounds.top);
},{passive:false});
canvas.addEventListener('gesturestart',event=>{event.preventDefault();safariScale=1},{passive:false});
canvas.addEventListener('gesturechange',event=>{
  event.preventDefault();
  if(event.scale>0) {
    const bounds=canvas.getBoundingClientRect();
    zoom(event.scale/safariScale,event.clientX-bounds.left,event.clientY-bounds.top);
    safariScale=event.scale;
  }
},{passive:false});
canvas.addEventListener('keydown',event=>{
  if (event.key==='+' || event.key==='=') zoom(1.22);
  else if (event.key==='-') zoom(1/1.22);
  else if (event.key==='Home') resetZoom();
  else return;
  event.preventDefault();
});
canvas.addEventListener('pointerdown',event=>{
  if (event.button!==0 && event.pointerType==='mouse') return;
  if (event.pointerType==='touch') touches.set(event.pointerId,{x:event.clientX,y:event.clientY});
  if (touches.size>=2) {
    pinch=touchSpan();
    drag=null;
  } else {
    drag={id:event.pointerId,x:event.clientX,y:event.clientY,moved:false,originalX:state.x,originalY:state.y};
  }
  canvas.setPointerCapture(event.pointerId);
});
canvas.addEventListener('pointermove',event=>{
  if(touches.has(event.pointerId)) touches.set(event.pointerId,{x:event.clientX,y:event.clientY});
  const bounds=canvas.getBoundingClientRect();
  if(pinch && touches.size>=2) {
    const next=touchSpan();
    if(pinch.distance>0 && next.distance>0) {
      zoom(next.distance/pinch.distance,pinch.x-bounds.left,pinch.y-bounds.top);
      state.x+=next.x-pinch.x;
      state.y+=next.y-pinch.y;
    }
    pinch=next;
    return;
  }
  const x=event.clientX-bounds.left,y=event.clientY-bounds.top;
  if (drag?.id===event.pointerId && (Math.hypot(event.clientX-drag.x,event.clientY-drag.y)>4 || drag.moved)) {
    drag.moved=true;
    canvas.classList.add('dragging');
    state.x=drag.originalX+event.clientX-drag.x;
    state.y=drag.originalY+event.clientY-drag.y;
    $('tooltip').hidden=true;
    scheduleDraw();
    return;
  }
  const label=mapLabel(x,y);
  const hit=label?null:closest(x,y);
  canvas.classList.toggle('over-topic',Boolean(label));
  const tooltip=$('tooltip');
  tooltip.hidden=!hit;
  if (hit && event.pointerType==='mouse') {
    tooltip.textContent=[hit.title,hit.group,hit.year].filter(Boolean).join(' · ');
    tooltip.style.left=Math.max(6,Math.min(bounds.width-tooltip.offsetWidth-7,x+12))+'px';
    tooltip.style.top=Math.max(4,Math.min(bounds.height-tooltip.offsetHeight-5,y-45))+'px';
  }
});
function finishPointer(event,selectPoint) {
  touches.delete(event.pointerId);
  if (touches.size<2) pinch=null;
  if (selectPoint && drag?.id===event.pointerId && !drag.moved) {
    const rect=canvas.getBoundingClientRect();
    const x=event.clientX-rect.left,y=event.clientY-rect.top;
    const label=mapLabel(x,y);
    if (label) applyGroup(label.name);
    else {
      const found=closest(x,y);
      if (found) void select(found.id,false,true);
    }
  }
  drag=null;
  canvas.classList.remove('dragging');
}
canvas.addEventListener('pointerup',event=>finishPointer(event,true));
canvas.addEventListener('pointercancel',event=>finishPointer(event,false));
canvas.addEventListener('pointerleave',()=>{$('tooltip').hidden=true});
$('zoom-plus').onclick=()=>zoom(1.25);
$('zoom-minus').onclick=()=>zoom(1/1.25);
$('zoom-reset').onclick=resetZoom;
new ResizeObserver(resetZoom).observe(canvas);

function applyGroup(name) {
  $('group').value=$('group').value===name?'':name;
  resetZoom();
  filter();
}

function graph() {
  const panel=$('graph-panel');
  const item=state.detail;
  if (!item) {
    panel.innerHTML='<div class="graph-stage"><p class="quiet">Выберите публикацию в каталоге.</p><a class="button" href="#catalog">Открыть каталог</a></div>';
    return;
  }
  const LIMIT=8;
  const total=item.relations.length;
  const edges=item.relations.slice(state.edgePage*LIMIT,(state.edgePage+1)*LIMIT);
  const related=edges.length?edges:item.similar.slice(0,5).map(x=>({type:'similarTo',target:x.id,label:x.title,clazz:'Publication',evidence:[]}));
  const hue=light
    ? {authoredBy:'#743146',researchInstitution:'#91694e',hasTopic:'#516c61',publishedAt:'#655773',hasVersion:'#824369',cites:'#4e6574'}
    : {authoredBy:'#75d1f8',researchInstitution:'#e1b380',hasTopic:'#83d5c6',publishedAt:'#afbef2',hasVersion:'#d3a9dc',cites:'#98b4d2'};
  const graphContents=related.map((edge,i)=>{
    const angle=Math.PI*2*i/related.length-Math.PI/2;
    const x=280+177*Math.cos(angle),y=221+151*Math.sin(angle);
    const color=hue[edge.type]||(light?'#80606a':'#abc7e2');
    const name=edge.label.length>28?edge.label.slice(0,26)+'…':edge.label;
    return `<line x1="280" y1="221" x2="${x}" y2="${y}" stroke="${color}" stroke-opacity=".53" ${edge.type==='similarTo'?'stroke-dasharray="4 5"':''}/>
      <g class="node" role="button" tabindex="0" data-edge="${i}" aria-label="${attr((labels[edge.type]||'Близость')+' '+edge.label)}">
      <title>${esc(edge.label)}</title><rect x="${x-70}" y="${y-12}" width="140" height="48" rx="5" fill="transparent" pointer-events="all"/>
      <circle cx="${x}" cy="${y}" r="11" fill="var(--node-fill)" stroke="${color}"/>
      <circle cx="${x}" cy="${y}" r="3" fill="${color}"/>
      <rect x="${x-70}" y="${y+16}" width="140" height="19" rx="4" fill="var(--node-tag)"/>
      <text x="${x}" y="${y+30}" fill="var(--node-label)" font-size="12" text-anchor="middle">${esc(name)}</text></g>`;
  }).join('');
  panel.innerHTML=`<div class="graph-stage"><svg viewBox="0 0 560 460" aria-label="Граф связей выбранной статьи">
    <circle cx="280" cy="221" r="151" fill="none" stroke="var(--atlas-line)" stroke-dasharray="3 7"/>
    ${graphContents}
    <circle cx="280" cy="221" r="31" fill="var(--node-tag)" stroke="var(--node-line)"/>
    <circle cx="280" cy="221" r="19" fill="var(--node-center)"/>
    <circle cx="280" cy="221" r="5" fill="var(--node-core)"/>
    <text x="280" y="270" text-anchor="middle" fill="var(--node-label)" font-size="13">Публикация</text>
    </svg></div>
    <div class="graph-links"><b>Связи</b><p class="section-note">${n(total)} подтверждённых</p>
    ${related.map((edge,i)=>`<button class="text-button" data-edge="${i}">${esc(labels[edge.type]||'Близость')} · ${esc(edge.label)}</button>`).join('')}
    ${total>LIMIT?`<div><button class="button" data-edges="-1" ${state.edgePage===0?'disabled':''}>‹</button>
     <button class="button" data-edges="1" ${(state.edgePage+1)*LIMIT>=total?'disabled':''}>›</button></div>`:''}
    ${item.similar.length&&edges.length?`<details><summary>Похожие заголовки</summary>
      <p class="section-note">Лексическая близость · коэффициент Жаккара</p>
      ${item.similar.map(x=>row({id:x.id,title:x.title},Math.round(x.score*100)+'%')).join('')}</details>`:''}
    <p class="section-note">Выберите узел для просмотра источника и соседей.</p>
    <div id="edge-details" aria-live="polite"></div></div>`;
  async function edgeDetails(index) {
    const edge=related[index];
    const target=$('edge-details');
    const proof=edge.evidence.map(o=>{
      const url=safeLink(o.url);
      return `<li>${url?`<a href="${attr(url)}" target="_blank" rel="noopener noreferrer">${esc(o.source)}</a>`:esc(o.source)} · ${esc(o.sid)}
        ${o.evidence?`<br><small>${esc(o.evidence)}</small>`:''}</li>`;
    }).join('');
    target.innerHTML=`<h3>${esc(edge.label)}</h3><p class="quiet">${esc(labels[edge.type]||'Лексическая близость')}: ${esc(edge.type)}</p>
      ${proof?`<ul>${proof}</ul>`:''}${edge.clazz==='Publication'?row({id:edge.target,title:'Открыть публикацию'}):''}`;
    if (edge.clazz==='Publication' || edge.clazz==='Version') return;
    try {
      const result=await api('/api/neighbors?id='+encodeURIComponent(edge.target));
      if ($('edge-details')!==target || !target.textContent.includes(edge.label)) return;
      target.insertAdjacentHTML('beforeend',`<p class="section-note">Соседние публикации · ${n(result.total)}</p>`+
        result.items.filter(x=>x.id!==item.id).map(x=>row(x)).join(''));
    } catch (error) {
      target.insertAdjacentHTML('beforeend',`<p role="alert">${esc(error.message)}</p>`);
    }
  }
  panel.querySelectorAll('[data-edge]').forEach(node=>{
    node.addEventListener('click',()=>void edgeDetails(Number(node.dataset.edge)));
    node.addEventListener('keydown',event=>{
      if (node.tagName.toLowerCase()==='g' && ['Enter',' '].includes(event.key)) {
        event.preventDefault();
        void edgeDetails(Number(node.dataset.edge));
      }
    });
  });
}

async function changes() {
  const panel=$('changes-panel');
  panel.innerHTML='<p class="quiet" role="status">Загрузка снимков…</p>';
  if (published) {
    try {
      const {metrics,collectedAt,sourceCounts}=await snapshot('catalog');
      panel.innerHTML=`<h2>Публичный снимок каталога</h2>
        <p>Последний сбор метаданных: ${esc(shortTime.format(new Date(collectedAt)))} МСК.</p>
        <p>${n(metrics.unique)} уникальных публикаций в общем каталоге.</p>
        ${sourceCounts?`<ul>${Object.entries(sourceCounts).map(([source,count])=>`<li>${esc(source)} · ${n(count)}</li>`).join('')}</ul>
        <p class="quiet">Одна публикация может встречаться в нескольких источниках.</p>`:''}
        ${browserUpdates?`<p>Через «Сбор данных» можно добавить свежие записи в этом браузере.</p>`:''}`;
    } catch (error) {
      panel.textContent=error.message;
    }
    return;
  }
  try {
    const [diff,runs]=await Promise.all([api('/api/changes'),api('/api/runs')]);
    const sections=[['Добавлено',diff.added],['Поля изменились',diff.changed],['Пересмотрено',diff.revised],
      ['Не вернулись из источника',diff.not_returned],['Убрано из снимка',diff.removed]];
    const count=x=>n(x?.length || 0);
    const date=new Intl.DateTimeFormat('ru-RU',{dateStyle:'medium',timeStyle:'short',timeZone:'Europe/Moscow'});
    panel.innerHTML=`<div class="change-cards">${sections.map(([label,items])=>`<div><strong>${count(items)}</strong>${label}</div>`).join('')}</div>
      <p class="quiet">Снимок ${esc(diff.before?.slice(0,8)||'первый')} → ${esc(diff.after?.slice(0,8)||'—')}. Пропуск в ответе источника не означает отзыв.</p>
      ${sections.map(([label,items])=>`<details><summary>${label} · ${count(items)}</summary>
        ${items?.length?`<ul>${items.slice(0,24).map(x=>`<li>${esc(x.title||x.id||x.record)}${x.fields?
          `<ul>${Object.entries(x.fields).map(([field,v])=>`<li>${esc(field)} · ${esc(JSON.stringify(v.before))} → ${esc(JSON.stringify(v.after))}</li>`).join('')}</ul>`:''}
          ${x.reason?` · ${esc(x.reason)}`:''}${x.source?` · ${esc(x.source)}`:''}</li>`).join('')}</ul>`:'<p class="quiet">Нет записей.</p>'}
        ${items?.length>24?`<p class="quiet">Показано 24 из ${count(items)}.</p>`:''}</details>`).join('')}
      <h2>Запуски сбора</h2>
      ${runs.length?[...runs].reverse().map(run=>`<details><summary>${esc(date.format(new Date(run.started)))} · ${esc(run.input.query)}</summary>
      <p>${run.status==='complete'?'Завершён':'Частичный результат'} · ответов ${n(run.responses)}</p>
      <ul>${Object.entries(run.sources).map(([source,amount])=>`<li>${esc(source)} · ${n(amount)}${run.errors[source]?' · '+esc(run.errors[source]):''}</li>`).join('')}</ul></details>`).join(''):
        '<p class="quiet">Пока нет запусков.</p>'}
      <h2>Партнёры по темам</h2>
      <p class="quiet">Тройка организаций с подтверждающими публикациями по темам задания.</p>
      <button class="button" id="partners">Рассчитать</button><div id="partner-result" aria-live="polite"></div>`;
    $('partners').onclick=async()=>{
      try {
        const response=await api('/api/partners');
        $('partner-result').innerHTML=(response.status!=='covered'?'<p class="quiet">Для полной тройки недостаточно подтверждений.</p>':'')+
          response.selected.map(org=>`<details><summary>${esc(org.name)}</summary>${Object.entries(org.topics).map(([topic,ids])=>
            `<p>${esc(topic)} · ${n(ids.length)} работ</p>${ids.slice(0,4).map(id=>state.byId.has(id)?row(state.byId.get(id)):'').join('')}`).join('')}</details>`).join('');
      } catch (error) { $('partner-result').textContent=error.message; }
    };
  } catch (error) { panel.innerHTML=`<p role="alert">${esc(error.message)}</p>`; }
}

function compare() {
  const a=state.compare.a,b=state.compare.b;
  const c=a&&b?[...a].filter(id=>b.has(id)).length:null;
  const breakdown=items=>{
    const values=new Map();
    for (const id of items||[]) {
      const w=state.byId.get(id);
      if (w) values.set(w.group,(values.get(w.group)||0)+1);
    }
    return values;
  };
  const ga=breakdown(a),gb=breakdown(b);
  $('comparison').innerHTML=`<table class="comparison"><thead><tr><th>Тема</th><th>А</th><th>Б</th></tr></thead><tbody>
    <tr><th>Публикаций</th><td>${a?n(a.size):'—'}</td><td>${b?n(b.size):'—'}</td></tr>
    ${Object.keys(colors).filter(g=>ga.has(g)||gb.has(g)).map(g=>`<tr><td>${esc(g)}</td>
      <td>${a?n(ga.get(g)||0):'—'}</td><td>${b?n(gb.get(g)||0):'—'}</td></tr>`).join('')}
    </tbody></table><p class="quiet">Пересечение · ${c===null?'—':n(c)}</p>`;
}

function exportCSV() {
  const quote=value=>{
    const text=String(value??'');
    return '"'+(/^[=+\-@\t\r]/.test(text)?"'":'')+text.replace(/"/g,'""')+'"';
  };
  const rows=[['ID','Название','Год','Дата публикации','Первое появление (UTC)','DOI','Язык','Источники','Организации','Группа'],
    ...state.filtered.map(w=>[w.id,w.title,w.year,w.published,w.first_seen,w.doi,w.language,w.sources.join(' | '),w.institutions.join(' | '),w.group])];
  const blob=new Blob(['\ufeff',rows.map(r=>r.map(quote).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'});
  const url=URL.createObjectURL(blob);
  const link=document.createElement('a');
  link.href=url;link.download='publications.csv';link.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}

document.addEventListener('click',event=>{
  const hit=event.target.closest('button');
  if (!hit) return;
  if(hit.dataset.mapMode && hit.dataset.mapMode!==state.mapMode) {
    state.mapMode=hit.dataset.mapMode;
    for(const button of document.querySelectorAll('[data-map-mode]')) {
      button.setAttribute('aria-pressed',String(button===hit));
    }
    $('view-note').textContent=mapCaption();
    buildMapLayout();
    resetZoom();
  }
  if (hit.hasAttribute('data-year')) {
    state.range='';
    $('year').value=hit.dataset.year;
    resetZoom();
    filter();
  }
  if (hit.hasAttribute('data-range')) {
    state.newOnly=null;
    state.range=hit.dataset.range;
    if (ranges[state.range]?.hours) $('range-basis').value='first-seen';
    if (state.range) $('year').value='';
    resetZoom();
    filter();
  }
  if (hit.hasAttribute('data-online-search')) {
    $('collection').elements.mode.value=$('language').value==='en'?'recent-en':'recent';
    $('collection').elements.query.value=$('query').value;
    $('collect-open').click();
  }
  if (hit.hasAttribute('data-all-results')) {
    state.newOnly=null;
    filter();
  }
  if (hit.dataset.group) applyGroup(hit.dataset.group);
  if (hit.dataset.work) void select(hit.dataset.work,state.view==='graph',true,hit);
  if (hit.dataset.page) {state.page+=Number(hit.dataset.page);catalog();}
  if (hit.dataset.edges) {state.edgePage+=Number(hit.dataset.edges);graph();}
  if (hit.hasAttribute('data-close')) {
    const dialog=hit.closest('dialog');
    if (window.parserMotionClose) window.parserMotionClose(dialog);
    else dialog.close();
  }

});
document.addEventListener('keydown',event=>{
  if (event.key==='/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName) && !$('filters').hidden &&
      !document.querySelector('dialog[open]')) {
    event.preventDefault();$('query').focus();
  }
});
$('filters').addEventListener('submit',event=>{
  event.preventDefault();
  state.newOnly=null;
  filter();
  if (state.view!=='catalog') location.hash='catalog';
});
for (const id of ['query','organization','topic','group-search']) $(id).addEventListener('input',filter);
for (const id of ['year','source','language','group','order','range-basis']) $(id).addEventListener('change',filter);
$('year-archive').addEventListener('change',()=>{
  if(!$('year-archive').value) return;
  state.range='';
  $('year').value=$('year-archive').value;
  resetZoom();
  filter();
});
$('reset').onclick=()=>{ state.range='';state.newOnly=null;$('filters').reset();$('group-search').value='';resetZoom();filter(); };
$('more-filters').onclick=()=>{
  const area=$('extra-filters');area.hidden=!area.hidden;
  $('more-filters').setAttribute('aria-expanded',String(!area.hidden));
};
function setRail(expanded) {
  $('details-rail').hidden=!expanded;
  $('explorer').toggleAttribute('data-rail-collapsed',!expanded);
  const toggle=$('rail-toggle');
  toggle.setAttribute('aria-expanded',String(expanded));
  toggle.querySelector('span').textContent=expanded?'Свернуть панель':'Развернуть панель';
}
$('rail-toggle').onclick=()=>setRail($('details-rail').hidden);
$('collect-open').onclick=()=>$('collect-dialog').showModal();
$('show-new').onclick=()=>{
  $('filters').reset();
  $('group-search').value='';
  state.range='';
  state.newOnly=state.newIds;
  const dialog=$('collect-dialog');
  if (window.parserMotionClose) window.parserMotionClose(dialog);
  else dialog.close();
  location.hash='catalog';
  filter();
};
$('compare-open').onclick=()=>{compare();$('compare-dialog').showModal()};
$('save-a').onclick=()=>{state.compare.a=new Set(state.filtered.map(w=>w.id));compare()};
$('save-b').onclick=()=>{state.compare.b=new Set(state.filtered.map(w=>w.id));compare()};
$('export').onclick=exportCSV;

let previousRun='';
async function poll() {
  try {
    const result=await api('/api/status');
    $('collection').querySelector('[type=submit]').disabled=result.active;
    $('resume').disabled=result.active;
    const errors=Object.entries(result.running?.errors||{}).map(([source,message])=>source+' · '+message);
    $('collect-status').textContent=[result.message,...errors].filter(Boolean).join(' · ');
    if ((!state.loading && result.version!==state.version) || (result.running?.id && result.running.finished!==previousRun)) {
      const previous=new Set(state.byId.keys());
      previousRun=result.running?.finished || '';
      await load();
      if (previous.size) {
        state.newIds=new Set(state.all.filter(item=>!previous.has(item.id)).map(item=>item.id));
        $('show-new').hidden=!state.newIds.size;
      }
    }
  } catch (error) {
    if ($('collect-dialog').open) $('collect-status').textContent=error.message;
  } finally { setTimeout(poll,2300); }
}

async function collect(resume) {
  const form=$('collection');
  const fields=new FormData(form);
  const data=Object.fromEntries(fields);
  if (browserUpdates) {
    const submit=form.querySelector('[type=submit]');
    if (submit.disabled || state.loading) return;
    submit.disabled=true;
    $('show-new').hidden=true;
    const mode=data.mode;
    $('collect-status').textContent=mode==='recent-ai'?'Ищу свежие работы по ИИ в OpenAlex…':'Проверяю Crossref, DataCite и HAL…';
    try {
      const {catalog}=await snapshot('catalog');
      const result=await browserUpdates.collect(catalog,data.query,Number(data.limit),mode);
      await load();
      state.newIds=new Set(result.added);
      $('show-new').hidden=!state.newIds.size;
      $('collect-status').textContent=[
        'Добавлено в этом браузере: '+n(result.added.length)+'.',
        result.counts.join(' · '),
        result.failures.length?'Без ответа: '+result.failures.join(', ')+'.':'',
        !result.saved?'Записи доступны до закрытия страницы.':'',
      ].filter(Boolean).join(' ');
    } catch (error) {
      $('collect-status').textContent=error.message;
    } finally { submit.disabled=false; }
    return;
  }
  try {
    await api('/api/collect',{...data,limit:Number(data.limit),sources:fields.getAll('sources'),resume});
    $('collect-status').textContent='Запуск сбора…';
  } catch (error) { $('collect-status').textContent=error.message; }
}
$('collection').onsubmit=event=>{event.preventDefault();void collect(false)};
$('resume').onclick=()=>void collect(true);
$('download-graph').addEventListener('click',async event=>{
  if (!state.rdfParts?.length) return;
  event.preventDefault();
  const link=event.currentTarget;
  if (link.getAttribute('aria-busy')==='true') return;
  const label=link.textContent;
  link.setAttribute('aria-busy','true');
  link.textContent='Готовлю RDF…';
  try {
    const parts=await Promise.all(state.rdfParts.map(async name=>{
      const response=await fetch(name);
      if (!response.ok) throw new Error('Не удалось скачать RDF');
      return response.blob();
    }));
    const url=URL.createObjectURL(new Blob(parts,{type:'application/gzip'}));
    const download=document.createElement('a');
    download.href=url;
    download.download='graph.nt.gz';
    download.click();
    setTimeout(()=>URL.revokeObjectURL(url),2000);
    link.textContent=label;
  } catch {
    link.textContent='Повторить скачивание RDF';
  } finally { link.removeAttribute('aria-busy'); }
});
function refreshPeriod() {
  if(state.range && !document.hidden && !state.loading && ['map','catalog'].includes(state.view)) {
    filter({preservePage:true});
  }
}
setInterval(refreshPeriod,60000);
document.addEventListener('visibilitychange',refreshPeriod);
window.addEventListener('hashchange',setView);
setView();
if(light) document.fonts.ready.then(scheduleDraw);
void load({initial:true});
if (browserUpdates) {
  for (const option of $('collection').elements.mode.options) {
    option.hidden=!['recent-ai','recent-all'].includes(option.value);
  }
  $('collect-sources').hidden=true;
  $('resume').hidden=true;
  $('collection').elements.limit.max='100';
  $('collection').elements.limit.value='60';
  $('collection').elements.query.previousSibling.textContent='Тема';
  $('collection').elements.query.placeholder='Оставьте пустым, чтобы найти свежие публикации';
  $('collect-description').textContent='OpenAlex для работ по ИИ. Crossref, DataCite и HAL для всех тем. Найденное сохраняется в этом браузере.';
} else if (published) $('collect-open').hidden=true;
else void poll();
