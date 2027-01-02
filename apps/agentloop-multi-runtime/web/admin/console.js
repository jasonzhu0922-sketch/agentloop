import { imageBinding } from "./image-models.js";
import { createSkillsController, loadAgentSkillBindings } from "./console-skills.js";
import { agentTabsMarkup, bindAgentTabs } from './agent-tabs.js';
import { createIntegrationsController, mcpPickerMarkup, selectedMcpBindings } from "./console-integrations.js";
import { loadAgentCapabilities } from "./agent-capabilities.js";
import { userAgentAccess, enabledAgentIds, agentPickerMarkup, selectedAgentIds } from "./user-agent-picker.js";
import { createEvaluationController } from "./console-evaluation.js";
import { skillPickerMarkup, bindSkillPicker, selectedSkills, authorizationOptions } from "./agent-skill-picker.js";
import { createRouterClient } from "../shared/api/router-client.js";
import { startClientPresence } from "../shared/api/client-presence.js";
import { escape as e, icon, badge, statusBadge, empty, mono, dateTime, normalizeAudit, actionName, effectiveRuntimes } from "./console-ui.js";
import { pages, overview, metrics, card, table, search, agentsTable, agentDeploymentsMarkup, runtimeRows, accessTable, auditTable } from "./console-views.js";
import { createModelsController } from "./console-models.js";
import { createRunsController } from "./console-runs.js";
import { createUsersController } from "./console-users.js";
const $ = id => document.getElementById(id);
const tokenKey = "agentloop.multi-runtime.auth-token.v1";
const client = createRouterClient({ baseUrl: globalThis.AGENTLOOP_ROUTER_URL || "/api", tokenProvider: () => sessionStorage.getItem(tokenKey) });
const pageKey = Object.keys(pages).find(key => pages[key].url === location.pathname) || "overview";
const page = pages[pageKey];
let selectedAgentId;
let snapshot, summary, accountAudit = [], accountError, lastUpdated, toastTimer, busy = false;
const messages = {
  image_model_revision_conflict: "生图配置已更新，请刷新页面后再操作。",
  image_model_in_use: "请先在 Agent 管理中解除该模型的绑定。",
  image_probe_failed: "无法读取模型列表，请检查 HTTPS 地址、网络和服务响应。",
  invalid_image_model_request: "请检查生图模型名称、模型 ID、HTTPS 服务地址和密钥。",
  skill_file_preview_unavailable: "此文件暂不支持文本预览，请选择 Markdown、JSON 或其他文本文件。", skill_file_not_found: "此版本中没有该文件，请刷新版本信息。", skill_management_not_configured: "Skill 管理服务尚未启用，请升级 Router。", skill_revision_conflict: "此草稿或版本已被其他操作更新，请刷新后重试。", skill_version_conflict: "这个版本号已经发布了不同内容，请使用新版本号。", invalid_skill_version: "请输入有效版本号，例如 1.0.0。", skill_identity_readonly: "包内标识与描述来自 SKILL.md，不能在元数据表单中单独修改。", skill_upload_invalid: "ZIP 未通过校验，请检查目录、文件类型及大小。", skill_binding_invalid: "绑定未通过校验，请先检查并处理依赖或版本冲突。", binding_baseline_changed: "Agent 当前版本已变化，请恢复当前绑定后重新编辑。", skill_deployment_not_configured: "目标 Agent 尚未配置受信部署模板。", skill_version_revoked: "该 Skill 版本已撤销，不能继续使用。", invalid_user_number: "用户编号最长 120 个字符，不能含空格、逗号或非 ASCII 字符。", invalid_mcp_request_headers: "请检查请求头名称、重复项和值；用户属性请从列表选择，认证请使用认证配置。", mcp_header_bindings_host_upgrade_required: "此 MCP 使用动态请求头，请先升级对应 Runtime Host。", integration_probe_not_configured: "连接测试服务尚未启用，请升级 Router。", integration_probe_runtime_unavailable: "所选 Runtime 当前不可用，请刷新后选择就绪实例。", invalid_integration_probe: "连接测试参数无效，请检查配置。", unknown_mcp_server: "MCP 已被移除，请刷新后重试。", invalid_mcp_metadata: "请检查 MCP 协议版本、超时（1–3600000 毫秒）、别名及能力声明；能力须包含有效的 id 和 category，且不能重复。", integrations_not_configured: "服务配置尚未启用，请更新 Router。", invalid_integration_settings: "配置无效，请检查端点（不能含查询参数或凭据）、服务标识和认证方式。", integration_credential_required: "请填写认证所需的 Key；BWS 需要 AK 和 SK，更改服务、端点或认证方式后须重新填写。", web_search_host_upgrade_required: "此搜索配置需要新版 Runtime Host，请先升级对应实例。", integration_settings_revision_conflict: "服务配置已被其他管理员更新，请刷新后重新编辑。", invalid_agent_mcp_selection: "MCP 目录已变化，请刷新后重新选择。", agent_storage_not_deployed: "该存储位置没有当前版本的部署，请先完成部署。", agent_settings_revision_conflict: "Agent 配置已被其他管理员更新，请刷新后重新操作。", user_agents_revision_conflict: "此用户的 Agent 授权已变化，请刷新后重新勾选。", invalid_agent_selection: "Agent 清单已变化，请刷新后重新勾选。", run_settings_not_configured: "运行设置服务尚未启用，请更新 Router。", invalid_run_settings: "请选择有效的评估方式和前缀布局。", run_settings_revision_conflict: "运行设置已被其他管理员更新，请刷新后重新编辑。", run_settings_placement_conflict: "现有模型使用用户消息封装，与所选前缀布局冲突。请先调整模型部署配置。", agent_skill_catalog_unavailable: "此 Agent 尚未完成初始化，Skill 清单会在初始化后自动显示。", unknown_agent_skill: "Skill 清单已变化，请刷新后重新选择。", agent_skill_catalog_changed: "Agent 版本已变化，请刷新后重新选择 Skill。", agent_not_published: "此 Agent 尚未发布，完成部署后即可授权。", agent_deployment_not_configured: "此 Agent 尚未完成部署，请联系部署管理员。", agent_default_storage_not_deployed: "此 Agent 的默认运行配置不完整，请联系部署管理员。", agent_default_storage_required: "此 Agent 尚未配置默认运行环境，请联系部署管理员。", agent_not_enabled: "此 Agent 已停用，请先启用。", model_catalog_not_configured: "统一模型管理尚未启用，请在部署中开启平台模型目录。", model_key_semantics_immutable: "模型执行参数需要新版本，请刷新后重新编辑。", credential_environment_collision: "不同模型服务不能使用同一个认证引用。", invalid_provider_endpoint: "请填写有效的 HTTP 服务地址，地址不能包含密钥或查询参数。", model_catalog_revision_conflict: "模型配置已被其他管理员更新，请刷新后重新编辑。", provider_credential_required: "供应商需要 API Key；地址或认证引用变化时请重新填写。", invalid_model_configuration: "模型参数未通过校验，请检查供应商、协议与 Token 限制。", prompt_layout_runtime_owned: "Prompt 布局由 Runtime 部署配置统一管理。", platform_admin_required: "当前账号没有平台管理员权限，请使用管理员账号登录。", account_administration_unavailable: "统一账号服务暂不可用，请稍后重试。", protected_administrator: "此账号是受保护的平台管理员，不能停用。", email_registered: "此邮箱已注册，请查询已有账号。", invalid_display_name: "显示名称应为 2 至 40 个字符。", invalid_password: "密码应为 12 至 256 个字符。", release_has_no_ready_deployment: "目标版本没有就绪实例，请先检查部署和心跳。", release_has_no_deployment: "目标版本尚未部署。", agent_not_authorized: "当前账号没有此 Agent 的访问权限。", user_not_found: "用户不存在或已不可访问。" };
