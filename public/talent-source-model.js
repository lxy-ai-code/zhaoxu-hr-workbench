import { normalizeEducation, parseWorkExperience, parseExpectedSalary, candidateMasterProfile } from './candidate-inbox-model.js';

export const sourceChannelNames = {boss_search:'BOSS 搜索 / 推荐',boss_message:'BOSS 消息',manual_resume:'上传简历',manual_entry:'手动录入',legacy_workflow:'历史招聘流程'};
export const inCandidatePool = candidate => Boolean(candidate?.pool && typeof candidate.pool==='object' && !Array.isArray(candidate.pool));
export const isBossOffline = data => data?.settings?.bossOfflineMode===true || data?.settings?.bossOffline===true || data?.settings?.offlineMode===true || data?.offlineMode===true;
const arr=value=>Array.isArray(value)?value:[];
const stamp=value=>Number.isFinite(Date.parse(value))?Date.parse(value):0;
const known=value=>typeof value==='number'&&Number.isFinite(value);
const text=value=>typeof value==='string'?value:'';
export const poolChannels = candidate => [...new Set([candidate?.pool?.primaryChannel,...arr(candidate?.pool?.sources).map(row=>row?.channel)].filter(Boolean))];
export const poolStatusNames = {all:'全部人选',pending:'待筛选',active:'招聘中',reserve:'人才储备',ended:'已结束'};
const activeStages = new Set(['contact','contacting','interview','decision','offer']);
const finishedStages = new Set(['archived','hired','rejected','withdrawn','closed','ended']);

