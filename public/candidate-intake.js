const intakeUrl = '/api/candidate-pool/intake';
const engines = { agent: 'Codex 智能体', model: '模型 API', manual: '仅上传，手动填写' };
const engineKey = 'zhaoxu.resume-intake.generator';
const origins = ['其他', '员工内推', '主动投递', '猎头推荐', '校园招聘'];
const labels = {
  name: '姓名', phone: '手机号', email: '邮箱', city: '城市', workYear: '工作经验', age: '年龄（仅展示）',
  company: '最近公司', latestRole: '最近任职岗位', latestDate: '任职时间', latestWork: '最近工作内容',
  degree: '学历', school: '学校', major: '专业', position: '期望岗位', salary: '期望薪资',
  skills: '专业技能', projects: '项目经历', briefIntroduction: '面试人简介', introduction: '职业摘要原文',
  workHistory: '工作经历', education: '教育经历',
};
const list = value => Array.isArray(value) ? value : [];
const str = value => typeof value === 'string' || typeof value === 'number' ? String(value) : '';
const latest = fields => list(fields.workHistory)[0] || {};
const latestKeys = { latestRole: 'position', latestDate: 'dateRange', latestWork: 'description' };
const read = (fields,key) => {
  const work = latest(fields);
  if (key === 'company') return str(fields.company || work.company);
  if (key === 'latestWork' && typeof work === 'string') return work;
  if (Object.hasOwn(latestKeys,key)) return str(work[latestKeys[key]]);
  return str(fields[key]);
};

// Re-submit only deliberate edits. Preserve prior positions and evidence when
// HR corrects one field in a multi-job resume.
function profilePatch(values, original = {}) {
  const fields = {}, work = {};
  for (const key of Object.keys(labels)) {
    if (['workHistory','education'].includes(key) || !Object.hasOwn(values,key)) continue;
    const value = str(values[key]).trim();
    if (value === read(original,key).trim()) continue;
    if (Object.hasOwn(latestKeys,key)) work[latestKeys[key]] = value;
    else fields[key] = value;
  }
  if (Object.keys(work).length || (Object.hasOwn(fields,'company') && list(original.workHistory).length)) {
    const row = latest(original);
    const data = typeof row === 'string' ? { description: row } : row;
    const company = fields.company ?? data.company ?? read(original,'company');
    fields.workHistory = [{ ...data, company, ...work }, ...list(original.workHistory).slice(1)];
  }
  return fields;
}
function currentEngine() {
  try {
    const mode = globalThis.localStorage?.getItem(engineKey);
    if (Object.hasOwn(engines,mode)) return mode;
  } catch { /* Storage can be disabled in private browsing. */ }
  return 'agent';
}
function rememberEngine(value) {
  try { globalThis.localStorage?.setItem(engineKey,value); } catch { /* The upload can still proceed. */ }
}
async function fileContent(file) {
  if (!/\.(pdf|docx|txt)$/i.test(file.name)) throw new Error('请选择 PDF、DOCX 或 TXT 格式。');
  if (!file.size || file.size > 10 * 1024 * 1024) throw new Error('文件为空或超过 10 MB。');
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let index = 0; index < bytes.length; index += 32768) {
    binary += String.fromCharCode(...bytes.subarray(index,index+32768));
  }
  return btoa(binary);
}

