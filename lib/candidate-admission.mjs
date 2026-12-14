import { randomUUID } from 'node:crypto';
import { cleanCandidateFields, CANDIDATE_PROFILE_FIELDS } from './candidate-master.mjs';
import { isCandidateInPool } from './candidate-pool.mjs';
import { isUsableAttachmentResume } from './resume-policy.mjs';

export const invalid = (message,statusCode=400) => Object.assign(new Error(message),{code:'candidate_intake',statusCode});
const blank = v => v == null || v === '' || (Array.isArray(v) && !v.length);
const identity = v => String(v || '').normalize('NFKC').replace(/\s+/g,'').toLowerCase();
const digits = v => String(v||'').replace(/\D/g,'').replace(/^86(?=1\d{10}$)/,'');
const phonePattern = /(?<!\d)(?:\+?86[\s-]?)?1[3-9]\d[\s-]?\d{4}[\s-]?\d{4}(?!\d)/g;
const emailPattern = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
const difference = (key,a,b) => key==='phone' ? digits(a)!==digits(b) :
  Array.isArray(a)||Array.isArray(b) ? JSON.stringify(a)!==JSON.stringify(b) : identity(a)!==identity(b);

export function localContacts(text) {
  const normalized = String(text||'').normalize('NFKC');
  const ownerText=normalized.split(/\r?\n/u).filter(line=>!/(?:证明人|推荐人|内推人|紧急联系人|联系人姓名|猎头联系|reference[s]?\s*[:：])/iu.test(line)).join('\n');
  const unique = (pattern,format) => [...new Set((ownerText.match(pattern)||[]).map(format))];
  const phones=unique(phonePattern,digits), emails=unique(emailPattern,identity);
  const fields={},warnings=[];
  if (phones.length===1) fields.phone=phones[0];
  if (emails.length===1) fields.email=emails[0];
  const age=ownerText.match(/(?:^|[\s|])年龄\s*[:：]?\s*(\d{1,2})\s*岁?(?!\d)/u);
  if(age)fields.age=age[1]+'岁';
  if (phones.length>1 || emails.length>1) warnings.push('联系方式有多组，请核对归属。');
  const redacted=normalized.replace(emailPattern,'[邮箱]').replace(phonePattern,'[电话]')
    .replace(/年龄\s*[:：]?\s*\d{1,2}\s*岁?/gu,'[仅展示信息]')
    .replace(/(?<!\d)\d{17}[\dXx](?!\d)/g,'[证件号码]')
    .replace(/(?:微信号?|身份证号?|详细住址|家庭住址|联系地址|联系电话|手机号码?|固定电话|紧急联系人)\s*[:：]\s*[^\s|，,；;]+/gu,'[联系方式]');
  return {fields,warnings,redacted};
}
export function requirement(state,requirementId) {
  if(requirementId&&!state.requirements.some(row=>row.id===requirementId))throw invalid('招聘需求不存在，请重新选择。',404);
}
export function person(state,id,requirePool=true) {
  const c=state.candidates.find(row=>row.id===id);
  if(!c||requirePool&&!isCandidateInPool(c))throw invalid('人选不存在或未加入候选人池。',404);
  return c;
}
export function linkRequirement(state,{candidateId,requirementId},at=new Date().toISOString()) {
  const c=person(state,candidateId);
  if(!requirementId)throw invalid('请选择招聘需求。');
  requirement(state,requirementId);
  const existing=state.applications.find(a=>a.candidateId===candidateId&&a.requirementId===requirementId);
  if(existing)return {applicationId:existing.id,existing:true};
  const app={id:'app_'+randomUUID(),candidateId,requirementId,stage:'new',reviewStatus:'pending',notes:'',evidence:[],createdAt:at,updatedAt:at};
  state.applications.push(app);
  if(c.pool.reserve)c.pool.reserve=false;
  c.updatedAt=at;
  return {applicationId:app.id,existing:false};
}
export function changeReserve(state,{candidateId,reserve}) {
  const c=person(state,candidateId);
  if(typeof reserve!=='boolean')throw invalid('请选择人才储备状态。');
  if(reserve&&state.applications.some(a=>a.candidateId===c.id&&['contact','contacting','interview','decision','offer'].includes(a.stage)))
    throw invalid('该人选仍在招聘中，请先处理正在推进的岗位。',409);
  c.pool.reserve=reserve;
  c.updatedAt=c.pool.reserveUpdatedAt=new Date().toISOString();
  return {candidateId,reserve};
}