// The status describes a person across applications. It never mutates an individual job's stage.
export function poolStatus(candidate,applications=[]){
  const own=arr(applications).filter(row=>candidate?.id && row?.candidateId===candidate.id);
  if(own.some(row=>activeStages.has(row.stage)))return 'active';
  if(candidate?.pool?.reserve===true)return 'reserve';
  return own.length&&own.every(row=>finishedStages.has(row.stage))?'ended':'pending';
}
export function poolOrigins(candidate){
  return [...new Set(arr(candidate?.pool?.sources).map(row=>text(row?.origin).trim()).filter(Boolean))];
}
export function poolRows(data={},filters={}){
  const grouped=new Map(),seen=new Set(),rows=[];
  for(const app of arr(data.applications)){
    if(!grouped.has(app.candidateId))grouped.set(app.candidateId,[]);
    grouped.get(app.candidateId).push(app);
  }
  const query=text(filters.query).trim().toLowerCase();
  for(const candidate of arr(data.candidates)){
    if(!inCandidatePool(candidate)||!candidate.id||seen.has(candidate.id))continue;
    seen.add(candidate.id);
    const apps=grouped.get(candidate.id)||[],sources=arr(candidate.pool.sources);
    if(filters.channel && !(filters.channel.startsWith('origin:')?poolOrigins(candidate).includes(filters.channel.slice(7)):poolChannels(candidate).includes(filters.channel)))continue;
    if(filters.requirementId&&![...apps,...sources].some(row=>row?.requirementId===filters.requirementId))continue;
    if(query){
      const experience=arr(candidate.workHistory).flatMap(row=>typeof row==='string'?[row]:[row?.company,row?.position,row?.description,row?.achievements]);
      const fields=[candidate.name,candidate.city,candidate.position,candidate.company,candidate.degree,candidate.school,candidate.major,candidate.phone,candidate.email,candidate.skills,candidate.projects,...experience,...sources.map(row=>row?.referrer)];
      if(!fields.filter(Boolean).join(' ').toLowerCase().includes(query))continue;
    }
    rows.push({candidate,apps,status:poolStatus(candidate,apps)});
  }
  const counts={all:rows.length,pending:0,active:0,reserve:0,ended:0};
  for(const row of rows)counts[row.status]++;
  const visible=filters.status&&filters.status!=='all'?rows.filter(row=>row.status===filters.status):rows;
  visible.sort(({candidate:a},{candidate:b})=>{
    if(filters.sort==='name')return text(a.name).localeCompare(text(b.name),'zh-CN');
    if(filters.sort==='joined_old')return stamp(a.pool.joinedAt)-stamp(b.pool.joinedAt);
    return stamp(b.pool.joinedAt)-stamp(a.pool.joinedAt)||stamp(b.updatedAt)-stamp(a.updatedAt);
  });
  return {rows:visible,counts,total:seen.size};
}
function sameSourcingIdentity(candidate,source){
  return Boolean(text(source?.candidateId).trim()&&text(source?.sourceAccountKey).trim()&&text(source?.externalId).trim()
    &&candidate.id===source.candidateId&&candidate.sourceAccountKey===source.sourceAccountKey&&candidate.externalId===source.externalId);
}
export function latestSourcingAssessment(data,sourceId,requirementId){return arr(data?.analyses).filter(row=>row.scene==='sourcing_match'&&row.sourceId===sourceId&&row.requirementId===requirementId).sort((a,b)=>stamp(b.createdAt)-stamp(a.createdAt))[0]||null;}
export function sourcingRows(data={},requirementChoices={}){
  return arr(data.sourcingCandidates).map(source=>{
    const candidate=arr(data.candidates).find(row=>sameSourcingIdentity(row,source)),p=candidateMasterProfile(candidate,source.profile||{}),manual=new Set(arr(candidate?.profileManualFields));
    const requirementId=Object.hasOwn(requirementChoices,source.id)?requirementChoices[source.id]:source.requirementId||'';
    const assessment=latestSourcingAssessment(data,source.id,requirementId),degree=p.degree||p.highestDegreeName||'',experience=p.workYear||p.year||'',salary=p.expectedSalary||p.salary||'',position=p.expectedPosition||p.position||p.intendedPosition||'';
    return {id:source.id,source,candidate,profile:p,requirementId,assessment,name:p.name||'姓名未提供',degree,education:normalizeEducation(degree),workYear:experience,experience:parseWorkExperience(experience),salary,salaryRange:parseExpectedSalary(salary),position,company:candidate&&(candidate.profileMasterVersion===1||manual.has('company'))?p.company||'':p.company||p.workHistory?.[0]?.company||'',city:p.expectedCity||p.city||'',age:p.age||p.ageDesc||'',capturedAt:source.capturedAt||source.updatedAt||source.createdAt,pool:inCandidatePool(candidate),score:assessment&&!assessment.stale&&known(assessment.score)?assessment.score:null};
  });
}
export function filterSourcingRows(rows,filter={}){
  const min=value=>value===''||value==null?null:Number(value),salaryMin=min(filter.salaryMin),salaryMax=min(filter.salaryMax),expMin=min(filter.experienceMin),expMax=min(filter.experienceMax);
  return rows.filter(row=>{
    if(filter.query&&![row.name,row.position,row.company,row.city,row.degree,row.profile.school,row.profile.major].filter(Boolean).join(' ').toLowerCase().includes(filter.query.toLowerCase()))return false;
    if(filter.degree&&row.education.level!==filter.degree)return false;
    if(filter.position&&row.position!==filter.position)return false;
    if(filter.requirementId&&row.requirementId!==filter.requirementId)return false;
    if(filter.pool==='joined'&&!row.pool||filter.pool==='unselected'&&row.pool)return false;
    if(expMin!==null||expMax!==null){if(!row.experience.known||expMin!==null&&expMax!==null&&expMin>expMax)return false;if(expMin!==null&&(row.experience.maxYears??Infinity)<expMin||expMax!==null&&(row.experience.minYears??0)>expMax)return false;}
    if(salaryMin!==null||salaryMax!==null){if(!row.salaryRange.known||row.salaryRange.period!=='month'||salaryMin!==null&&salaryMax!==null&&salaryMin>salaryMax)return false;if(salaryMin!==null&&(row.salaryRange.max??Infinity)<salaryMin*1000||salaryMax!==null&&(row.salaryRange.min??0)>salaryMax*1000)return false;}
    if(filter.assessment==='scored'&&!known(row.score)||filter.assessment==='pending'&&row.assessment||filter.assessment==='stale'&&!row.assessment?.stale)return false;
    return true;
  });
}
export function sortSourcingRows(rows,sort='latest'){
  const numeric=(a,b,dir)=>known(a)!==known(b)?known(a)?-1:1:known(a)?(a-b)*dir:0;
  return [...rows].sort((a,b)=>{
    const field=sort==='score'?numeric(a.score,b.score,-1):sort==='education'?numeric(a.education.rank,b.education.rank,-1):sort.startsWith('experience')?numeric(a.experience.minYears,b.experience.minYears,sort.endsWith('asc')?1:-1):sort.startsWith('salary')?numeric(a.salaryRange.period==='month'?a.salaryRange.min:null,b.salaryRange.period==='month'?b.salaryRange.min:null,sort.endsWith('desc')?-1:1):0;
    return field||stamp(b.capturedAt)-stamp(a.capturedAt)||text(a.id).localeCompare(text(b.id));
  });
}
