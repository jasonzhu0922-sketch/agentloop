import { registerHooks } from "node:module";
const kernel = new URL("../../packages/agentloop/src/index.ts", import.meta.url).href;
registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith(".") || specifier.startsWith("file:")) {
    const target = new URL(specifier, context.parentURL);
    const marker = "/packages/agentloop-local-runtime/src/";
    if (target.pathname.includes(marker) && target.pathname.endsWith(".ts")) return {
      url: new URL("consumer/local-runtime/" + target.pathname.split(marker).at(-1).replace(/\.ts$/, ".js"), import.meta.url).href, shortCircuit: true,
    };
  }
  return specifier === "@zhujun/agentloop" ? { url: kernel, shortCircuit: true } : next(specifier, context);
} });
