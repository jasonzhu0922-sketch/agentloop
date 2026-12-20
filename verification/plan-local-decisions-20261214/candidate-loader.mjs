import { registerHooks } from 'node:module';
registerHooks({resolve(s,c,next){return s==='@zhujun/agentloop'?{url:"file:///var/folders/nx/tkxmmzq11cs1r8tm4j48224r0000gn/T/agentloop-audited-local-decisions-7acx2t11/kernel/dist/index.js",shortCircuit:true}:next(s,c);}});
