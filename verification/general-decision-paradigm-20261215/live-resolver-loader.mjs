import { registerHooks } from "node:module";

const dist = new URL("../../packages/agentloop/dist/index.js", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@zhujun/agentloop") return { url: dist, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
