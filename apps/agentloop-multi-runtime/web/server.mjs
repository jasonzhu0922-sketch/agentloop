import { staticFilePath } from "./server/shared/static-files.mjs";
export { staticFilePath } from "./server/shared/static-files.mjs";
import { createReadStream } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { serveInstaller } from "./server/shared/installer-downloads.mjs";
import { proxyRuntimeControl } from "./server/admin/runtime-control-proxy.mjs";
import { createDevRuntimeControl } from "./server/admin/dev-runtime-control.mjs";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)));
const sharedPreview = fileURLToPath(new URL("../../../packages/agentloop-artifact-preview/dist/index.js", import.meta.url));
const sharedMarkdownStyles = fileURLToPath(new URL("../../../packages/agentloop-artifact-preview/markdown.css", import.meta.url));
const sharedMarked = fileURLToPath(new URL("../../../node_modules/marked/lib/marked.esm.js", import.meta.url));
const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.WEB_PORT ?? 5174);
const routerUrl = process.env.ROUTER_URL ?? "http://127.0.0.1:8788";
// Browser configuration has a different authority boundary from the proxy
// upstream: a container reaches `router` over its Compose network, whereas a
// paired Local Runtime Agent must receive the externally routable URL.
const routerPublicUrl = process.env.ROUTER_PUBLIC_URL ?? routerUrl;
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png" };

export function runtimeConfigScript(apiUrl, runtimeControl = {}) {
  // Browser traffic stays same-origin even when Web and Router are separate
  // processes. The configured Router URL is consumed by this server's proxy,
  // not copied into browser state where port/CORS drift can break live Runs.
  return `globalThis.AGENTLOOP_ROUTER_URL = "/api";\nglobalThis.AGENTLOOP_ROUTER_PUBLIC_URL = ${JSON.stringify(String(apiUrl).trim())};\nglobalThis.AGENTLOOP_RUNTIME_CONTROL_DEV_MODE = ${runtimeControl.devMode === true ? "true" : "false"};\nglobalThis.AGENTLOOP_RUNTIME_CONTROL_DEV_TOKEN = ${JSON.stringify(runtimeControl.devToken ?? "")};\n`;
}


