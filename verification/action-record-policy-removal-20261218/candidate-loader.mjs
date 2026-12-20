import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve as pathResolve } from "node:path";
const root = fileURLToPath(new URL("./candidate/", import.meta.url));
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@zhujun/agentloop") return { url: pathToFileURL(pathResolve(root, "dist/index.js")).href, shortCircuit: true };
  if (specifier === "@zhujun/agentloop/package.json") return { url: pathToFileURL(pathResolve(root, "package.json")).href, shortCircuit: true };
  if (specifier.startsWith(".") || specifier.startsWith("file:")) {
    const url = new URL(specifier, context.parentURL).pathname;
    const key = "/node_modules/@zhujun/agentloop/dist/";
    if (url.includes(key)) return { url: pathToFileURL(pathResolve(root, "dist", url.split(key).at(-1))).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
