import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve, relative } from 'node:path';
const root = '/Users/zhujun/coding/agentloop';
const before = resolve(root, 'verification/goal-work-transitions-20261216/before');
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@zhujun/agentloop') return { url: pathToFileURL(resolve(root, 'packages/agentloop/src/index.ts')).href, shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    const result = next(url, context);
    if (process.env.WORK_TRANSITION_BASELINE !== '1' || !url.startsWith('file:')) return result;
    const source = fileURLToPath(url);
    const rel = source.startsWith('/Users/zhujun/coding/data-agent/src/')
      ? 'consumer-data-agent/src/' + relative('/Users/zhujun/coding/data-agent/src', source)
      : relative(root, source);
    if (rel.startsWith('..')) return result;
    const frozen = resolve(before, rel);
    return existsSync(frozen) ? { ...result, source: readFileSync(frozen, 'utf8') } : result;
  },
});