export function createWebServer({ routerUpstreamUrl = routerUrl, desktopUpdateDirectory = process.env.DESKTOP_UPDATE_DIR,
  platformModelCatalog = process.env.PLATFORM_MODEL_CATALOG_ENABLED === "1",
  runtimeControlSocket = process.env.RUNTIME_CONTROL_SOCKET,
  runtimeControlDevMode = process.env.RUNTIME_CONTROL_DEV_MODE === "1",
  runtimeControlDevRoot = process.env.RUNTIME_CONTROL_DEV_ROOT ?? "./data/local/cloud-skills",
  runtimeControlDevSkillsRoot = process.env.RUNTIME_CONTROL_DEV_SKILLS_ROOT ?? resolve(root, "..", "custom-skills"),
  runtimeControlDevToken = process.env.RUNTIME_CONTROL_DEV_TOKEN ?? "development-operator-token",
  runtimeControlDevConfiguration = process.env.LLM_PROVIDER_CONFIG_PATH,
  runtimeControlDevEnvironment = resolve(root, "..", process.env.RUNTIME_CONTROL_DEV_ENVIRONMENT ?? process.env.LLM_PROVIDER_ENV_FILE ?? ".env"),
  runtimeControlDevMcpConfiguration = process.env.MCP_SERVERS_CONFIG_PATH } = {}) {
  const devRuntimeControl = runtimeControlDevMode && !runtimeControlSocket
    ? createDevRuntimeControl({ root: runtimeControlDevRoot, skillsRoot: runtimeControlDevSkillsRoot, token: runtimeControlDevToken, configurationPath: runtimeControlDevConfiguration, environmentPath: runtimeControlDevEnvironment, mcpConfigurationPath: runtimeControlDevMcpConfiguration })
    : undefined;
  return createServer(async (request, response) => {
    // User and admin UI are composed here. Their browser state and Router
    // protocol evolve together, so a cached app.js can otherwise keep an old
    // SSE/recovery implementation alive after the Router has been restarted.
    response.setHeader("cache-control", "no-store");
    const pathname = new URL(request.url ?? "/", "http://web.local").pathname;
    if (["/cloud-skills", "/cloud-skills/", "/admin/cloud-skills.html", "/pages/cloud-skills.html"].includes(pathname)) {
      response.writeHead(302, { location: "/admin/skills" }); response.end(); return;
    }
    if (pathname === "/api/operations/skill-configuration") {
      response.writeHead(410, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "skill_configuration_protocol_retired", managementUrl: "/admin/skills" })); return;
    }
    if (pathname === "/admin/releases") {
      const agent = new URL(request.url, "http://web.local").searchParams.get("agent");
      response.writeHead(302, { location: "/admin/agents" + (agent ? "?agent=" + encodeURIComponent(agent) : "") }); response.end(); return;
    }
    if (platformModelCatalog && ["/cloud-models", "/cloud-models/"].includes(pathname)) {
      response.writeHead(302, { location: "/admin/models" }); response.end(); return;
    }
    if (platformModelCatalog && pathname === "/api/operations/model-configuration") {
      response.writeHead(409, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "platform_model_catalog_managed", managementUrl: "/admin/models" })); return;
    }
    if (pathname === "/api/operations/runtime-reload" || pathname === "/api/operations/model-configuration" || pathname === "/api/operations/mcp-configuration" || pathname === "/api/operations/skill-configuration") {
      const operationPath = pathname.slice("/api/operations".length);
      if (devRuntimeControl) await devRuntimeControl.handle(request, response, operationPath);
      else await proxyRuntimeControl(request, response, runtimeControlSocket, operationPath);
      return;
    }
    if (pathname.startsWith('/downloads/desktop/')) {
      await serveInstaller(request, response, pathname, desktopUpdateDirectory, '/downloads/desktop/');
      return;
    }
    if (pathname.startsWith('/desktop-updates/objects/')) {
      await serveInstaller(request, response, pathname, desktopUpdateDirectory && resolve(desktopUpdateDirectory, 'objects'), '/desktop-updates/objects/', /^[a-f0-9]{64}$/);
      return;
    }
    if (pathname === "/api/public/desktop-downloads") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405, { allow: "GET, HEAD", "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({ error: "method_not_allowed" }));
        return;
      }
      const platforms = await publishedDesktopDownloads(desktopUpdateDirectory);
      response.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      response.end(request.method === "HEAD" ? undefined : JSON.stringify({ platforms }));
      return;
    }
    if (pathname.startsWith('/desktop-updates/') && /^\/desktop-updates\/(local|production)-(arm64|x64)\.json$/.test(pathname)) {
      if (request.method !== 'GET' && request.method !== 'HEAD') { response.writeHead(405, { allow: 'GET, HEAD' }); response.end(); return; }
      try {
        if (!desktopUpdateDirectory) throw new Error('not configured');
        const directory = await realpath(desktopUpdateDirectory);
        const file = await realpath(resolve(directory, pathname.slice('/desktop-updates/'.length)));
        if (!file.startsWith(directory + sep)) throw new Error('feed outside update directory');
        const content = await readFile(file);
        if (content.length > 8 * 1024 * 1024) throw new Error('feed too large');
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        response.end(request.method === 'HEAD' ? undefined : content);
      } catch { response.writeHead(404); response.end(); }
      return;
    }
    if (pathname === "/api" || pathname.startsWith("/api/")) {
      proxyRouterRequest(request, response, routerUpstreamUrl);
      return;
    }
    if (pathname === "/runtime-config.js") {
      response.statusCode = 200;
      response.setHeader("content-type", types[".js"]);
      response.end(runtimeConfigScript(routerPublicUrl, { devMode: Boolean(devRuntimeControl), devToken: devRuntimeControl ? runtimeControlDevToken : "" }));
      return;
    }
    if (pathname === "/artifact-preview.js") {
      try {
        await stat(sharedPreview);
        response.statusCode = 200;
        response.setHeader("content-type", types[".js"]);
        createReadStream(sharedPreview).pipe(response);
      } catch {
        response.statusCode = 503;
        response.end("Shared artifact preview has not been built. Run npm run build:artifact-preview first.");
      }
      return;
    }
    if (/^\/packages\/agentloop-conversation-ui\/(process\.js|human-loop\.js|user-message\.js|conversation\.css)$/.test(pathname)) {
      const file = fileURLToPath(new URL(`../../../${pathname.slice(1)}`, import.meta.url));
      try {
        const content = await readFile(file);
        response.writeHead(200, { "content-type": pathname.endsWith(".css") ? types[".css"] : types[".js"] });
        response.end(content);
      } catch { response.writeHead(404); response.end(); }
      return;
    }
    if (pathname === "/marked.js") {
      try {
        await stat(sharedMarked);
        response.statusCode = 200;
        response.setHeader("content-type", types[".js"]);
        createReadStream(sharedMarked).pipe(response);
      } catch {
        response.statusCode = 503;
        response.end("Shared Markdown dependency is unavailable. Run npm install first.");
      }
      return;
    }
    if (pathname === "/artifact-markdown.css") {
      try {
        await stat(sharedMarkdownStyles);
        response.statusCode = 200;
        response.setHeader("content-type", types[".css"]);
        createReadStream(sharedMarkdownStyles).pipe(response);
      } catch {
        response.statusCode = 503;
        response.end("Shared Markdown styles are unavailable.");
      }
      return;
    }
    let file;
    try {
      file = staticFilePath(pathname);
    } catch {
      response.statusCode = 400;
      response.end("Invalid URL encoding");
      return;
    }
    if (file === undefined) {
      response.statusCode = 404;
      response.end("Not found");
      return;
    }
    try {
      await stat(file);
      response.statusCode = 200;
      response.setHeader("content-type", types[file.slice(file.lastIndexOf("."))] ?? "application/octet-stream");
      createReadStream(file).pipe(response);
    } catch {
      response.statusCode = 404;
      response.end("Not found");
    }
  });
}

