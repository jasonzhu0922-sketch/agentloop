import { escape as e, badge, icon } from "./console-ui.js";

const tabs = [["readme", "SKILL.md"], ["version", "版本信息"], ["requirements", "运行依赖"], ["files", "包内文件"], ["agents", "Agent 绑定"]];
const policyDescriptions = { available: "允许 Agent 选择此版本，发布不会自动绑定。", retired: "停止新增绑定；已有绑定继续按当前权限使用。", revoked: "已停止后续使用；历史版本和运行证据保留。" };
const fullDate = value => value ? new Date(Number(value)).toLocaleString("zh-CN", { hour12: false }) : "—";
const policyTone = status => status === "available" ? "green" : status === "revoked" ? "purple" : "neutral";
const tags = values => values?.length ? `<div class="skill-detail-tags">${values.map(value => `<span>${e(value)}</span>`).join("")}</div>` : '<p class="muted">未声明</p>';
const field = (label, value, className = "") => `<div class="skill-detail-field ${className}"><dt>${e(label)}</dt><dd>${e(value ?? "—")}</dd></div>`;
const contentOnly = raw => {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  if (lines[0] !== "---") return raw;
  const end = lines.indexOf("---", 1);
  return end < 0 ? raw : lines.slice(end + 1).join("\n");
};
let previewModule;
async function markdownFragment(raw) {
  previewModule ??= import("/artifact-preview.js").catch(error => { previewModule = undefined; throw error; });
  const { renderMarkdown } = await previewModule;
  const template = document.createElement("template");
  template.innerHTML = renderMarkdown(raw);
  // Skill documents are data. Reading them never fetches arbitrary embedded images.
  for (const image of template.content.querySelectorAll("img")) {
    const label = document.createElement("span");
    label.className = "skill-document-image";
    label.textContent = image.alt ? `图片：${image.alt}` : "图片引用";
    image.replaceWith(label);
  }
  return template.content;
}

