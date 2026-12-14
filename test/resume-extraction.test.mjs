import test from 'node:test';
import assert from 'node:assert/strict';
import { extractResumeFields } from '../lib/resume-extraction.mjs';
import { ensureAdvancedState, runAnalysis } from '../lib/workflows.mjs';
import { promptFingerprint, promptTechnicalContract } from '../lib/prompt-governance.mjs';
import { PROMPT_STAGES } from '../public/reply-priority.js';

const fixture = () => {
  const state = {
    settings:{ model:{ baseUrl:'http://127.0.0.1:10001/v1', model:'synthetic' } },
    candidates:[{ name:'其他人选不可外发' }], resumes:[{ text:'历史简历不可外发' }],
  };
  ensureAdvancedState(state);
  return state;
};
const template = state => state.prompts.find(p => p.scene === 'resume_extract');
const resume = [
  '姓名：林小桐', '求职意向：数据工程师 杭州 15-18K', '工作经验 12年',
  '测试大学 软件工程 本科 2008-2012', '合成公司 数据开发 2019-至今',
  '参与仓库重构，降低成本1.5%。', '使用 SQL 和 Python。', '在测试项目中维护报表。',
].join('\n');
const fields = {
  name:'林小桐', degree:'本科', school:'测试大学', major:'软件工程', city:'杭州',
  position:'数据工程师', salary:'15-18K', company:'合成公司', workYear:'12年',
  briefIntroduction:'参与仓库重构，降低成本1.5%。', introduction:'参与仓库重构，降低成本1.5%。\n使用 SQL 和 Python。',
  skills:'SQL\nPython', projects:'在测试项目中维护报表。',
  workHistory:[{company:'合成公司', position:'数据开发', dateRange:'2019-至今', description:'参与仓库重构，降低成本1.5%。'}],
  education:[{school:'测试大学',major:'软件工程',degree:'本科',dateRange:'2008-2012'}],
};
const agent = output => ({ generator:'agent', agentRunner:async () => ({ output }) });
const mockResponse = content => new Response(JSON.stringify({ choices:[{ finish_reason:'stop', message:{ content } }] }));

test('extract template is added once, before screening, without altering custom rules', async () => {
  const state = fixture(), saved = template(state);
  saved.systemPrompt = '优先摘录本人亲自交付的内容。';
  saved.version++;
  ensureAdvancedState(state);
  assert.equal(state.prompts.filter(row => row.scene==='resume_extract').length, 1);
  assert.equal(template(state).systemPrompt, '优先摘录本人亲自交付的内容。');
  const index = PROMPT_STAGES.findIndex(row=>row.scene==='resume_extract');
  assert.equal(PROMPT_STAGES[index].view,'candidates');
  assert.equal(PROMPT_STAGES[index+1].scene,'resume_screen');
  await assert.rejects(runAnalysis(state,{ scene:'resume_extract' },agent({})),/上传简历/);
});

test('Codex receives the saved template, strict field schema and only this attachment, once', async () => {
  const state = fixture(), saved = template(state);
  const oldFingerprint = promptFingerprint(saved);
  saved.systemPrompt = '优先摘录本人亲自交付的内容。';
  saved.version++;
  const snapshot = structuredClone(state);
  let request;
  const result = await extractResumeFields(state, resume, {generator:'agent',agentRunner:async args=>{ request=args;return {output:fields}; }});
  assert.deepEqual(state, snapshot);
  assert.deepEqual(request.input,{scene:'resume_extract',resumeText:resume});
  assert.equal(request.provider,'codex');
  assert.deepEqual(request.schema,promptTechnicalContract('resume_extract').outputSchema);
  assert.equal(request.schema.additionalProperties,false);
  assert.match(request.prompt.systemPrompt,/优先摘录本人亲自交付的内容/);
  assert.doesNotMatch(JSON.stringify(request.prompt),/其他人选不可外发|历史简历不可外发|林小桐/);
  assert.notEqual(result.promptFingerprint,oldFingerprint);
  assert.deepEqual(result,{ fields, warnings:[], generator:'agent',promptId:saved.id,promptVersion:saved.version,promptFingerprint:promptFingerprint(saved) });
});

