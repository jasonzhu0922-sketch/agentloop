const COMMAND_NAME = /^[a-zA-Z0-9._-]+$/;
const PYTHON_MODULE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NODE_MODULE_NAME = /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/;
export function requiredRuntimeCommands(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim().length === 0) return [];
  const commands = raw.split(",").map((value) => value.trim()).filter((value) => value.length > 0);
  for (const command of commands) {
    if (!COMMAND_NAME.test(command)) throw new Error(`Invalid required Runtime command: ${command}`);
  }
  return [...new Set(commands)];
}

export function requiredRuntimePythonModules(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim().length === 0) return [];
  const modules = raw.split(",").map((value) => value.trim()).filter((value) => value.length > 0);
  for (const module of modules) {
    if (!PYTHON_MODULE_NAME.test(module)) throw new Error(`Invalid required Runtime Python module: ${module}`);
  }
  return [...new Set(modules)];
}

export function requiredRuntimeNodeModules(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim().length === 0) return [];
  const modules = raw.split(",").map((value) => value.trim()).filter((value) => value.length > 0);
  for (const module of modules) {
    if (!NODE_MODULE_NAME.test(module)) throw new Error(`Invalid required Runtime Node module: ${module}`);
  }
  return [...new Set(modules)];
}