export function createCandidateIntake(ctx) {
  const { state, all, byId, api, run, notify, loadWorkspace, modal, closeOverlay, escape:esc, icon, btn } = ctx;
  let batch = null;
  const pending = () => list(state.data?.intakePending);
  const action = (key,label,symbol='',kind='',data='') => btn('intake-'+key,label,symbol,kind,`type="button" ${data}`);
  const submit = (id,label) => `<button type="submit" form="${id}" class="btn primary">${icon('check')}${esc(label)}</button>`;
  const pendingButton = () => pending().length ? action('pending',`待处理 · ${pending().length}`,'list','soft') : '';
  const statusOfBatch = () => batch?.running ? '查看导入进度' : '上次导入结果';
  function open() {
    const choices = [
      ['intake-upload','file','上传简历','单份或批量上传，自动提取资料'],
      ['intake-manual','edit','手动录入','没有简历，也可以先建档'],
      ['navigate','search','BOSS 搜索 / 推荐','从已保存的搜索结果中挑选','sourcing'],
      ['navigate','chat','BOSS 消息','从沟通人选中挑选','conversations'],
    ];
    modal('新增候选人','先保存人选，岗位可以稍后关联。',`<div class="intake-choices">${choices.map(([key,symbol,title,description,view]) =>
      `<button type="button" data-action="${key}" ${view ? `data-view="${view}"` : ''}>
        <span>${icon(symbol)}</span><strong>${title}</strong><small>${description}</small></button>`).join('')}</div>`,
    `${batch ? action('progress',statusOfBatch(),'clock') : ''}${pendingButton()}${btn('close','关闭')}`);
  }
  function sourceFields() {
    const positions = all('requirements').filter(row=>!['closed','filled','已关闭','已招满'].includes(row.status));
    return `<div class="form-grid intake-source">
      <div class="field"><label for="intake-origin">人选来源</label><select id="intake-origin" class="control" name="origin">${origins.map(title=>`<option>${title}</option>`).join('')}</select></div>
      <div class="field"><label for="intake-req">关联岗位</label><select id="intake-req" class="control" name="requirementId"><option value="">暂不关联</option>${positions.map(row=>`<option value="${esc(row.id)}">${esc([row.title,row.department].filter(Boolean).join(' · '))}</option>`).join('')}</select></div>
      <div class="field"><label for="intake-referrer">推荐人</label><input id="intake-referrer" class="control" name="referrer" maxlength="100" placeholder="选填"></div>
      <div class="field"><label for="intake-note">备注</label><input id="intake-note" class="control" name="note" maxlength="500" placeholder="选填"></div>
    </div>`;
  }
  function engineNote(mode) {
    if (mode==='model' && state.data?.settings?.model?.configured===false) {
      return '模型 API 尚未配置。请先在「系统配置」中接入模型，或选择智能体或手动填写。';
    }
    return mode==='manual' ? '保留原件，上传后在待处理里手动补充资料。' :
      `手机和邮箱在本机提取，正文交给${engines[mode]}处理。服务可能联网，失败后不会切换到其他模型。`;
  }
  function engineFields(retry = false,automaticOnly = retry) {
    const initial = currentEngine(), mode = automaticOnly && initial==='manual' ? 'agent' : initial;
    return `<div class="intake-engine">
      <label for="intake-engine">提取方式</label><select id="intake-engine" name="generator" class="control">${Object.entries(engines).filter(([key])=>!automaticOnly || key!=='manual').map(([key,title])=>`<option value="${key}" ${key===mode?'selected':''}>${title}</option>`).join('')}</select>
      ${retry ? action('retry','重新提取','refresh','small') : action('prompt','查看提取规则','spark','small')}
      <small data-intake-note>${engineNote(mode)}</small></div>`;
  }
  function upload(id) {
    if (batch?.running) { progress(); return; }
    const owner = id && byId('candidates',id);
    if (id && !owner?.pool) { notify('找不到要追加简历的人选，请刷新。',true);return; }
    modal(owner ? `追加简历 · ${owner.name}` : '上传简历',owner ? '只填补当前档案的空缺，保留已有资料，不重复建档。' : '新档案进入待筛选，重复或冲突的资料单独处理。',`
      <form id="intake-upload-form" class="intake-form" data-candidate-id="${esc(id||'')}" autocomplete="off">
        <label class="intake-drop">${icon('file')}<strong data-files-label>点击选择或拖入简历</strong>
          <small>PDF、DOCX、TXT · 每份不超过 10 MB${owner?'':' · 可多选'}</small>
          <input name="files" type="file" accept=".pdf,.docx,.txt" aria-label="选择简历" required ${owner?'':'multiple'}>
        </label>
        ${engineFields()}${owner ? '' : sourceFields()}
      </form>`,`${btn('close','取消')}${submit('intake-upload-form','开始上传')}`);
  }
  function supplement(id,resumeId) {
    const owner = byId('candidates',id), resume = byId('resumes',resumeId);
    if (!owner || !resume || resume.candidateId!==id) {
      notify('附件与当前人选不匹配，请刷新档案。',true);return;
    }
    modal(`补充档案 · ${owner.name}`,'只提取这份附件，保留原有资料，不重复建档。',`
      <form id="intake-supplement-form" class="intake-form" data-candidate-id="${esc(id)}" data-resume-id="${esc(resumeId)}">
        <div class="intake-alert"><strong>${esc(resume.name)}</strong>
          <small>只填写空缺字段。遇到身份冲突时，请在待处理里核对。</small></div>
        ${engineFields(false,true)}
      </form>`,`${btn('close','取消')}${submit('intake-supplement-form','提取并补充')}`);
  }
  function editFields(fields = {}, allowMissing = false) {
    const input = (key,big=false) => {
      const required = key==='name' && !allowMissing;
      const value = esc(read(fields,key)), attrs = `class="control" id="intake-${key}" name="${key}"`;
      return `<div class="field ${big?'full':''}"><label for="intake-${key}">${labels[key]}${required?' *':''}</label>
        ${big ? `<textarea rows="2" ${attrs}>${value}</textarea>` : `<input ${attrs} ${required?'required':''} value="${value}" maxlength="1000">`}</div>`;
    };
    return `<div class="form-grid intake-fields">
      ${['name','phone','email','city','workYear','age','company','latestRole','latestDate','degree','school','major','position','salary'].map(key=>input(key)).join('')}
      ${input('skills',true)}
    </div><details class="intake-extra"><summary>工作内容、项目与简介</summary>
      <div class="form-grid">${['latestWork','projects','briefIntroduction','introduction'].map(key=>input(key,true)).join('')}</div>
    </details>`;
  }
  function manual() {
    modal('手动录入','填写姓名即可建档，其他资料可以稍后补充。',`
      <form id="intake-manual-form" class="intake-form" autocomplete="off">
        ${editFields()}${sourceFields()}
      </form>`,`${btn('close','取消')}${submit('intake-manual-form','保存人选')}`,true);
  }
  const resultLabels = { queued:'等待', running:'提取中', created:'已建档', merged:'已补充', duplicate:'已存在', review:'待处理', failed:'未导入', discarded:'已放弃' };
  function resultsMarkup() {
    const {rows,running} = batch;
    const count = rows.filter(row=>!['queued','running'].includes(row.status)).length;
    return `<div class="intake-progress" role="status"><strong>${running?'正在导入':'已处理'} ${count} / ${rows.length} 份</strong>
      <progress max="${rows.length}" value="${count}"></progress></div>
      <div class="intake-list">${rows.map(row=>{
        const label = row.status==='running' && row.generator==='manual' ? '上传中' : resultLabels[row.status];
        const link = row.status==='review' && row.pendingId
          ? action('review','处理','','small',`data-id="${esc(row.pendingId)}"`)
          : row.candidateId && byId('candidates',row.candidateId)?.pool ? action('detail','查看档案','','small',`data-id="${esc(row.candidateId)}"`) : '';
        return `<article><span class="intake-tag ${row.status}">${label}</span><div><strong>${esc(row.fileName)}</strong>
          <small>${esc([row.name,row.message].filter(Boolean).join(' · '))}</small></div>${running?'':link}</article>`;
      }).join('')}</div>`;
  }
  function progress() {
    if (!batch) return open();
    modal('简历导入',batch.running?'可以关闭此窗口，导入期间请勿刷新或离开工作台。':'待处理的人选可以稍后在候选人池中继续处理。',
      `<div id="intake-progress">${resultsMarkup()}</div>`,`${batch.running?'':pendingButton()}${btn('close',batch.running?'后台继续':'关闭')}`);
  }
  function updateProgress() {
    const target = globalThis.document?.getElementById('intake-progress');
    if (!target) return;
    if (!batch.running) progress();
    else target.innerHTML = resultsMarkup();
  }
  function pendingList() {
    const items = pending();
    modal('待处理',`${items.length} 份资料需要确认`,`<div class="intake-list">${items.map(item=>`<article>
      <span class="intake-tag review">${item.matches?.length?'需核对':'待补充'}</span><div>
        <strong>${esc(item.fileName || item.fields?.name || '手动录入')}</strong>
        <small>${esc(item.reason)}</small></div>${action('review','处理','arrow','small',`data-id="${esc(item.id)}"`)}</article>`).join('') || '已全部处理。'}</div>`,btn('close','关闭'));
  }
  function review(id) {
    const item = pending().find(row=>row.id===id);
    if (!item) { notify('这份资料已处理，或需要刷新工作台。');pendingList();return; }
    const fixed = item.candidateId;
    const matches = fixed ? [list(item.matches).find(row=>row.id===fixed) || byId('candidates',fixed)].filter(Boolean) : list(item.matches);
    if (fixed && !matches.length) { notify('原档案不存在，请刷新工作台。',true);return; }
    const source = [item.origin,item.referrer,item.note,byId('requirements',item.requirementId)?.title].filter(Boolean).join(' · ');
    const targets = matches.map(row=>{
      const differences = list(row.conflicts).map(key=>labels[key]).filter(Boolean).join('、');
      const sourceOnly = !byId('candidates',row.id)?.pool;
      return `<label><input type="radio" name="target" value="${esc(row.id)}" ${fixed?'checked':''} required>
        <span><strong>补充到 ${esc(row.name || '现有档案')}</strong>
        <small>${esc([row.company,row.school,row.phone,row.email].filter(Boolean).join(' · '))}</small>
        ${sourceOnly?`<small>${item.resumeId?'只补充来源资料，仍需手动选入候选人池。':'确认合并后，这位人选会加入候选人池。'}</small>`:''}
        ${differences?`<small class="intake-warn">有差异的字段将保留原值 · ${esc(differences)}</small>`:''}</span></label>`;
    }).join('');
    modal('核对候选人资料',item.fileName || '手动录入',`
      <form id="intake-review-form" class="intake-form" data-id="${esc(id)}" autocomplete="off">
        <div class="intake-alert"><strong>${esc(item.reason)}</strong>
          ${source?`<small>${esc(source)}</small>`:''}
          ${item.hasFile ? `<a href="${intakeUrl}/${encodeURIComponent(id)}/download" class="text-button" download>${icon('download')}下载原件</a>` : ''}
        </div>
        ${targets?`<fieldset class="intake-targets"><legend>选择档案 · 补充已有档案时只填空缺</legend>${targets}
          ${fixed?'':'<label><input type="radio" name="target" value="" required><span><strong>不同的人，单独建档</strong></span></label>'}
        </fieldset>`:''}
        ${item.canRetry?engineFields(true):''}
        ${editFields(item.fields,!!targets)}
      </form>`,
    `${action('discard','放弃这份资料','','danger')}${action('pending','返回列表')}${submit('intake-review-form',fixed?'补充档案':targets?'确认处理':'确认建档')}`,true);
  }
  function handleAction(button) {
    const {action:key,id} = button.dataset;
    if (key==='intake-open') open();
    else if (key==='intake-upload') upload(id);
    else if (key==='intake-supplement') supplement(id,button.dataset.resumeId);
    else if (key==='intake-manual') manual();
    else if (key==='intake-pending') pendingList();
    else if (key==='intake-progress') progress();
    else if (key==='intake-review') review(id);
    else if (key==='intake-detail') { closeOverlay();ctx.showPoolDetails(id); }
    else if (key==='intake-prompt') { closeOverlay();ctx.showExtractPrompt(); }
    else if (key==='intake-discard' || key==='intake-retry') {
      const form = document.getElementById('intake-review-form');
      if (!form || form.dataset.saving) return true;
      const discard = key==='intake-discard';
      const warning = discard ? '放弃这份待处理资料？已有候选人档案不会改变。' : '重新提取会调用所选服务，尚未保存的修改不会保留。继续吗？';
      if (globalThis.confirm(warning)) save(form,button,{
        id:form.dataset.id,action:discard?'discard':'retry',...(!discard?{generator:form.elements.generator.value}:{})
      });
    } else return false;
    return true;
  }
  function handleInput(event) {
    const field = event.target, form = field.form;
    if (!form?.id?.startsWith('intake-')) return false;
    if (field.name==='generator') form.querySelector('[data-intake-note]').textContent=engineNote(field.value);
    if (field.name==='files') {
      const files = Array.from(field.files || []);
      form.querySelector('[data-files-label]').textContent=files.length===1?files[0].name:files.length?`已选择 ${files.length} 份简历`:'点击选择或拖入简历';
    }
    return true;
  }
  function save(form,button,payload) {
    form.dataset.saving='true';
    const resolving = form.id==='intake-review-form';
    run(button,async()=>{
      try {
        const response = await api(resolving ? intakeUrl+'/resolve' : intakeUrl,'POST',payload);
        if (resolving && batch) {
          for (const row of batch.rows.filter(row=>row.pendingId===payload.id)) {
            Object.assign(row, {status:response.status, message:response.message,
              candidateId:response.candidateId, pendingId:response.pending?.id});
          }
        }
        await loadWorkspace();
        if (form.isConnected!==false) {
          if (response.status==='review' && response.pending) review(response.pending.id);
          else if (resolving && pending().length) pendingList();
          else closeOverlay();
        }
        notify(response.message || '资料已保存。');
      } finally { delete form.dataset.saving; }
    });
  }
  function uploadFiles(button,files,payload) {
    if (batch?.running) {progress();return;}
    rememberEngine(payload.generator);
    batch = {running:true,rows:files.map(file=>({fileName:file.name,status:'queued',generator:payload.generator}))};
    progress();
    run(button,async()=>{
      try {
        for (const [i,file] of files.entries()) {
          const row=batch.rows[i];
          row.status='running';updateProgress();
          try {
            const contentBase64=await fileContent(file);
            const response=await api(intakeUrl,'POST',{...payload,name:file.name,contentBase64});
            Object.assign(row,{status:response.status,name:response.name,candidateId:response.candidateId,
              message:response.message,pendingId:response.pending?.id});
          } catch(error) {row.status='failed';row.message=error.message || '读取失败，请重试。';}
          updateProgress();
        }
        await loadWorkspace();
        const reviewCount=batch.rows.filter(row=>row.status==='review').length;
        const failed=batch.rows.filter(row=>row.status==='failed').length;
        notify(`已处理 ${files.length} 份简历${reviewCount?`，${reviewCount} 份待确认`:''}${failed?`，${failed} 份未导入`:''}。`,!!failed);
      } finally {batch.running=false;updateProgress();}
    });
  }
  function handleSubmit(event) {
    const form=event.target;
    if (!['intake-manual-form','intake-review-form','intake-upload-form','intake-supplement-form'].includes(form.id)) return false;
    event.preventDefault();
    if (form.isConnected===false || form.dataset.saving || !form.reportValidity()) return true;
    const values=Object.fromEntries(new FormData(form));
    const {origin,referrer,note,requirementId,generator}=values;
    if (form.id==='intake-supplement-form') {
      const {candidateId,resumeId}=form.dataset;
      save(form,event.submitter,{candidateId,resumeId,generator});
      return true;
    }
    const source={origin,referrer:referrer?.trim(),note:note?.trim(),requirementId};
    if (form.id==='intake-upload-form') {
      const files=Array.from(form.elements.files.files),candidateId=form.dataset.candidateId;
      if (!files.length || (candidateId && files.length!==1)) {notify('请选择要上传的简历。',true);return true;}
      uploadFiles(event.submitter,files,{...(candidateId?{candidateId,origin:'其他'}:source),generator});
      return true;
    }
    if (!values.target && !values.name?.trim()) {
      notify('请填写姓名再建档。',true);form.elements.name?.focus();return true;
    }
    if (form.id==='intake-manual-form') save(form,event.submitter,{...source,fields:profilePatch(values)});
    else {
      const item = pending().find(row=>row.id===form.dataset.id);
      if (!item || (item.candidateId && item.candidateId!==values.target)) {notify('这份资料已经变化，请重新核对。',true);return true;}
      const fields=profilePatch(values,item.fields);
      save(form,event.submitter,{id:item.id,action:values.target?'merge':'create',
        ...(values.target?{candidateId:values.target}:{}),...(Object.keys(fields).length?{fields}:{})});
    }
    return true;
  }
  return { handleAction, handleInput, handleSubmit };
}
