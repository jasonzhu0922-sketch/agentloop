import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
const candidate = pathToFileURL(new URL('../../packages/agentloop/dist/index.js', import.meta.url).pathname).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  return nextResolve(specifier === '@zhujun/agentloop' ? candidate : specifier, context);
} });
