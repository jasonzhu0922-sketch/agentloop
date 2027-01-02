import { escape as e, icon } from "./console-ui.js";
import { card } from "./console-views.js";

const route = "/models/images";
const $ = id => document.getElementById(id);

export function imageModelsMarkup(images) {
  if (!images) return "";
  const rows = images.models.map(item => {
    const agents = images.bindings.filter(b => b.modelId === item.id);
    const links = agents.map(b => `<a href="/admin/agents?agent=${encodeURIComponent(b.agentId)}&amp;tab=models">${e(b.agentId)}</a>`).join("、");
    return `<article class="model-row" data-image-id="${e(item.id)}">
      <div class="model-identity"><strong>${e(item.displayName)}</strong><code>${e(item.model)}</code>
      <small>${links || "尚未绑定 Agent"}</small></div>
      <div class="model-provider">${item.protocol === "seektoken-jobs" ? "SeekToken 异步" : "Responses"}<small>已配置密钥</small></div>
      <div class="model-address" title="${e(item.baseUrl)}">${e(item.baseUrl)}</div>
      <div class="model-row-actions"><button data-action="edit">编辑</button>
        <button data-action="probe">测试连接</button><button class="link-button text-danger" data-action="delete"
        ${agents.length ? 'disabled title="请先在 Agent 管理中解除绑定"' : ""}>删除</button></div>
      <div class="image-probe" role="status" hidden></div></article>`;
  }).join("");
  return card("生图模型", "仅限绑定的 Agent 使用。测试连接只查询模型列表，不生成图片。",
    `<div id="image-models">${rows || '<div class="empty-state">还没有生图模型</div>'}</div>
    <div class="note">在 <a href="/admin/agents">Agent 管理</a> 的「模型」页签中绑定或停用生图模型。保存后下次生图生效。</div>`,
    `<button class="primary" id="new-image-model">${icon("plus")}新增生图模型</button>`);
}

export function bindImageModels(images, { api, perform, notify, openForm, confirm, update }) {
  if (!images) return;
  const save = async change => {
    const next = await api(route, { expectedRevision: images.revision, ...change });
    update(next);
    notify("生图模型配置已保存");
  };
  function edit(item) {
    openForm({
      title: item ? "编辑生图模型" : "新增生图模型",
      description: "SeekToken 异步生图支持断线后取回原图，需开通用户和密钥的 image 权限。",
      submit: "保存生图模型",
      fields: `<div class="field-grid">
        <label>展示名称<input id="image-name" required maxlength="160" value="${e(item?.displayName || "")}" placeholder="例如 Astra 插画"></label>
        <label>服务模型 ID<input id="image-upstream" required maxlength="160" value="${e(item?.model || "")}" placeholder="gpt-6.3-astra"></label>
        <label>调用协议<select id="image-protocol"><option value="responses">Responses 流式生图</option>
          <option value="seektoken-jobs" ${item?.protocol === "seektoken-jobs" ? "selected" : ""}>SeekToken 异步生图</option></select></label>
        <label>服务地址（Base URL）<input id="image-base" type="url" required maxlength="2048" value="${e(item?.baseUrl || "")}" placeholder="https://example.com/v1"></label>
        <label>API Key<input id="image-key" type="password" autocomplete="new-password" maxlength="8192" placeholder="${item ? "留空保留当前密钥" : "填写服务密钥"}"></label>
        </div><p class="muted small">密钥加密保存在服务端。更换服务地址需重新填写密钥，修改会影响所有已绑定的 Agent。</p>`,
      action: async () => {
        const apiKey = $("image-key").value.trim();
        $("image-key").value = "";
        await save({ action: "save", id: item?.id, displayName: $("image-name").value.trim(),
          protocol: $("image-protocol").value, model: $("image-upstream").value.trim(), baseUrl: $("image-base").value.trim(), ...(apiKey ? { apiKey } : {}) });
      },
    });
    const required = () => { $("image-key").required = !item || $("image-base").value.trim() !== item.baseUrl; };
    $("image-base").oninput = required;
    required();
  }
  $("new-image-model").onclick = () => edit();
  $("image-models").onclick = event => {
    const button = event.target.closest("[data-action]");
    if (!button) return;
    const row = button.closest("[data-image-id]");
    const item = images.models.find(m => m.id === row.dataset.imageId);
    if (button.dataset.action === "edit") return edit(item);
    if (button.dataset.action === "delete") return confirm({ title: "删除生图模型", danger: true,
      description: `确认删除「${item.displayName}」及其密钥？`, label: "确认删除",
      action: () => save({ action: "delete", id: item.id }) });
    const result = row.querySelector(".image-probe");
    result.hidden = false;
    result.textContent = "正在查询服务的模型列表…";
    void perform(async () => {
      try {
        const info = await api(route + "/probe", { id: item.id, expectedRevision: images.revision });
        result.textContent = !info.ok ? `模型列表请求失败（HTTP ${info.status}），请检查地址和密钥。`
          : info.listed ? "连接成功，列表中已找到该模型。未测试实际生图。"
          : "连接成功，列表中未列出该模型。部分网关允许直接调用，未测试实际生图。";
      } catch (error) { result.textContent = error.message; }
    }, button);
  };
}

export function imageBinding(target, agentId, images, { api, perform, notify }) {
  if (!target || !images) return;
  const current = images.bindings.find(b => b.agentId === agentId)?.modelId;
  target.innerHTML = `<form class="form-stack image-binding"><label>生图模型<select id="agent-image-model">
    <option value="">停用 AI 生图</option>${images.models.map(item =>
      `<option value="${e(item.id)}" ${item.id === current ? "selected" : ""}>${e(item.displayName)} · ${e(item.model)} · ${e(item.baseUrl)}</option>`).join("")}
    </select></label><p class="muted small">下次生图使用所选服务，可能产生费用。停用后仍可制作 SVG 和 HTML。</p>
    <div><button type="submit" class="primary">保存生图设置</button> <a href="/admin/models">管理生图模型</a></div></form>`;
  target.querySelector("form").onsubmit = event => {
    event.preventDefault();
    const id = target.querySelector("select").value || null;
    void perform(async () => {
      const next = await api(route, { action: "bind", agentId, id, expectedRevision: images.revision });
      imageBinding(target, agentId, next, { api, perform, notify });
      notify(id ? "生图模型已绑定" : "AI 生图已停用");
    }, event.submitter, "agent-error");
  };
}