test('model API shares the exact contract and handles literal dollar sequences without interpolation',async()=>{
  const state = fixture(), text = resume+'\n$& $1 $$';
  let sent, base, address;
  const result = await extractResumeFields(state, text, {
    generator:'model',secrets:{getModelKey:async url=>{base=url;return '';}},
    fetchImpl:async (url,options)=>{address=url;sent=JSON.parse(options.body);return mockResponse(JSON.stringify(fields));},
  });
  assert.equal(base,state.settings.model.baseUrl);
  assert.equal(address,base+'/chat/completions');
  assert.equal(sent.messages[1].content,'<resume_input>\n'+JSON.stringify({scene:'resume_extract',resumeText:text})+'\n</resume_input>');
  assert.ok(sent.messages[0].content.includes(template(state).systemPrompt));
  assert.equal(result.generator,'model');
  assert.deepEqual(result.fields,fields);
  assert.deepEqual(result.warnings,[]);
});

test('ignore invented facts, partial names, partial numbers and unsupported detail without leaking text in warnings',async()=>{
  const result = await extractResumeFields(fixture(),resume,agent({
    name:'林小',workYear:'2年',salary:'5-18K',company:'不存在的公司',skills:'SQL\n虚构工具',
    workHistory:[{company:'合成公司',position:'虚构职位',description:'5%'}],
    education:[{school:'虚构高校',degree:'虚构学历'}],
  }));
  assert.deepEqual(result.fields,{skills:'SQL',workHistory:[{company:'合成公司'}]});
  assert.match(result.warnings.join(''),/姓名.*工作年限.*期望薪资.*最近公司.*技能.*工作经历.*教育经历/);
  assert.doesNotMatch(result.warnings.join(''),/虚构|不存在的公司/);
});

test('a BOSS attachment with hidden name contributes only verified nonempty facts', async()=>{
  const result = await extractResumeFields(fixture(),'陈**\n合成大学 本科',agent({name:'',school:'合成大学',degree:'本科',workHistory:[],education:[{}]}));
  assert.deepEqual(result.fields,{school:'合成大学',degree:'本科'});
  assert.deepEqual(result.warnings,[]);
  const masked = await extractResumeFields(fixture(),'陈**\n合成大学 本科',agent({name:'陈**'}));
  assert.deepEqual(masked.fields,{});
  assert.match(masked.warnings.join(''),/姓名/);
});

test('a reference name, masked identity and a fragment of a salary range cannot supply defaults', async()=>{
  const text='王xx\n证明人：林小桐\n当前薪资：12K\n期望薪资：15-18K';
  for (const values of [{name:'王xx',salary:'12K'},{name:'林小桐',salary:'18K'},{name:'小桐',salary:'15'}]) {
    const result = await extractResumeFields(fixture(),text,agent(values));
    assert.deepEqual(result.fields,{});
    assert.equal(result.warnings.length,2);
  }
});

test('no fallback or disclosure on malformed output, injected fields, missing text or provider failure', async()=>{
  const state = fixture();
  for (const raw of [{pool:{}},{phone:'xxx'},{name:17},{skills:['SQL']},{education:[{id:'not allowed'}]},null]) {
    await assert.rejects(extractResumeFields(state,resume,agent(raw)),{code:'resume_invalid_output'});
  }
  let calls = 0;
  const options = {generator:'agent',agentRunner:async()=>{calls++;throw new Error('合成隐私字串');}};
  await assert.rejects(extractResumeFields(state,'  ',options),{code:'resume_no_text'});
  await assert.rejects(extractResumeFields(state,resume,{...options,generator:'rules'}),{code:'resume_generator'});
  assert.equal(calls,0);
  await assert.rejects(extractResumeFields(state,resume,options),err=>err.code==='resume_agent_failed'&&!err.message.includes('合成隐私字串'));
  await assert.rejects(extractResumeFields(state,resume,{...options,generator:'model',fetchImpl:async()=>mockResponse('合成隐私字串')}),err=>err.code==='resume_invalid_output'&&!err.message.includes('合成隐私字串'));
  assert.equal(calls,1);
});
