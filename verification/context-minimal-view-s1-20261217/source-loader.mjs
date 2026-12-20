import { registerHooks } from 'node:module';
const sources = new Map([
  ['@zhujun/agentloop', '../../packages/agentloop/src/index.ts'],
  ['@zhujun/agentloop-connector-sdk', '../../packages/connector-sdk/src/index.ts'],
  ['@zhujun/agentloop-local-runtime', './candidate-local/index.js'],
  ['@zhujun/agentloop-local-runtime/host', './candidate-local/host.js'],
]);
const kernelDist = new URL('../../packages/agentloop/dist/', import.meta.url).href;
const kernelSource = new URL('../../packages/agentloop/src/', import.meta.url).href;
const localSource = new URL('../../packages/agentloop-local-runtime/src/', import.meta.url).href;
const localCandidate = new URL('./candidate-local/', import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  const source = sources.get(specifier);
  if (source) return { url: new URL(source, import.meta.url).href, shortCircuit: true };
  const url = specifier.startsWith('.') && context.parentURL ? new URL(specifier, context.parentURL).href : specifier;
  if (url.startsWith(localSource) && url.endsWith('.ts')) return { url: localCandidate + url.slice(localSource.length, -3) + '.js', shortCircuit: true };
  if (url.startsWith(kernelDist) && url.endsWith('.js')) return { url: kernelSource + url.slice(kernelDist.length, -3) + '.ts', shortCircuit: true };
  return nextResolve(specifier, context);
} });