/** A version-specific view of published packages and the existing formal Agent snapshot. */
export function createSkillDetails({ api, getData, getSnapshot, reload, perform, confirm, notify, origins, policies }) {
  let drawer, assetId, selectedVersionId, activeTab = "readme", sourceMode = false, filePath = "SKILL.md", requestSequence = 0;
  const asset = () => getData().assets.find(value => value.skillId === assetId);
  const versions = () => getData().versions.filter(value => value.skillId === assetId).sort((a, b) => b.publishedAt - a.publishedAt);
  const selected = () => versions().find(value => value.versionId === selectedVersionId);
  function references(versionId) {
    const snapshot = getSnapshot();
    return snapshot.releases.filter(release => release.skillBindings?.some(binding => binding.versionId === versionId)).map(release => {
      const current = snapshot.active.find(value => value.agentId === release.agentId && value.releaseId === release.releaseId);
      return { ...release, current: !!current, enabled: current?.enabled, displayName: snapshot.agents.find(agent => agent.agentId === release.agentId)?.displayName || release.agentId };
    });
  }
  function ensureDrawer() {
    if (drawer) return;
    drawer = document.createElement("dialog");
    drawer.id = "skill-detail-drawer";
    drawer.className = "drawer skill-detail-drawer";
    drawer.setAttribute("aria-labelledby", "skill-detail-title");
    document.body.append(drawer);
    drawer.addEventListener("close", () => { requestSequence++; document.querySelector(`[data-skill="${assetId}"]`)?.focus(); });
    drawer.addEventListener("click", event => {
      const rect = drawer.getBoundingClientRect();
      if (event.target === drawer && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom)) return drawer.close();
      if (event.target.closest("[data-close-skill]")) return drawer.close();
      const tab = event.target.closest("[data-skill-tab]");
      if (tab) { activeTab = tab.dataset.skillTab; renderPanel(); syncTabs(); return; }
      const versionButton = event.target.closest("[data-detail-version]");
      if (versionButton) return chooseVersion(versionButton.dataset.detailVersion);
      if (event.target.closest("[data-skill-source-mode]")) { sourceMode = !sourceMode; return renderPanel(); }
      if (event.target.closest("[data-skill-file-retry]")) return void loadDocument();
      const policyButton = event.target.closest("[data-skill-policy]");
      if (policyButton) changePolicy(policyButton.dataset.skillPolicy);
    });
  }
  function syncTabs() {
    drawer.querySelectorAll("[data-skill-tab]").forEach(button => {
      const active = button.dataset.skillTab === activeTab;
      button.setAttribute("aria-selected", String(active)); button.tabIndex = active ? 0 : -1;
    });
    drawer.querySelector("#skill-detail-panel").setAttribute("aria-labelledby", `skill-detail-tab-${activeTab}`);
  }
  function render() {
    const item = asset(), version = selected(), all = versions(), current = version ? references(version.versionId).filter(value => value.current) : [];
    drawer.innerHTML = `<header class="skill-detail-header"><div><p class="skill-detail-eyebrow">SKILL 详情</p><h2 id="skill-detail-title">${e(item.displayName)}</h2><p class="skill-detail-identity">${e(item.namespace)} / ${e(item.key)}</p></div><button type="button" class="icon-button" data-close-skill aria-label="关闭 Skill 详情">${icon("close")}</button></header>
      ${version ? `<section class="skill-detail-version-bar"><label for="skill-detail-version">当前查看版本<select id="skill-detail-version" aria-label="Skill 版本">${all.map(value => `<option value="${e(value.versionId)}" ${value.versionId === version.versionId ? "selected" : ""}>${e(value.version)}${value === all[0] ? " · 最新发布" : ""}</option>`).join("")}</select></label><div class="skill-detail-status">${badge(policies[version.policy.status], policyTone(version.policy.status))}<span data-version-binding-count>${current.length ? `${new Set(current.map(value => value.agentId)).size} 个 Agent 绑定此版本` : "此版本尚未绑定 Agent"}</span></div></section>
      <nav class="skill-detail-tabs" role="tablist" aria-label="Skill 详情内容">${tabs.map(([key, label]) => `<button type="button" role="tab" id="skill-detail-tab-${key}" data-skill-tab="${key}" aria-controls="skill-detail-panel">${e(label)}</button>`).join("")}</nav>
      <div class="skill-detail-body" id="skill-detail-panel" role="tabpanel"></div>
      <footer class="skill-detail-footer"><span>${e(policyDescriptions[version.policy.status])}</span><a class="button primary" href="/admin/agents">前往 Agent 管理 ${icon("chevron")}</a></footer>` : '<div class="skill-detail-body"><p class="muted">尚未发布版本。请先确认草稿元数据并发布。</p></div>'}`;
    if (!version) return;
    drawer.querySelector("#skill-detail-version").onchange = event => chooseVersion(event.target.value);
    const tabButtons = [...drawer.querySelectorAll("[data-skill-tab]")];
    tabButtons.forEach((button, index) => button.onkeydown = event => {
      const next = event.key === "ArrowRight" ? (index + 1) % tabs.length : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : undefined;
      if (next === undefined) return;
      event.preventDefault(); activeTab = tabs[next][0]; syncTabs(); renderPanel(); tabButtons[next].focus();
    });
    syncTabs(); renderPanel();
  }
  function chooseVersion(id) { selectedVersionId = id; filePath = "SKILL.md"; sourceMode = false; requestSequence++; render(); }
  function renderPanel() {
    requestSequence++;
    const version = selected(), panel = drawer.querySelector("#skill-detail-panel");
    if (!version || !panel) return;
    panel.scrollTop = 0;
    if (activeTab === "readme") {
      panel.innerHTML = `<section class="skill-detail-overview"><p class="skill-detail-section-label">用途说明</p><p>${e(version.declaration.identity.description)}</p><div class="skill-detail-facts"><span>${e(origins[asset().origin])}</span><span>发布于 ${e(fullDate(version.publishedAt))}</span><span>${version.files.length} 个文件</span></div></section>${documentMarkup("SKILL.md", true)}`;
      void loadDocument();
    } else if (activeTab === "version") {
      panel.innerHTML = `<h3 class="skill-detail-section-title">当前版本</h3><dl class="skill-detail-metadata">${field("完整版本号", version.version, "skill-detail-wide")}${field("版本状态", policies[version.policy.status])}${field("来源", origins[asset().origin])}${field("发布时间", fullDate(version.publishedAt))}${field("发布者", version.publishedBy === "deployment-import" ? "系统导入" : version.publishedBy)}${field("包内文件", `${version.files.length} 个`)}</dl><p class="skill-detail-explanation">${e(policyDescriptions[version.policy.status])} 已发布内容固定，修改正文或元数据需要发布新版本。</p><details class="skill-detail-integrity"><summary>内容校验信息</summary><dl>${field("包内容 SHA-256", version.packageHash)}${field("版本标识", version.versionId)}</dl></details><h3 class="skill-detail-section-title">版本记录 <span>${versions().length}</span></h3><div class="skill-version-history">${versions().map(value => `<button type="button" data-detail-version="${e(value.versionId)}" class="${value.versionId === selectedVersionId ? "selected" : ""}" aria-pressed="${value.versionId === selectedVersionId}"><span><strong>${e(value.version)}</strong><small>${e(fullDate(value.publishedAt))}${value.publishedBy === "deployment-import" ? " · 系统导入" : ""}</small></span>${badge(policies[value.policy.status], policyTone(value.policy.status))}</button>`).join("")}</div><section class="skill-detail-policy"><h3>版本管理</h3><p>状态操作只作用于当前查看的版本。</p><div><button type="button" data-skill-policy="${version.policy.status === "available" ? "retired" : "available"}">${version.policy.status === "available" ? "停止新增绑定" : "恢复可绑定"}</button>${version.policy.status !== "revoked" ? '<button type="button" class="text-danger" data-skill-policy="revoked">撤销后续使用</button>' : ""}</div></section>`;
    } else if (activeTab === "requirements") {
      const { workflow, requirements, activation } = version.declaration;
      panel.innerHTML = `<h3 class="skill-detail-section-title">版本声明的运行条件</h3><p class="skill-detail-explanation">以下是此版本声明的需求，是否满足会在应用到 Agent 时由目标运行环境核验。</p>${requirement("依赖的 Skill", workflow.requiredSkills)}${requirement("必需工具能力", workflow.requiredToolCapabilities)}${requirement("可选工具能力", workflow.optionalToolCapabilities)}${requirement("Python 版本", requirements?.python?.version ? [requirements.python.version] : [])}${requirement("Python 软件包", requirements?.python?.packages)}${requirement("包内依赖文件", requirements?.python?.files)}${requirement("系统命令", requirements?.commands)}${requirement("环境变量名称", requirements?.environment)}${requirement("MCP 服务", requirements?.mcpServers)}${requirement("语义标签", activation.semanticTags)}<section class="skill-detail-requirement"><h4>使用示例</h4>${activation.intentExamples.length ? `<ul>${activation.intentExamples.map(value => `<li>${e(value)}</li>`).join("")}</ul>` : '<p class="muted">未声明</p>'}</section>`;
    } else if (activeTab === "files") {
      panel.innerHTML = `<h3 class="skill-detail-section-title">包内文件 <span>${version.files.length}</span></h3><label class="skill-detail-file-select">选择文件<select id="skill-detail-file" aria-label="包内文件">${version.files.map(path => `<option value="${e(path)}" ${path === filePath ? "selected" : ""}>${e(path)}</option>`).join("")}</select></label>${documentMarkup(filePath, /\.md$/i.test(filePath))}`;
      drawer.querySelector("#skill-detail-file").onchange = event => { filePath = event.target.value; sourceMode = false; renderPanel(); };
      void loadDocument();
    } else {
      const all = references(version.versionId), current = all.filter(value => value.current), historical = all.filter(value => !value.current);
      panel.innerHTML = `<h3 class="skill-detail-section-title">当前版本的 Agent 绑定 <span>${current.length}</span></h3><p class="skill-detail-explanation">这里只展示当前选中版本的引用。绑定表示已配置，实际使用仍需当前权限和就绪实例。</p>${current.length ? current.map(referenceMarkup).join("") : '<div class="skill-detail-empty"><h4>此版本尚未绑定 Agent</h4><p>发布后不会自动启用。前往 Agent 管理，在 Skills 页签选择此版本并应用。</p></div>'}${historical.length ? `<details class="skill-detail-integrity"><summary>历史发布引用（${historical.length}）</summary>${historical.map(referenceMarkup).join("")}</details>` : ""}`;
    }
  }
  function requirement(label, values) { return `<section class="skill-detail-requirement"><h4>${e(label)}</h4>${tags(values)}</section>`; }
  function referenceMarkup(reference) { return `<a class="skill-detail-agent" href="/admin/agents?agent=${encodeURIComponent(reference.agentId)}"><div><strong>${e(reference.displayName)}</strong><small>${e(reference.releaseId)}</small></div>${badge(reference.current ? reference.enabled ? "当前绑定" : "Agent 已停用" : "历史引用", reference.current && reference.enabled ? "green" : "neutral")}${icon("chevron")}</a>`; }
  function documentMarkup(path, markdown) {
    return `<section class="skill-detail-document"><div class="skill-document-heading"><h3>${e(path)}</h3>${markdown ? `<button type="button" class="link-button" data-skill-source-mode aria-pressed="${sourceMode}">${sourceMode ? "阅读视图" : "查看源码"}</button>` : ""}</div><div id="skill-document-content" class="skill-document-content" aria-live="polite"><p class="muted" role="status">正在读取此版本的内容…</p></div></section>`;
  }
  async function loadDocument() {
    const version = selected(), path = activeTab === "readme" ? "SKILL.md" : filePath, token = ++requestSequence;
    const target = drawer.querySelector("#skill-document-content");
    if (!version || !target) return;
    const isCurrent = () => drawer.open && token === requestSequence && selectedVersionId === version.versionId && target.isConnected;
    try {
      const result = await api(`/skill-versions/${version.versionId}/files?path=${encodeURIComponent(path)}`);
      if (!isCurrent()) return;
      if (/\.md$/i.test(path) && !sourceMode) {
        try {
          const fragment = await markdownFragment(path === "SKILL.md" ? contentOnly(result.content) : result.content);
          if (!isCurrent()) return;
          target.classList.add("md", "skill-markdown"); target.replaceChildren(fragment);
          return;
        } catch { if (!isCurrent()) return; }
      }
      target.classList.remove("md", "skill-markdown");
      const pre = document.createElement("pre"); pre.className = "skill-document-source"; pre.textContent = result.content;
      target.replaceChildren(pre);
    } catch (error) {
      if (!isCurrent()) return;
      target.innerHTML = `<div class="skill-detail-empty" role="alert"><p>${e(error.message)}</p><button type="button" data-skill-file-retry>重新读取</button></div>`;
    }
  }
  function changePolicy(status) {
    const version = selected(), id = assetId;
    void confirm({ title: policies[status], description: status === "revoked" ? "停止所有 Agent 后续使用当前版本，历史证据保留。" : policyDescriptions[status], danger: status === "revoked", action: async () => {
      await api(`/skill-versions/${version.versionId}/policy`, { status, expectedRevision: version.policy.revision });
      await reload(); if (drawer.open && assetId === id) open(id, version.versionId, "version"); notify("版本状态已更新");
    } });
  }
  function open(id, versionId, tab = "readme") {
    ensureDrawer(); requestSequence++; assetId = id; selectedVersionId = versionId ?? versions()[0]?.versionId; activeTab = tab; sourceMode = false; filePath = "SKILL.md";
    render(); if (!drawer.open) drawer.showModal();
  }
  return { open };
}
