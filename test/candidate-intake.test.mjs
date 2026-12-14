import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

const home=await fs.mkdtemp(path.join(os.tmpdir(),'zhaoxu-intake-test-'));
process.env.HR_HOME=home;
const {Store}=await import('../lib/store.mjs');
const {createWorkbench}=await import('../server.mjs');
const {createIntakeService}=await import('../lib/candidate-intake.mjs');
const {ensureAdvancedState}=await import('../lib/workflows.mjs');
const {changeReserve,linkRequirement,localContacts}=await import('../lib/candidate-admission.mjs');
const {ensureCandidateMaster}=await import('../lib/candidate-master.mjs');
after(async()=>{if(path.dirname(home)===path.resolve(os.tmpdir())&&path.basename(home).startsWith('zhaoxu-intake-test-'))await fs.rm(home,{recursive:true,force:true});});
let count=0;
const encode=text=>Buffer.from(text).toString('base64');
const doc='姓名：测试甲\n电话 13800000000 邮箱 x@example.invalid 学校 合成大学\n岗位 数据开发\n薪资 15K\n项目 SQL\n合成公司 工程师';
const data={name:'测试甲',position:'数据开发',company:'合成公司',salary:'15K',school:'合成大学',skills:'SQL',workHistory:[{company:'合成公司',position:'工程师'}]};
const upload={name:'synthetic.txt',generator:'agent',contentBase64:encode(doc),origin:'员工内推',referrer:'团队甲'};
const boss=()=>({id:'boss1',name:'测先生',externalId:'ext',source:'boss',sourceAccountKey:'acct',company:'原岗位单位',position:'工程师',profileManualFields:['salary']});
async function setup(rows=[]) {
  const store=new Store(path.join(home,String(++count),'workspace.json'),async()=>({
    schemaVersion:1,candidates:rows,settings:{bossOfflineMode:true,model:{},tables:{},inboxAutomation:{enabled:false}},connections:{},requirements:[{id:'req',title:'合成岗位'}],
    applications:[],analyses:[],jobs:[],activities:[],sourcingCandidates:[],messages:[],conversations:[],interviews:[],documents:[],resumes:[],automations:[],evaluations:[]
  }));
  await store.init();await store.mutate(s=>{ensureAdvancedState(s);ensureCandidateMaster(s);});
  const calls=[];const options={agentRunner:async ({input})=>{calls.push(input);return {output:data};}};
  return {store,calls,api:createIntakeService(store,options),options};
}

