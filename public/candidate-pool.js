import {inCandidatePool,poolChannels,poolOrigins,poolRows,poolStatus,poolStatusNames,sourceChannelNames} from './talent-source-model.js';
import {eligibleInterviewApplications} from './interview-scheduling.js';
import {renderCandidateCareerProfile} from './interview-material-display.js';

const stageNames={new:'新入库',review:'待复核',screening:'筛选中',contact:'沟通中',contacting:'沟通中',interview:'面试中',decision:'待决策',offer:'Offer',hired:'已入职',archived:'已归档',rejected:'未通过',withdrawn:'已退出',closed:'已关闭',ended:'已结束'};
const pageSize=20;
const initialFilters=()=>({query:'',channel:'',requirementId:'',sort:'joined',status:'all'});
const arr=value=>Array.isArray(value)?value:[];
const value=raw=>raw==null||String(raw).trim()===''?'—':String(raw);
const stamp=raw=>Number.isFinite(Date.parse(raw))?Date.parse(raw):0;
const validId=id=>typeof id==='string'&&Boolean(id.trim());
const joinedFormatter=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
const joinedLabel=c=>stamp(c.pool?.joinedAt)?joinedFormatter.format(new Date(c.pool.joinedAt)):'历史流程 · 时间未确认';
const hasBossIdentity=c=> (!c.source||c.source==='boss')&&validId(c.sourceAccountKey)&&validId(c.externalId);
const channelName=channel=>Object.hasOwn(sourceChannelNames,channel)?sourceChannelNames[channel]:channel||'历史来源';
const stageName=stage=>Object.hasOwn(stageNames,stage)?stageNames[stage]:stage||'未设置';
function isAttachment(row){
  if(!row||!validId(row.id)||row.onlineData)return false;
  const fields=[row.kind,row.materialKind,row.source,row.sourceMeta?.source,row.coverage,row.sourceMeta?.coverage,row.sourceMeta?.rendering];
  return !fields.some(item=>/online|wasm_canvas|canvas_ocr/i.test(item||''));
}

