import { openSkillUpload, skillUploadSteps } from "./skill-upload.js";
import { createSkillDetails } from "./skill-details.js";
import { escape as e, badge, empty, dateTime, icon } from "./console-ui.js";
import { card, table, search } from "./console-views.js";
const labels = { "identity.name": "包内标识", "identity.description": "用途描述", "activation.semanticTags": "语义标签", "activation.intentExamples": "使用示例", "workflow.roles": "工作角色", "workflow.artifactKinds": "产物类型", "workflow.sourceKinds": "输入来源", "workflow.qaKinds": "核验方式", "workflow.requiredSkills": "依赖的 Skill", "workflow.requiredToolCapabilities": "必需工具能力", "workflow.optionalToolCapabilities": "可选工具能力", "requirements.python.version": "Python 版本", "requirements.python.packages": "Python 软件包", "requirements.python.files": "包内依赖文件", "requirements.commands": "系统命令", "requirements.environment": "环境变量名称", "requirements.mcpServers": "MCP 服务标识" };
const groups = { identity: "基本信息", activation: "使用场景", workflow: "工作与依赖", requirements: "运行条件", execution: "执行声明" };
const origins = { kernel: "系统内置", agent: "Agent 自带", host: "平台上传" };
const policies = { available: "可绑定", retired: "停止新增绑定", revoked: "已撤销" };
const get = (object, path) => path.split(".").reduce((value, key) => value?.[key], object);
const set = (object, path, value) => { const keys = path.split("."); let target = object; for (const key of keys.slice(0, -1)) target = target[key] ??= {}; target[keys.at(-1)] = value; };
const closeButton = '<button type="button" class="icon-button" data-close aria-label="关闭">×</button>';
function metadataForm(schema, declaration) {
  return schema.groups.map(group => ({ ...group, fields: group.fields.filter(field => !field.readOnly || get(declaration, field.path) !== undefined) })).filter(group => group.fields.length).map(group => `<fieldset class="skill-metadata-group"><legend>${e(groups[group.id] || group.id)}</legend>${group.fields.map(field => {
    const value = get(declaration, field.path), label = labels[field.path] || field.path;
    if (field.readOnly) return `<div class="skill-readonly"><strong>${e(label)}</strong><p>${e(Array.isArray(value) ? value.join("、") : value ?? "")}</p></div>`;
    if (field.type === "choices") return `<div class="skill-field"><span>${e(label)}</span><div class="skill-choices">${field.values.map(choice => `<label><input type="checkbox" data-meta="${e(field.path)}" value="${e(choice)}" ${(value ?? []).includes(choice) ? "checked" : ""}>${e(choice)}</label>`).join("")}</div></div>`;
    if (["list", "skills", "textarea"].includes(field.type)) return `<label>${e(label)}<textarea rows="3" data-meta="${e(field.path)}" ${field.maxLength ? `maxlength="${field.maxLength * (field.maxItems ?? 1)}"` : ""}>${e(Array.isArray(value) ? value.join("\n") : value ?? "")}</textarea><small>${field.type === "textarea" ? "" : "每行一项"}</small></label>`;
    return `<label>${e(label)}<input data-meta="${e(field.path)}" value="${e(value ?? "")}" ${field.maxLength ? `maxlength="${field.maxLength}"` : ""}></label>`;
  }).join("")}</fieldset>`).join("");
}
export function createSkillsController({ api, perform, notify, confirm, getSnapshot }) {
  let data, query = "";
  const target = () => document.getElementById("skill-content");
  const details = createSkillDetails({ api, perform, notify, confirm, getData: () => data, getSnapshot, reload: load, origins, policies });
  function rows() {
    const assets = (data?.assets ?? []).filter(asset => `${asset.displayName} ${asset.namespace} ${asset.key}`.toLowerCase().includes(query.toLowerCase()));
    return table(["Skill", "来源", "已发布版本", "当前绑定 Agent", "操作"], assets.length ? assets.map(asset => {
      const versions = data.versions.filter(v => v.skillId === asset.skillId).sort((a,b) => b.publishedAt - a.publishedAt), references = [...new Set(asset.references.filter(r => r.current).map(r => r.agentId))];
      return `<tr><td><strong>${e(asset.displayName)}</strong><small>${e(asset.namespace)} / ${e(asset.key)}</small></td><td>${badge(origins[asset.origin] || asset.origin)}</td><td>${versions.length ? `${e(versions[0].version)} ${badge(policies[versions[0].policy.status])}<small>共 ${versions.length} 个版本</small>` : '尚未发布'}</td><td>${references.length ? references.map(e).join("、") : '—'}</td><td><button class="link-button" data-skill="${e(asset.skillId)}">查看详情</button></td></tr>`;
    }).join("") : `<tr><td colspan="5">${empty("暂无 Skill 资产", "上传 ZIP 并确认元数据后发布版本。")}</td></tr>`);
  }
  function render() {
    if (!target()) return;
    target().innerHTML = `${card("Skill 资产", "发布后的版本内容固定，Agent 选择具体版本后再应用。", `<div class="toolbar">${search("skill-query", "搜索 Skill 名称或发布者")}<button class="primary" id="upload-skill">${icon("plus")}上传 Skill</button></div><div id="skill-table">${rows()}</div>`)}${data.drafts.length ? card("待发布草稿", `${data.drafts.length} 项`, table(["Skill", "创建时间", "操作"], data.drafts.map(draft => `<tr><td><strong>${e(draft.declaration.identity.name)}</strong><small>${e(draft.declaration.identity.description)}</small></td><td>${dateTime(draft.createdAt)}</td><td><button class="link-button" data-draft="${e(draft.draftId)}">确认元数据并发布</button></td></tr>`).join(""))) : ''}`;
    document.getElementById("skill-query").value = query;
    document.getElementById("skill-query").oninput = event => { query = event.target.value; document.getElementById("skill-table").innerHTML = rows(); };
    document.getElementById("upload-skill").onclick = upload;
    target().onclick = event => { const draft = event.target.closest("[data-draft]"), asset = event.target.closest("[data-skill]"); if (draft) void perform(() => editDraft(draft.dataset.draft), draft); if (asset) showAsset(asset.dataset.skill); };
  }
  async function load() { data = await api("/skills"); render(); }
  function upload() { openSkillUpload({ api, perform, notify, reload: load, editDraft }); }
  async function editDraft(id) {
    let draft = await api(`/skill-drafts/${id}`);
    const dialog = document.getElementById("form-dialog");
    dialog.innerHTML = `<header class="skill-upload-heading"><div><h2>确认 Skill 元数据</h2><p>核对包内声明与运行条件，发布后即可绑定到 Agent。</p></div>${closeButton}</header><form id="skill-metadata"><div class="skill-metadata-body">${skillUploadSteps(1)}<p class="skill-metadata-intro"><strong>${e(draft.declaration.identity.name)}</strong> · 修改只作用于当前草稿。运行条件只填需求，凭据通过连接配置管理。</p>${metadataForm(data.editorSchema, draft.declaration)}<label>发布版本<input id="skill-version" placeholder="例如 1.0.0" required value="1.0.0" maxlength="120"></label><p class="dialog-error" id="skill-edit-error" role="alert"></p></div><footer class="skill-upload-footer"><span>发布后版本内容固定</span><div><button type="button" id="save-skill-draft">保存草稿</button><button class="primary" type="submit">发布版本</button></div></footer></form>`;
    dialog.querySelector("[data-close]").onclick = () => dialog.close(); if (!dialog.open) dialog.showModal();
    async function save() {
      const declaration = structuredClone(draft.declaration);
      for (const group of data.editorSchema.groups) for (const field of group.fields.filter(field => !field.readOnly)) {
        const inputs = [...dialog.querySelectorAll(`[data-meta="${field.path}"]`)]; if (!inputs.length) continue;
        const value = field.type === "choices" ? inputs.filter(input => input.checked).map(input => input.value) : ["list", "skills"].includes(field.type) ? inputs[0].value.split(/\r?\n/).map(item => item.trim()).filter(Boolean) : inputs[0].value.trim();
        if (field.optional && !value) { const keys = field.path.split("."); const parent = get(declaration, keys.slice(0,-1).join(".")); if (parent) delete parent[keys.at(-1)]; continue; } set(declaration, field.path, value);
      }
      draft = await api(`/skill-drafts/${id}`, { expectedRevision: draft.revision, declaration }); return draft;
    }
    document.getElementById("save-skill-draft").onclick = event => void perform(async () => { await save(); await load(); notify("Skill 草稿已保存"); }, event.currentTarget, "skill-edit-error");
    dialog.querySelector("form").onsubmit = event => { event.preventDefault(); void perform(async () => { await save(); await api(`/skill-drafts/${id}/publish`, { expectedRevision: draft.revision, version: document.getElementById("skill-version").value }); dialog.close(); await load(); notify("Skill 版本已发布，可在 Agent 详情中绑定"); }, event.submitter, "skill-edit-error"); };
  }
  function showAsset(id) { details.open(id); }
  return { view: () => '<div id="skill-content"><p class="muted" role="status">正在读取 Skill 资产…</p></div>', load };
}
export async function loadAgentSkillBindings(container, agentId, { api, perform, notify, applied }) {
  const data = await api(`/agents/${encodeURIComponent(agentId)}/skill-draft`); if (!container.isConnected) return;
  let draft = data;
  const byVersion = new Map(data.versions.map(v => [v.versionId, v])), selected = new Map(data.bindings.map(b => [byVersion.get(b.versionId)?.skillId, b.versionId]));
  const assets = data.assets.map(asset => ({ ...asset, versions: data.versions.filter(version => version.skillId === asset.skillId).sort((a, b) => b.publishedAt - a.publishedAt) })).filter(asset => asset.versions.length);
  const skillCard = asset => `<article class="agent-skill-card"><label><input type="checkbox" data-bind-skill="${e(asset.skillId)}" ${selected.has(asset.skillId) ? 'checked' : ''}><span><strong>${e(asset.displayName)}</strong><small>${e(asset.namespace)} / ${e(asset.key)}</small></span></label><span class="agent-skill-card-status">${selected.has(asset.skillId) ? '已选择' : '可添加'}</span></article>`;
  const renderLists = () => {
    const query = container.querySelector('[data-skill-search]')?.value.trim().toLowerCase() || '';
    const matches = asset => `${asset.displayName} ${asset.namespace} ${asset.key}`.toLowerCase().includes(query);
    const allAvailable = assets.filter(asset => !selected.has(asset.skillId)), available = allAvailable.filter(matches);
    const allChosen = assets.filter(asset => selected.has(asset.skillId)), chosen = allChosen.filter(matches);
    container.querySelector('[data-skill-available-count]').textContent = query ? `${available.length}/${allAvailable.length}` : String(allAvailable.length);
    container.querySelector('[data-skill-selected-count]').textContent = query ? `${chosen.length}/${allChosen.length}` : String(allChosen.length);
    container.querySelector('[data-skill-available-list]').innerHTML = available.length ? available.map(skillCard).join('') : `<div class="agent-skill-empty">${query ? '没有匹配的可选 Skill。' : '所有已发布 Skill 都已加入。'}</div>`;
    container.querySelector('[data-skill-selected-list]').innerHTML = chosen.length ? chosen.map(asset => `<article class="agent-skill-selected"><div class="agent-skill-selected-heading"><div><strong>${e(asset.displayName)}</strong><small>${e(asset.namespace)} / ${e(asset.key)}</small></div><button type="button" class="link-button" data-remove-skill="${e(asset.skillId)}">移除</button></div><label class="agent-skill-version">绑定版本<select data-bind-version="${e(asset.skillId)}" aria-label="${e(asset.displayName)} 的版本">${asset.versions.map(version => `<option value="${e(version.versionId)}" ${selected.get(asset.skillId) === version.versionId ? 'selected' : ''}>${e(version.version)} · ${e(policies[version.policy.status])}</option>`).join('')}</select></label>${data.currentReleaseSchema === "agentloop.agentRelease/v2" ? `<button type="button" class="agent-skill-suspend" data-toggle-suspend="${e(asset.skillId)}">${data.settings.suspendedSkillIds?.includes(asset.skillId) ? '恢复使用' : '暂停使用'}</button>` : ''}</article>`).join('') : '<div class="agent-skill-empty">从左侧添加需要的 Skill。</div>';
    container.querySelector('[data-skill-selected-summary]').textContent = `${allChosen.length ? `已选择 ${allChosen.length} 项` : '尚未选择 Skill'}；每项绑定一个明确版本。`;
  };
  container.innerHTML = `<div class="agent-skill-intro"><div><strong>为此 Agent 选择 Skill</strong><p>从已发布资产中挑选需要的能力，并为每项指定精确版本。</p></div><span class="agent-skill-release">当前版本 <strong>${e(data.currentReleaseId || '尚未发布')}</strong></span></div><form class="form-stack" id="agent-binding-form"><label class="agent-skill-search agent-skill-search-global"><span>同时筛选可选和已选 Skill</span><input type="search" data-skill-search placeholder="按名称或发布者搜索…" autocomplete="off"></label><div class="agent-skill-transfer"><section class="agent-skill-pane"><header><div><h3>可选 Skill</h3><small>已发布的资产</small></div><span data-skill-available-count>0</span></header><div class="agent-skill-list" data-skill-available-list></div></section><div class="agent-skill-transfer-mark" aria-hidden="true">›</div><section class="agent-skill-pane agent-skill-chosen-pane"><header><div><h3>已选 Skill</h3><small data-skill-selected-summary>尚未选择 Skill</small></div><span data-skill-selected-count>0</span></header><div class="agent-skill-list agent-skill-chosen-list" data-skill-selected-list></div></section></div><p class="dialog-error" data-binding-error role="alert"></p><div class="dialog-footer"><button type="submit">保存草稿</button><button type="button" data-check-binding>检查依赖</button><button type="button" class="primary" data-apply-binding ${data.deploymentAvailable ? '' : 'disabled'}>应用到 Agent</button><button type="button" data-reset-binding>恢复当前绑定</button></div>${data.deploymentAvailable ? '' : '<p class="note">部署控制端尚未配置；可以保存草稿，暂不能应用。请由部署管理员配置目标 Agent 的受信 Host 模板。</p>'}<div data-binding-status role="status"></div></form>`;
  renderLists();
  container.querySelector('[data-skill-search]').oninput = renderLists;
  container.querySelector('[data-skill-available-list]').onchange = event => {
    const checkbox = event.target.closest('[data-bind-skill]'); if (!checkbox) return;
    const asset = assets.find(item => item.skillId === checkbox.dataset.bindSkill); if (!asset) return;
    if (checkbox.checked) selected.set(asset.skillId, asset.versions[0].versionId); else selected.delete(asset.skillId);
    renderLists();
  };
  container.querySelector('[data-skill-selected-list]').onclick = event => {
    const remove = event.target.closest('[data-remove-skill]');
    if (remove) { selected.delete(remove.dataset.removeSkill); renderLists(); return; }
    const suspend = event.target.closest('[data-toggle-suspend]'); if (suspend) void run(() => toggleSuspend(suspend), suspend);
  };
  async function toggleSuspend(button) {
    const ids = new Set(data.settings.suspendedSkillIds ?? []), id = button.dataset.toggleSuspend;
    if (ids.has(id)) ids.delete(id); else ids.add(id);
    await api('/agent-settings', { agentId, expectedRevision: data.settings.revision, suspendedSkillIds: [...ids], ...(data.settings.storageDomainId ? { storageDomainId: data.settings.storageDomainId } : {}) });
    data.settings.revision += 1; data.settings.suspendedSkillIds = [...ids]; renderLists(); notify(ids.has(id) ? '已暂停该 Agent 后续使用此 Skill' : '已恢复使用，实际调用仍核验当前权限');
  }
  container.querySelector('[data-skill-selected-list]').onchange = event => {
    const select = event.target.closest('[data-bind-version]'); if (select) selected.set(select.dataset.bindVersion, select.value);
  };
  async function save() { const bindings = [...selected.values()].map(versionId => ({ versionId })); draft = await api(`/agents/${encodeURIComponent(agentId)}/skill-draft`, { baseReleaseId: draft.baseReleaseId, expectedRevision: draft.revision, bindings }); }
  const run = async (action, button) => { container.querySelector('[data-binding-error]').textContent = ''; return perform(async () => { try { await action(); } catch (error) { container.querySelector('[data-binding-error]').textContent = error.message; throw error; } }, button); };
  container.querySelector('form').onsubmit = event => { event.preventDefault(); void run(async () => { await save(); notify('绑定草稿已保存，尚未应用'); }, event.submitter); };
  container.querySelector('[data-check-binding]').onclick = event => void run(async () => { await save(); const result = await api(`/agents/${encodeURIComponent(agentId)}/skill-draft/check`, {}); container.querySelector('[data-binding-status]').innerHTML = result.valid ? '<p>版本与 Skill 依赖检查通过；运行环境将在应用时由目标实例核验。</p>' : result.diagnostics.map(d => `<p class="text-danger">${e(d.path)}：${e(d.message)}</p>`).join(''); }, event.currentTarget);
  container.querySelector('[data-reset-binding]').onclick = event => void run(async () => { await api(`/agents/${encodeURIComponent(agentId)}/skill-draft/reset`, { expectedRevision: draft.revision }); await loadAgentSkillBindings(container, agentId, { api, perform, notify, applied }); }, event.currentTarget);
  container.querySelector('[data-apply-binding]').onclick = event => void run(async () => {
    await save(); let operation = await api(`/agents/${encodeURIComponent(agentId)}/skill-draft/apply`, { expectedRevision: draft.revision, idempotencyKey: crypto.randomUUID() });
    while (container.isConnected) {
      container.querySelector('[data-binding-status]').textContent = operation.status === 'preparing' ? '正在准备目标 Runtime 并核验就绪…' : operation.status === 'succeeded' ? `已生效：${operation.releaseId}` : `应用失败：${operation.error || operation.phase}。当前版本未被替换。`;
      if (operation.status !== 'preparing') break; await new Promise(resolve => setTimeout(resolve, 1000)); operation = await api(`/operations/${operation.operationId}`);
    }
    if (operation.status === 'succeeded') { notify('Skill 绑定已应用，目标 Runtime 已就绪'); await applied(); }
  }, event.currentTarget);
}
