import { escape as e, icon, badge, dateTime, empty, mono, actionName } from "./console-ui.js";
import { metrics, search, card, table } from "./console-views.js";
const $ = id => document.getElementById(id);

export function createUsersController(context) {
  let selected, offset = 0, pageSize = 20, sequence = 0, hasMore = false;
  const { api, perform, confirm, notify, getSnapshot } = context;
  const administratorPage = location.pathname === "/admin/administrators";
  const role = administratorPage ? "administrator" : "platform";
  const summaryMetrics = summary => metrics([["全部账号", summary?.total, "统一账号服务", "users"], ["正常账号", summary?.enabled, "可登录平台的账号", "shield", "green"], ["已停用", summary?.disabled, "停止登录与后续授权", "users", "amber"], ["有效会话", summary?.activeSessions, "未过期的登录会话", "clock", "purple"]]);
  function view(summary) {
    return `${administratorPage ? '<div class="note">后台管理员由受信任的部署配置授予，普通用户不能在页面中提权。账号凭据共用统一账号服务，管理权限独立检查。</div>' : ""}<div id="user-metrics">${summaryMetrics(summary)}</div>
      <section class="card"><div class="toolbar"><form id="search-form">${search("query", "搜索邮箱或姓名")}<select id="user-state" aria-label="账号状态"><option value="all">全部状态</option><option value="enabled">正常账号</option><option value="disabled">已停用账号</option></select><button type="submit">查询</button></form><span class="muted small">账号资料由统一账号服务管理</span></div>
      ${table(["用户", "账号角色", "状态", "有效会话", "创建时间", "操作"], '<tr><td colspan="6"><div class="loading"><span class="spinner"></span><p>正在读取账号…</p></div></td></tr>', "users")}
      <div class="pagination"><span id="user-range">正在加载</span><div class="pagination-actions"><span class="pagination-label">每页</span><select id="page-size" aria-label="每页条数"><option>20</option><option>50</option><option>100</option></select><button id="previous" type="button">上一页</button><span id="page-number" class="page-number">1</span><button id="next" type="button">下一页</button></div></div></section>`;
  }
  function bind() {
    $("search-form").onsubmit = event => { event.preventDefault(); offset = 0; void perform(load); };
    $("user-state").onchange = () => { offset = 0; void perform(load); };
    $("page-size").onchange = () => { pageSize = Number($("page-size").value); offset = 0; void perform(load); };
    $("previous").onclick = () => { offset = Math.max(0, offset - pageSize); void perform(load); };
    $("next").onclick = () => { if (hasMore) { offset += pageSize; void perform(load); } };
    $("users").onclick = event => {
      const button = event.target.closest("button[data-user-action]"); if (!button) return;
      const user = context.userRows.find(u => u.userId === button.dataset.id); if (!user) return;
      if (button.dataset.userAction === "edit") return void select(user);
      if (button.dataset.userAction === "sessions") return void confirm({ title: "撤销用户会话", description: `将退出 ${user.email} 的全部登录会话，用户需要重新登录。`, label: "撤销全部会话", danger: true,
        action: async () => { await api(`/users/${encodeURIComponent(user.userId)}/revoke-sessions`, {}); await context.refreshSummary(); await load(); notify("全部登录会话已撤销"); } });
      return void confirm({ title: user.enabled ? "停用用户账号" : "恢复用户账号", description: user.enabled ? `停用 ${user.email} 后，全部会话立即失效，后续执行授权会被拒绝。` : `恢复 ${user.email} 的登录能力。用户需要重新登录，原 Agent 授权保持原配置。`, label: user.enabled ? "确认停用" : "恢复账号", danger: user.enabled,
        action: async () => { await api(`/users/${encodeURIComponent(user.userId)}`, { enabled: !user.enabled }); await context.refreshSummary(); await load(); notify(user.enabled ? "账号已停用" : "账号已恢复"); } });
    };
  }
  async function load() {
    const requestSequence = ++sequence;
    const data = await api(`/users?query=${encodeURIComponent($("query").value)}&state=${$("user-state").value}&role=${role}&limit=${pageSize}&offset=${offset}`);
    if (requestSequence !== sequence || !$("users")) return;
    context.userRows = data.users; hasMore = data.hasMore;
    $("users").innerHTML = data.users.length ? data.users.map(user => `<tr data-user-id="${e(user.userId)}"><td><div class="person-cell"><span class="avatar">${e((user.displayName || user.email).slice(0, 1).toUpperCase())}</span><div><strong>${e(user.displayName || user.email.split("@")[0])}</strong><small>${e(user.email)}</small></div></div></td><td>${user.platformAdministrator ? badge("平台管理员", "purple") : badge("普通用户", "blue")}</td><td>${user.enabled ? badge("正常", "green") : badge("已停用", "neutral")}</td><td>${user.activeSessionCount}<small>个有效登录</small></td><td>${dateTime(user.createdAt)}</td><td class="actions"><button class="link-button" data-user-action="edit" data-id="${e(user.userId)}">资料与授权</button><button class="link-button" data-user-action="sessions" data-id="${e(user.userId)}">退出会话</button><button class="link-button ${user.enabled ? "text-danger" : ""}" data-user-action="toggle" data-id="${e(user.userId)}" ${user.platformAdministrator ? 'disabled title="受保护的平台管理员"' : ""}>${user.enabled ? "停用账号" : "恢复账号"}</button></td></tr>`).join("") : `<tr><td colspan="6">${empty("没有找到匹配的账号", "尝试更换搜索关键词或账号状态。", "users")}</td></tr>`;
    $("user-range").textContent = data.users.length ? `当前显示第 ${offset + 1}–${offset + data.users.length} 条` : "0 条记录";
    $("page-number").textContent = String(Math.floor(offset / pageSize) + 1);
    $("previous").disabled = offset === 0; $("next").disabled = !hasMore;
  }
  async function create() {
    context.openForm({ title: "创建用户账号", description: "创建统一账号。账号创建后，需要单独配置 Agent 访问权限。", id: "create-user", submit: "创建账号",
      fields: '<label>邮箱 <input id="create-email" type="email" required maxlength="254" autocomplete="off" placeholder="name@company.com"></label><label>显示名称 <input id="create-name" minlength="2" maxlength="40" autocomplete="off" placeholder="请输入用户名称（选填）"></label><label>初始密码 <input id="create-password" type="password" required minlength="12" maxlength="256" autocomplete="new-password" placeholder="至少 12 位字符"><small>密码通过账号服务加密保存，不会显示在用户列表中。</small></label>',
      action: async () => { const password = $("create-password").value; $("create-password").value = "";
        await api("/users", { email: $("create-email").value, password, ...($("create-name").value.trim() ? { displayName: $("create-name").value.trim() } : {}) });
        offset = 0; await context.refreshSummary(); await load(); notify("用户账号已创建"); },
    });
  }
  function tab(name) {
    document.querySelectorAll("[data-user-tab]").forEach(el => { el.classList.toggle("active", el.dataset.userTab === name); el.setAttribute("aria-selected", String(el.dataset.userTab === name)); });
    document.querySelectorAll("[data-user-panel]").forEach(el => el.hidden = el.dataset.userPanel !== name);
  }
  async function select(user, initialTab = "profile") {
    selected = { ...user };
    const dialog = $("user-drawer");
    dialog.innerHTML = `<div class="dialog-heading"><div><h2>用户详情</h2><p class="muted small">账号资料与访问控制</p></div><button class="icon-button" data-close-drawer aria-label="关闭用户详情">${icon("close")}</button></div><div class="drawer-body"><div class="drawer-summary"><span class="avatar">${e((user.displayName || user.email).slice(0, 1).toUpperCase())}</span><div><strong>${e(user.displayName || user.email.split("@")[0])}</strong><p id="selected-user">${e(user.email)}</p></div></div><div class="tabs" role="tablist"><button class="tab" data-user-tab="profile" role="tab">基本资料</button><button class="tab" data-user-tab="access" role="tab">Agent 授权</button><button class="tab" data-user-tab="security" role="tab">登录安全</button></div>
      <div data-user-panel="profile"><dl class="details-grid"><dt>账号状态</dt><dd>${user.enabled ? badge("正常", "green") : badge("已停用")}</dd><dt>账号角色</dt><dd>${user.platformAdministrator ? "平台管理员" : "普通用户"}</dd><dt>用户 ID</dt><dd>${mono(user.userId)}</dd><dt>租户 ID</dt><dd>${mono(user.tenantId)}</dd><dt>创建时间</dt><dd>${dateTime(user.createdAt)}</dd></dl><form id="profile" class="form-stack"><label>显示名称 <input id="display-name" minlength="2" maxlength="40" required value="${e(user.displayName)}" placeholder="请输入名称"></label><button class="primary" id="save-profile">保存资料</button></form></div>
      <div data-user-panel="access"><div class="row-heading"><h3>当前授权</h3><span class="muted small">按 Agent 独立生效</span></div><div id="grants"></div><div class="note">${icon("shield")}授权变更在后续访问与执行检查时生效，已有 Run 的执行归属保持不变。</div><form id="grant-user" class="form-stack"><label>Agent<select id="grant-agent" required></select></label><label>存储域<select id="grant-domain" required></select></label><label>Skill 范围<input id="grant-skills" placeholder="多个 Skill 名称以逗号分隔"><small>留空表示不提供业务 Skill；* 表示管理员显式授予全部 Skill。</small></label><label class="checkbox"><input id="grant-enabled" type="checkbox" checked>允许访问此 Agent</label><button class="primary" id="save-grant">保存 Agent 授权</button></form><p id="no-agent-note" class="muted small" hidden>当前没有可配置的业务 Agent 部署。</p></div>
      <div data-user-panel="security"><div class="form-section"><h3>密码与会话</h3><p class="muted small">重置密码后，旧密码和全部旧登录会话将失效。</p><form id="reset-password" class="form-stack"><label>新密码<input id="new-password" type="password" minlength="12" maxlength="256" required autocomplete="new-password" placeholder="至少 12 位字符"></label><button id="save-password">重置密码并退出全部会话</button></form></div><h3>近期账号操作</h3><div id="audit" class="small muted" style="margin-top:15px">正在读取…</div></div><p class="dialog-error" id="user-error" role="alert"></p></div>`;
    dialog.querySelector("[data-close-drawer]").onclick = () => dialog.close();
    dialog.querySelectorAll("[data-user-tab]").forEach(el => el.onclick = () => tab(el.dataset.userTab)); tab(initialTab);
    renderGrants();
    $("grant-agent").onchange = domains;
    $("profile").onsubmit = event => { event.preventDefault(); void perform(async () => { const name = $("display-name").value; await api(`/users/${encodeURIComponent(user.userId)}`, { displayName: name }); selected.displayName = name; if ($("users")) await load(); notify("用户资料已保存"); }, event.submitter, "user-error"); };
    $("grant-user").onsubmit = event => { event.preventDefault(); void perform(async () => { await api("/grant", { tenantId: user.tenantId, userId: user.userId, agentId: $("grant-agent").value, storageDomainId: $("grant-domain").value, skillNames: $("grant-skills").value.split(",").map(s => s.trim()).filter(Boolean), enabled: $("grant-enabled").checked }); await context.reloadSnapshot(); renderGrants(); notify("Agent 授权已更新"); }, event.submitter, "user-error"); };
    $("reset-password").onsubmit = event => { event.preventDefault();
      void confirm({ title: "重置用户密码", description: `将重置 ${user.email} 的密码并撤销全部登录会话。该操作无法撤回。`, label: "确认重置", danger: true, action: async () => {
        const password = $("new-password").value; $("new-password").value = ""; await api(`/users/${encodeURIComponent(user.userId)}/reset-password`, { password }); await loadUserAudit(); await context.refreshSummary(); if ($("users")) await load(); notify("密码已重置，旧会话已撤销");
      } });
    };
    if (!dialog.open) dialog.showModal();
    if (user.platformAdministrator) dialog.querySelector('[data-user-tab="access"]').hidden = true;
    await perform(loadUserAudit, undefined, "user-error");
  }
  async function loadUserAudit() {
    const result = await api("/users/audit"); if (!$("audit") || !selected) return;
    const rows = result.audit.filter(row => row.target_user_id === selected.userId).slice(0, 8);
    $("audit").innerHTML = rows.length ? rows.map(row => `<p style="margin-bottom:12px">${e(actionName(row.action))}<br><span class="muted small">${dateTime(row.created_at)}</span></p>`).join("") : "暂无账号操作";
  }
  function fill(id, rows) { $(id).innerHTML = rows.map(([value, label]) => `<option value="${e(value)}">${e(label)}</option>`).join(""); }
  function domains() {
    const snapshot = getSnapshot(), agentId = $("grant-agent").value;
    fill("grant-domain", [...new Set(snapshot.deployments.filter(d => d.agentId === agentId).map(d => d.storageDomainId))].map(id => [id, id]));
    const grant = snapshot.grants.find(g => g.agentId === agentId && g.userId === selected.userId && g.tenantId === selected.tenantId);
    if (grant) $("grant-domain").value = grant.storageDomainId;
    $("grant-skills").value = grant?.skillNames?.join(", ") || ""; $("grant-enabled").checked = grant?.enabled ?? true;
    $("save-grant").disabled = !$("grant-domain").value;
    $("no-agent-note").hidden = !!$("grant-domain").value;
  }
  function renderGrants() {
    const snapshot = getSnapshot(), previous = $("grant-agent").value;
    fill("grant-agent", snapshot.agents.map(a => [a.agentId, a.displayName]));
    if (snapshot.agents.some(a => a.agentId === previous)) $("grant-agent").value = previous;
    const rows = snapshot.grants.filter(g => g.userId === selected.userId && g.tenantId === selected.tenantId);
    $("grants").innerHTML = rows.length ? rows.map(g => `<div class="grant-chip"><strong>${e(snapshot.agents.find(a => a.agentId === g.agentId)?.displayName || g.agentId)}</strong> ${g.enabled ? badge("允许", "green") : badge("已撤销")}<small>${e(g.storageDomainId)} · Skill: ${e(g.skillNames?.join(", ") || "无")}</small></div>`).join("") : empty("尚无业务 Agent 授权", "选择已注册的 Agent 和存储域，为此用户配置权限。", "shield");
    domains();
  }
  return { view, bind, load, create, select, updateSummary(value) { if ($("user-metrics")) $("user-metrics").innerHTML = summaryMetrics(value); } };
}
