import { callModel, validateModelSettings } from './model-api.mjs';
import { runInterviewAgent, validateInterviewAgentOutput } from './interview-agent.mjs';
import { compilePrompt, promptFingerprint, promptTechnicalContract } from './prompt-governance.mjs';

const scene = 'resume_extract';
const problem = (code, message, statusCode = 422) => Object.assign(new Error(message), { code, statusCode });
const labels = {
  name:'姓名', degree:'学历', school:'学校', major:'专业', city:'期望城市', workYear:'工作年限',
  position:'期望岗位', salary:'期望薪资', company:'最近公司', briefIntroduction:'简介', introduction:'职业摘要',
  skills:'技能', projects:'项目', workHistory:'工作经历', education:'教育经历', dateRange:'时间', description:'工作内容',
};
const excerpts = new Set(['briefIntroduction', 'introduction', 'skills', 'projects', 'description']);
const compact = text => text.replace(/\s+/gu, ' ').trim();
const withheld = /^(?:未知|无|暂无|未提供|未填写|待核实|待确认|不详|null|undefined|N\/A|[-—]+)$/iu;
const privateText = /(?:\b1[3-9]\d{9}\b|[\w.+-]+@[\w.-]+\.\w+|\d{17}[\dXx]|(?:已脱敏|已隐藏)|[\[【<](?:手机|电话|邮箱|证件|联系|PHONE|EMAIL|REDACTED))/iu;

// A raw substring match would accept "2年" in "12年" or "5%" in "1.5%".
function supported(source, text, field) {
  if (!text || withheld.test(text) || privateText.test(text)) return false;
  if (field === 'name' && (!/^[\p{L}][\p{L}\p{M} ·.'’-]+$/u.test(text) || /(?:本人|简历|姓名|先生|女士|同学|求职者|候选人|应聘者|佚名|某+$|\p{Script=Han}x+$)/iu.test(text))) return false;
  for (let at = source.indexOf(text); at !== -1; at = source.indexOf(text, at + 1)) {
    const before = source.slice(Math.max(0, at - 2), at);
    const after = source.slice(at + text.length, at + text.length + 2);
    if (/^\d/u.test(text) && /\d[.,，]?$/u.test(before)) continue;
    if (/\d$/u.test(text) && /^[.,，]?\d/u.test(after)) continue;
    if (field === 'name') {
      if ((/[\p{L}*＊]$/u.test(before) && before !== '姓名') || /^[\p{L}*＊]/u.test(after)) continue;
      if (/(?:联系人|证明人|推荐人|上级|导师|负责人)\s*[:：]?\s*$/u.test(source.slice(Math.max(0, at-12), at))) continue;
    }
    if (field === 'salary') {
      if (/\d[-~–—至]\s*$/u.test(source.slice(Math.max(0, at-5), at)) || /^\s*[-~–—至]\s*\d/u.test(source.slice(at+text.length,at+text.length+5))) continue;
      if (/(?:当前薪资|目前薪资|现薪|原薪资|上份薪资)\s*[:：]?\s*$/u.test(source.slice(Math.max(0, at-12), at))) continue;
    }
    return true;
  }
  return false;
}

// Some Chat Completions providers omit empty values. Fill only absent fields,
// then apply the same allowlist, types and limits used by the agent.
function completeShape(raw, schema) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError();
  if (Object.keys(raw).some(key => !Object.hasOwn(schema.properties, key))) throw new TypeError();
  return Object.fromEntries(Object.entries(schema.properties).map(([key, rule]) => {
    if (!Object.hasOwn(raw, key)) return [key, rule.type === 'array' ? [] : ''];
    if (rule.type !== 'array') return [key, raw[key]];
    if (!Array.isArray(raw[key]) || raw[key].length > rule.maxItems) throw new TypeError();
    return [key, raw[key].map(item => completeShape(item, rule.items))];
  }));
}

function verifiedFields(output, resumeText) {
  const source = compact(resumeText), warnings = new Set(), fields = {};
  function verify(key, value, label) {
    if (!value.trim()) return '';
    const parts = (excerpts.has(key) ? value.split(/\r?\n/u) : [value]).map(compact).filter(Boolean);
    const valid = parts.filter(part => supported(source, part, key));
    if (valid.length !== parts.length) warnings.add(label + '有内容无法在简历中准确核对，已略过。');
    return [...new Set(valid)].join('\n');
  }
  for (const [key, value] of Object.entries(output)) {
    if (!Array.isArray(value)) {
      const text = verify(key, value, labels[key]);
      if (text) fields[key] = text;
      continue;
    }
    const rows = [];
    for (const entry of value) {
      const row = {};
      for (const [field, raw] of Object.entries(entry)) {
        const text = verify(field, raw, labels[key] + '中的' + (field === 'position' ? '职位' : field === 'company' ? '公司' : labels[field]));
        if (text) row[field] = text;
      }
      if (Object.keys(row).length) rows.push(row);
    }
    if (rows.length) fields[key] = rows;
  }
  return { fields, warnings:[...warnings] };
}

// Provider errors can echo resume text or credentials. Only return fixed, local messages.
function safeError(error, generator) {
  const code = error?.code;
  if (['agent_input_too_large','input_too_large'].includes(code)) return problem('resume_too_long', '简历正文或模板超出解析长度限制，请缩短后重试。');
  if (['not_configured','secret_storage_unavailable','model_key_endpoint_mismatch'].includes(code)) return problem('not_configured', '请先在系统配置中检查模型地址和密钥。', 400);
  if (['agent_invalid_output','model_invalid_json','model_incomplete'].includes(code)) return problem('resume_invalid_output', '解析结果不完整或格式有误，请重试或手动填写。');
  if (generator === 'agent') return problem('resume_agent_failed', '智能体未能完成解析，请检查 Codex 安装和登录状态，或手动填写。');
  return problem('resume_model_failed', '模型 API 未能完成解析，请检查系统配置或稍后重试。');
}

/** Parse only the caller's redacted attachment text. No database writes or implicit fallback. */
export async function extractResumeFields(state, text, { generator, secrets, agentRunner = runInterviewAgent, fetchImpl, lookupImpl } = {}) {
  if (!['agent','model'].includes(generator)) throw problem('resume_generator', '请选择智能体或模型 API 解析简历。', 400);
  if (typeof text !== 'string' || !text.trim()) throw problem('resume_no_text', '简历没有可用正文，请上传文字版或手动填写。', 400);
  const prompt = state.prompts?.find(row => row.scene === scene && !row.retired);
  if (!prompt) throw problem('resume_template_missing', '未找到简历解析模板，请检查提示词库。', 400);
  const meta = { promptId:prompt.id, promptVersion:prompt.version, promptFingerprint:promptFingerprint(prompt), generator };
  const input = { scene, resumeText:text };
  const technical = promptTechnicalContract(scene);
  const compiled = compilePrompt(prompt, input);
  let raw;
  try {
    if (generator === 'agent') {
      const result = await agentRunner({
        input, provider:'codex', schema:technical.outputSchema,
        prompt:{ systemPrompt:compiled.systemPrompt, userPrompt:technical.userPrompt.replace('{{input}}', '使用本轮随附的结构化 JSON 材料') },
      });
      raw = result.output;
    } else {
      const settings = validateModelSettings(state.settings?.model);
      const apiKey = await secrets?.getModelKey(settings.baseUrl);
      const result = await callModel({ settings, apiKey, ...compiled, fetchImpl, lookupImpl });
      raw = result.content;
    }
  } catch (error) { throw safeError(error, generator); }
  let output;
  try {
    if (generator === 'model') raw = JSON.parse(raw.trim().replace(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/iu, '$1'));
    output = completeShape(raw, technical.outputSchema);
    validateInterviewAgentOutput(output, technical.outputSchema);
  } catch { throw problem('resume_invalid_output', '解析结果与档案格式不符，请重试或手动填写。'); }
  return { ...verifiedFields(output, text), ...meta };
}
