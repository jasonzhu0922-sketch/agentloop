import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, nextResolve) {
 if (specifier === '@zhujun/agentloop') return { url: "file:///var/folders/nx/tkxmmzq11cs1r8tm4j48224r0000gn/T/agentloop-first-pass-source-6r1fcqmk/packages/agentloop/dist/index.js", shortCircuit: true };
 return nextResolve(specifier, context);
} });
