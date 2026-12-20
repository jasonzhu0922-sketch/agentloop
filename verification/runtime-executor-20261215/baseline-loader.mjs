// Read-only in-memory removal of this task's execution changes. Other workspace
// changes remain intact; no production file is rewritten by this comparison.
import { registerHooks } from 'node:module';
registerHooks({ load(url, context, nextLoad) {
  const result = nextLoad(url, context);
  if (!url.startsWith('file:') || !result.source) return result;
  let source = typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString('utf8');
  if (/\/computer\/computer-executor\.(?:ts|js)$/.test(url)) {
    source = source.replace('return [name, resolve(target)]', 'return [name, canonical]');
    source = source.replace('Object.fromEntries([...this.executableAliases].map(([name]) => [name, this.commandExecutable(name)]))', 'Object.fromEntries(this.executableAliases)');
    source = source.replaceAll('this.commandExecutable(input.command)', '(this.executableAliases.get(input.command) ?? input.command)');
  }
  if (/\/service\/local-runtime-factory\.(?:ts|js)$/.test(url)) {
    const start = source.indexOf('const executor = await prepareRuntimeExecutor(');
    const end = source.indexOf('const runs = new RunService({', start);
    if (start >= 0 && end > start) source = source.slice(0, start) + source.slice(end);
    source = source.replace('runtimeExecutor: executor,', `computerCommandEnvironment: commandConfiguration?.environment ?? this.input.computerCommandEnvironment,
      computerCommandSandbox: commandConfiguration && this.input.computerCommandSandbox ? {
        ...this.input.computerCommandSandbox, readOnlyRoots: [...(this.input.computerCommandSandbox.readOnlyRoots ?? []), ...commandConfiguration.readOnlyRoots],
      } : this.input.computerCommandSandbox,`);
    source = source.replace('executionRuntimeId, executorVerification, scopes', 'executionRuntimeId, scopes');
  }
  return { ...result, source };
} });
