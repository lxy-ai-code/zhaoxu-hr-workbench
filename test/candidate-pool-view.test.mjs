import test from 'node:test';
import assert from 'node:assert/strict';
import { poolRows, poolStatus, sourcingRows } from '../public/talent-source-model.js';
import { createCandidatePoolFeatures } from '../public/candidate-pool.js';

const person=(id,channel='manual_entry')=>({id,name:'人选'+id,source:'manual',pool:{primaryChannel:channel,joinedAt:'2026-01-01T00:00:00Z',sources:[{channel}]}});
const application=(candidateId,stage,id='job')=>({id:'app-'+candidateId+'-'+id,candidateId,stage,requirementId:id});
const escape=value=>String(value??'').replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;');
function fixture(t){
  const old=globalThis.document;
  globalThis.document={querySelector:()=>null};
  t.after(()=>{if(old)globalThis.document=old;else delete globalThis.document;});
  const candidate=person('one','manual_resume');
  const data={candidates:[candidate],requirements:[{id:'job',title:'研发岗'}],applications:[],resumes:[]};
  const calls=[],modals=[],pending=[];
  const context={
    state:{data},all:key=>data[key]||[],byId:(key,id)=>data[key]?.find(row=>row.id===id),
    icon:()=>'',escape,dateLabel:val=>val,badge:label=>escape(label),btn:(a,label,s,k,extra='')=>'<button data-action="'+a+'" '+extra+'>'+escape(label)+'</button>',
    pageHeader:(title,subtitle,actions)=>title+actions,notify:()=>{},modal:(...args)=>modals.push(args),render:()=>{},
    run:(button,fn)=>pending.push(fn()),api:async(...args)=>calls.push(args),loadWorkspace:async()=>{},
  };
  return {candidate,data,calls,modals,pending,pool:createCandidatePoolFeatures(context)};
}

test('one person, one status across multiple roles, with active taking priority over reserve',()=>{
  const first=person('a'),second=person('b'),third=person('c'),fourth=person('d');
  first.pool.reserve=second.pool.reserve=true;
  const data={candidates:[first,second,third,fourth,first,{id:'not-pooled'}],applications:[application('a','hired'),application('a','contact','other'),application('b','review'),application('c','new'),application('c','archived','other'),application('d','hired')]};
  const original=structuredClone(data);
  const {counts,rows,total}=poolRows(data,{status:'active'});
  assert.deepEqual(counts,{all:4,active:1,reserve:1,pending:1,ended:1});
  assert.equal(total,4);
  assert.deepEqual(rows.map(row=>row.candidate.id),['a']);
  for(const stage of ['contact','contacting','interview','decision','offer']){
    assert.equal(poolStatus(first,[application('a',stage)]),'active');
  }
  for(const stage of ['new','review','screening']){
    assert.equal(poolStatus(third,[application('c',stage)]),'pending');
  }
  assert.equal(poolStatus(third,[application('other','offer')]),'pending');
  assert.equal(poolStatus(second,[application('b','archived')]),'reserve');
  assert.equal(poolStatus(fourth,[application('d','archived'),application('d','hired','other')]),'ended');
  assert.deepEqual(data,original);
});

test('source, channel, role and profile filters combine without promoting BOSS imports',()=>{
  const c=person('one','manual_resume');
  c.pool.sources.push({channel:'manual_entry',origin:'员工内推',referrer:'推荐人甲'});
  c.skills='SQL';
  c.workHistory=[{company:'测试单位',position:'工程师'}];
  const data={candidates:[c,person('two'),{id:'not-pooled',skills:'SQL'}],applications:[application('one','new')]};
  for(const channel of ['manual_resume','manual_entry','origin:员工内推']){
    for(const query of ['推荐人甲','sql','测试单位','工程师']){
      const {counts,rows}=poolRows(data,{query,channel,requirementId:'job',status:'pending'});
      assert.equal(counts.all,1);assert.equal(rows[0].candidate.id,'one');
    }
  }
  assert.equal(poolRows(data,{channel:'boss_message'}).rows.length,0);
  assert.equal(sourcingRows({...data,sourcingCandidates:[{id:'unknown',candidateId:'one',profile:{name:'原资料'}}]})[0].pool,false);
});

