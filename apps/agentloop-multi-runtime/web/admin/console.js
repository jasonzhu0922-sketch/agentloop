import { createRouterClient } from "../shared/api/router-client.js";
import { escape as e, icon, badge, statusBadge, empty, mono, dateTime, normalizeAudit, actionName, effectiveRuntimes } from "./console-ui.js";
import { pages, overview, metrics, card, table, search, agentsTable, releasesTable, runtimeRows, accessTable, auditTable } from "./console-views.js";
import { createModelsController } from "./console-models.js";
import { createUsersController } from "./console-users.js";
const $ = id => document.getElementById(id);
const tokenKey = "agentloop.multi-runtime.auth-token.v1";
const client = createRouterClient({ baseUrl: globalThis.AGENTLOOP_ROUTER_URL || "/api", tokenProvider: () => sessionStorage.getItem(tokenKey) });
const pageKey = Object.keys(pages).find(key => pages[key].url === location.pathname) || "overview";
const page = pages[pageKey];
let selectedAgentId;
let snapshot, summary, accountAudit = [], accountError, lastUpdated, toastTimer, busy = false;
const messages = { model_catalog_not_configured: "统一模型管理尚未启用，请在部署中开启平台模型目录。", model_key_semantics_immutable: "模型执行参数需要新版本，请刷新后重新编辑。", credential_environment_collision: "不同模型服务不能使用同一个认证引用。", invalid_provider_endpoint: "请填写有效的 HTTP 服务地址，地址不能包含密钥或查询参数。", model_catalog_revision_conflict: "模型配置已被其他管理员更新，请刷新后重新编辑。", provider_credential_required: "供应商需要 API Key；地址或认证引用变化时请重新填写。", invalid_model_configuration: "模型参数未通过校验，请检查供应商、协议与 Token 限制。", prompt_layout_runtime_owned: "Prompt 布局由 Runtime 部署配置统一管理。", platform_admin_required: "当前账号没有平台管理员权限，请使用管理员账号登录。", account_administration_unavailable: "统一账号服务暂不可用，请稍后重试。", protected_administrator: "此账号是受保护的平台管理员，不能停用。", email_registered: "此邮箱已注册，请查询已有账号。", invalid_display_name: "显示名称应为 2 至 40 个字符。", invalid_password: "密码应为 12 至 256 个字符。", release_has_no_ready_deployment: "目标版本没有就绪实例，请先检查部署和心跳。", release_has_no_deployment: "目标版本尚未部署。", agent_not_authorized: "当前账号没有此 Agent 的访问权限。", user_not_found: "用户不存在或已不可访问。" };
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
  $("admin-shell").innerHTML = `<aside class="sidebar" id="sidebar"><a class="brand" href="/platform-admin"><span class="brand-symbol">${icon("agent")}</span><div><strong>AgentLoop<span style="color:#9aa9cf;font-weight:400">.</span></strong><small>ADMIN CONSOLE</small></div></a><nav aria-label="管理导航"><div class="nav-label">工作空间 / WORKSPACE</div>${["overview", "users", "administrators"].map(nav).join("")}<div class="nav-label">平台管理 / PLATFORM</div>${["agents", "models", "runtimes", "access"].map(nav).join("")}<div class="nav-label">安全与运维 / OPERATIONS</div>${nav("audit")}</nav><div class="sidebar-foot"><strong>统一管理 · 独立执行</strong>AgentLoop Platform Console</div></aside><div class="scrim" id="scrim"></div><main class="main"><header class="topbar"><div class="topbar-left"><button class="nav-toggle" id="nav-toggle" aria-label="打开管理导航">${icon("menu")}</button><div class="breadcrumbs"><span>管理控制台</span>${icon("chevron")}<strong>${e(page.title)}</strong></div></div><div class="topbar-right"><span class="environment"><span class="dot"></span>平台控制台</span><span class="vertical-line"></span><div class="account-button"><span class="avatar" id="current-avatar">A</span><div><strong id="current-name">管理员</strong><small>平台管理员</small></div></div><button class="logout" id="logout" aria-label="退出登录" title="退出登录">${icon("logout")}</button></div></header><div class="content"><div class="page-heading"><div><div class="eyebrow">${page.eyebrow}</div><h1>${page.title}</h1><p>${page.description}</p></div><div class="heading-actions"><span class="updated-at" id="updated-at"></span><button id="refresh">${icon("refresh")}<span class="refresh-label">刷新</span></button>${pageKey === "users" ? `<button class="primary" id="create-user-open">${icon("plus")}<span>创建用户</span></button>` : ""}</div></div><div id="error-banner" class="error-banner" role="alert" hidden>${icon("warning")}<span id="error-text"></span><button class="link-button" id="retry">重试</button></div><div id="page-content"><div class="loading"><span class="spinner"></span><p>正在加载控制台…</p></div></div><footer class="footer"><span>© ${new Date().getFullYear()} AgentLoop · 管理控制台</span><span><i class="dot"></i>数据来自当前平台服务</span></footer></div></main><dialog id="form-dialog"></dialog><dialog id="confirm-dialog"></dialog><dialog id="detail-dialog"></dialog><dialog id="agent-dialog"></dialog><dialog class="drawer" id="user-drawer" aria-label="用户详情"></dialog><div id="toast" class="toast" role="status" aria-live="polite" hidden></div>`;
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
    if (pageKey === "models") await models.load();
    if (pageKey === "users" || pageKey === "administrators") { users.bind(); await users.load(); if (accountError) throw Error("账号统计或审计暂不可用，请检查统一账号服务。"); }
  } finally { busy = false; $("page-content").removeAttribute("aria-busy"); }
}
function render() {
  const target = $("page-content");
  if (pageKey === "overview") target.innerHTML = overview(snapshot, summary, accountAudit, accountError);
  if (pageKey === "users" || pageKey === "administrators") target.innerHTML = users.view(summary);
  if (pageKey === "models") target.innerHTML = models.view();
  if (pageKey === "agents") target.innerHTML = card("Agent 目录", `${snapshot.agents.length} 个已注册 Agent`, `<div class="toolbar">${search("resource-query", "搜索 Agent 名称或 ID")}${badge("受信任部署注册", "blue")}</div><div id="resource-table">${agentsTable(snapshot)}</div>`);
  if (pageKey === "runtimes") { const nodes = effectiveRuntimes(snapshot); target.innerHTML = `${metrics([["实例总数", nodes.length, "当前已配置的云端实例", "server"], ["就绪", nodes.filter(n => n.status === "ready").length, "可接收新任务", "check", "green"], ["排空中", nodes.filter(n => n.status === "draining").length, "保留原运行控制入口", "clock", "amber"], ["离线", nodes.filter(n => n.status === "offline").length, "心跳缺失、过期或已停用", "server", "purple"]])}${card("Runtime 实例", "健康与容量来自 Router 实际心跳", `<div class="toolbar">${search("resource-query", "搜索实例或 Agent")}<select id="runtime-filter" aria-label="实例状态"><option value="all">全部状态</option><option value="ready">就绪</option><option value="draining">排空中</option><option value="offline">离线</option></select></div>${table(["执行实例", "Agent / 版本", "调度状态", "并发使用", "排队", "最近心跳", "操作"], runtimeRows(snapshot), "runtime-rows")}`)}`; }
  if (pageKey === "access") target.innerHTML = card("用户访问授权", `${snapshot.grants.length} 条 Agent 授权记录`, `<div class="toolbar">${search("resource-query", "搜索用户、Agent 或存储域")}<a class="button primary" href="/admin/users">${icon("plus")}配置用户授权</a></div><div id="resource-table">${accessTable(snapshot)}</div>`);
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
  selectedAgentId = agentId;
  const dialog = $("agent-dialog"), active = snapshot.active.find(value => value.agentId === agentId);
  const deployments = snapshot.deployments.filter(value => value.agentId === agentId);
  dialog.innerHTML = dialogMarkup(agent.displayName, `<div class="dialog-body"><dl class="details-grid"><dt>Agent ID</dt><dd>${e(agentId)}</dd><dt>描述</dt><dd>${e(agent.description)}</dd><dt>当前版本</dt><dd>${e(active?.releaseId || "尚未部署")}</dd><dt>执行实例</dt><dd>${deployments.length} 个实例</dd></dl><div class="agent-version-heading"><h3>运行配置</h3><p>版本随部署生成。切换只影响新会话，已有任务继续使用原配置。</p></div>${releasesTable(snapshot, agentId)}<p class="dialog-error" id="agent-error" role="alert"></p></div>`);
  dialog.querySelector("[data-close]").onclick = () => dialog.close();
  if (!dialog.open) dialog.showModal();
}
function bindActions() {
  const handleAction = event => {
    const button = event.target.closest("[data-agent], [data-disable-agent], [data-release], [data-release-detail], [data-runtime], [data-audit], [data-edit-grant]"); if (!button) return;
    if (button.dataset.agent) return showAgent(button.dataset.agent);
    if (button.dataset.disableAgent) return void confirm({ title: "禁用 Agent", description: "此操作将拒绝该 Agent 的新任务和后续访问，包含已有运行的授权检查。请确认业务影响。", label: "确认禁用", danger: true, action: () => mutate("/disable", { agentId: button.dataset.disableAgent }, "Agent 已禁用") });
    if (button.dataset.release || button.dataset.releaseDetail) {
      const [agentId, releaseId] = JSON.parse(button.dataset.release || button.dataset.releaseDetail); const r = snapshot.releases.find(r => r.agentId === agentId && r.releaseId === releaseId);
      if (button.dataset.releaseDetail) return detail("部署版本详情", [["Agent", agentId], ["运行版本", releaseId], ["模块", r.module.specifier], ["模块 SHA256", r.module.sha256], ["Kernel", r.kernel], ["Skills", r.skills], ["Python", r.python], ["执行配置", r.executionConfig], ["模型", r.modelKeys.join(", ")]]);
      return void confirm({ title: "切换 Agent 运行配置", description: `将 ${agentId} 的新会话切换至 ${releaseId}。已有会话和运行保持原版本；目标版本必须有就绪实例。`, label: "确认切换", action: () => mutate("/activate", { agentId, releaseId }, "新会话服务版本已更新") });
    }
    if (button.dataset.runtime) {
      const id = button.dataset.runtime, node = snapshot.runtimeNodes.find(n => n.id === id);
      openForm({ title: "实例调度设置", description: `${id} · 当前${node?.status === "ready" ? "就绪" : node?.status === "draining" ? "排空中" : "离线"}。排空停止接收新任务，原 Run 的控制仍回到此实例。`, fields: '<label>调度策略<select id="runtime-state"><option value="draining">排空：停止接收新任务</option><option value="ready">就绪：恢复接单（仍需有效心跳）</option><option value="offline">离线：从调度池移除</option></select></label>', action: () => mutate("/runtime-state", { runtimeId: id, status: $("runtime-state").value }, "实例调度状态已保存") });
    }
    if (button.dataset.audit) { const row = normalizeAudit(snapshot, accountAudit).find(row => row.id === button.dataset.audit); if (row) detail("操作详情", [["时间", dateTime(row.at)], ["操作", actionName(row.action)], ["原始类型", row.action], ["操作人", row.actor], ["目标", row.target], ["来源", row.source]], row.detail ? `<pre class="code-block">${e(JSON.stringify(row.detail, null, 2))}</pre>` : ""); }
    if (button.dataset.editGrant) { const [tenantId, userId, agentId] = JSON.parse(button.dataset.editGrant); const g = snapshot.grants.find(g => g.userId === userId && g.tenantId === tenantId && g.agentId === agentId);
      openForm({ title: "编辑 Agent 授权", description: `${agentId} · ${userId}`, fields: `<label>存储域<select id="edit-domain">${[...new Set([g.storageDomainId, ...snapshot.deployments.filter(d => d.agentId === agentId).map(d => d.storageDomainId)])].map(d => `<option>${e(d)}</option>`).join("")}</select></label><label>Skill 范围<input id="edit-skills" value="${e(g.skillNames?.join(", ") || "")}" placeholder="逗号分隔，空值不提供业务 Skill"></label><label class="checkbox"><input id="edit-enabled" type="checkbox" ${g.enabled ? "checked" : ""}>允许访问</label>`, action: () => mutate("/grant", { tenantId, userId, agentId, storageDomainId: $("edit-domain").value, skillNames: $("edit-skills").value.split(",").map(s => s.trim()).filter(Boolean), enabled: $("edit-enabled").checked }, "用户 Agent 授权已更新") });
    }
  };
  $("page-content").onclick = handleAction;
  $("agent-dialog").onclick = handleAction;
}
if (!sessionStorage.getItem(tokenKey)) location.replace(`/login?next=${encodeURIComponent(location.pathname + location.search)}`);
else { shell(); bindActions(); void perform(async () => {
  await refresh(); const agentId = new URLSearchParams(location.search).get("agent");
  if (pageKey === "agents" && snapshot.agents.some(agent => agent.agentId === agentId)) showAgent(agentId);
}); }
