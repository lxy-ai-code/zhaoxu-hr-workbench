import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createIntakeService } from '../lib/candidate-intake.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const upload = (text, candidateId) => ({
  candidateId, name:'fixture.txt', generator:'agent', contentBase64:Buffer.from(text).toString('base64'),
});
const person = (id, name, extra = {}) => ({ id, name, pool:{ sources:[] }, ...extra });
const attachment = (id, candidateId, extra = {}) => ({
  id, candidateId, applicationId:'app-'+id, source:'boss_download', name:'fixture.txt',
  text:'合成大学', textStatus:'parsed', sha256:hash('合成大学'), ...extra,
});

// Exercise the actual intake state transitions without disk access, a model or a BOSS connection.
function fixture({ candidates = [], resumes = [], fields = {}, extract } = {}) {
  let state = structuredClone({
    candidates, resumes, applications:[], requirements:[], activities:[], intakePending:[],
    settings:{ bossResumeExtraction:'agent' },
  });
  const store = {
    read:() => structuredClone(state),
    async mutate(fn) {
      const draft = store.read();
      const result = await fn(draft);
      state = draft;
      return structuredClone(result);
    },
  };
  const calls = { archive:0, extracts:[] };
  const service = createIntakeService(store, {
    async archive({ candidateId, bytes, name }) {
      calls.archive++;
      return { id:'upload-'+calls.archive, candidateId, name, source:'manual_upload',
        text:bytes.toString(), textStatus:'parsed', sha256:hash(bytes) };
    },
    async extract(snapshot, text, { generator }) {
      calls.extracts.push({ text, generator });
      if (extract) return extract(calls.extracts.length);
      return { fields, promptId:'fixture-template', promptVersion:1, promptFingerprint:'fixture-hash', warnings:[] };
    },
  });
  return { service, calls, read:store.read };
}

test('editing an identity during merge requires review when the edit also matches another person', async () => {
  const candidates = [person('a','林甲'), person('b','林乙',{email:'b@example.invalid'})];
  const { service, read, calls } = fixture({ candidates, fields:{name:'林甲'} });
  const { pending } = await service.begin(upload('林甲'));
  assert.deepEqual(pending.matches.map(row=>row.id), ['a']);
  const changed = await service.resolve({id:pending.id,action:'merge',candidateId:'a',fields:{email:'b@example.invalid'}});
  assert.equal(changed.status,'review');
  assert.deepEqual(changed.pending.matches.map(row=>row.id).sort(), ['a','b']);
  assert.deepEqual(read().candidates,candidates);
  assert.equal(read().resumes.length,0);
  assert.equal(calls.extracts.length,1);
});

test('a corrected name that no longer matches cannot merge into the old target', async () => {
  const candidates = [person('a','林甲')];
  const { service, read } = fixture({ candidates, fields:{name:'林甲',school:'合成大学'} });
  const { pending } = await service.begin(upload('林甲 合成大学'));
  const changed = await service.resolve({id:pending.id,action:'merge',candidateId:'a',fields:{name:'林乙'}});
  assert.equal(changed.status,'review');
  assert.deepEqual(changed.pending.matches,[]);
  assert.deepEqual(read().candidates,candidates);
  const { candidateId } = await service.resolve({id:pending.id,action:'create'});
  const created = read().candidates.find(c=>c.id===candidateId);
  assert.equal(created.name,'林乙');
  assert.equal(created.profileFieldSources.name.kind,'manual');
  assert.ok(created.profileManualFields.includes('name'));
});

