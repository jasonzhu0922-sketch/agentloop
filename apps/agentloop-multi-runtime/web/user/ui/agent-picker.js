const glyph = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3 2.4 6.6L21 12l-6.6 2.4L12 21l-2.4-6.6L3 12l6.6-2.4Z"/><path d="m20 2 .5 1.5L22 4l-1.5.5L20 6l-.5-1.5L18 4l1.5-.5Z"/></svg>';
const chevron = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="m7 7 3-3 3 3m-6 6 3 3 3-3"/></svg>';
const check = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="m5 10 3 3 7-7"/></svg>';
function theme(id) { let hash = 0; for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0; return ["blue", "teal", "sky", "slate"][hash % 4]; }
function avatar(agent, large = false) {
  const node = document.createElement("span"); node.className = `agent-mark ${theme(agent.agentId)}${large ? " large" : ""}`;
  if (agent.agentId === "general-agent") node.innerHTML = glyph;
  else node.textContent = agent.displayName.slice(0, 1);
  node.setAttribute("aria-hidden", "true"); return node;
}
/** Only the authorized catalog supplies choices. This component never selects a Release or Runtime. */
export function createAgentPicker({ root, select, onSelect, onError }) {
  let agents = [], currentId = "", pending = false;
  root.className = "agent-workspace";
  const trigger = document.createElement("button"); trigger.type = "button"; trigger.id = "agent-picker-trigger"; trigger.className = "agent-workspace-menu";
  trigger.setAttribute("aria-haspopup", "dialog"); trigger.setAttribute("aria-expanded", "false"); trigger.setAttribute("aria-controls", "agent-picker"); const viewport = document.createElement("div"); viewport.className = "agent-workspace-viewport";
  const track = document.createElement("div"); track.className = "agent-workspace-track"; viewport.append(track); root.append(viewport, trigger);
  const dialog = document.createElement("dialog"); dialog.id = "agent-picker"; dialog.className = "agent-picker-dialog"; dialog.setAttribute("aria-labelledby", "agent-picker-title");
  dialog.innerHTML = '<div class="agent-picker-head"><div><span>YOUR WORKSPACE</span><h2 id="agent-picker-title">选择你的助手</h2><p>不同的事情，交给合适的助手。</p></div><button type="button" class="agent-picker-close" aria-label="关闭助手选择">×</button></div><div class="agent-picker-search"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5"/><path d="m13 13 4 4"/></svg><input type="search" id="agent-search" aria-label="搜索已授权助手" placeholder="搜索助手…"></div><div class="agent-picker-list" role="list" aria-label="已授权助手"></div><div class="agent-picker-foot"><span class="agent-access-dot"></span>仅显示你已获得访问权限的助手</div>';
  document.body.append(dialog);
  const list = dialog.querySelector(".agent-picker-list"), search = dialog.querySelector("input");
  let hovering = false, preview = 0, direction = 1, timer, animation;
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  function pause() { clearTimeout(timer); timer = undefined; animation?.pause(); }
  function resetMotion() { pause(); animation?.cancel(); animation = undefined; }
  function position() {
    track.style.transform = `translateX(${-preview * 100}%)`;
    viewport.setAttribute("aria-label", `助手轮播：${agents[preview]?.displayName || "暂无可用助手"}，左右方向键浏览，回车选择`);
  }
  function browse() {
    if (!hovering || pending || dialog.open || agents.length < 2 || reducedMotion.matches || document.hidden) return;
    if (animation) { animation.play(); return; }
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (preview === agents.length - 1) direction = -1;
      else if (preview === 0) direction = 1;
      const next = preview + direction;
      animation = track.animate([{ transform: `translateX(${-preview * 100}%)` }, { transform: `translateX(${-next * 100}%)` }], { duration: 280, easing: "ease-in-out", fill: "forwards" });
      animation.onfinish = () => { preview = next; position(); animation.cancel(); animation = undefined; browse(); };
    }, 400);
  }
  root.addEventListener("pointerenter", event => { if (event.pointerType !== "mouse") return; hovering = true; browse(); });
  root.addEventListener("pointerleave", () => { hovering = false; pause(); });
  root.addEventListener("pointerdown", pause);
  root.addEventListener("focusin", pause);
  root.addEventListener("focusout", () => queueMicrotask(browse));
  document.addEventListener("visibilitychange", () => document.hidden ? pause() : browse());
  reducedMotion.addEventListener("change", () => { pause(); browse(); });
  function choose(agentId) {
    if (pending || agentId === currentId) return;
    select.value = agentId; select.dispatchEvent(new Event("change", { bubbles: true }));
  }
  viewport.tabIndex = 0; viewport.setAttribute("role", "group");
  viewport.setAttribute("aria-label", "助手轮播，左右方向键浏览，回车选择");
  viewport.addEventListener("keydown", event => {
    if (pending || !agents.length) return;
    pause();
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault(); resetMotion(); preview = (preview + (event.key === "ArrowRight" ? 1 : -1) + agents.length) % agents.length; position();
    } else if (event.key === "Enter" || event.key === " ") { event.preventDefault(); choose(agents[preview].agentId); }
  });
  function close() { dialog.close(); trigger.setAttribute("aria-expanded", "false"); }
  dialog.querySelector(".agent-picker-close").onclick = close;
  dialog.addEventListener("click", event => { if (event.target === dialog) { const rect = dialog.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) close(); } });
  dialog.addEventListener("close", () => { trigger.setAttribute("aria-expanded", "false"); search.value = ""; });
  trigger.onclick = () => { if (agents.length < 2 || pending) return; pause(); search.value = ""; draw(); dialog.showModal(); trigger.setAttribute("aria-expanded", "true"); };
  search.oninput = draw;
  function draw() {
    list.replaceChildren(); const filtered = agents.filter(agent => `${agent.displayName} ${agent.description || ""}`.toLowerCase().includes(search.value.trim().toLowerCase()));
    for (const agent of filtered) {
      const row = document.createElement("button"); row.type = "button"; row.className = "agent-choice"; row.dataset.agentId = agent.agentId;
      row.setAttribute("aria-label", `切换到${agent.displayName}`); row.classList.toggle("selected", agent.agentId === currentId); row.setAttribute("aria-current", String(agent.agentId === currentId));
      const text = document.createElement("span"); text.className = "agent-choice-text"; const title = document.createElement("strong"); title.textContent = agent.displayName; const description = document.createElement("small"); description.textContent = agent.description || "在独立的工作区里，和这个助手一起完成任务。"; text.append(title, description);
      const end = document.createElement("span"); end.className = "agent-choice-state"; end.innerHTML = agent.agentId === currentId ? check : '<span aria-hidden="true">↗</span>';
      row.append(avatar(agent, true), text, end); row.onclick = () => { close(); if (agent.agentId === currentId) return; choose(agent.agentId); }; const item = document.createElement("div"); item.setAttribute("role", "listitem"); item.append(row); list.append(item);
    }
    if (!filtered.length) { const empty = document.createElement("p"); empty.className = "agent-search-empty"; empty.textContent = "没有找到这个助手，换个关键词试试。"; list.append(empty); }
  }
  function paint() {
    resetMotion(); preview = Math.max(0, agents.findIndex(a => a.agentId === currentId)); position();
    const current = agents.find(a => a.agentId === currentId); track.replaceChildren(); trigger.replaceChildren();
    trigger.hidden = agents.length < 2; trigger.disabled = !current || pending; mobile.disabled = !current || pending;
    viewport.classList.toggle("single", agents.length <= 1); viewport.setAttribute("aria-busy", String(pending));
    trigger.classList.toggle("single", agents.length <= 1); trigger.tabIndex = agents.length > 1 ? 0 : -1;
    trigger.setAttribute("aria-label", current ? `当前助手：${current.displayName}，切换助手` : "暂无可用助手");
    trigger.innerHTML = chevron;
    mobile.hidden = agents.length < 2; mobile.textContent = current?.displayName || "助手"; mobile.setAttribute("aria-label", "切换助手");
    if (!current) { track.textContent = "暂无可用助手"; viewport.tabIndex = -1; return; }
    viewport.tabIndex = 0;
    for (const agent of agents) {
      const card = document.createElement("button"); card.type = "button"; card.className = "agent-workspace-card"; card.dataset.agentId = agent.agentId; card.tabIndex = -1; card.disabled = pending;
      card.setAttribute("aria-label", `切换到${agent.displayName}`); card.setAttribute("aria-current", String(agent.agentId === currentId));
      const text = document.createElement("span"); text.className = "agent-workspace-name";
      const name = document.createElement("strong"); name.textContent = agent.displayName;
      const caption = document.createElement("small"); caption.textContent = pending && agent.agentId === currentId ? "正在切换…" : agent.agentId === currentId ? "当前助手" : "点击切换";
      text.append(name, caption); card.append(avatar(agent), text); card.onclick = () => choose(agent.agentId); track.append(card);
    }
    if (agents.length <= 1) trigger.removeAttribute("aria-haspopup"); else trigger.setAttribute("aria-haspopup", "dialog");
    browse();
  }

  const mobile = document.createElement("button"); mobile.type = "button"; mobile.className = "agent-mobile-trigger"; mobile.hidden = true;
  document.querySelector(".topbar .crumb").before(mobile); mobile.onclick = () => trigger.click();
  select.addEventListener("change", () => { const next = select.value; if (!agents.some(a => a.agentId === next)) return; void Promise.resolve(onSelect(next)).catch(error => onError?.(error)).finally(() => { pending = false; paint(); }); currentId = next; pending = true; paint(); });
  return { update(catalog, selectedId) { agents = catalog; currentId = selectedId; select.replaceChildren(); for (const agent of agents) { const option = document.createElement("option"); option.value = agent.agentId; option.textContent = agent.displayName; select.append(option); } select.value = selectedId; paint(); if (dialog.open) draw(); },
    welcome(agent) {
      if (!agent) return;
      const title = document.querySelector("#empty-state h2"), subtitle = document.querySelector("#empty-state .empty-sub"), hint = document.querySelector("#empty-state .empty-hint");
      title.textContent = agent.agentId === "general-agent" ? "今天，想完成点什么？" : `和${agent.displayName}一起开始`;
      subtitle.textContent = agent.agentId === "general-agent" ? "从一个想法、一份资料，或一件待办开始。" : agent.description || "告诉我你的目标，我们一起把事情做好。";
      hint.textContent = "你的对话与文件保留在当前助手的工作区。";
      const suggestions = agent.agentId === "general-agent" ? ["帮我写一份清晰的项目周报", "把这段内容整理成要点", "检查并修复这段代码的问题"] : ["介绍一下你可以帮我做什么", "帮我梳理这次任务需要的资料", "一起开始一个新任务"];
      document.querySelectorAll("[data-suggest]").forEach((button, index) => { button.textContent = suggestions[index]; button.dataset.suggest = suggestions[index]; });
      const mark = document.getElementById("welcome-agent-mark"); if (mark) { mark.replaceChildren(avatar(agent, true)); mark.hidden = agent.agentId === "general-agent"; }
      const image = document.querySelector("#empty-state .empty-logo-image"); if (image) image.hidden = agent.agentId !== "general-agent";
    }, close };
}
