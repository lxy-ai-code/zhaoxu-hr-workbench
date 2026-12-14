import test from 'node:test';
import assert from 'node:assert/strict';
import { createCandidateIntake } from '../public/candidate-intake.js';

const url = '/api/candidate-pool/intake';
const escape = value => String(value ?? '').replace(/[&<>"']/g,x=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[x]));
function harness(t) {
  const state = {data:{
    requirements:[{id:'open',title:'开发 <岗>'},{id:'closed',title:'旧岗位',status:'closed'}],
    candidates:[{id:'existing',pool:{},name:'已有人选'}],
    resumes:[{id:'resume',candidateId:'existing',name:'<旧简历>.txt'}],
    intakePending:[],
  }};
  const modal=[], requests=[], tasks=[], notices=[];
  const h={state,requests,notices,closed:0,loaded:0,prompt:0,html:()=>modal.at(-1).join(' '),
    reply:()=>({status:'created',candidateId:'new'})};
  const ctx={ state,escape,icon:()=>'',btn:(action,label,icon,kind,extra='')=>`<button data-action="${action}" ${extra}>${escape(label)}</button>`,
    all:key=>state.data[key],byId:(key,id)=>state.data[key]?.find(row=>row.id===id),
    api:async(...args)=>{requests.push(args);return h.reply(...args);},loadWorkspace:async()=>{h.loaded++;},
    notify:(...args)=>notices.push(args),modal:(...args)=>modal.push(args),closeOverlay:()=>{h.closed++;},
    run:(button,fn)=>{tasks.push(fn());},showExtractPrompt:()=>{h.prompt++;} };
  const ui=createCandidateIntake(ctx);
  t.mock.method(globalThis,'FormData',function(form){return Object.entries(form.values);});
  h.action=(action,extra={})=>ui.handleAction({dataset:{action,...extra}});
  h.submit=(kind,values,dataset={},files=[])=>{
    const form={id:`intake-${kind}-form`,dataset,values,elements:{files:{files}},reportValidity:()=>true};
    return ui.handleSubmit({target:form,submitter:{},preventDefault(){}});
  };
  h.done=()=>Promise.all(tasks);
  h.ui=ui;
  return h;
}

test('new candidate choices offer four single-purpose entries and link to the editable extraction prompt',t=>{
  const h=harness(t);
  assert.equal(h.action('intake-open'),true);
  for(const phrase of ['上传简历','手动录入','data-view="sourcing"','data-view="conversations"']) assert.ok(h.html().includes(phrase));
  assert.equal(h.action('navigate'),false);
  assert.equal(h.action('intake-upload'),true);
  assert.match(h.html(),/multiple/);
  assert.match(h.html(),/开发 &lt;岗&gt;/);
  assert.doesNotMatch(h.html(),/旧岗位/);
  for(const value of ['agent','model','manual']) assert.match(h.html(),new RegExp('value="'+value+'"'));
  h.action('intake-prompt');
  assert.equal(h.prompt,1);
});

test('manual candidate entry separates last role from desired job and sends no identity keys',async t=>{
  const h=harness(t); h.action('intake-manual');
  assert.match(h.html(),/最近任职岗位/);
  assert.match(h.html(),/期望岗位/);
  h.submit('manual',{name:'  ',origin:'其他'});
  assert.equal(h.requests.length,0);
  const source={origin:'员工内推',referrer:'合成推荐人',note:'实习生',requirementId:''};
  h.submit('manual',{...source,name:' 合成人选 ',position:'数据工程师',latestRole:'开发实习生',company:'示例公司',externalId:'illegal',id:'illegal'});
  await h.done();
  assert.deepEqual(h.requests,[[url,'POST',{...source,fields:{name:'合成人选',position:'数据工程师',company:'示例公司',workHistory:[{company:'示例公司',position:'开发实习生'}]}}]]);
  assert.equal(h.closed,1);
});

test('batch upload processes files in order, keeps per-file failures isolated and never re-sends a failed file',async t=>{
  const h=harness(t);
  const recipe={origin:'主动投递',referrer:'',note:'',requirementId:'open',generator:'agent'};
  let active=0,max=0;
  h.reply=async(_url,_method,params)=>{
    active++;max=Math.max(max,active);await new Promise(resolve=>setImmediate(resolve));active--;
    if(params.name==='fail.txt')throw new Error('暂不可用');
    if(params.name==='<first>.txt')h.state.data.candidates.push({id:'p1',pool:{}});
    return params.name==='last.txt'?{status:'review',pending:{id:'pending'}}:{status:'created',candidateId:'p1'};
  };
  const files=['<first>.txt','ignore.exe','fail.txt','last.txt'].map(name=>new File(['样本'],name));
  h.submit('upload',recipe,{},files);
  await h.done();
  assert.equal(max,1);assert.equal(h.loaded,1);
  assert.deepEqual(h.requests.map(call=>call[2].name),['<first>.txt','fail.txt','last.txt']);
  assert.deepEqual(h.requests[0],[url,'POST',{...recipe,name:'<first>.txt',contentBase64:Buffer.from('样本').toString('base64')}]);
  h.action('intake-progress');
  assert.match(h.html(),/&lt;first&gt;/);
  assert.match(h.html(),/4 \/ 4/);
  assert.match(h.html(),/暂不可用/);
  assert.match(h.html(),/data-id="pending"/);
  assert.match(h.html(),/data-id="p1"/);
});

test('an existing attachment can supplement only its own candidate, without another upload',async t=>{
  const h=harness(t);
  h.action('intake-supplement',{id:'other',resumeId:'resume'});
  assert.match(h.notices[0][0],/不匹配/);
  h.action('intake-supplement',{id:'existing',resumeId:'resume'});
  assert.match(h.html(),/&lt;旧简历&gt;/);
  assert.doesNotMatch(h.html(),/type="file"|value="manual"/);
  h.submit('supplement',{generator:'model'},{candidateId:'existing',resumeId:'resume'});
  await h.done();
  assert.deepEqual(h.requests,[[url,'POST',{candidateId:'existing',resumeId:'resume',generator:'model'}]]);
  h.action('intake-upload',{id:'existing'});
  assert.doesNotMatch(h.html(),/multiple/);
  assert.match(h.html(),/只填补/);
});

test('review renders escaped conflicts, restricts targeted records and sends minimal merge patches',async t=>{
  const h=harness(t);
  const item={id:'pending',candidateId:'existing',hasFile:true,fileName:'样本.txt',reason:'同名 <待确认>',
    matches:[{id:'existing',name:'<测试>',company:'合成公司',conflicts:['company']},{id:'other',name:'其他人'}],
    fields:{name:'合成人选',skills:'</textarea><script>',company:'示例',workHistory:[{company:'示例',position:'实习生',description:'说明'},{company:'上家公司'}]}};
  h.state.data.intakePending=[item];
  h.action('intake-pending');assert.match(h.html(),/&lt;待确认&gt;/);
  h.action('intake-review',{id:item.id});
  assert.match(h.html(),/&lt;测试&gt;/);
  assert.match(h.html(),/原值 · 最近公司/);
  assert.match(h.html(),/pending\/download/);
  assert.doesNotMatch(h.html(),/<script>|其他人|单独建档/);
  h.submit('review',{name:'合成人选',target:'other'},{id:item.id});
  assert.equal(h.requests.length,0);
  h.submit('review',{name:'合成人选',target:'existing',latestRole:'数据实习生'},{id:item.id});
  await h.done();
  assert.deepEqual(h.requests,[[url+'/resolve','POST',{id:'pending',action:'merge',candidateId:'existing',fields:{workHistory:[{company:'示例',position:'数据实习生',description:'说明'},{company:'上家公司'}]}}]]);
});

test('awaiting manual entry can become an unassigned new person without any model call',async t=>{
  const h=harness(t);
  h.state.data.intakePending=[{id:'pending',fields:{phone:'000'},reason:'补充姓名',canRetry:true}];
  h.action('intake-review',{id:'pending'});assert.match(h.html(),/重新提取/);
  h.submit('review',{name:'手工补录',phone:'000',generator:'agent'},{id:'pending'});
  await h.done();
  assert.deepEqual(h.requests,[[url+'/resolve','POST',{id:'pending',action:'create',fields:{name:'手工补录'}}]]);
});