export function matchPeople(state,item) {
  const {fields:f,candidateId}=item;
  // Only used to surface potential duplicates to HR. Never merge based on a name.
  const ids=new Set();
  if(f.phone||f.email)for(const r of state.resumes||[]){
    if(!isUsableAttachmentResume(r))continue;
    const prior=localContacts(r.text).fields;
    if(f.phone&&digits(prior.phone)===digits(f.phone)||f.email&&identity(prior.email)===identity(f.email))ids.add(r.candidateId);
  }
  const matches=[];
  for(const c of state.candidates){
    const samePhone=!!(f.phone&&c.phone&&digits(f.phone)===digits(c.phone));
    const sameEmail=!!(f.email&&c.email&&identity(f.email)===identity(c.email));
    const sameName=!!(f.name&&identity(f.name)===identity(c.name));
    const masked=c.source==='boss'&&/(\*|先生$|女士$)/.test(c.name||'')&&f.name?.[0]===c.name?.[0]&&
      (f.company&&identity(c.company)===identity(f.company)||f.school&&identity(f.school)===identity(c.school));
    if(!(c.id===candidateId||samePhone||sameEmail||ids.has(c.id)||sameName||masked))continue;
    const conflicts=Object.keys(f).filter(k=>!blank(f[k])&&(!blank(c[k])||c.profileManualFields?.includes(k))&&difference(k,c[k],f[k]));
    matches.push({id:c.id,name:c.name,company:c.company,school:c.school,phone:c.phone,email:c.email,conflicts});
  }
  return matches;
}

function fillMatchingRows(key,existing,incoming){
  // A BOSS profile often already lists the employer and job title but no details.
  // A company alone is ambiguous when the person has held several jobs there.
  const [org,role]=key==='education'?['school','major']:['company','position'];
  const same=(a,b)=>a?.[org]&&a?.[role]&&identity(a[org])===identity(b?.[org])&&identity(a[role])===identity(b?.[role]);
  let changed=false;
  const result=existing.map(row=>{
    const matches=incoming.filter(r=>same(row,r));
    if(matches.length!==1||existing.filter(r=>same(row,r)).length!==1)return row;
    const extra=matches[0];
    if(['dateRange','degree'].some(k=>row[k]&&extra[k]&&difference(k,row[k],extra[k])))return row;
    const updated={...row};
    for(const [field,value] of Object.entries(extra)){
      if(!blank(updated[field])||blank(value))continue;
      if(field==='dateRange'&&(row.startDate||row.endDate))continue;
      updated[field]=value;changed=true;
    }
    return updated;
  });
  return changed?result:null;
}

export function applyAdmission(state,item,{targetId,edits={}}={}) {
  const at=new Date().toISOString(), manuallyEdited=cleanCandidateFields(edits);
  const fields=cleanCandidateFields({...item.fields,...manuallyEdited});
  const channel=item.file||item.resumeId?'manual_resume':'manual_entry';
  const supplemental=!!item.resumeId;
  if(item.candidateId&&targetId!==item.candidateId)throw invalid('该附件已指定所属档案，不能新建或转给其他人。',409);
  let c;
  if(targetId)c=person(state,targetId,false);
  else {
    if(!fields.name)throw invalid('请填写姓名后建档。');
    c={id:'cand_'+randomUUID(),source:'manual',sourceLabel:item.origin,createdAt:at,profileMasterVersion:1,profileRevision:0,profileManualFields:[],profileFieldSources:{}};
    for(const k of CANDIDATE_PROFILE_FIELDS)c[k]=['workHistory','education'].includes(k)?[]:'';
    state.candidates.push(c);
  }
  const changed=[];
  c.profileFieldSources??={}; c.profileManualFields??=[];
  for(const [key,value] of Object.entries(fields)){
    if(blank(value)||c.profileManualFields.includes(key))continue;
    if(blank(c[key]))c[key]=value;
    else if(Array.isArray(c[key])&&Array.isArray(value)){
      const filled=fillMatchingRows(key,c[key],value);
      if(!filled)continue;
      c[key]=filled;
    }else continue;
    changed.push(key);
    const manual=channel==='manual_entry'||Object.hasOwn(manuallyEdited,key)||item.correctedKeys?.includes(key);
    if(manual)c.profileManualFields.push(key);
    c.profileFieldSources[key]=manual?{kind:'manual',updatedAt:at}:
      {kind:'resume_extract',resumeId:item.resumeId||item.file?.id,updatedAt:at};
  }
  if(changed.length)c.profileRevision=(c.profileRevision||0)+1;
  if(!supplemental){
    c.pool??={joinedAt:at,primaryChannel:channel,admissionMode:'manual',sources:[]};
    c.pool.sources??=[];
    c.pool.sources.push({channel,sourceId:item.file?.id||item.id,origin:item.origin,referrer:item.referrer,note:item.note,requirementId:item.requirementId||null,addedAt:at});
    if(item.requirementId)linkRequirement(state,{candidateId:c.id,requirementId:item.requirementId},at);
  }
  let resume;
  if(supplemental){
    resume=state.resumes.find(r=>r.id===item.resumeId&&r.candidateId===c.id);
    if(!resume||resume.sha256!==item.fileHash)throw invalid('原附件已变化，请刷新后重试。',409);
  }else if(item.file){
    resume={...item.file,candidateId:c.id,applicationId:null};
    state.resumes.unshift(resume);
  }
  if(resume){
    resume.extraction=item.meta?.generator?
      {...item.meta,completedAt:at,changed,method:item.meta.generator}:
      {reviewedAt:at,changed,method:'manual'};
  }
  c.updatedAt=at;
  return {status:targetId?'merged':'created',candidateId:c.id,name:c.name,changed,
    message:!targetId?'已加入待筛选。':changed.length?'保留原档案，补充了 '+changed.length+' 项资料。':
      supplemental?'原资料已完整，没有可补充的字段。':item.file?'简历已追加，原资料保持不变。':'已记录本次来源，原资料保持不变。'};
}
