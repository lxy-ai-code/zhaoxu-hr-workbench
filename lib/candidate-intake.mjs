import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { uid, now, addActivity, digest } from './store.mjs';
import { archiveResumeBytes, detectResumeType, MAX_RESUME_BYTES, resumeDownloadPath, RESUME_ROOT } from './resumes.mjs';
import { isRetiredOnlineResume, isUsableAttachmentResume } from './resume-policy.mjs';
import { cleanCandidateFields } from './candidate-master.mjs';
import { extractResumeFields } from './resume-extraction.mjs';
import { applyAdmission, person, requirement, localContacts, matchPeople, invalid } from './candidate-admission.mjs';

const short = (v,n=100) => typeof v==='string'?v.trim().slice(0,n):'';
const fileOf = (state,item) => item.file || state.resumes.find(r=>r.id===item.resumeId&&r.candidateId===item.candidateId&&!isRetiredOnlineResume(r));
const pendingFor = (state,id) => {
  const item=state.intakePending?.find(r=>r.id===id);
  if(!item)throw invalid('这份资料已处理，请刷新。',409);
  return item;
};
export function pendingResume(state,id){
  const file=fileOf(state,pendingFor(state,id));
  if(!file)throw invalid('找不到原始附件。',404);
  return file;
}
export function pendingView(state,item) {
  const {file,meta,...view}=item;
  const source=fileOf(state,item);
  return {...view,hasFile:!!source?.filePath,canRetry:isUsableAttachmentResume(source),matches:matchPeople(state,item)};
}
function review(state,item,reason) {
  state.intakePending??=[];
  const index=state.intakePending.findIndex(row=>row.id===item.id);
  if(index<0)state.intakePending.unshift(item);
  else state.intakePending[index]=item;
  item.reason=reason;
  return {status:'review',message:reason,pending:pendingView(state,item)};
}
function finish(state,item,options) {
  const result=applyAdmission(state,item,options);
  if(state.intakePending)state.intakePending=state.intakePending.filter(row=>row.id!==item.id);
  addActivity(state,'candidate-pool',result.status==='created'?'新增候选人':'补充候选人资料',result.message);
  return result;
}
function duplicate(state,resume,candidateId) {
  if(candidateId&&candidateId!==resume.candidateId)throw invalid('这份简历已归属于其他人选，请核对原档案。',409);
  const c=person(state,resume.candidateId,false);
  return {status:'duplicate',candidateId:c.id,name:c.name,message:c.pool?'简历已归档，未重复建档或调用模型。':'已在 BOSS 来源中归档，请从相应来源选入候选人池。'};
}
function sameFile(state,hash,ownerId) {
  const rows=state.resumes.filter(r=>r.sha256===hash&&!isRetiredOnlineResume(r));
  return rows.find(r=>ownerId&&r.candidateId!==ownerId)||rows.find(r=>r.extraction?.completedAt)||rows[0];
}
function validateEngine(generator) {
  if(!['agent','model','manual'].includes(generator))throw invalid('请选择解析方式。');
}
function fileInfo(input){
  const raw=input.contentBase64;
  if(typeof raw!=='string'||!raw.length||raw.length>Math.ceil(MAX_RESUME_BYTES/3)*4||raw.length%4||!/^[a-z0-9+/]+={0,2}$/i.test(raw))throw invalid('无效文件，请上传 10 MB 以内的简历。');
  const bytes=Buffer.from(raw,'base64');
  detectResumeType(bytes,input.name);
  return {bytes,hash:createHash('sha256').update(bytes).digest('hex')};
}

