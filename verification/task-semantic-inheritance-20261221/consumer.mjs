import { registerHooks } from "node:module";
const kernel = new URL("./dist/kernel/index.js", import.meta.url).href;
registerHooks({resolve(specifier,context,next){return specifier==="@zhujun/agentloop"?{url:kernel,shortCircuit:true}:next(specifier,context)}});
