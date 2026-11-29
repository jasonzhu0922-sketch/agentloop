/** Explicit package authoring migration. Does not modify installations or grant execution. */
import { readFile, writeFile, mkdir, cp } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { readSkillExecutionManifest, inspectSkillPackage } from '../packages/agentloop/dist/index.js';

export function migrateManifestV2(original) {
  if (original.schema !== 'agentloop.skillExecutors/v1') throw new Error('migration_requires_v1_source');
  const result = structuredClone(original), variants = [];
  result.schema = 'agentloop.skillExecutors/v2';
  for (const executor of result.executors) {
    const actions = [];
    for (const action of executor.actions) {
      action.effect = 'write';
      action.replayPolicy = 'never';
      for (const input of action.inputs) { input.schema = { type: 'string' }; input.serialization = 'text'; }
      const optionalFlags = action.inputs.filter(input => !input.required && action.args.some((arg, index) => arg === `{{${input.name}}}` && /^--[a-z0-9-]+$/.test(action.args[index - 1] ?? '')));
      if (optionalFlags.length > 1) throw new Error(`manual_migration_required:${executor.id}/${action.id}`);
      if (optionalFlags.length) {
        const optional = optionalFlags[0];
        const explicit = structuredClone(action);
        explicit.id = `${action.id}-${optional.name}`;
        explicit.description = `${action.description} Explicit ${optional.name} variant.`;
        explicit.inputs.find(input => input.name === optional.name).required = true;
        const index = action.args.indexOf(`{{${optional.name}}}`);
        action.args.splice(index - 1, 2);
        action.inputs = action.inputs.filter(input => input.name !== optional.name);
        action.description = `${action.description} Uses the script default for ${optional.name}; use ${explicit.id} to set it explicitly.`;
        actions.push(action, explicit);
        variants.push({ executorId: executor.id, defaultActionId: action.id, explicitActionId: explicit.id, input: optional.name });
      } else actions.push(action);
    }
    executor.actions = actions;
  }
  return { manifest: result, variants };
}

if (import.meta.main) {
  const [sourceArg, targetArg] = process.argv.slice(2);
  if (!sourceArg || !targetArg) throw new Error('usage: node scripts/migrate-skill-executors-v2.mjs <source-package> <new-output-package>');
  const source = resolve(sourceArg), target = resolve(targetArg);
  const file = 'agentloop.executors.json';
  const { manifest, variants } = migrateManifestV2(JSON.parse(await readFile(join(source, file), 'utf8')));
  await mkdir(target, { recursive: false });
  await cp(source, target, { recursive: true, filter: path => !path.split('/').some(part => ['__pycache__', '.DS_Store'].includes(part)) });
  await writeFile(join(target, file), JSON.stringify(manifest, null, 2) + '\n');
  const parsed = await readSkillExecutionManifest(target), inspected = await inspectSkillPackage(target);
  console.log(JSON.stringify({ source, target, name: inspected.name, packageHash: inspected.packageHash,
    actionCount: parsed.reduce((total, executor) => total + executor.actions.length, 0), variants }));
}
