const container = document.querySelector("#download-options");

function downloadRow({ id, label, sequence, url }) {
  const item = document.createElement("div");
  item.className = "download-row";
  const platform = document.createElement("span");
  platform.className = "platform-mark";
  platform.setAttribute("aria-hidden", "true");
  platform.textContent = id.startsWith("windows") ? "⊞" : "●";
  const details = document.createElement("span");
  details.className = "platform-details";
  const title = document.createElement("strong");
  title.textContent = label;
  const note = document.createElement("small");
  note.textContent = url ? `正式版 · 版本 ${sequence}` : "安装包即将提供";
  details.append(title, note);
  item.append(platform, details);
  if (url) {
    const link = document.createElement("a");
    link.className = "download-button";
    link.href = url;
    link.setAttribute("aria-label", `下载 ${label} AgentLoop Desktop`);
    link.innerHTML = '下载 <span aria-hidden="true">↓</span>';
    item.append(link);
  } else {
    const status = document.createElement("span");
    status.className = "download-status";
    status.textContent = "即将推出";
    item.append(status);
  }
  return item;
}

try {
  const response = await fetch("/api/public/desktop-downloads", { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error("Desktop download availability unavailable");
  const { platforms } = await response.json();
  if (!Array.isArray(platforms) || !platforms.length) throw new Error("No desktop platforms configured");
  container.replaceChildren(...platforms.map(downloadRow));
  const available = platforms.filter(platform => platform.url).length;
  document.querySelector("#release-badge").textContent = available ? `${available} 个平台可下载` : "即将发布";
} catch {
  container.replaceChildren();
  const status = document.createElement("p");
  status.className = "download-unavailable";
  status.textContent = "暂时无法读取下载版本，请稍后重试。";
  container.append(status);
  document.querySelector("#release-badge").textContent = "下载暂不可用";
}
