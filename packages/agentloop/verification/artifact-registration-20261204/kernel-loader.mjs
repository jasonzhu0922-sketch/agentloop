import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
  return next(specifier === '@zhujun/agentloop' ? new URL('../../dist/index.js', import.meta.url).href : specifier, context);
} });