test('upload before job, minimize outbound data, suppress same content and support later job links',async()=>{
  const {store,calls,api}=await setup();
  const r=await api.begin(upload);
  assert.equal(r.status,'created');const s=store.read(),c=s.candidates[0];
  assert.equal(c.phone,'13800000000');assert.equal(c.email,'x@example.invalid');assert.equal(c.school,'合成大学');
  assert.equal(c.position,'数据开发');assert.equal(c.workHistory[0].position,'工程师');
  assert.equal(c.pool.sources[0].origin,'员工内推');assert.equal(c.pool.sources[0].referrer,'团队甲');
  assert.equal(s.applications.length,0);assert.equal(s.resumes[0].candidateId,c.id);assert.ok(s.resumes[0].extraction.promptVersion);
  assert.equal(await fs.readFile(path.resolve(home,s.resumes[0].filePath),'utf8'),doc);
  assert.doesNotMatch(JSON.stringify(calls),/13800000000|example.invalid|团队甲|synthetic.txt/);
  assert.match(calls[0].resumeText,/合成大学/);
  assert.equal((await api.begin({...upload,name:'copy.txt'})).status,'duplicate');
  assert.equal(calls.length,1);assert.equal(store.read().candidates.length,1);
  const arg={candidateId:c.id,requirementId:'req'};
  changeReserve(s,{...arg,reserve:true});
  const app=linkRequirement(s,arg);assert.deepEqual(linkRequirement(s,arg),{...app,existing:true});
  assert.equal(s.applications.length,1);assert.equal(c.pool.reserve,false);
  s.applications[0].stage='interview';assert.throws(()=>changeReserve(s,{...arg,reserve:true}),/招聘中/);
});
test('BOSS attachment fills blanks only, no new person, pool, position change, manual change or extra model call',async()=>{
  const {store,calls,api}=await setup([boss()]);
  const resume={id:'r1',candidateId:'boss1',text:doc,textStatus:'parsed',sha256:'sha',source:'boss_download',name:'synthetic.txt'};
  await store.mutate(s=>s.resumes.push(resume));await api.onBossAttachment('r1');assert.equal(calls.length,0);
  await store.mutate(s=>s.settings.bossResumeExtraction='agent');
  assert.equal((await api.onBossAttachment('r1')).status,'merged');
  const s=store.read(),c=s.candidates[0];
  assert.equal(s.candidates.length,1);assert.equal(c.name,'测先生');assert.equal(c.position,'工程师');assert.equal(c.company,'原岗位单位');
  assert.equal(c.school,'合成大学');assert.equal(c.salary,'');assert.equal(c.pool,undefined);assert.equal(s.applications.length,0);assert.equal(s.resumes.length,1);
  await api.onBossAttachment('r1');assert.equal(calls.length,1);
  await assert.rejects(api.begin({resumeId:'r1',candidateId:'other',generator:'agent'}));
});
test('BOSS supplement enriches matching career rows without overwriting the role or reverting on refresh',async()=>{
  const {mergeBossCandidateFields}=await import('../lib/candidate-master.mjs');
  const prior={...boss(),workHistory:[{company:'合成公司',position:'工程师'}]};
  const {store}=await setup([prior]);
  await store.mutate(s=>s.resumes.push({id:'r',candidateId:prior.id,text:doc+'\n负责 SQL 开发',textStatus:'parsed',sha256:'r',source:'boss_download'}));
  const api=createIntakeService(store,{agentRunner:async()=>({output:{workHistory:[{...prior.workHistory[0],description:'负责 SQL 开发'}]}})});
  assert.equal((await api.begin({candidateId:prior.id,resumeId:'r',generator:'agent'})).status,'merged');
  const c=store.read().candidates[0];
  assert.equal(c.workHistory[0].description,'负责 SQL 开发');
  mergeBossCandidateFields(c,{workHistory:prior.workHistory});
  assert.equal(c.workHistory[0].description,'负责 SQL 开发');
  assert.equal(c.workHistory[0].position,'工程师');
  assert.equal(c.position,'工程师');
});
test('same person across manual and BOSS origin requires explicit action, locks and first admission stay intact',async()=>{
  const person={...boss(),phone:'13800000000',pool:{sources:[{channel:'boss_search',sourceId:'sr'}],joinedAt:'2026-01-01T00:00:00Z'}};
  const {store,api,calls}=await setup([person]);
  const {status,pending}=await api.begin(upload);
  assert.equal(status,'review');assert.equal(pending.matches[0].id,person.id);
  assert.equal((await api.begin(upload)).status,'review');assert.equal(calls.length,1);
  assert.equal(store.read().resumes.length,0);
  await assert.rejects(api.resolve({id:pending.id,action:'merge',candidateId:'missing'}));
  await api.resolve({id:pending.id,action:'merge',candidateId:person.id});
  const s=store.read(),c=s.candidates[0];assert.equal(s.candidates.length,1);assert.equal(s.resumes[0].candidateId,person.id);
  assert.equal(c.pool.joinedAt,person.pool.joinedAt);assert.equal(c.pool.sources.length,2);assert.equal(c.salary,'');
  assert.equal(c.school,'合成大学');assert.equal(s.intakePending.length,0);
  await assert.rejects(api.resolve({id:pending.id,action:'create'}));
});
test('bad model result only needs manual attention and can be retried; no accidental fallback',async()=>{
  const {store,api,calls}=await setup();
  const retry=createIntakeService(store,{agentRunner:async()=>{throw Error('not to be exposed');}});
  const problem=await retry.begin(upload);assert.equal(problem.status,'review');assert.doesNotMatch(problem.message,/not to be exposed/);
  assert.equal(store.read().candidates.length,0);
  assert.equal((await api.resolve({id:problem.pending.id,action:'retry',generator:'agent'})).status,'created');
  assert.equal(calls.length,1);
  const manual=await api.begin({...upload,generator:'manual',contentBase64:encode('补充版本')});
  assert.equal(manual.status,'review');
  const check=await api.resolve({id:manual.pending.id,action:'create',fields:{name:data.name}});
  assert.equal(check.status,'review');assert.equal(check.pending.matches.length,1);
  await api.resolve({id:manual.pending.id,action:'discard'});
  assert.equal(store.read().resumes.length,1);assert.equal(calls.length,1);
});
test('manual input without resume, same name and recheck; no artificial BOSS fields',async()=>{
  const {store,api,calls}=await setup();
  const manual={origin:'其他',fields:{name:'同名人',phone:'13900000001',position:'运营'},requirementId:'req'};
  const first=await api.begin(manual);
  assert.equal(first.status,'created');
  const other=await api.begin({...manual,fields:{...manual.fields,phone:'13900000002'}});
  assert.equal(other.status,'review');await api.resolve({id:other.pending.id,action:'create'});
  const s=store.read();assert.equal(s.applications.length,2);assert.equal(s.candidates.length,2);
  assert.equal(s.candidates[0].externalId,undefined);assert.equal(s.candidates[0].source,'manual');
  assert.equal(s.candidates[0].pool.primaryChannel,'manual_entry');assert.equal(calls.length,0);
  await assert.rejects(api.begin({fields:{name:'合成',source:'boss'}}));
  await assert.rejects(api.begin({...upload,name:'a.exe'}));
  assert.match(localContacts('手机：13800000000 邮箱：a@example.invalid 学校：测试大学').redacted,/测试大学/);
});
test('local HTTP: pending file, saved profile, reserve, link, prompt and BOSS settings',async t=>{
  const {store,options}=await setup();
  const {server}=await createWorkbench({store,modelTransport:options,secrets:{keyStatus:async()=>({configured:false})}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));});
  const host='http://127.0.0.1:'+server.address().port;
  const request=async(route,payload,method='POST')=>{
    const response=await fetch(host+'/api/candidate-pool/'+route,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    const result=await response.json();assert.ok(response.ok,result.message);return result;};
  await request('settings',{bossResumeExtraction:'agent'},'PATCH');
  const {pending}=await request('intake',{...upload,generator:'manual'});
  assert.equal(await(await fetch(host+'/api/candidate-pool/intake/'+pending.id+'/download')).text(),doc);
  const {candidateId}=await request('intake/resolve',{id:pending.id,action:'retry',generator:'agent'});
  await request('reserve',{candidateId,reserve:true});await request('link',{candidateId,requirementId:'req'});
  const state=await(await fetch(host+'/api/workspace')).json();
  assert.equal(state.settings.bossResumeExtraction,'agent');assert.equal(state.intakePending.length,0);
  assert.equal(state.candidates.length,1);assert.equal(state.applications.length,1);
  assert.equal(state.prompts.filter(p=>p.scene==='resume_extract').length,1);
  assert.equal(await(await fetch(host+'/api/resumes/'+state.resumes[0].id+'/download')).text(),doc);
});
