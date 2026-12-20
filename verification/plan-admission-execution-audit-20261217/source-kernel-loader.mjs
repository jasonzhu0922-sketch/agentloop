import { registerHooks } from 'node:module';

// Explicit source-only compatibility probe. This does not validate a built or
// installed package; other package exports keep their ordinary resolution.
const kernel = new URL('../../packages/agentloop/src/index.ts', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    return specifier === '@zhujun/agentloop'
      ? { url: kernel, shortCircuit: true }
      : next(specifier, context);
  },
});
