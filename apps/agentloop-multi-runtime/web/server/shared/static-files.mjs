import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));

export function staticFilePath(pathname) {
  const decodedPathname = decodeURIComponent(pathname);
  const pages = {
    "/": "home/index.html", "/index.html": "home/index.html", "/app": "user/index.html",
    "/login": "shared/auth/login.html", "/register": "shared/auth/login.html", "/login.html": "shared/auth/login.html",
    "/change-password": "shared/auth/change-password.html",
    "/platform-admin": "admin/platform-admin.html", "/admin": "admin/platform-admin.html",
    "/admin/users": "admin/users.html",
    ...Object.fromEntries(["administrators", "models", "mcp", "search", "evaluation", "agents", "skills", "releases", "runs", "runtimes", "access", "audit"].map(page => [`/admin/${page}`, "admin/platform-admin.html"])),
    "/cloud-models": "admin/cloud-models.html", "/cloud-models/": "admin/cloud-models.html",
    "/cloud-skills": "admin/cloud-skills.html", "/cloud-skills/": "admin/cloud-skills.html",
    "/cloud-mcp": "admin/cloud-mcp.html", "/cloud-mcp/": "admin/cloud-mcp.html",
    "/favicon.ico": "shared/assets/xuanwu-mascot-icon.png",
  };
  // Public URL compatibility for old bookmarks and cached modules. Files have one owner.
  let requested = pages[decodedPathname] ?? decodedPathname.slice(1);
  if (requested === "pages/app.html") requested = "user/index.html";
  else if (requested === "pages/downloads.css") requested = "shared/styles/downloads.css";
  else if (requested.startsWith("pages/login.")) requested = "shared/auth/" + requested.slice("pages/".length);
  else if (requested.startsWith("pages/")) requested = "admin/" + requested.slice("pages/".length);
  else if (requested.startsWith("client/api/router-client.")) requested = "shared/api/" + requested.slice("client/api/".length);
  else if (requested.startsWith("client/")) requested = "user/" + requested.slice("client/".length);
  else if (["styles/styles.css", "styles/runtime-overrides.css", "shared/styles/styles.css", "shared/styles/runtime-overrides.css"].includes(requested)) requested = "user/styles/" + requested.slice(requested.lastIndexOf("/") + 1);
  else if (requested.startsWith("styles/")) requested = "shared/styles/" + requested.slice("styles/".length);
  else if (requested.startsWith("assets/")) requested = "shared/assets/" + requested.slice("assets/".length);
  if (!/^(user|admin|shared|home)\//.test(requested) || !/\.(html|js|css|png)$/.test(requested)) return undefined;
  const file = resolve(root, requested);
  return ["user", "admin", "shared", "home"].some(directory => file.startsWith(`${resolve(root, directory)}${sep}`)) ? file : undefined;
}