async function api(path = "", body) {
  const response = await client.request(`/v1/platform/admin${path}`, { method: body === undefined ? "GET" : "POST", ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  if (response.status === 401) { location.replace(`/login?next=${encodeURIComponent(location.pathname + location.search)}`); throw Error("登录已过期，请重新登录。"); }
  let data; try { data = await response.json(); } catch { throw Error("服务响应异常，请稍后重试。"); }
  if (!response.ok) throw Error(messages[data.error] || `操作未完成（${data.error || response.status}）`);
  return data;
}
function notify(message, error = false) { clearTimeout(toastTimer); $("toast").hidden = false; $("toast").classList.toggle("error", error); $("toast").innerHTML = `${icon(error ? "warning" : "check")}<span>${e(message)}</span>`; toastTimer = setTimeout(() => $("toast").hidden = true, 4500); }
async function perform(action, button, errorId = "error-text") {
  if (button?.disabled) return;
  if (button) { button.disabled = true; button.setAttribute("aria-busy", "true"); }
  const target = $(errorId); if (target) target.textContent = "";
  try { await action(); return true; }
  catch (error) { if (target) target.textContent = error.message; if (errorId === "error-text") { $("error-banner").hidden = false;
    if (!snapshot) $("page-content").innerHTML = `<section class="card">${empty("暂时无法打开控制台", "请确认当前账号具有管理权限，或稍后重试连接平台服务。", "shield")}</section>`;
  } notify(error.message, true); return false; }
  finally { if (button?.isConnected) { button.disabled = false; button.removeAttribute("aria-busy"); } }
}
function shell() {
  $("admin-shell").innerHTML = `<aside class="sidebar" id="sidebar"><a class="brand" href="/platform-admin"><span class="brand-symbol">${icon("agent")}</span><div><strong>AgentLoop<span style="color:#9aa9cf;font-weight:400">.</span></strong><small>ADMIN CONSOLE</small></div></a><nav aria-label="管理导航"><div class="nav-label">工作空间 / WORKSPACE</div>${["overview", "users", "administrators"].map(nav).join("")}<div class="nav-label">平台管理 / PLATFORM</div>${["agents", "skills", "models", "mcp", "search", "evaluation", "runs", "runtimes", "access"].map(nav).join("")}<div class="nav-label">安全与运维 / OPERATIONS</div>${nav("audit")}</nav><div class="sidebar-foot"><strong>统一管理 · 独立执行</strong>AgentLoop Platform Console</div></aside><div class="scrim" id="scrim"></div><main class="main"><header class="topbar"><div class="topbar-left"><button class="nav-toggle" id="nav-toggle" aria-label="打开管理导航">${icon("menu")}</button><div class="breadcrumbs"><span>管理控制台</span>${icon("chevron")}<strong>${e(page.title)}</strong></div></div><div class="topbar-right"><span class="environment"><span class="dot"></span>平台控制台</span><span class="vertical-line"></span><div class="account-button"><span class="avatar" id="current-avatar">A</span><div><strong id="current-name">管理员</strong><small>平台管理员</small></div></div><button class="logout" id="logout" aria-label="退出登录" title="退出登录">${icon("logout")}</button></div></header><div class="content"><div class="page-heading"><div><div class="eyebrow">${page.eyebrow}</div><h1>${page.title}</h1><p>${page.description}</p></div><div class="heading-actions"><span class="updated-at" id="updated-at"></span><button id="refresh">${icon("refresh")}<span class="refresh-label">刷新</span></button>${pageKey === "users" ? `<button class="primary" id="create-user-open">${icon("plus")}<span>创建用户</span></button>` : ""}</div></div><div id="error-banner" class="error-banner" role="alert" hidden>${icon("warning")}<span id="error-text"></span><button class="link-button" id="retry">重试</button></div><div id="page-content"><div class="loading"><span class="spinner"></span><p>正在加载控制台…</p></div></div><footer class="footer"><span>© ${new Date().getFullYear()} AgentLoop · 管理控制台</span><span><i class="dot"></i>数据来自当前平台服务</span></footer></div></main><dialog id="form-dialog"></dialog><dialog id="confirm-dialog"></dialog><dialog id="detail-dialog"></dialog><dialog id="agent-dialog"></dialog><dialog class="drawer" id="user-drawer" aria-label="用户详情"></dialog><div id="toast" class="toast" role="status" aria-live="polite" hidden></div>`;
  $("nav-toggle").onclick = () => { $("sidebar").classList.toggle("open"); $("scrim").classList.toggle("open"); };
  $("scrim").onclick = () => { $("sidebar").classList.remove("open"); $("scrim").classList.remove("open"); };
  $("logout").onclick = async () => { try { await client.request("/v1/auth/logout", { method: "POST" }); } finally { sessionStorage.removeItem(tokenKey); location.replace("/login?next=/platform-admin"); } };
  $("refresh").onclick = () => void perform(refresh, $("refresh")); $("retry").onclick = () => void perform(refresh, $("retry"));
  $("create-user-open")?.addEventListener("click", () => users.create());
}
function nav(key) { const p = pages[key]; return `<a class="nav-item${key === pageKey ? " active" : ""}" href="${p.url}" ${key === pageKey ? 'aria-current="page"' : ""}>${icon(p.icon)}<span>${p.title}</span></a>`; }
function dialogMarkup(title, content, footer) { return `<div class="dialog-heading"><h2>${e(title)}</h2><button class="icon-button" data-close aria-label="关闭对话框">${icon("close")}</button></div>${content}${footer || ""}`; }
function openForm({ title, description, fields, action, id = "action-form", submit = "保存" }) {
  const dialog = $("form-dialog"); dialog.innerHTML = dialogMarkup(title, `<form id="${id}"><div class="dialog-body"><p>${e(description)}</p>${fields}<p class="dialog-error" id="form-error" role="alert"></p></div><div class="dialog-actions"><button type="button" data-close>取消</button><button class="primary" type="submit">${e(submit)}</button></div></form>`);
  dialog.querySelectorAll("[data-close]").forEach(button => button.onclick = () => dialog.close());
  $(id).onsubmit = event => { event.preventDefault(); void perform(async () => { await action(); dialog.close(); }, event.submitter, "form-error"); };
  dialog.showModal();
}
async function confirm({ title, description, label = "确认", danger = false, action }) {
  const dialog = $("confirm-dialog"); dialog.innerHTML = dialogMarkup(title, `<div class="dialog-body"><p>${e(description)}</p><p class="dialog-error" id="confirm-error" role="alert"></p></div>`, `<div class="dialog-actions"><button data-close>取消</button><button id="confirm-action" class="${danger ? "danger" : "primary"}">${e(label)}</button></div>`);
  dialog.querySelectorAll("[data-close]").forEach(button => button.onclick = () => dialog.close());
  $("confirm-action").onclick = () => void perform(async () => { await action(); dialog.close(); }, $("confirm-action"), "confirm-error"); dialog.showModal();
}
function detail(title, pairs, extra = "") {
  const dialog = $("detail-dialog"); dialog.innerHTML = dialogMarkup(title, `<div class="dialog-body"><dl class="details-grid">${pairs.map(([key, value]) => `<dt>${e(key)}</dt><dd>${e(value ?? "—")}</dd>`).join("")}</dl>${extra}</div>`);
  dialog.querySelector("[data-close]").onclick = () => dialog.close(); dialog.showModal();
}
async function reloadSnapshot() { snapshot = await api(); }
async function refreshSummary() { summary = await api("/users/summary?role=" + (pageKey === "administrators" ? "administrator" : "platform")); users.updateSummary(summary); }
const userContext = { api, perform, confirm, notify, openForm, getSnapshot: () => snapshot, reloadSnapshot, refreshSummary, userRows: [] };
const users = createUsersController(userContext);
const runs = createRunsController({ api, perform, detail });
const integrations = createIntegrationsController({ api, perform, notify, openForm, confirm, pageKey });
const evaluation = createEvaluationController({ api, perform, notify });
const skills = createSkillsController({ api, perform, notify, confirm, getSnapshot: () => snapshot });
const models = createModelsController({ api, perform, notify, openForm, confirm, detail });
async function refresh() {
  if (busy) return; busy = true; $("page-content").setAttribute("aria-busy", "true");
  try {
    await reloadSnapshot();
    const ancillary = await Promise.allSettled([api("/users/summary?role=" + (pageKey === "administrators" ? "administrator" : "platform")), api("/users/audit")]);
    summary = ancillary[0].status === "fulfilled" ? ancillary[0].value : undefined;
    accountAudit = ancillary[1].status === "fulfilled" ? ancillary[1].value.audit : [];
    accountError = ancillary.some(item => item.status === "rejected");
    $("current-name").textContent = snapshot.currentUser?.displayName || snapshot.currentUser?.email?.split("@")[0] || "管理员";
    $("current-avatar").textContent = $("current-name").textContent.slice(0, 1).toUpperCase();
    $("error-banner").hidden = true;
    render(); lastUpdated = Date.now(); $("updated-at").textContent = "更新于 " + dateTime(lastUpdated);
    if (pageKey === "runs") await runs.load();
    if (pageKey === "models") await models.load();
    if (pageKey === "skills") await skills.load();
    if (pageKey === "evaluation") await evaluation.load();
    if (pageKey === "mcp" || pageKey === "search") await integrations.load();
    if (pageKey === "users" || pageKey === "administrators") { users.bind(); await users.load(); if (accountError) throw Error("账号统计或审计暂不可用，请检查统一账号服务。"); }
  } finally { busy = false; $("page-content").removeAttribute("aria-busy"); }
}
function render() {
  const target = $("page-content");
  if (pageKey === "overview") target.innerHTML = overview(snapshot, summary, accountAudit, accountError);
  if (pageKey === "users" || pageKey === "administrators") target.innerHTML = users.view(summary);
  if (pageKey === "runs") target.innerHTML = runs.view();
  if (pageKey === "models") target.innerHTML = models.view();
  if (pageKey === "skills") target.innerHTML = skills.view();
  if (pageKey === "evaluation") target.innerHTML = evaluation.view();
  if (pageKey === "mcp" || pageKey === "search") target.innerHTML = integrations.view();
  if (pageKey === "agents") target.innerHTML = card("Agent 目录", `${snapshot.agents.length} 个已注册 Agent`, `<div class="toolbar">${search("resource-query", "搜索 Agent 名称或 ID")}${badge("受信任部署注册", "blue")}</div><div id="resource-table">${agentsTable(snapshot)}</div>`);
  if (pageKey === "runtimes") { const nodes = effectiveRuntimes(snapshot); target.innerHTML = `${metrics([["实例总数", nodes.length, "当前已配置的云端实例", "server"], ["就绪", nodes.filter(n => n.status === "ready").length, "可接收新任务", "check", "green"], ["排空中", nodes.filter(n => n.status === "draining").length, "保留原运行控制入口", "clock", "amber"], ["离线", nodes.filter(n => n.status === "offline").length, "心跳缺失、过期或已停用", "server", "purple"]])}${card("Runtime 实例", "健康与容量来自 Router 实际心跳", `<div class="toolbar">${search("resource-query", "搜索实例或 Agent")}<select id="runtime-filter" aria-label="实例状态"><option value="all">全部状态</option><option value="ready">就绪</option><option value="draining">排空中</option><option value="offline">离线</option></select></div>${table(["执行实例", "Agent / 版本", "调度状态", "并发使用", "排队", "最近心跳", "操作"], runtimeRows(snapshot), "runtime-rows")}`)}`; }
  if (pageKey === "access") target.innerHTML = card("用户访问授权", `${userAgentAccess(snapshot).length} 条 Agent 授权记录`, `<div class="toolbar">${search("resource-query", "搜索用户或 Agent")}<a class="button primary" href="/admin/users">${icon("plus")}配置用户授权</a></div><div id="resource-table">${accessTable(snapshot)}</div>`);
  if (pageKey === "audit") target.innerHTML = `${accountError ? '<div class="note text-danger">账号审计暂不可用，当前仅显示平台控制记录。</div>' : ""}${card("操作记录", "每个来源展示最近 100 条记录，按时间倒序排列", `<div class="toolbar">${search("resource-query", "搜索操作、目标或操作人")}<select id="audit-source" aria-label="审计来源"><option value="all">全部来源</option><option>平台控制</option><option>统一账号</option></select></div><div id="resource-table">${auditTable(normalizeAudit(snapshot, accountAudit))}</div>`)}`;
  $("resource-query")?.addEventListener("input", filterResources); $("runtime-filter")?.addEventListener("change", filterResources); $("audit-source")?.addEventListener("change", filterResources);

}
function filterResources() {
  const query = $("resource-query")?.value || "";
  if (pageKey === "agents") $("resource-table").innerHTML = agentsTable(snapshot, query);
  if (pageKey === "access") $("resource-table").innerHTML = accessTable(snapshot, query);
  if (pageKey === "runtimes") $("runtime-rows").innerHTML = runtimeRows(snapshot, query, $("runtime-filter").value);
  if (pageKey === "audit") { const source = $("audit-source").value; $("resource-table").innerHTML = auditTable(normalizeAudit(snapshot, accountAudit).filter(row => (source === "all" || row.source === source) && `${row.action} ${actionName(row.action)} ${row.actor} ${row.target}`.toLowerCase().includes(query.toLowerCase()))); }
}
async function mutate(path, body, message) { await api(path, body); await refresh(); if ($("agent-dialog").open && selectedAgentId) showAgent(selectedAgentId); notify(message); }
function showAgent(agentId) {
  const agent = snapshot.agents.find(value => value.agentId === agentId); if (!agent) return;
  const previousTab = selectedAgentId === agentId ? $("agent-dialog").dataset.activeTab : "overview";
  selectedAgentId = agentId;
  const dialog = $("agent-dialog"), active = snapshot.active.find(value => value.agentId === agentId);
  const deployments = snapshot.deployments.filter(value => value.agentId === agentId);
  const builtin = snapshot.builtinAgents?.find(value => value.agentId === agentId);
  const settings = snapshot.agentSettings?.find(value => value.agentId === agentId) ?? { agentId, skillNames: ["*"], revision: 0 };
  const options = authorizationOptions(snapshot, agentId);
  const domains = [...new Set(deployments.filter(value => !active || value.releaseId === active.releaseId).map(value => value.storageDomainId))];
  const executionSettings = builtin ? '<p class="note">内置通用助手使用现有 Runtime 池，保留历史会话、工作区和部署 Skill 配置。可在下方统一选择 MCP 服务。</p>' : `<label>存储位置<select id="agent-storage"><option value="">使用部署默认位置</option>${[...new Set([...(settings.storageDomainId ? [settings.storageDomainId] : []), ...domains])].map(id => `<option value="${e(id)}" ${settings.storageDomainId === id ? "selected" : ""}>${e(id)}</option>`).join("")}</select><small>选择已部署的位置；新授权使用此配置，已有数据不自动迁移。</small></label><p class="muted small">Skill 请在 Skills 页签中管理。</p>`;
  const editableSkills = !builtin && snapshot.releases.some(r=>r.agentId===agentId && r.releaseId===active?.releaseId && r.schema==="agentloop.agentRelease/v1");
  const settingsMarkup = `<form id="agent-settings" class="form-stack"><h3>Agent 配置</h3>${executionSettings}<div id="agent-skills">${editableSkills ? skillPickerMarkup(options,settings.skillNames) : ""}</div><div id="agent-mcp">${mcpPickerMarkup(snapshot, settings.mcpBindings ?? [])}</div><p class="muted small">此配置统一作用于获得该 Agent 授权的用户。</p><button class="primary" type="submit">保存 Agent 配置</button></form>`;
  const overview = `<dl class="details-grid"><dt>Agent ID</dt><dd>${e(agentId)}</dd><dt>描述</dt><dd>${e(agent.description)}</dd><dt>执行实例</dt><dd>${builtin ? builtin.runtimeIds.map(e).join("、") || "尚无实例" : `${deployments.filter(d => d.releaseId === active?.releaseId).length} 个实例`}</dd></dl>`;
  const models = (agent.capabilities?.includes("image") ? '<div id="agent-image-binding"></div>' : '') + '<h3>对话模型</h3><p class="section-intro">所有 Agent 共用平台模型目录。新增任务使用最新配置，已开始的 Run 保留调用版本。</p><div id="agent-model-list"><p class="muted" role="status">正在读取模型…</p></div><p><a href="/admin/models">前往平台模型管理</a></p>';
  const releases = builtin ? '<p class="note">内置通用助手由平台统一部署。</p>' : agentDeploymentsMarkup(snapshot, agentId);
  dialog.innerHTML = dialogMarkup(agent.displayName, agentTabsMarkup([
    ['overview', '概览', overview], ['models', '模型', models], ['skills', 'Skills', '<div id="agent-skill-bindings"></div>'], ['settings', '配置', settingsMarkup],
    ['capabilities', '能力目录', '<h3>Skill 与工具</h3><div id="agent-capabilities"></div>'], ['deployments', '运行实例', releases],
  ]) + '<p class="dialog-error" id="agent-error" role="alert"></p>');
  bindAgentTabs(dialog, previousTab);
  for (const button of dialog.querySelectorAll("[data-deployment]")) button.onclick=()=>void perform(async()=>{
    await mutate("/deployment-state",JSON.parse(button.dataset.deployment),"实例调度已更新");
  });
  if(editableSkills) bindSkillPicker($("agent-skills"));
  void api('/models').then(data => { const target = $("agent-model-list"); if (!target || selectedAgentId !== agentId) return;
    const imageTarget = $("agent-image-binding");
    const imageMcp = snapshot.integrations?.mcpServers?.filter(server => server.enabled && settings.mcpBindings?.some(({key, toolAllowlist}) =>
      key === server.key && (toolAllowlist === "*" || toolAllowlist.includes("generate_image")))
      && server.operationCapabilities?.some(op => op.toolName === "generate_image" && op.capabilities?.some(c => c.id === "design.generate_image")));
    if (imageTarget && imageMcp?.length) {
      const missingRead = imageMcp.some(server => {
        const allowed = settings.mcpBindings.find(b => b.key === server.key).toolAllowlist;
        return allowed !== "*" && !allowed.includes("get_image");
      });
      imageTarget.innerHTML = `<h3>AI 生图</h3><p class="note">已配置 MCP 服务「${imageMcp.map(server => e(server.displayName)).join("、")}」。可在「配置」页签管理，生图模型由服务端指定。${missingRead ? "当前缺少 get_image 权限，生图不可用。" : ""}</p>`;
    } else imageBinding(imageTarget, agentId, data.images, { api, perform, notify });
    const config = data.configuration; target.innerHTML = table(["模型", "标识", "默认"], Object.entries(config.models).map(([key, model]) => `<tr><td>${e(model.displayName || key)}</td><td>${mono(key)}</td><td>${key === config.defaultModelKey ? badge("平台默认", "green") : "—"}</td></tr>`).join(""));
  }).catch(() => { const target = $("agent-model-list"); if (target) target.innerHTML = '<p class="note">平台模型目录暂不可用，请稍后重试。</p>'; });
  dialog.querySelector("[data-close]").onclick = () => dialog.close();
  void loadAgentCapabilities($("agent-capabilities"), agentId, api, builtin?.runtimeIds ?? deployments.filter(value => value.releaseId === active?.releaseId).map(value => value.runtimeId));
  void loadAgentSkillBindings($("agent-skill-bindings"), agentId, { api, perform, notify }).catch(error => { const target = $("agent-skill-bindings"); if (target) target.textContent = error.message; });
  $("agent-settings").onsubmit = event => { event.preventDefault(); void perform(() => mutate("/agent-settings", { agentId, ...(options.releaseId ? { catalogReleaseId: options.releaseId } : {}), expectedRevision: settings.revision,
    ...(!builtin ? { storageDomainId: $("agent-storage").value || null } : {}), ...(snapshot.releases.find(release => release.agentId === agentId && release.releaseId === active?.releaseId)?.schema === "agentloop.agentRelease/v2" ? {} : { skillNames: editableSkills ? selectedSkills($("agent-skills")) : settings.skillNames }), mcpBindings: selectedMcpBindings($("agent-mcp")) }, "Agent 配置已保存；新增或修改 MCP 后请重启对应 Runtime Host"), event.submitter, "agent-error"); };
  if (!dialog.open) dialog.showModal();
}
function bindActions() {
  const handleAction = event => {
    const button = event.target.closest("[data-agent], [data-disable-agent], [data-enable-agent], [data-runtime], [data-audit], [data-edit-grant]"); if (!button) return;
    if (button.dataset.agent) return showAgent(button.dataset.agent);
    if (button.dataset.enableAgent) return void perform(() => mutate("/activate",{agentId:button.dataset.enableAgent},"Agent 已启用"),button);
    if (button.dataset.disableAgent) return void confirm({ title: "禁用 Agent", description: "此操作将拒绝该 Agent 的新任务和后续访问，包含已有运行的授权检查。请确认业务影响。", label: "确认禁用", danger: true, action: () => mutate("/disable", { agentId: button.dataset.disableAgent }, "Agent 已禁用") });
    if (button.dataset.runtime) {
      const id = button.dataset.runtime, node = snapshot.runtimeNodes.find(n => n.id === id);
      openForm({ title: "实例调度设置", description: `${id} · 当前${node?.status === "ready" ? "就绪" : node?.status === "draining" ? "排空中" : "离线"}。排空停止接收新任务，原 Run 的控制仍回到此实例。`, fields: '<label>调度策略<select id="runtime-state"><option value="draining">排空：停止接收新任务</option><option value="ready">就绪：恢复接单（仍需有效心跳）</option><option value="offline">离线：从调度池移除</option></select></label>', action: () => mutate("/runtime-state", { runtimeId: id, status: $("runtime-state").value }, "实例调度状态已保存") });
    }
    if (button.dataset.audit) { const row = normalizeAudit(snapshot, accountAudit).find(row => row.id === button.dataset.audit); if (row) detail("操作详情", [["时间", dateTime(row.at)], ["操作", actionName(row.action)], ["原始类型", row.action], ["操作人", row.actor], ["目标", row.target], ["来源", row.source]], row.detail ? `<pre class="code-block">${e(JSON.stringify(row.detail, null, 2))}</pre>` : ""); }
    if (button.dataset.editGrant) {
      const [tenantId, userId] = JSON.parse(button.dataset.editGrant), user = { tenantId, userId };
      const originalAgentIds = enabledAgentIds(snapshot, user);
      openForm({ title: "配置用户 Agent", description: `为此用户勾选可使用的 Agent。`, fields: agentPickerMarkup(snapshot, originalAgentIds),
        action: () => mutate("/user-agents", { tenantId, userId, agentIds: selectedAgentIds($("form-dialog")), expectedAgentIds: originalAgentIds }, "用户 Agent 授权已更新") });
    }
  };
  $("page-content").onclick = handleAction;
  $("agent-dialog").onclick = handleAction;
}
if (!sessionStorage.getItem(tokenKey)) location.replace(`/login?next=${encodeURIComponent(location.pathname + location.search)}`);
else { startClientPresence(value => client.postJson("/v1/auth/presence", value, { signal: AbortSignal.timeout(10_000) })); shell(); bindActions(); void perform(async () => {
  await refresh(); const agentId = new URLSearchParams(location.search).get("agent");
  if (pageKey === "agents" && snapshot.agents.some(agent => agent.agentId === agentId)) {
    showAgent(agentId);
    if (new URLSearchParams(location.search).get("tab") === "models") $("agent-tab-models").click();
  }
}); }
if (pageKey === "users" || pageKey === "administrators") setInterval(() => {
  if (!busy && document.visibilityState === "visible" && $("users")) void users.load().catch(() => users.markPresenceUnknown());
}, 15_000);
