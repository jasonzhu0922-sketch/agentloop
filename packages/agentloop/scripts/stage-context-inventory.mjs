import { stripTypeScriptTypes } from 'node:module';
import { parse } from 'acorn';
import { readFile, readdir } from 'node:fs/promises';
import { resolve, relative, join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// Source audit only: inventories existing declarations, never a runtime catalog
// or a list of fields approved for removal. Dynamic declarations stay explicit.
const root = resolve(process.argv[2] ?? fileURLToPath(new URL('../src', import.meta.url)));
const assemblies = [];
const sha = text => createHash('sha256').update(text).digest('hex');
let sourceText = '';
const excerpt = node => node && sourceText.slice(node.start, node.end);
const literal = node => node?.type === 'Literal' && typeof node.value === 'string' ? node.value : undefined;
const property = (node, name) => node?.properties?.find(item => (item.key?.name ?? item.key?.value) === name)?.value;
const names = node => {
  if (!node) return [];
  if (node.type === 'ObjectExpression') return node.properties.flatMap(item => {
    if (item.type === 'SpreadElement') return spreadNames(item.argument);
    return item.key ? [{ key: literal(item.key) ?? excerpt(item.key) }] : [{ dynamic: 'unknown_property' }];
  });
  return [{ dynamic: excerpt(node).slice(0, 120) }];
};
function spreadNames(node) {
  if (node.type === 'ConditionalExpression') return [...names(node.consequent), ...names(node.alternate)];
  return names(node);
}
async function scan(directory) {
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) { await scan(path); continue; }
    if (!entry.name.endsWith('.ts')) continue;
    const content = await readFile(path, 'utf8');
    if (!content.includes('assembleStageContext(')) continue;
    const source = parse(stripTypeScriptTypes(content), { ecmaVersion: 'latest', sourceType: 'module', locations: true });
    sourceText = content;
    const visit = node => {
      if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'assembleStageContext') {
        const input = node.arguments[0];
        const required = property(input, 'required');
        const fields = required?.type === 'ArrayExpression' ? required.elements.map(item => {
          if (item?.type !== 'ObjectExpression') return { dynamic: excerpt(item)?.slice(0, 120) ?? 'unknown' };
          const key = literal(property(item, 'key'));
          return { ...(key ? { key, fieldKey: sha(key) } : { dynamicKey: excerpt(property(item, 'key')) }),
            sourceId: literal(property(item, 'sourceId')), role: literal(property(item, 'role')),
            carrier: literal(property(item, 'carrier')) ?? 'inline', optional: property(item, 'optional')?.value === true,
            valueExpression: excerpt(property(item, 'value'))?.slice(0, 240),
            independentlyProvided: property(item, 'provided') !== undefined };
        }) : [{ dynamic: excerpt(required)?.slice(0, 120) ?? 'unknown' }];
        assemblies.push({ producer: relative(root, path), sourceSha256: sha(content),
          line: node.loc.start.line,
          scopeExpression: excerpt(property(input, 'scope'))?.slice(0, 240), required: fields,
          supporting: names(property(input, 'supporting')) });
      }
      for (const [key, value] of Object.entries(node)) {
        if (key === 'loc') continue;
        if (Array.isArray(value)) for (const child of value) { if (child?.type) visit(child); }
        else if (value?.type) visit(value);
      }
    };
    visit(source);
  }
}
await scan(root);
console.log(JSON.stringify({ schema: 'agentloop.stageContextSourceInventory/v1', assemblies,
  boundaries: ['Derived from current TypeScript declarations; source digests identify this audit snapshot, not a new fact owner.',
    'Dynamic keys/spreads and downstream Runtime additions require owner review. This inventory does not prove relevance, permissions, provision or final wire coverage.',
    'Field hashes match local phase input diagnostics. Expressions are bounded source-code excerpts, never runtime bodies.'] }, null, 2));