export function createCandidatePoolFeatures(ctx){
  const {state,all,byId,api,run,notify,render,loadWorkspace,setView,icon,escape:esc,badge,btn,pageHeader,dateLabel,modal,closeOverlay}=ctx;
  state.poolFilters={...initialFilters(),...state.poolFilters};
  state.poolPage||=1;
  state.poolView||='pool';
  const applications=c=>all('applications').filter(row=>row.candidateId===c.id);
  const scheduleApplications=c=>eligibleInterviewApplications({applications:all('applications'),requirements:all('requirements')},c.id);
  const ownConversations=c=>hasBossIdentity(c)?all('conversations').filter(row=>validId(row.id)&&(!row.source||row.source==='boss')&&(!row.candidateId||row.candidateId===c.id)&&row.sourceAccountKey===c.sourceAccountKey&&row.candidateExternalId===c.externalId):[];
  const ownSources=c=>hasBossIdentity(c)?all('sourcingCandidates').filter(row=>validId(row.id)&&row.candidateId===c.id&&row.sourceAccountKey===c.sourceAccountKey&&row.externalId===c.externalId):[];
  const idAttr=id=>`data-id="${esc(id)}"`;
  const jobTitle=(id,fallback='岗位待确认')=>esc(byId('requirements',id)?.title||fallback);
  const option=(id,label,selected)=>`<option value="${esc(id)}"${id===selected?' selected':''}>${esc(label)}</option>`;

  function scheduleCandidate(id){
    const candidate=byId('candidates',id);if(!inCandidatePool(candidate))return;
    const options=scheduleApplications(candidate);
    if(!options.length){showDetails(id,{scheduleAfterLink:true});notify('先为该候选人关联本场面试岗位，再填写安排。');return;}
    if(options.length===1){ctx.showScheduleForm?.(options[0].id);return;}
    modal(`${candidate.name||'候选人'} · 选择面试岗位`,'请选择本场面试的招聘需求。',
      `<form id="pool-schedule-application-form" data-candidate-id="${esc(id)}"><div class="field"><label for="pool-schedule-application">本场面试岗位 *</label>
      <select id="pool-schedule-application" name="applicationId" class="control" required><option value="">请选择本场岗位</option>${options.map(app=>option(app.id,byId('requirements',app.requirementId)?.title||'岗位待确认')).join('')}</select></div></form>`,
      `${btn('close','取消')}<button class="btn primary" type="submit" form="pool-schedule-application-form">${icon('calendar')}下一步</button>`,false,true);
  }

  function assessmentFor(c,requirementId=''){
    const sources=new Set(ownSources(c).map(row=>row.id));
    const match=sources.size?all('analyses').filter(row=>row.scene==='sourcing_match'&&row.candidateId===c.id&&sources.has(row.sourceId)&&(!requirementId||row.requirementId===requirementId)).sort((a,b)=>stamp(b.createdAt)-stamp(a.createdAt))[0]:null;
    const conversation=ownConversations(c).filter(row=>row.replyPriority&&(!requirementId||row.requirementId===requirementId)).sort((a,b)=>stamp(b.lastMessageAt)-stamp(a.lastMessageAt))[0];
    return {match,reply:conversation?.replyPriority,replyConversation:conversation};
  }
  function scoreMarkup(c){
    const a=assessmentFor(c,state.poolFilters.requirementId);
    const line=(record,label,requirementId)=>record?`<span class="pool-assessment-line">${label} <b>${record.stale?'待更新':Number.isFinite(record.score)?`${Math.round(record.score)}/100`:'资料待补'}</b><small>${jobTitle(requirementId,'岗位未确认')}</small></span>`:'';
    return line(a.match,'岗位匹配',a.match?.requirementId)+line(a.reply,'回复优先',a.replyConversation?.requirementId)||'<span class="pool-muted">暂无分析</span>';
  }
  function channelsHtml(c){
    const labels=new Set();
    for(const channel of poolChannels(c)){
      const origins=arr(c.pool.sources).filter(s=>s?.channel===channel&&s.origin&&s.origin!=='其他').map(s=>s.origin);
      if(origins.length)for(const origin of origins)labels.add(origin);
      else labels.add(channelName(channel));
    }
    return [...labels].map(label=>`<span class="pool-source-tag">${esc(label)}</span>`).join('')||badge('历史来源','gray');
  }
  function poolToolbar(f){
    const origins=[...new Set(all('candidates').filter(inCandidatePool).flatMap(poolOrigins))].sort((a,b)=>a.localeCompare(b,'zh-CN'));
    const sortOptions=[['joined','最近加入优先'],['joined_old','最早加入优先'],['name','按姓名']];
    return `<div class="pool-toolbar">
      <div class="pool-search">${icon('search')}<input class="control" id="pool-query" data-pool-filter="query" value="${esc(f.query)}" placeholder="搜索姓名、公司、岗位或技能" aria-label="搜索候选人池"></div>
      <select class="control" id="pool-channel" data-pool-filter="channel" aria-label="入池来源渠道"><option value="">全部来源渠道</option>
        <optgroup label="入池方式">${Object.entries(sourceChannelNames).map(([id,label])=>option(id,label,f.channel)).join('')}</optgroup>
        ${origins.length?`<optgroup label="招聘渠道">${origins.map(label=>option('origin:'+label,label,f.channel)).join('')}</optgroup>`:''}
      </select>
      <select class="control" id="pool-requirement" data-pool-filter="requirementId" aria-label="候选人池关联需求"><option value="">全部关联需求</option>${all('requirements').map(req=>option(req.id,req.title,f.requirementId)).join('')}</select>
      <select class="control" id="pool-sort" data-pool-filter="sort" aria-label="候选人池排序">${sortOptions.map(([id,label])=>option(id,label,f.sort)).join('')}</select>
      ${f.query||f.channel||f.requirementId?btn('pool-reset','清空筛选','close','small'):''}
    </div>`;
  }
  function personRow({candidate:c,apps,status}){
    const latest=arr(c.workHistory)[0]||arr(c.candidateProfile?.workHistory)[0];
    const company=c.company||latest?.company;
    const recentRole=!c.company||!latest?.company||c.company===latest.company?latest?.position:'';
    const recent=typeof latest==='string'&&!company?latest:company;
    const pair=(title,subtitle)=>`<strong title="${esc(value(title))}">${esc(value(title))}</strong><span class="pool-cell-sub" title="${esc(value(subtitle))}">${esc(value(subtitle))}</span>`;
    const roles=apps.map(a=>`<span class="pool-role"><strong>${jobTitle(a.requirementId,'需求已移除')}</strong><small>${esc(stageName(a.stage))}</small></span>`).join('');
    return `<tr>
      <td><button class="source-name-link" data-action="pool-detail" ${idAttr(c.id)}><span class="inbox-avatar">${esc(String(c.name||'候').slice(0,1))}</span><span><strong>${esc(c.name||'姓名待补')}</strong><small>${esc(c.city||'—')}</small></span></button></td>
      <td>${pair([c.degree,c.workYear].filter(Boolean).join(' · '),c.age?`年龄 ${c.age}`:c.school)}</td>
      <td>${pair(recent,recentRole)}</td><td>${pair(c.position,c.salary)}</td>
      <td><div class="pool-sources">${channelsHtml(c)}</div><span class="pool-date">${joinedLabel(c)}</span></td>
      <td><span class="pool-status pool-status-${status}">${poolStatusNames[status]}</span>${roles||'<span class="pool-muted">待关联需求</span>'}</td>
      <td>${scoreMarkup(c)}</td>
      <td><div class="pool-row-actions">${btn('pool-schedule','安排面试','calendar','primary small',idAttr(c.id))}${btn('pool-detail','查看资料','arrow','small',idAttr(c.id))}</div></td>
    </tr>`;
  }
  function renderPool(){
    const f=state.poolFilters;
    const {rows,counts,total}=poolRows({candidates:all('candidates'),applications:all('applications')},f);
    const pages=Math.max(1,Math.ceil(rows.length/pageSize));
    state.poolPage=Math.max(1,Math.min(state.poolPage,pages));
    const start=(state.poolPage-1)*pageSize,visible=rows.slice(start,start+pageSize);
    const pending=arr(state.data?.intakePending).length;
    const actions=(pending?btn('intake-pending',`简历待处理 · ${pending}`,'file','soft'):'')+btn('intake-open','新增候选人','plus','primary');
    const header=pageHeader('候选人池','上传简历、手动录入或从 BOSS 选入。每人只保留一份档案，可关联多个岗位。',actions);
    const tabs=Object.entries(poolStatusNames).map(([status,label])=>`<button type="button" data-action="pool-status" data-status="${status}" aria-pressed="${(f.status||'all')===status}">${label}<span>${counts[status]}</span></button>`).join('');
    const pagination=`<footer class="source-pagination"><span>${rows.length?`${start+1}–${Math.min(start+pageSize,rows.length)}`:'0'} / ${rows.length} 位</span>
      <div>${btn('pool-page','上一页','','small',`data-page="${state.poolPage-1}" ${state.poolPage===1?'disabled':''}`)}<span>${state.poolPage} / ${pages}</span>${btn('pool-page','下一页','','small',`data-page="${state.poolPage+1}" ${state.poolPage===pages?'disabled':''}`)}</div></footer>`;
    const empty=`<div class="pool-empty"><div class="empty-symbol">${icon('users')}</div><h3>候选人池还没有人选</h3>
      <p>点击「新增候选人」上传简历或手动建档，也可以从 BOSS 已有人选中挑选。</p>
      <div>${btn('navigate','浏览搜索 / 推荐','search','','data-view="sourcing"')}${btn('navigate','浏览消息人选','chat','','data-view="conversations"')}</div></div>`;
    return `${header}<section class="panel pool-panel">
      <div class="pool-switch"><div class="pool-tabs" role="group" aria-label="候选人状态">${tabs}</div>
        <div class="segmented"><button class="active" data-action="pool-view" data-layout="pool">${icon('list')}人选池</button><button data-action="pool-view" data-layout="pipeline">${icon('board')}招聘流程</button></div>
      </div>
      ${total?`${poolToolbar(f)}<div class="pool-table-wrap">
        <table class="pool-table"><thead><tr><th>候选人 / 城市</th><th>学历 / 经验</th><th>最近工作</th><th>个人期望</th><th>来源 / 首次加入</th><th>状态 / 关联需求</th><th>已有分析</th><th>操作</th></tr></thead>
        <tbody>${visible.map(personRow).join('')||'<tr><td colspan="8"><div class="source-empty">没有匹配的人选，可切换状态或调整筛选。</div></td></tr>'}</tbody></table>
      </div>${pagination}`:empty}</section>`;
  }

  function attachmentsHtml(c){
    const files=all('resumes').filter(row=>{
      if(row?.candidateId!==c.id||!isAttachment(row))return false;
      const app=row.applicationId&&byId('applications',row.applicationId);
      return !app||app.candidateId===c.id;
    }).sort((a,b)=>stamp(b.createdAt)-stamp(a.createdAt));
    const rows=files.map(row=>{
      const supplement=row.extraction?.completedAt?badge('已解析','green'):row.textStatus==='parsed'?
        btn('intake-supplement','解析补全','spark','small soft',`${idAttr(c.id)} data-resume-id="${esc(row.id)}"`):
        badge('无可用文本','gray');
      return `<article class="pool-source-record"><div><strong>${esc(row.name||'简历附件')}</strong><small>${row.source==='boss_download'?'BOSS 附件':'上传简历'}${row.createdAt?` · ${esc(dateLabel(row.createdAt))}`:''}${row.applicationId?` · ${jobTitle(byId('applications',row.applicationId)?.requirementId,'历史岗位')}`:''}</small></div>
        <div class="pool-role-actions">${supplement}<a class="btn small" href="/api/resumes/${encodeURIComponent(row.id)}/download" download>${icon('download')}下载原件</a></div></article>`;
    }).join('');
    return `<section><div class="pool-detail-heading"><h3>简历附件${files.length?' · '+files.length:''}</h3>${btn('intake-upload','追加简历','plus','small soft',idAttr(c.id))}</div>
      ${rows||'<p class="pool-muted">暂无简历附件</p>'}</section>`;
  }
  function sourcesHtml(c){
    const matches=ownSources(c),conversations=ownConversations(c);
    const sources=arr(c.pool.sources).filter(Boolean).map(source=>{
      let link='';
      const key=`data-source-id="${esc(source.sourceId)}"`;
      if(source.channel==='boss_search'&&matches.some(row=>row.id===source.sourceId))link=btn('pool-open-source','查看搜索原文','arrow','small',key);
      if(source.channel==='boss_message'&&conversations.some(row=>row.id===source.sourceId))link=btn('pool-open-message','查看消息资料','arrow','small',key);
      const heading=[...new Set([source.origin,channelName(source.channel)].filter(Boolean))].map(esc).join(' · ');
      const info=[source.referrer?`推荐人 ${esc(source.referrer)}`:'',source.addedAt?esc(dateLabel(source.addedAt)):'',source.requirementId?jobTitle(source.requirementId,'原关联需求'):''].filter(Boolean).join(' · ');
      return `<article class="pool-source-record"><div><strong>${heading}</strong>${info?`<small>${info}</small>`:''}${source.note?`<p>${esc(source.note)}</p>`:''}</div>${link}</article>`;
    }).join('');
    return `<section><h3>来源与入池记录</h3>${sources||`<div class="pool-sources">${channelsHtml(c)}</div>`}</section>`;
  }
  function rolesHtml(c,apps){
    const schedulable=new Set(scheduleApplications(c).map(row=>row.id));
    const roles=apps.map(a=>`<article class="pool-source-record"><div><strong>${jobTitle(a.requirementId)}</strong><small>${esc(stageName(a.stage))}</small></div>
      <div class="pool-role-actions">${schedulable.has(a.id)?btn('schedule','安排面试','calendar','primary small',idAttr(a.id)):''}${btn('candidate','进入招聘流程','arrow','small',idAttr(a.id))}</div></article>`).join('');
    const linked=new Set(apps.map(app=>app.requirementId));
    const options=all('requirements').filter(req=>!linked.has(req.id)).map(req=>option(req.id,req.title)).join('');
    return `<section><h3>关联岗位与招聘流程</h3>${roles||'<p class="pool-muted">尚未关联招聘需求</p>'}
      <form id="pool-link-requirement-form" data-candidate-id="${esc(c.id)}">
        ${options?`<label for="pool-link-requirement">关联已有招聘需求</label><div><select id="pool-link-requirement" name="requirementId" class="control" required><option value="">选择招聘需求</option>${options}</select><button type="submit" class="btn small">${icon('plus')}关联需求</button></div>`:
        `<div><span>暂无其他可关联岗位</span>${btn('navigate','查看招聘需求','arrow','small','type="button" data-view="requirements"')}</div>`}
      </form></section>`;
  }
  function analysisHtml(c){
    const {match,reply,replyConversation}=assessmentFor(c,state.poolFilters.requirementId);
    if(!match&&!reply)return '';
    const record=(label,a,requirementId)=>a?`<article class="pool-analysis-record"><strong>${label} · ${jobTitle(requirementId,'原评估岗位')}${!a.stale&&Number.isFinite(a.score)?' · '+Math.round(a.score)+'/100':''}</strong>${a.summary?`<p>${esc(a.summary)}</p>`:''}${a.stale?'<small>资料已变化，待更新</small>':''}</article>`:'';
    return `<section><h3>已有分析</h3>${record('岗位匹配',match,match?.requirementId)}${record('回复优先级',reply,replyConversation?.requirementId)}</section>`;
  }
  function showDetails(id,{scheduleAfterLink=false}={}){
    const c=byId('candidates',id);
    if(!inCandidatePool(c))return;
    const apps=applications(c),status=poolStatus(c,apps);
    const fact=(label,raw)=>`<div><label>${label}</label><strong>${esc(value(raw))}</strong></div>`;
    const details=`<div class="pool-detail">
      <section><div class="source-detail-facts">
        ${fact('学历 / 经验',[c.degree,c.workYear].filter(Boolean).join(' · '))}${fact('年龄（仅展示）',c.age)}${fact('所在 / 期望城市',c.city)}
        ${fact('个人期望岗位',c.position)}${fact('个人期望薪资',c.salary)}${fact('最近公司',c.company||c.workHistory?.[0]?.company)}
        ${fact('电话',c.phone)}${fact('邮箱',c.email)}${fact('首次加入候选人池',joinedLabel(c))}
      </div>${c.briefIntroduction?`<p>${esc(c.briefIntroduction)}</p>`:''}</section>
      ${attachmentsHtml(c)}${rolesHtml(c,apps)}${analysisHtml(c)}
      <section>${renderCandidateCareerProfile(c.candidateProfile||c,{escape:esc,briefText:c.briefIntroduction})}
        ${c.skills?`<h3>专业技能</h3><p>${esc(c.skills)}</p>`:''}${c.projects?`<h3>项目经历</h3><p>${esc(c.projects)}</p>`:''}
      </section>${sourcesHtml(c)}</div>`;
    const reserve=c.pool.reserve===true;
    const storage=status!=='active'||reserve?btn('pool-reserve',reserve?'移出人才储备':'加入人才储备','', '',`${idAttr(id)} data-reserve="${!reserve}"`):'';
    modal(`${c.name||'候选人'} · 候选人池档案`,poolStatusNames[status],details,
      `${btn('candidate-profile-edit','编辑候选人资料','edit','',idAttr(c.id))}${storage}${btn('close','关闭')}${btn('pool-schedule','安排面试','calendar','primary',idAttr(c.id))}`,true);
    document.querySelector('.modal')?.classList.add('source-detail-modal');
    if(scheduleAfterLink){
      const form=document.getElementById('pool-link-requirement-form');
      if(form){
        form.dataset.scheduleAfterLink='true';
        if(form.querySelector('[name="requirementId"]')){
          form.insertAdjacentHTML('afterbegin','<p class="pool-schedule-note">关联本场招聘需求后将继续安排面试。</p>');
          form.querySelector('[name="requirementId"]').focus();
        }
        form.scrollIntoView?.({block:'center'});
      }
    }
  }
  function handleInput(event){
    const field=event.target,key=field.dataset.poolFilter;
    if(!key)return false;
    if(Object.hasOwn(state.poolFilters,key)&&state.poolFilters[key]!==field.value){
      state.poolFilters[key]=field.value;
      state.poolPage=1;
      render();
    }
    return true;
  }
  function handleAction(button){
    const {action,id}=button.dataset;
    if(!action?.startsWith('pool-'))return false;
    if(action==='pool-view'){state.poolView=button.dataset.layout||'pool';render();}
    else if(action==='pool-detail')showDetails(id);
    else if(action==='pool-schedule')scheduleCandidate(id);
    else if(action==='pool-page'){state.poolPage=Number(button.dataset.page)||1;render();}
    else if(action==='pool-status'&&Object.hasOwn(poolStatusNames,button.dataset.status)){
      state.poolFilters.status=button.dataset.status;state.poolPage=1;render();
    }else if(action==='pool-reset'){
      state.poolFilters={...initialFilters(),status:state.poolFilters.status};state.poolPage=1;render();
    }else if(action==='pool-reserve'){
      const candidate=byId('candidates',id),reserve=button.dataset.reserve==='true';
      if(!inCandidatePool(candidate)||reserve&&poolStatus(candidate,applications(candidate))==='active')return true;
      run(button,async()=>{
        await api('/api/candidate-pool/reserve','POST',{candidateId:id,reserve});
        await loadWorkspace();
        showDetails(id);
        notify(reserve?'已加入人才储备，保留原岗位进度。':'已移出人才储备，保留原岗位进度。');
      });
    }else if(action==='pool-open-source'){closeOverlay();setView('sourcing');ctx.openSourcingDetails?.(button.dataset.sourceId);}
    else if(action==='pool-open-message'){closeOverlay();setView('conversations');ctx.openConversationDetails?.(button.dataset.sourceId);}
    return true;
  }
  function handleSubmit(event){
    const form=event.target;
    if(!['pool-link-requirement-form','pool-schedule-application-form'].includes(form.id))return false;
    event.preventDefault();if(!form.reportValidity())return true;
    const c=byId('candidates',form.dataset.candidateId);
    if(!inCandidatePool(c))return true;
    if(form.id==='pool-schedule-application-form'){
      const applicationId=new FormData(form).get('applicationId');
      if(!scheduleApplications(c).some(application=>application.id===applicationId)){notify('请选择该候选人有效关联的面试岗位。',true);return true;}
      ctx.showScheduleForm?.(applicationId);
      return true;
    }
    const requirementId=new FormData(form).get('requirementId');
    if(!byId('requirements',requirementId)){notify('请选择有效招聘需求。',true);return true;}
    run(event.submitter,async()=>{
      await api('/api/candidate-pool/link','POST',{candidateId:c.id,requirementId});
      await loadWorkspace();
      notify('已关联招聘需求，首次入池时间保持不变。');
      if(form.dataset.scheduleAfterLink==='true'){
        const application=scheduleApplications(c).find(row=>row.requirementId===requirementId);
        if(application){ctx.showScheduleForm?.(application.id);return;}
        notify('关联结果尚未包含有效岗位流程，请刷新后核对。',true);
      }
      showDetails(c.id);
    });
    return true;
  }
  return {renderPool,showDetails,scheduleCandidate,handleInput,handleAction,handleSubmit};
}
