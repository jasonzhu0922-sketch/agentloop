import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
const candidate = pathToFileURL('/Users/zhujun/coding/agentloop/verification/prefix-cache-integration-20261218/workspace/packages/agentloop/dist/index.js').href;
const candidateRoot = pathToFileURL('/Users/zhujun/coding/agentloop/verification/prefix-cache-integration-20261218/workspace/packages/agentloop/').href;
const installedRoots = [
  pathToFileURL('/Users/zhujun/coding/data-agent/node_modules/@zhujun/agentloop/').href,
  pathToFileURL('/Users/zhujun/coding/agentloop/packages/agentloop/').href,
];
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === '@zhujun/agentloop') return { url: candidate, shortCircuit: true };
  const resolved = nextResolve(specifier, context);
  const installed = installedRoots.find(root => resolved.url.startsWith(root));
  return installed ? { ...resolved, url: candidateRoot + resolved.url.slice(installed.length), shortCircuit: true } : resolved;
} });
