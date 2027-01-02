import { escape as e, badge, dateTime, empty } from "./console-ui.js";
const origins = { kernel: "内核内置", agent: "Agent 扩展", host: "Host 扩展", integration: "集成工具" };
const conditions = { skill: "加载 Skill 时提供", uploaded_source: "绑定上传资料时提供", visible_directory: "授权目录时提供" };

export function capabilityMarkup(data, currentRuntimeIds) {
  const current = (data.runtimes ?? []).filter(runtime => currentRuntimeIds
    ? currentRuntimeIds.includes(runtime.runtimeId) : runtime.current === true || data.currentReleaseId !== undefined && runtime.releaseId === data.currentReleaseId);
  if (!current.length) return empty("当前版本尚无执行实例", "完成当前版本部署后可查看能力。");
  const status = item => {
    if (item.unavailable) return badge("依赖缺失 · " + item.unavailable);
    if (!item.mcp) return "";
    const names = data.mcpBindings?.find(b => b.key === item.mcp.key)?.toolAllowlist;
    return badge(item.mcp.key + " / " + item.mcp.toolName) + badge(names === "*" || names?.includes(item.mcp.toolName) ? "已选择" : "未选择");
  };
  const list = (title, items) => `<details class="capability-list" open><summary>${title}<span class="muted">${items.length} 项</span></summary>${items.length ? items.map(item => `<div class="capability-entry"><div><strong>${e(item.name)}</strong>${badge(origins[item.origin] || "未知来源", item.origin === "agent" ? "purple" : "blue")}${conditions[item.availability] ? badge(conditions[item.availability]) : ""}${status(item)}</div><p>${e(item.description)}</p></div>`).join("") : '<p class="muted small">该实例未加载此类能力。</p>'}</details>`;
  const executor = info => info
    ? badge("Node " + (info.nodeVersion ?? "未知")) + badge("Python " + (info.pythonVersion ?? "未知"))
      + badge("已核验驱动（连接另需授权） " + (info.databaseDrivers.join(", ") || "未知"))
    : badge("执行器版本未知");
  const configured = runtime => (data.mcpBindings ?? []).map(({key,toolAllowlist,enabled})=>{
    const loaded = new Set(runtime.tools.filter(item=>item.mcp?.key===key).map(item=>item.mcp.toolName));
    const missing = toolAllowlist==="*" ? [] : toolAllowlist.filter(op=>!loaded.has(op));
    const state = enabled===false ? "已停用" : enabled===undefined ? "服务状态未知" : !loaded.size ? "未加载" : "已加载 "+loaded.size+" 项";
    return badge(key+" · "+state+(missing.length ? " · 未加载 "+missing.join(", ") : ""));
  }).join("");
  return `<p class="muted small">仅展示当前服务版本实例加载的 Skill 和工具，当前用户和 Run 授权未知，使用时独立核验。</p>${current.map(runtime => `<section class="capability-runtime"><h4>${e(runtime.runtimeId)} <span class="muted small">${e([runtime.agentId, runtime.releaseId, runtime.storageDomainId].map(v=>v || "未知").join(" / "))}</span></h4>${runtime.status === "available" ? `<p class="muted small">读取时间 ${dateTime(runtime.observedAt)}</p>${executor(runtime.executor)}${configured(runtime)}${list("Skills", runtime.skills)}${list("工具", runtime.tools)}` : `<p class="note">${e(runtime.message)}</p>`}</section>`).join("")}`;
}

export async function loadAgentCapabilities(container, agentId, api, currentRuntimeIds) {
  const load = async () => {
    container.innerHTML = '<p class="muted small" role="status">正在读取当前实例的 Skill 和工具…</p>';
    try { const data = await api(`/agents/${encodeURIComponent(agentId)}/capabilities`); if (container.isConnected) container.innerHTML = capabilityMarkup(data, data.currentReleaseId !== undefined ? undefined : currentRuntimeIds); }
    catch { if (container.isConnected) container.innerHTML = '<p class="note" role="status">能力目录暂未获取，请检查 Router 和 Runtime Host 版本后重试。</p>'; }
    if (!container.isConnected) return;
    const retry = document.createElement("button"); retry.type = "button"; retry.className = "link-button"; retry.textContent = "刷新能力目录";
    retry.onclick = () => void load(); container.append(retry);
  };
  await load();
}
