// All editable assistants use the same account library and save contract.
export async function renderAgentSettings({ api, body, runtimes, profiles, mounted, builtinSkillList, packages, servers, presets, openMcp, icons, iconUrl,
  el, input, button, field, settingsPanel, message, setDirty, saved }) {
  const { connections } = await api('/api/connectors');
  const home = runtimes.find(r=>r.isDefault && r.status==='ready');
  function clear() {
    body.replaceChildren(); message(''); setDirty(false);
    document.getElementById('settings-capabilities').scrollTop=0;
  }
  function list() {
    clear();
    const add=button('＋ 新建助手',()=>edit({runtimeId:home.id,agentId:'',displayName:'',iconKey:'qinglong',
      description:'',knowledge:'',skillPackageIds:[],mcpServerIds:[],connectorConnectionIds:[],revision:0}));
    add.classList.add('primary'); add.disabled=!home;
    const panel=settingsPanel('我的助手',home?'选择助手，配置业务知识及可用能力。':'默认助手尚未就绪，恢复后可新建助手。',add);
    const cards=el('div',undefined,'runtime-manager-list'); panel.append(cards);
    for (const runtime of runtimes) {
      for (const issue of runtime.mcpDiagnostics ?? []) {
        panel.append(el('p', 'MCP 加载异常 · ' + (issue.displayName || issue.key) + '：' + issue.message, 'capability-status error'));
      }
      if (runtime.status === 'stopped' || runtime.status === 'failed' || (runtime.status === 'draining' && !runtime.pendingAction)) {
        const row = el('div', undefined, 'capability-actions');
        row.append(el('span', (runtime.isDefault ? '默认助手' : runtime.displayName) + '及关联助手未就绪。'),
          button('恢复助手', async () => {
            await api('/api/runtimes/' + encodeURIComponent(runtime.id) + '/start', {});
            await saved();
          }));
        cards.append(row);
      }
    }
    for(const p of profiles) {
      const agent=mounted(p);
      const row=el('section',undefined,'runtime-manager-card');
      const main=el('div',undefined,'runtime-manager-main');
      const img=el('img',undefined,'runtime-manager-icon');img.alt='';img.src=iconUrl(p.iconKey);
      const title=el('div',undefined,'runtime-manager-title');
      title.append(el('strong',p.displayName),el('span',p.agentId.startsWith('personal-') || p.runtimeId!==home?.id ? '个人' : '内置','runtime-tag'));
      main.append(img,title,el('p',p.description || '尚未填写职责说明'),
        el('small',[p.knowledge?'已配置业务知识':'未添加业务知识',(agent?.capabilities?.skills?.length??0)+' 个可用 Skill',
          p.mcpServerIds.length+' 个 MCP',p.connectorConnectionIds.length+' 个连接'].join('  ·  ')));
      if (!agent) main.append(el('p','助手未加载，请检查依赖和能力选择。','capability-status error'));
      const editButton = button('编辑', () => edit(p));
      editButton.disabled = !runtimes.some(r => r.id === p.runtimeId && r.status === 'ready');
      row.append(main, editButton); cards.append(row);
    }
  }
  function edit(p) {
    clear();
    const back=button('返回列表',()=>{if(!dirty || confirm('放弃未保存的修改？')) list();});
    let dirty=false;
    const panel=settingsPanel(p.agentId?'编辑助手':'新建助手','配置仅在当前账号生效。历史会话保留原归属。',back);
    const form=el('div',undefined,'agent-editor');
    form.oninput=form.onchange=()=>{dirty=true;setDirty(true);};
    panel.append(form);
    const name=input(p.displayName); name.maxLength=100; name.placeholder='例如，数据治理专家';
    const role=el('textarea');role.rows=3;role.maxLength=1000;role.value=p.description;
    role.placeholder='擅长哪些业务？需要识别哪些术语，遵循哪些工作边界？';
    const knowledge=el('textarea');knowledge.rows=12;knowledge.maxLength=16000;knowledge.value=p.knowledge;
    knowledge.placeholder='# 指标口径\n写下常用定义、适用条件和例外。\n\n# 工作方法\n写下本领域的分析原则。';
    const icon=el('select');
    for(const item of icons){const option=el('option',item.name+' · '+item.description);option.value=item.key;icon.append(option);}
    icon.value=p.iconKey;
    const image=el('img',undefined,'runtime-manager-icon');image.alt='';image.src=iconUrl(icon.value);
    icon.onchange=()=>{image.src=iconUrl(icon.value);};
    const identity=el('div',undefined,'agent-identity');
    identity.append(image,field('助手名称',name),field('图标',icon));
    const pages=new Map();
    const nav=el('div',undefined,'agent-tabs');form.append(nav);
    function show(label) {
      for(const [key,item] of pages) {
        item.section.hidden=key!==label;
        item.control.setAttribute('aria-pressed',String(key===label));
      }
    }
    function page(label,help) {
      const control=el('button',label);control.type='button';control.onclick=()=>show(label);
      const section=el('div',undefined,'agent-fields');
      if(help) section.append(el('p',help));
      nav.append(control);form.append(section);pages.set(label,{section,control});return section;
    }
    page('基本信息').append(identity,field('职责与业务范围',role));
    const ref=page('业务知识','这些资料会随相关请求发送给所选模型。请勿填写密钥。职责与标题帮助理解任务，执行时可读取完整正文。');
    const count=el('small'); const update=()=>{count.textContent=knowledge.value.length+' / 16000 字符';};
    knowledge.oninput=update;update();
    const file=input('','file');file.accept='.md,.txt';file.setAttribute('aria-label','导入 Markdown 或文本');
    file.onchange=async()=>{
      const source=file.files[0];if(!source)return;
      try {
        if(source.size>64000) throw Error();
        const result=[knowledge.value,await source.text()].filter(Boolean).join('\n\n');
        if(result.length>knowledge.maxLength) throw Error();
        knowledge.value=result;update();message('已追加到知识正文，保存后生效。');
      } catch {message('无法导入，请选择总内容不超过 16000 字符的文本文件。',true);}
      file.value='';
    };
    ref.append(field('业务知识（Markdown）',knowledge),count,field('从文件追加',file));
    function choices(section,items,selected,empty) {
      if(!items.length && empty)section.append(el('p',empty));
      const options=items.map(item=>{
        const box=input('','checkbox');box.checked=selected.includes(item.id);
        box.disabled=Boolean(item.disabled&&!box.checked);
        const row=el('label',undefined,'runtime-skill-option');
        const text=el('span');text.append(el('strong',item.name),el('small',item.detail||''));
        row.append(box,text);section.append(row);return [box,item.id];
      });
      return ()=>options.filter(([box])=>box.checked).map(([,id])=>id);
    }
    const skills = page('Skills');
    const agent = mounted(p);
    const capabilities = agent?.capabilities;
    const builtins = capabilities?.builtinSkills ?? [];
    skills.append(el('strong', '扩展 Skill'));
    const selectedSkills = choices(skills, packages.map(s => {
      const duplicate = builtins.some(item => item.name === s.skillName);
      return { id:s.packageId, name:s.displayName || s.skillName, disabled:duplicate || s.validationStatus !== 'valid',
        detail:duplicate ? '与内置 Skill 同名，不能重复加载。'
          : s.validationStatus !== 'valid' ? [p.skillPackageIds.includes(s.packageId) ? '当前绑定已隔离，可取消勾选。' : '包未通过检查，已隔离。', s.validationDetail].filter(Boolean).join(' ')
          : capabilities?.unavailable?.[s.skillName] ? '缺少依赖，当前不可用。' : s.description };
    }), p.skillPackageIds, '可在 Skill 管理中导入扩展。');
    if (builtins.length) {
      skills.append(el('strong', '内置 Skill · ' + builtins.length + ' 项'),
        el('p', '随助手加载，无需勾选。'), builtinSkillList([agent]));
    } else if (p.agentId && (!capabilities || capabilities.reason)) {
      skills.append(el('p', '助手尚未就绪，暂时无法查看内置 Skill。'));
    }
    const mcp = page('MCP','仅加载勾选的服务。可调用的操作受 MCP 配置中的工具清单限制。');
    const pending = presets.filter(item => item.agentId === p.agentId);
    for (const { server } of pending) {
      const row = el('div', undefined, 'mcp-server-row');
      const configure = el('button', '前往 MCP 配置');
      configure.type = 'button';
      configure.onclick = openMcp;
      row.append(el('strong', server.displayName + ' · 待配置'), configure);
      mcp.append(row);
    }
    const selectedMcp=choices(mcp,
      servers.map(s=>({id:s.id,name:s.displayName,detail:s.key+' · '+(s.toolAllowlist?.join('、')||'服务允许的全部操作')})),p.mcpServerIds,pending.length ? '' : '请先在 MCP 配置中添加服务。');
    const selectedConnectors=choices(page('Connectors','限定本助手可使用的连接。发送任务时仍需逐次选择。'),
      connections.map(c=>({id:c.id,name:c.displayName,detail:c.enabled&&c.moduleAvailable?c.connectorKey:'当前不可用',disabled:!c.enabled||!c.moduleAvailable})),
      p.connectorConnectionIds,'请先在 Connector 配置中添加连接。');
    show('基本信息');
    const actions=el('div',undefined,'capability-actions');
    const save=button('保存助手',async()=>{
      if(!name.value.trim()){show('基本信息');name.focus();message('请填写助手名称。',true);return;}
      const mcpServerIds = selectedMcp();
      save.textContent = '正在保存…';
      save.setAttribute('aria-busy', 'true');
      message(mcpServerIds.length ? '正在保存助手并检查 MCP 连接…' : '正在保存助手…');
      try {
        const result = await api('/api/agent-profiles',{...p,displayName:name.value.trim(),iconKey:icon.value,description:role.value,
          knowledge:knowledge.value,skillPackageIds:selectedSkills(),mcpServerIds,connectorConnectionIds:selectedConnectors()});
        setDirty(false);
        const snapshot = await saved().catch(() => undefined);
        if (!snapshot) { message('配置已保存，刷新列表失败，请重新打开设置。', true); return; }
        const current = snapshot.agents.get(p.runtimeId)?.find(a => a.agentId === result.profile.agentId);
        if (!current || current.capabilities?.reason) { message('配置已保存，助手尚未就绪。', true); return; }
        const failed = current.capabilities?.mcp?.filter(server => server.state !== 'loaded') ?? [];
        if (failed.length) message('配置已保存，以下 MCP 未加载，请检查连接后重新保存：' + failed.map(s => s.key).join('、'), true);
        else message('已保存。可在对话侧栏选择此助手。');
      } finally {
        save.textContent = '保存助手';
        save.setAttribute('aria-busy', 'false');
      }
    });
    save.classList.add('primary');actions.append(save);panel.append(actions);name.focus();
  }
  list();
}
