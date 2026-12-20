import { readFile, writeFile, rename, stat, mkdtemp, chmod } from 'node:fs/promises';
import { dirname, basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

import { migrateOperationCapabilities } from "@zhujun/agentloop";
export { migrateOperationCapabilities };

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [configurationPath, bindingsPath] = process.argv.slice(2);
  if (!configurationPath || !bindingsPath) throw new Error('Usage: node migrate-operation-capabilities.mjs CONFIG_JSON EXPLICIT_BINDINGS_JSON');
  const content = await readFile(configurationPath, 'utf8'), document = JSON.parse(content);
  const bindings = JSON.parse(await readFile(bindingsPath, 'utf8'));
  if (!Array.isArray(document.servers)) throw new Error('Expected MCP servers configuration');
  const migrated = { ...document, servers: document.servers.map(server => migrateOperationCapabilities(server, bindings[server.key])) };
  if (JSON.stringify(document) === JSON.stringify(migrated)) { console.log(JSON.stringify({ changed: false })); }
  else {
    const privateBackup = await mkdtemp(join(tmpdir(), 'agentloop-operation-migration-'));
    await chmod(privateBackup, 0o700);
    await writeFile(join(privateBackup, basename(configurationPath)), content, { mode: 0o600 });
    const temporary = join(dirname(configurationPath), `.${basename(configurationPath)}.operation-migration-${process.pid}`);
    await writeFile(temporary, JSON.stringify(migrated, null, 2) + '\n', { mode: (await stat(configurationPath)).mode & 0o777 });
    await rename(temporary, configurationPath);
    console.log(JSON.stringify({ changed: true, servers: migrated.servers.length, privateBackup }));
  }
}
