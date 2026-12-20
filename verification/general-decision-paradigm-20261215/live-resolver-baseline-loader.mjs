import { registerHooks } from "node:module";

const baseline = new URL("file:///Users/zhujun/coding/data-agent/node_modules/@zhujun/agentloop/dist/index.js").href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@zhujun/agentloop") return { url: baseline, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
