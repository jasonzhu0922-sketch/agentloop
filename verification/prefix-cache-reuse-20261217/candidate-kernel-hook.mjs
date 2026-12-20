import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
const candidate = pathToFileURL('/Users/zhujun/coding/agentloop/verification/prefix-cache-reuse-20261217/candidate-package/dist/index.js').href;
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === '@zhujun/agentloop') return { url: candidate, shortCircuit: true };
  return nextResolve(specifier, context);
} });