test('manual profile shows only its attachments, masks unsafe HTML and surfaces pending and supplemental actions',t=>{
  const {candidate:c,data,modals,pool,calls}=fixture(t);
  Object.assign(c,{email:'one@example.invalid',phone:'12345',skills:'SQL',projects:'<img>项目',workHistory:[{company:'测试单位',position:'实习生'}]});
  c.pool.sources[0]={channel:'manual_resume',origin:'员工内推',referrer:'<em>推荐人',note:'<script>备注'};
  data.intakePending=[{},{}];
  data.applications.push(application('someone','interview'));
  data.conversations=[{id:'unowned',replyPriority:{score:98,summary:'unauthorized'}}];
  data.resumes=[
    {id:'new-file',candidateId:'one',source:'boss_download',textStatus:'parsed',name:'<script>原件.pdf'},
    {id:'processed',candidateId:'one',textStatus:'parsed',extraction:{completedAt:'2026-01-01T00:00:00Z'}},
    {id:'scan',candidateId:'one',textStatus:'needs_ocr'},
    {id:'retired',candidateId:'one',source:'boss_online',textStatus:'parsed'},
    {id:'unowned',candidateId:'someone',textStatus:'parsed'},
    {id:'bad-role',candidateId:'one',applicationId:'app-someone-job',textStatus:'parsed'},
  ];
  const html=pool.renderPool();
  assert.match(html,/data-action="intake-open"/);assert.match(html,/简历待处理 · 2/);
  for(const text of ['测试单位','实习生','员工内推','待筛选'])assert.ok(html.includes(text));
  assert.doesNotMatch(html,/98\/100|12345|one@example/);
  pool.showDetails('one');
  const body=modals.at(-1)[2];
  for(const text of ['one@example.invalid','12345','SQL','&lt;img&gt;项目','&lt;em&gt;推荐人','&lt;script&gt;备注','已解析','/api/resumes/processed/download','/api/resumes/scan/download'])assert.ok(body.includes(text),text);
  assert.match(body,/data-action="intake-upload" data-id="one"/);
  assert.match(body,/data-action="intake-supplement" data-id="one" data-resume-id="new-file"/);
  assert.equal((body.match(/intake-supplement/g)||[]).length,1);
  assert.doesNotMatch(body,/<script>|<img>|<em>|unowned|retired|bad-role|unauthorized/);
  assert.deepEqual(calls,[]);
});

test('status tab, reservation and linking are explicit operations on a candidate, independent of acquisition method',async t=>{
  const {pool,calls,pending,candidate,data}=fixture(t);
  assert.equal(pool.handleAction({dataset:{action:'pool-status',status:'reserve'}}),true);
  assert.doesNotMatch(pool.renderPool(),/人选one/);
  pool.handleAction({dataset:{action:'pool-reserve',id:'one',reserve:'true'}});
  await Promise.all(pending);
  candidate.pool.reserve=true;
  assert.match(pool.renderPool(),/人选one/);
  t.mock.method(globalThis,'FormData',function(){return {get:()=> 'job'};});
  const form={id:'pool-link-requirement-form',dataset:{candidateId:'one'},reportValidity:()=>true};
  pool.handleSubmit({target:form,preventDefault(){}});
  await Promise.all(pending);
  pool.handleAction({dataset:{action:'pool-reserve',id:'one',reserve:'false'}});
  await Promise.all(pending);
  data.applications.push(application('one','offer'));
  pool.handleAction({dataset:{action:'pool-reserve',id:'one',reserve:'true'}});
  assert.deepEqual(calls,[
    ['/api/candidate-pool/reserve','POST',{candidateId:'one',reserve:true}],
    ['/api/candidate-pool/link','POST',{candidateId:'one',requirementId:'job'}],
    ['/api/candidate-pool/reserve','POST',{candidateId:'one',reserve:false}],
  ]);
});