export function createIntakeService(store,{archive=archiveResumeBytes,extract=extractResumeFields,...providers}={}){
  const processing=new Set();
  async function exclusive(key,fn) {
    if(processing.has(key))throw invalid('这份资料正在处理中，请稍后查看结果。',409);
    processing.add(key);
    try{return await fn();}finally{processing.delete(key);}
  }
  async function processFile(item,generator) {
    validateEngine(generator);
    const snapshot=store.read(), file=fileOf(snapshot,item);
    if(!file||file.sha256!==item.fileHash)throw invalid('原件已变化，请重新选择。',409);
    const {redacted,fields,warnings}=localContacts(file.text);
    let reason='';
    if(generator==='manual')reason='请根据原件补充档案信息。';
    else if(!isUsableAttachmentResume(file))reason='未能读取正文，请下载原件核对或补充文字版。';
    else if(file.truncated)reason='正文过长，未自动写入。请核对原件后填写。';
    else{
      try{
        const result=await extract(snapshot,redacted,{...providers,generator});
        const {promptId,promptVersion,promptFingerprint}=result;
        const parsed=cleanCandidateFields(result.fields);
        item.meta={generator,promptId,promptVersion,promptFingerprint};
        delete parsed.age; delete parsed.email; delete parsed.phone;
        Object.assign(fields,parsed);
        // Optional excerpts with missing evidence are omitted by the parser.
        // They should not block a valid profile or trigger another model call.
        item.meta.warnings=result.warnings||[];
        warnings.push(...item.meta.warnings.filter(w=>w.startsWith('姓名')));
      } catch(error) {
        reason=['resume_too_long','not_configured','resume_invalid_output','resume_agent_failed','resume_model_failed','resume_template_missing'].includes(error.code)?
          error.message:'未能完成提取，请重试或手动填写。';
      }
    }
    if(!reason || !Object.keys(item.fields).length){
      for(const key of item.correctedKeys||[])fields[key]=item.fields[key];
      item.fields=fields;
    }
    return store.mutate(state=>{
      if(!state.intakePending?.some(row=>row.id===item.id))throw invalid('处理记录已变化，请刷新。',409);
      if(item.file&&sameFile(state,item.fileHash))return review(state,item,'处理期间已收到相同文件，请核对已有档案。');
      if(item.requirementId&&!state.requirements.some(r=>r.id===item.requirementId)){
        item.requirementId=null;
        return review(state,item,'原招聘需求已移除，可先保存人选再关联岗位。');
      }
      if(reason||warnings.length)return review(state,item,reason||warnings.join(' '));
      const matches=matchPeople(state,item);
      if(item.candidateId){
        const owner=person(state,item.candidateId,false);
        const selected=matches.find(m=>m.id===owner.id);
        const masked=item.resumeId&&owner.source==='boss'&&/(\*|先生$|女士$)/.test(owner.name||'')&&fields.name?.[0]===owner.name?.[0];
        const conflicts=selected.conflicts.filter(key=>!(key==='name'&&masked));
        if(matches.length>1||conflicts.some(key=>['phone','email','name'].includes(key)))return review(state,item,'身份信息存在差异，请核对原件与指定档案。');
        if(!item.resumeId&&!['name','phone','email'].some(key=>fields[key]&&owner[key]&&!conflicts.includes(key)))return review(state,item,'缺少匹配的身份信息，请确认该简历属于指定人选。');
        // Source-bound BOSS files already have a verified owner. Preserve existing
        // profile facts, including a manually cleared field, and fill gaps only.
        if(!item.resumeId&&conflicts.length)return review(state,item,'部分资料与旧档案不同，请确认是否只补空缺。');
        return finish(state,item,{targetId:item.candidateId});
      }
      if(!fields.name)return review(state,item,'未读到明确姓名，请补充后建档。');
      if(matches.length)return review(state,item,'可能已有档案，请选择已有档案或确认是不同人。');
      return finish(state,item);
    });
  }
  async function begin(input) {
    const state=store.read();
    const item={id:uid('intake'),createdAt:now(),origin:short(input.origin)||'其他',note:short(input.note,2000),referrer:short(input.referrer),
      requirementId:short(input.requirementId,200)||null,candidateId:short(input.candidateId,200)||null,fields:{}};
    requirement(state,item.requirementId);
    if(item.candidateId)person(state,item.candidateId,!input.resumeId);
    if(!input.resumeId&&input.contentBase64===undefined){
      if(item.candidateId)throw invalid('手工补充请使用编辑档案。');
      item.fields=cleanCandidateFields(input.fields);
      if(!item.fields.name)throw invalid('请填写姓名。');
      return store.mutate(draft=>matchPeople(draft,item).length?
        review(draft,item,'可能已有档案，请核对后保存。'):finish(draft,item));
    }
    const generator=input.generator;
    validateEngine(generator);
    let bytes;
    if(input.resumeId){
      const file=state.resumes.find(row=>row.id===input.resumeId&&row.candidateId===item.candidateId);
      if(!file||isRetiredOnlineResume(file)||!file.sha256)throw invalid('未找到此人可用的简历附件。',404);
      if(file.extraction?.completedAt)return duplicate(state,file,item.candidateId);
      item.fileHash=file.sha256;item.fileName=file.name;item.resumeId=file.id;
      item.origin=file.source==='boss_download'?'BOSS 附件补充':'档案附件补充';
    }else{
      const decoded=fileInfo(input);
      bytes=decoded.bytes;item.fileHash=decoded.hash;
    }
    return exclusive(item.fileHash,async()=>{
      const latest=store.read();
      const prior=latest.intakePending?.find(row=>row.fileHash===item.fileHash);
      if(prior) {
        if(item.candidateId&&prior.candidateId!==item.candidateId)throw invalid('已有相同附件待核对，请先处理原件。',409);
        return {status:'review',message:'相同文件已在待处理列表，未重复解析。',pending:pendingView(latest,prior)};
      }
      const found=sameFile(latest,item.fileHash,item.candidateId);
      if(found&&(!item.resumeId||found.candidateId!==item.candidateId||found.extraction?.completedAt))return duplicate(latest,found,item.candidateId);
      if(bytes){
        // An intake has its own immutable storage slot. Only the final transaction
        // associates its attachment with a person; unresolved files have no owner.
        item.file=await archive({candidateId:item.id,name:input.name,bytes});
        item.fileName=item.file.name;
      }
      await store.mutate(draft=>review(draft,structuredClone(item),'解析未完成，可重试或直接手填。'));
      return processFile(item,generator);
    });
  }
  async function resolve(input){
    const item=pendingFor(store.read(),input.id);
    return exclusive(item.fileHash||item.id,async()=>{
      if(input.action==='retry'&&item.fileHash)return processFile(item,input.generator);
      if(input.action==='discard'){
        const result=await store.mutate(state=>{
          pendingFor(state,item.id);
          state.intakePending=state.intakePending.filter(r=>r.id!==item.id);
          return {status:'discarded',message:'已取消本次处理，原有档案未修改。'};
        });
        // Discard only our own new unclaimed file, never a BOSS or previous archive.
        if(item.file){
          const original=resumeDownloadPath(item.file);
          const directory=path.join(RESUME_ROOT,digest(item.id).slice(0,20));
          if(path.dirname(original)===directory&&path.basename(original).startsWith(item.fileHash.slice(0,20)+'-')&&
            !store.read().resumes.some(r=>r.filePath===item.file.filePath))await fs.unlink(original).catch(e=>{if(e.code!=='ENOENT')throw e;});
        }
        return result;
      }
      if(!['merge','create'].includes(input.action))throw invalid('请选择处理方式。');
      return store.mutate(state=>{
        const current=pendingFor(state,item.id),edits=cleanCandidateFields(input.fields??{});
        const matches=matchPeople(state,current);
        const targetId=input.action==='merge'?input.candidateId:null;
        if(input.action==='merge'&&!matches.some(row=>row.id===targetId))throw invalid('请核对候选人后再补充。',409);
        if(current.file&&sameFile(state,current.fileHash))throw invalid('相同文件已经归档，请核对原件。',409);
        if(Object.keys(edits).length){
          const updated={...current,fields:{...current.fields,...edits},correctedKeys:[...new Set([...(current.correctedKeys||[]),...Object.keys(edits)])]};
          const checked=matchPeople(state,updated);
          const extra=checked.some(m=>!matches.some(row=>row.id===m.id));
          if(extra||targetId&&!checked.some(row=>row.id===targetId))return review(state,updated,'补充后的信息改变了匹配结果，请再次核对。');
        }
        return finish(state,current,{targetId,edits});
      });
    });
  }
  async function onBossAttachment(id){
    const state=store.read(), generator=state.settings.bossResumeExtraction;
    if(!['agent','model'].includes(generator))return;
    const file=state.resumes.find(r=>r.id===id);
    if(!file||file.source!=='boss_download'||!isUsableAttachmentResume(file)||file.extraction?.completedAt)return;
    return begin({candidateId:file.candidateId,resumeId:file.id,generator});
  }
  return {begin,resolve,onBossAttachment};
}
