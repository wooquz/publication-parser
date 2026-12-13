'use strict';

if (document.documentElement.dataset.theme==='signal') startSignal();

function startSignal() {
  const panel=document.querySelector('.signal-preview');
  const status=document.getElementById('signal-status');
  const content=document.getElementById('signal-content');
  const pause=document.getElementById('signal-pause');
  const tabs=[...panel.querySelectorAll('.signal-tab')];
  const canvas=document.getElementById('signal-field');
  const ctx=canvas.getContext('2d');
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  const number=new Intl.NumberFormat('ru-RU');
  let active=0, playing=!reduced.matches, metrics=null, run=null, diff=null, state=null, signature='';
  let lastFrame=-1, nextPane=performance.now()+5500, shade=null, logicalWidth=1,logicalHeight=1;
  let windowVisible=true;
  const node=(name,text)=>{
    const element=document.createElement(name);
    if (text) element.textContent=text;
    return element;
  };
  const display=n=>n===undefined?'—':number.format(n);

  function render(force=false) {
    const next=JSON.stringify([active,metrics,run?.id,state?.active,state?.message,diff?.after]);
    if (next===signature && !force) return;
    signature=next;
    status.textContent=state?.active?'Сбор выполняется':metrics?state?.running?.status==='partial'?'Часть источников недоступна':'Каталог доступен':'Загрузка каталога';
    status.parentElement.dataset.phase=state?.active?'running':'idle';
    tabs.forEach((tab,i)=>tab.setAttribute('aria-pressed',String(i===active)));
    pause.textContent=playing?'Пауза':'Воспроизвести';
    pause.setAttribute('aria-pressed',String(!playing));
    const pane=node('div');
    pane.className='signal-pane';
    const stats=node('dl');
    function statistic(label,value) {
      const row=node('div');
      row.append(node('dt',label),node('dd',display(value)));
      stats.append(row);
    }
    function link(label,target) {
      const button=node('a',label);
      button.href=target;
      return button;
    }
    if (active===0) {
      pane.append(node('h2','Сбор публикаций'),node('p',state?.active?state.message:
        'По теме, автору или DOI через официальные научные API.'));
      if (run) {
        statistic('Ответов в последнем запуске',run.responses);
        pane.append(stats);
      }
      const open=node('button','Запустить сбор');
      open.type='button';
      open.onclick=()=>document.getElementById('collect-open').click();
      pane.append(open);
    } else if (active===1) {
      pane.append(node('h2','Последнее обновление'),node('p','Изменения по сравнению с предыдущим снимком.'));
      statistic('Новые',diff?.added?.length);
      statistic('Изменились',diff?.changed?.length);
      statistic('Не вернулись',diff?.not_returned?.length);
      pane.append(stats,link('Посмотреть обновления','#changes'));
    } else {
      pane.append(node('h2','Корпус публикаций'),node('p','Научные работы с источниками и связями.'));
      statistic('Публикации',metrics?.unique);
      statistic('На русском',metrics?.russian);
      statistic('На английском',metrics?.english);
      pane.append(stats,link('Открыть каталог','#catalog'));
    }
    content.replaceChildren(pane);
  }

  async function get(url) {
    const response=await fetch(url);
    if (!response.ok) throw new Error('Сервис недоступен');
    return response.json();
  }

  async function refresh() {
    try {
      const prior=state?.version;
      state=await get('/api/status');
      if (!metrics || prior!==state.version) {
        const [catalog,runs,changes]=await Promise.all([get('/api/catalog'),get('/api/runs'),get('/api/changes')]);
        metrics=catalog.metrics;
        run=runs.at(-1);
        diff=changes;
      }
      render();
    } catch {
      status.textContent='Не удалось обновить обзор';
    } finally { setTimeout(refresh,3100); }
  }

  function paint(time) {
    if (!ctx || !windowVisible || document.hidden || !logicalWidth || !logicalHeight) return;
    const frame=playing?Math.floor(time/150):0;
    if (frame===lastFrame) return;
    lastFrame=frame;
    const w=logicalWidth,h=logicalHeight;
    ctx.fillStyle=shade;
    ctx.fillRect(0,0,w,h);
    ctx.font='600 13px ui-monospace, Menlo, monospace';
    const salt=metrics?.russian??0;
    const spacing=18;
    for (let y=11,row=0; y<h; y+=spacing,row++) {
      for (let x=10,col=0; x<w; x+=spacing,col++) {
        const swing=Math.sin(col*.18+row*.46+frame*.067);
        const band=Math.sin(row*.33-col*.06+frame*.11);
        const alpha=Math.max(.035,(.37-y/h*.24)*(swing*.5+.5))*(.48+(.5+band*.5)*.49);
        ctx.fillStyle='rgba(233,241,247,'+alpha.toFixed(3)+')';
        const value=(row*577+col*13+salt+Math.floor(frame*.24+swing*5))%17;
        if(value%6!==0) ctx.fillText(value%2?'1':'0',x,y);
      }
    }
  }

  function resize() {
    const box=canvas.getBoundingClientRect();
    const scale=Math.min(devicePixelRatio||1,2);
    logicalWidth=box.width;
    logicalHeight=box.height;
    if (!ctx || !box.width || !box.height) return;
    canvas.width=Math.round(box.width*scale);
    canvas.height=Math.round(box.height*scale);
    ctx.setTransform(scale,0,0,scale,0,0);
    shade=ctx.createLinearGradient(0,0,0,box.height);
    shade.addColorStop(0,'#383d47');
    shade.addColorStop(.29,'#5e6773');
    shade.addColorStop(.7,'#2c3442');
    shade.addColorStop(1,'#0e1016');
    lastFrame=-1;
    paint(performance.now());
  }

  function playback(time) {
    if (windowVisible && !document.hidden && document.getElementById('workspace').dataset.view==='map') {
      if (playing && time>=nextPane) {
        active=(active+1)%tabs.length;
        nextPane=time+5500;
        render();
      }
      paint(time);
    }
    requestAnimationFrame(playback);
  }

  pause.onclick=()=>{
    playing=!playing;
    nextPane=performance.now()+5500;
    render(true);
  };
  tabs.forEach((tab,index)=>tab.onclick=()=>{
    active=index;
    playing=false;
    render(true);
  });
  reduced.addEventListener('change',()=>{
    if (reduced.matches) {
      playing=false;
      render(true);
    }
  });
  panel.hidden=false;
  new ResizeObserver(resize).observe(canvas);
  new IntersectionObserver(([entry])=>{windowVisible=entry.isIntersecting;}).observe(panel);
  render();
  void refresh();
  requestAnimationFrame(playback);
}
