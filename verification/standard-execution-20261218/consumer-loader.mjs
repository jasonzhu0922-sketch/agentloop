import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const candidate = resolve(process.env.STANDARD_EXECUTION_VERIFICATION_ROOT ?? import.meta.dirname, 'candidate-package/dist');
registerHooks({resolve(specifier, context, next) {
  if (specifier === '@zhujun/agentloop') return {url:pathToFileURL(resolve(candidate, 'index.js')).href, shortCircuit:true};
  const target = specifier.startsWith('.') && context.parentURL?.startsWith('file:')
    ? resolve(fileURLToPath(new URL('.', context.parentURL)), specifier) : specifier;
  const match = target.match(/(?:packages\/agentloop|node_modules\/@zhujun\/agentloop)\/dist\/(.+)\.js$/);
  if (match && existsSync(resolve(candidate, match[1]+'.js'))) return {url:pathToFileURL(resolve(candidate, match[1]+'.js')).href, shortCircuit:true};
  return next(specifier, context);
}});
