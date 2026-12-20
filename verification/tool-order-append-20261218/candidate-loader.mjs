import { registerHooks } from "node:module";
const candidateRoot = new URL("./kernel/dist/", import.meta.url).href;
const installedRoot = new URL("../../packages/agentloop/dist/", import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "@zhujun/agentloop") return { url: candidateRoot + "index.js", shortCircuit: true };
  const resolved = nextResolve(specifier, context);
  return resolved.url.startsWith(installedRoot) ? { ...resolved, url: candidateRoot + resolved.url.slice(installedRoot.length) } : resolved;
} });
