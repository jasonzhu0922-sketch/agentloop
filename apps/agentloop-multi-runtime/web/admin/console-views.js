import { userAgentAccess } from "./user-agent-picker.js";
import { escape as e, icon, badge, statusBadge, dateTime, empty, mono, effectiveRuntimes, actionName, normalizeAudit } from "./console-ui.js";
export const pages = {
  overview: { title: "平台概览", eyebrow: "OVERVIEW", description: "掌握 Agent 服务、运行容量与平台访问情况。", icon: "grid", url: "/platform-admin" },
  users: { title: "平台用户", eyebrow: "IDENTITY & ACCESS", description: "管理使用 Agent 的业务用户、登录安全与访问授权。", icon: "users", url: "/admin/users" },
  administrators: { title: "管理员账号", eyebrow: "ADMINISTRATORS", description: "独立查看后台管理员身份与登录安全，不与业务用户混列。", icon: "shield", url: "/admin/administrators" },
  models: { title: "模型管理", eyebrow: "MODELS & PROVIDERS", description: "管理平台模型与供应商配置，按版本向 Runtime 提供执行策略。", icon: "grid", url: "/admin/models" },
  mcp: { title: "MCP 管理", eyebrow: "MCP SERVICES", description: "登记 MCP 服务与认证信息，供 Agent 按需选择。", icon: "server", url: "/admin/mcp" },
  search: { title: "联网搜索", eyebrow: "WEB SEARCH", description: "统一管理联网搜索端点和 API Key。", icon: "search", url: "/admin/search" },
  evaluation: { title: "运行设置", eyebrow: "RUN SETTINGS", description: "统一管理答案评估方式与模型请求的前缀缓存布局。", icon: "check", url: "/admin/evaluation" },
  agents: { title: "Agent 管理", eyebrow: "AGENT WORKSPACE", description: "管理通用助手、业务 Agent 与可用 MCP 服务。", icon: "agent", url: "/admin/agents" },
  runs: { title: "运行记录", eyebrow: "RUN TRACKING", description: "追踪每次提问的模型、Runtime、回复、终态与 Token 消耗。", icon: "clock", url: "/admin/runs" },
  runtimes: { title: "Runtime 实例", eyebrow: "INFRASTRUCTURE", description: "观察真实心跳、执行容量与实例调度状态。", icon: "server", url: "/admin/runtimes" },
  access: { title: "访问授权", eyebrow: "ACCESS CONTROL", description: "管理每个用户可使用的 Agent。", icon: "shield", url: "/admin/access" },
  audit: { title: "审计日志", eyebrow: "ACTIVITY & AUDIT", description: "追踪平台配置和账号管理操作，核对变更归属。", icon: "audit", url: "/admin/audit" },
};
export function metrics(items) {
  return `<div class="metric-grid">${items.map(([label, value, note, glyph, tone = ""]) => `<article class="metric"><div class="metric-label">${e(label)}<span class="metric-icon ${tone}">${icon(glyph)}</span></div><div class="metric-value">${e(value ?? "—")}</div><div class="metric-note">${icon("clock")}${e(note)}</div></article>`).join("")}</div>`;
}
export function table(headings, body, id = "") { return `<div class="table-wrap"><table><thead><tr>${headings.map(h => `<th>${e(h)}</th>`).join("")}</tr></thead><tbody${id ? ` id="${id}"` : ""}>${body}</tbody></table></div>`; }
export const search = (id, placeholder) => `<label class="search-field">${icon("search")}<input id="${id}" aria-label="${e(placeholder)}" placeholder="${e(placeholder)}" maxlength="254"></label>`;
export const card = (title, subtitle, body, action = "") => `<section class="card"><div class="card-header"><div><h2>${e(title)}</h2>${subtitle ? `<p>${e(subtitle)}</p>` : ""}</div>${action}</div>${body}</section>`;
export function runtimeRows(snapshot, query = "", state = "all") {
  const nodes = effectiveRuntimes(snapshot).filter(n => `${n.id} ${n.deployment?.agentId || "general-agent"} ${n.endpoint}`.toLowerCase().includes(query.toLowerCase()) && (state === "all" || n.status === state));
  if (!nodes.length) return `<tr><td colspan="7">${empty("没有符合条件的实例", "实例需由部署配置注册，并向 Router 发送有效心跳。", "server")}</td></tr>`;
  return nodes.map(n => {
    const percent = n.activeRunCount === null ? null : Math.round(n.activeRunCount / n.maxConcurrentRuns * 100);
    return `<tr><td><div class="resource-name"><span class="resource-symbol">${icon("server")}</span><div><strong>${e(n.id)}</strong><small>${e(n.endpoint)}</small></div></div></td><td>${e(n.deployment?.agentId || "general-agent")}<small>${e(n.deployment?.releaseId || "兼容模式")}</small></td><td>${statusBadge(n.status)}</td><td><strong>${n.activeRunCount ?? "—"}</strong> / ${n.maxConcurrentRuns}<small>${percent === null ? "无有效心跳" : `${percent}% 使用中`}</small></td><td>${n.queuedRunCount ?? "—"}</td><td>${dateTime(n.lastHeartbeatAt)}<small>${n.lastHeartbeatAt ? "最近一次收到的心跳" : "等待首次心跳"}</small></td><td class="actions">${n.deployment ? `<button class="link-button" data-runtime="${e(n.id)}">调度设置</button>` : `<span class="muted small">兼容实例</span>`}</td></tr>`;
  }).join("");
}
function capacities(snapshot) {
  const nodes = effectiveRuntimes(snapshot);
  if (!nodes.length) return empty("尚无运行实例", "完成部署注册后，在这里查看实例的实时容量。", "server");
  return nodes.slice(0, 5).map(n => {
    const percent = n.activeRunCount === null ? null : Math.round(n.activeRunCount / n.maxConcurrentRuns * 100);
    return `<div class="capacity-row"><span class="server-icon">${icon("server")}</span><div class="capacity-main"><div class="capacity-title"><strong>${e(n.id)}</strong>${statusBadge(n.status)}</div><div class="meter"><div class="meter-fill" style="width:${Math.min(100, percent ?? 0)}%"></div></div><div class="capacity-description"><span>${n.activeRunCount ?? "—"} / ${n.maxConcurrentRuns} 并发</span><span>排队 ${n.queuedRunCount ?? "—"}</span></div></div><div class="capacity-percent">${percent === null ? "—" : percent + '<span class="small">%</span>'}</div></div>`;
  }).join("");
}
export function auditTable(rows) {
  return table(["操作时间", "操作内容", "操作人", "目标资源", "来源", "详情"], rows.length ? rows.map(r => `<tr><td>${dateTime(r.at)}</td><td><strong>${e(actionName(r.action))}</strong><small>${e(r.action)}</small></td><td><span class="resource-id mono" title="${e(r.actor)}">${e(r.actor)}</span></td><td><span class="resource-id mono" title="${e(r.target)}">${e(r.target)}</span></td><td>${badge(r.source, r.source === "统一账号" ? "purple" : "blue")}</td><td><button class="link-button" data-audit="${e(r.id)}">查看详情</button></td></tr>`).join("") : `<tr><td colspan="6">${empty("暂无操作记录", "管理员操作完成后，记录会显示在这里。", "audit")}</td></tr>`, "audit");
}
export function overview(snapshot, summary, audits, accountError) {
  const nodes = effectiveRuntimes(snapshot), online = nodes.filter(n => n.status === "ready").length;
  const active = nodes.length && nodes.every(n => n.activeRunCount === null) ? "—" : nodes.reduce((sum, n) => sum + (n.activeRunCount ?? 0), 0), capacity = nodes.filter(n => n.status === "ready").reduce((sum, n) => sum + n.maxConcurrentRuns, 0);
  const registered = snapshot.agents.length;
  const recent = normalizeAudit(snapshot, audits).slice(0, 5);
  return `${metrics([["注册 Agent", registered, `${snapshot.releases.length} 个运行配置版本`, "agent"], ["就绪 Runtime", `${online} / ${nodes.length}`, "基于当前有效心跳", "server", "green"], ["活跃执行", active, `${capacity} 个可调度并发槽位`, "grid", "purple"], ["平台用户", summary?.total, summary ? `${summary.enabled} 个正常 · ${summary.disabled} 个已停用` : "账号统计暂不可用", "users", "amber"]])}
  <div class="overview-grid">${card("运行容量", "当前实例负载 · 实时心跳快照", `<div class="card-body">${capacities(snapshot)}</div>`, `<a class="subtle-link" href="/admin/runtimes">全部实例 ${icon("arrow")}</a>`)}
  ${card("最近活动", "平台变更与账号操作", `<div class="card-body"><div class="timeline">${recent.length ? recent.map(r => `<div class="timeline-item"><span class="timeline-marker">${icon(r.source === "统一账号" ? "users" : "box")}</span><div class="timeline-text">${e(actionName(r.action))}<span class="mono">${e(r.target)}</span><small>${dateTime(r.at)} · ${e(r.source)}</small></div></div>`).join("") : empty("暂无管理操作", "完成首个操作后，这里会显示近期活动。", "audit")}</div>${accountError ? `<p class="small text-danger">账号审计暂不可用</p>` : ""}</div>`, `<a class="subtle-link" href="/admin/audit">全部记录 ${icon("arrow")}</a>`)}</div>
  ${card("Agent 服务", "已注册 Agent 的版本与部署情况", agentsTable(snapshot), `<a class="subtle-link" href="/admin/agents">管理 Agent ${icon("arrow")}</a>`)}
  <div class="quick-links">${[["users", "账号与访问", "创建用户、管理权限和登录安全"], ["agents", "Agent 配置", "查看助手部署、运行版本与可用状态"], ["audit", "操作审计", "查看账号及平台的变更记录"]].map(([key, title, note]) => `<a class="quick-link" href="${pages[key].url}">${icon(pages[key].icon)}<div><strong>${title}</strong><small>${note}</small></div></a>`).join("")}</div>`;
}
export function agentsTable(snapshot, query = "") {
  const rows = snapshot.agents.filter(a => `${a.displayName} ${a.agentId}`.toLowerCase().includes(query.toLowerCase()));
  return table(["Agent", "当前版本", "服务状态", "部署实例", "能力", "操作"], rows.length ? rows.map(a => {
    const active = snapshot.active.find(v => v.agentId === a.agentId), deployments = snapshot.deployments.filter(d => d.agentId === a.agentId);
    const builtin = snapshot.builtinAgents?.find(value => value.agentId === a.agentId);
    return `<tr><td><div class="resource-name"><span class="resource-symbol">${icon("agent")}</span><div><strong>${e(a.displayName)}</strong><small>${e(a.agentId)}</small></div></div></td><td>${builtin ? '内置通用配置<small>兼容执行</small>' : mono(active?.releaseId)}</td><td>${builtin ? badge("已启用", "green") : active?.enabled ? badge("已启用", "green") : badge(active ? "已禁用" : "未发布", "neutral")}</td><td>${builtin ? builtin.runtimeIds.length : deployments.length} 个实例</td><td>${(a.capabilities || []).map(c => badge(c, "blue")).join(" ") || '<span class="muted">—</span>'}</td><td class="actions"><button class="link-button" data-agent="${e(a.agentId)}">详情</button>${active?.enabled ? `<button class="link-button text-danger" data-disable-agent="${e(a.agentId)}">禁用</button>` : ""}</td></tr>`;
  }).join("") : `<tr><td colspan="6">${empty("尚未注册业务 Agent", snapshot.legacyGeneral ? "通用助手通过兼容入口提供服务。业务 Agent 完成受信任部署注册后，将显示在这里。" : "通过受信任的部署配置注册 Agent、Release 与实例后，即可管理服务。", "agent")}</td></tr>`, "agents");
}
export function releasesTable(snapshot, filter = "all") {
  const releases = snapshot.releases.filter(r => filter === "all" || r.agentId === filter);
  return table(["运行版本", "发布状态", "依赖引用", "模型", "兼容实例", "操作"], releases.length ? releases.map(r => {
    const active = snapshot.active.find(a => a.agentId === r.agentId && a.releaseId === r.releaseId && a.enabled), deployments = snapshot.deployments.filter(d => d.agentId === r.agentId && d.releaseId === r.releaseId);
    return `<tr><td><strong>${e(r.releaseId)}</strong><small>${e(r.agentId)}</small></td><td>${active ? badge("当前服务版本", "green") : badge("可切换版本", "blue")}</td><td><span class="resource-id mono">Kernel ${e(r.kernel)}</span><small class="resource-id">Skill ${e(r.skills)}</small></td><td>${badge("平台通用", "blue")}</td><td>${deployments.length} 个实例</td><td class="actions"><button class="link-button" data-release-detail="${e(JSON.stringify([r.agentId, r.releaseId]))}">版本详情</button><button class="link-button" data-release="${e(JSON.stringify([r.agentId, r.releaseId]))}" ${active || !deployments.length ? "disabled" : ""}>${active ? "使用中" : "切换到此版本"}</button></td></tr>`;
  }).join("") : `<tr><td colspan="6">${empty("尚未部署此 Agent", "目前仅完成目录注册。接入私有业务包和独立执行实例后，可在这里启用服务。", "box")}</td></tr>`);
}
/** Current release remains current even while offline or disabled. Liveness never promotes history. */
export function agentDeploymentsMarkup(snapshot, agentId) {
  const active = snapshot.active.find(value => value.agentId === agentId);
  const releases = snapshot.releases.filter(value => value.agentId === agentId);
  const deployments = snapshot.deployments.filter(value => value.agentId === agentId);
  const current = deployments.filter(value => value.releaseId === active?.releaseId);
  const history = deployments.filter(value => value.releaseId !== active?.releaseId);
  const instances = rows => table(["实例", "运行版本", "状态"], rows.map(deployment => {
    const node = effectiveRuntimes(snapshot).find(value => value.id === deployment.runtimeId);
    return `<tr><td>${mono(deployment.runtimeId)}</td><td>${e(deployment.releaseId)}</td><td>${statusBadge(node?.status || "offline")}</td></tr>`;
  }).join(""));
  const currentReleases = releases.filter(value => value.releaseId === active?.releaseId);
  const historicalReleases = releases.filter(value => value.releaseId !== active?.releaseId);
  return `<div class="agent-current-deployment"><h3>当前部署</h3><p class="section-intro">当前服务版本及对应实例。已有会话仍使用其绑定版本。</p>${currentReleases.length ? releasesTable({ ...snapshot, releases: currentReleases }, agentId) : empty("尚未发布", "发布后在此显示当前部署。")}${current.length ? instances(current) : ""}</div>${historicalReleases.length || history.length ? `<details class="agent-deployment-history"><summary>历史部署 <span class="count">${history.length} 个实例</span></summary><p class="section-intro">保留用于历史会话追溯和版本切换，不计入当前能力目录。</p>${historicalReleases.length ? releasesTable({ ...snapshot, releases: historicalReleases }, agentId) : ""}${history.length ? instances(history) : ""}</details>` : ""}`;
}
export function accessTable(snapshot, query = "") {
  const rows = userAgentAccess(snapshot).filter(g => `${g.userId} ${g.tenantId} ${g.agentId} ${snapshot.agents.find(a => a.agentId === g.agentId)?.displayName || ""}`.toLowerCase().includes(query.toLowerCase()));
  return table(["用户 / 租户", "Agent", "状态", "操作"], rows.length ? rows.map(g => `<tr><td>${mono(g.userId)}<small>${e(g.tenantId)}</small></td><td>${e(snapshot.agents.find(a => a.agentId === g.agentId)?.displayName || g.agentId)}</td><td>${g.enabled ? badge("允许访问", "green") : badge("已撤销", "neutral")}</td><td><button class="link-button" data-edit-grant="${e(JSON.stringify([g.tenantId, g.userId]))}">配置 Agent</button></td></tr>`).join("") : `<tr><td colspan="4">${empty("暂无授权记录", "从用户管理选择账号，再勾选可使用的 Agent。", "shield", '<a class="button" href="/admin/users">前往用户管理</a>')}</td></tr>`);
}