async function publishedDesktopDownloads(directory) {
  const platforms = [
    { id: "mac-arm64", label: "macOS · Apple 芯片", channel: "production-arm64" },
    { id: "mac-x64", label: "macOS · Intel 芯片", channel: "production-x64" },
  ];
  if (!directory) return platforms.map(({ id, label }) => ({ id, label, url: null, sequence: null }));
  try {
    const root = await realpath(directory);
    return await Promise.all(platforms.map(async ({ id, label, channel }) => {
      let newest;
      try { newest = await realpath(resolve(root, channel)); }
      catch { return { id, label, url: null, sequence: null }; }
      if (!newest.startsWith(`${root}${sep}`)) return { id, label, url: null, sequence: null };
      const entries = await readdir(newest, { withFileTypes: true }).catch(() => []);
      const sequences = entries.flatMap(entry => {
        const match = entry.isFile() && /^desktop-(\d+)\.pkg$/.exec(entry.name);
        return match ? [Number(match[1])] : [];
      }).filter(sequence => Number.isSafeInteger(sequence) && sequence > 0).sort((left, right) => right - left);
      const sequence = sequences[0];
      return { id, label, sequence: sequence ?? null,
        url: sequence === undefined ? null : `/downloads/desktop/${channel}/desktop-${sequence}.pkg` };
    }));
  } catch {
    return platforms.map(({ id, label }) => ({ id, label, url: null, sequence: null }));
  }
}

function proxyRouterRequest(request, response, upstreamUrl) {
  const incoming = new URL(request.url ?? "/api", "http://web.local");
  const suffix = incoming.pathname === "/api" ? "/" : incoming.pathname.slice("/api".length);
  const target = new URL(`${suffix}${incoming.search}`, upstreamUrl);
  const requestToRouter = target.protocol === "https:" ? httpsRequest : httpRequest;
  const headers = { ...request.headers, host: target.host };
  delete headers.origin;
  const upstream = requestToRouter(target, { method: request.method, headers }, (upstreamResponse) => {
    response.statusCode = upstreamResponse.statusCode ?? 502;
    for (const [name, value] of Object.entries(upstreamResponse.headers)) {
      if (value !== undefined) response.setHeader(name, value);
    }
    upstreamResponse.pipe(response);
  });
  upstream.once("error", () => {
    if (response.headersSent) return response.destroy();
    response.statusCode = 503;
    response.setHeader("content-type", "application/json; charset=utf-8");
    response.end(JSON.stringify({ error: "router_unavailable" }));
  });
  request.pipe(upstream);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  createWebServer().listen(port, host, () => process.stdout.write(`AgentLoop multi-runtime Web listening on http://${host}:${port} (Router: ${routerUrl})\n`));
}
