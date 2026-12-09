import { registerHooks } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { realpathSync } from 'node:fs';
const configuredRoot = process.env.AGENTLOOP_TEST_PACKAGE_ROOT;
if (!configuredRoot) throw new Error('Set AGENTLOOP_TEST_PACKAGE_ROOT to the extracted candidate package');
const packageRoot = realpathSync(configuredRoot);
const sourceRoot = '/Users/zhujun/coding/agentloop/packages/agentloop/src/';
registerHooks({ resolve(specifier, context, next) {
  if (specifier === '@zhujun/agentloop') return { url: pathToFileURL(resolve(packageRoot, 'dist/index.js')).href, shortCircuit: true };
  if (context.parentURL && (specifier.startsWith('.') || specifier.startsWith('file:'))) {
    const absolute = fileURLToPath(new URL(specifier, context.parentURL));
    const installed = '/Users/zhujun/coding/data-agent/node_modules/@zhujun/agentloop/';
    if (absolute.startsWith(installed)) return { url: pathToFileURL(resolve(packageRoot, absolute.slice(installed.length))).href, shortCircuit: true };
    if (absolute.startsWith(sourceRoot)) return { url: pathToFileURL(resolve(packageRoot, 'dist', absolute.slice(sourceRoot.length).replace(/\.ts$/u, '.js'))).href, shortCircuit: true };
  }
  return next(specifier, context);
} });