test('same surname is insufficient for manual upload to a masked BOSS profile, but bound attachments may fill gaps', async () => {
  const candidate = person('a','林**',{source:'boss'});
  const fields = {name:'林乙',school:'合成大学'};
  const manual = fixture({ candidates:[candidate], fields });
  const result = await manual.service.begin(upload('林乙 合成大学','a'));
  assert.equal(result.status,'review');
  assert.deepEqual(manual.read().candidates,[candidate]);
  assert.equal(manual.read().resumes.length,0);
  const bound = fixture({ candidates:[candidate], fields, resumes:[attachment('r','a',{text:'林乙 合成大学',sha256:hash('林乙 合成大学')})] });
  assert.equal((await bound.service.onBossAttachment('r')).status,'merged');
  assert.equal(bound.read().candidates[0].school,'合成大学');
  assert.equal(bound.read().candidates[0].name,'林**');
  assert.deepEqual(bound.read().candidates[0].pool,candidate.pool);
});

test('a failed retry preserves prior successful fields, evidence version and manual corrections', async () => {
  const candidates = [person('a','林甲'),person('b','林乙')];
  const { service, read, calls } = fixture({ candidates, extract:attempt=>{
    if (attempt===2) throw new Error('synthetic transient failure');
    return { fields:{name:'林甲',school:'合成大学'},promptId:'fixture',promptVersion:attempt,promptFingerprint:'v'+attempt,warnings:[] };
  } });
  const { pending } = await service.begin(upload('林甲 合成大学'));
  await service.resolve({id:pending.id,action:'merge',candidateId:'a',fields:{name:'林乙'}});
  const prior = read().intakePending[0];
  assert.deepEqual(prior.fields,{name:'林乙',school:'合成大学'});
  const failed = await service.resolve({id:pending.id,action:'retry',generator:'model'});
  assert.equal(failed.status,'review');
  assert.deepEqual(failed.pending.fields,prior.fields);
  assert.deepEqual(read().intakePending[0].meta,prior.meta);
  assert.deepEqual(read().candidates,candidates);
  const retried = await service.resolve({id:pending.id,action:'retry',generator:'agent'});
  assert.deepEqual(retried.pending.fields,prior.fields);
  assert.deepEqual(retried.pending.matches.map(row=>row.id),['b']);
  assert.equal(read().intakePending[0].meta.promptVersion,3);
  assert.equal(calls.archive,1);
  assert.equal(read().resumes.length,0);
});

test('reference contact details are redacted but never used to match or populate a candidate', async () => {
  const other = person('other','推荐同事',{email:'ref@example.invalid',phone:'13900000001'});
  const { service, read, calls } = fixture({ candidates:[other],fields:{name:'林甲'} });
  const result = await service.begin(upload('林甲\n推荐人：林乙 邮箱 ref@example.invalid\n紧急联系人：林丙 13900000001'));
  assert.equal(result.status,'created');
  const created = read().candidates.find(c=>c.id===result.candidateId);
  assert.equal(created.email,'');
  assert.equal(created.phone,'');
  assert.doesNotMatch(calls.extracts[0].text,/ref@example|13900000001/);
  assert.deepEqual(read().candidates[0],other);
});

test('a newest-first BOSS archive reuses a completed extraction across applications', async () => {
  const resumes = [attachment('new','a'),attachment('old','a',{extraction:{completedAt:'2026-01-01T00:00:00Z'}})];
  const { service, calls, read } = fixture({ candidates:[person('a','林甲')], resumes });
  assert.equal((await service.onBossAttachment('new')).status,'duplicate');
  assert.equal(calls.extracts.length,0);
  assert.equal(calls.archive,0);
  assert.deepEqual(read().resumes,resumes);
  assert.deepEqual(read().intakePending,[]);
});

test('same hash on another person blocks automatic supplementation even with a completed same-owner copy', async () => {
  const resumes = [attachment('new','a'), attachment('old','a',{extraction:{completedAt:'2026-01-01T00:00:00Z'}}),attachment('other','b')];
  const candidates = [person('a','林甲'),person('b','林乙')];
  const { service, calls, read } = fixture({ candidates, resumes });
  await assert.rejects(service.onBossAttachment('new'),{statusCode:409});
  assert.equal(calls.extracts.length,0);
  assert.deepEqual(read().candidates,candidates);
  assert.deepEqual(read().resumes,resumes);
});
