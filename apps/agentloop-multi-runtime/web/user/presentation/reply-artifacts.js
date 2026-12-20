import { artifactPreviewMode } from "@zhujun/agentloop-artifact-preview/browser";
import { isExecutionLogArtifact } from "./artifact-display.js";

// Only workspace-relative Markdown destinations refer to this reply's files.
// Never send a model-supplied path to the artifact endpoint.
function resolveReference(url, artifacts) {
  if (/^(?:[a-z][a-z0-9+.-]*:|[/?#])/i.test(url)) return;
  let path;
  try {
    path = decodeURIComponent(url.split(/[?#]/, 1)[0]).replace(/^(\.\/)+/, "");
  } catch {
    return { error: "文件地址编码错误" };
  }
  if (/[\\\0]/.test(path) || path.split("/").some(part => !part || part === "." || part === "..")) {
    return { error: "无效的文件路径" };
  }
  const exact = artifacts.filter(item => item.path === path);
  const matches = exact.length || path.includes("/") ? exact : artifacts.filter(item => item.name === path);
  if (matches.length === 1) return { artifact: matches[0] };
  // The Router can return both a registered snapshot and the workspace
  // observation of those same bytes under distinct artifact IDs.
  const registered = matches.filter(item => item.registration?.status === "registered");
  const snapshot = registered[0];
  if (registered.length === 1 && snapshot.path && snapshot.runId && snapshot.sha256
      && snapshot.registration.versionId === snapshot.sha256
      && matches.every(item => item.runId === snapshot.runId && item.path === snapshot.path
        && item.sha256 === snapshot.sha256 && item.bytes === snapshot.bytes)) {
    return { artifact: snapshot };
  }
  return { error: matches.length ? "本轮有多个同名文件" : "本轮未找到该文件" };
}

// Run inside the inert template, before the browser starts loading relative
// image URLs. History can render once before the assignment catalog arrives.
export function prepareReplyArtifacts(output, message, readBlob) {
  const artifacts = (message.artifacts || []).filter(item => item?.id && !isExecutionLogArtifact(item));
  const urls = new Set();
  const images = new Map();
  for (const node of output.querySelectorAll("a[href], img[src]")) {
    const image = node.localName === "img";
    const reference = resolveReference(node.getAttribute(image ? "src" : "href"), artifacts);
    if (!reference) continue;
    const { artifact, error } = reference;
    const el = output.ownerDocument.createElement(artifact && !node.parentElement.closest("a, button") ? "button" : "span");
    if (node.title) el.title = node.title;
    if (image) el.textContent = node.alt || artifact?.name || "图片";
    else el.append(...node.childNodes);
    node.replaceWith(el);
    if (!artifact) {
      if (message.artifactState || artifacts.length) {
        el.append("（" + (message.artifactState === "unavailable" ? "产物暂不可用" : error) + "）");
      }
      continue;
    }
    if (el.localName === "button") {
      el.type = "button";
      el.className = "reply-artifact";
      el.dataset.artifactAssistant = message.id;
      el.dataset[artifact.previewable === false ? "artifactDownload" : "artifactPreview"] = artifact.id;
    }
    if (!image || artifact.previewable === false || artifactPreviewMode(artifact) !== "image") continue;
    node.removeAttribute("src");
    images.set(el, { node, artifact });
  }
  if (!images.size) return;

  // Fetch visible images through the same authenticated transport as preview.
  const controller = new AbortController();
  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting || !target.isConnected) continue;
      observer.unobserve(target);
      const { node, artifact } = images.get(target);
      void loadImage(target, node, artifact);
    }
  }, { rootMargin: "300px" });
  for (const el of images.keys()) observer.observe(el);

  async function loadImage(target, node, artifact) {
    try {
      const blob = await readBlob(artifact, controller.signal);
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      urls.add(url);
      target.ownerDocument.adoptNode(node);
      node.loading = "eager";
      node.src = url;
      await node.decode();
      if (!controller.signal.aborted) target.replaceChildren(node);
    } catch {
      if (!controller.signal.aborted) target.append("（图片加载失败）");
    }
  }
  return () => {
    observer.disconnect();
    controller.abort();
    for (const url of urls) URL.revokeObjectURL(url);
  };
}
