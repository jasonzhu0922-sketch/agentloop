import { registerHooks } from 'node:module';
const arm = process.env.CONTEXT_BODY_ARM ?? 'candidate';
if (!['baseline', 'candidate'].includes(arm)) throw Error('Invalid isolated comparison arm');
const kernel = new URL(`./${arm}-package/dist/`, import.meta.url).href;
const local = new URL('../context-minimal-view-s1-20261217/candidate-local/', import.meta.url).href;
const sources = new Map([
  ['@zhujun/agentloop', kernel + 'index.js'],
  ['@zhujun/agentloop-connector-sdk', new URL('../../packages/connector-sdk/src/index.ts', import.meta.url).href],
  ['@zhujun/agentloop-local-runtime', local + 'index.js'],
  ['@zhujun/agentloop-local-runtime/host', local + 'host.js'],
]);
const installedKernel = new URL('../../packages/agentloop/dist/', import.meta.url).href;
const consumerKernel = new URL('/Users/zhujun/coding/data-agent/node_modules/@zhujun/agentloop/dist/', import.meta.url).href;
const kernelSource = new URL('../../packages/agentloop/src/', import.meta.url).href;
const localSource = new URL('../../packages/agentloop-local-runtime/src/', import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  if (sources.has(specifier)) return { url: sources.get(specifier), shortCircuit: true };
  const url = specifier.startsWith('.') && context.parentURL ? new URL(specifier, context.parentURL).href : specifier;
  if (url.startsWith(installedKernel) && url.endsWith('.js')) return { url: kernel + url.slice(installedKernel.length), shortCircuit: true };
  if (url.startsWith(consumerKernel) && url.endsWith('.js')) return { url: kernel + url.slice(consumerKernel.length), shortCircuit: true };
  if (url.startsWith(kernelSource) && url.endsWith('.ts')) return { url: kernel + url.slice(kernelSource.length, -3) + '.js', shortCircuit: true };
  if (url.startsWith(localSource) && url.endsWith('.ts')) return { url: local + url.slice(localSource.length, -3) + '.js', shortCircuit: true };
  return nextResolve(specifier, context);
} });
