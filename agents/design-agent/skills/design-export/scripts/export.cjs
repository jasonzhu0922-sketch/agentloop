const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');

// The Skill runs in a read-only package. Runtime expands @workspace/ arguments
// to absolute paths, while plain action inputs remain workspace-relative.
async function workspaceFile(root, name, ext) {
  if (!name || name.split(/[\\/]/).includes('..') || path.extname(name).toLowerCase() !== ext)
    throw Error('Expected a workspace ' + ext + ' file');
  const target = path.resolve(root, name);
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
    throw Error('Outside workspace');
  if (await fs.realpath(path.dirname(target)) !== path.dirname(target)) throw Error('Symlink directory denied');
  return target;
}

async function render(source, output) {
  if (!path.isAbsolute(process.env.AGENTLOOP_WORKSPACE_ROOT || '')) throw Error('Missing runtime workspace');
  const root = await fs.realpath(process.env.AGENTLOOP_WORKSPACE_ROOT);
  const input = await workspaceFile(root, source, '.svg');
  const dest = await workspaceFile(root, output, '.png');
  const info = await fs.lstat(input);
  if (!info.isFile() || info.size > 16 * 1024 * 1024) throw Error('Expected a regular SVG up to 16 MiB');
  // Buffer input gives librsvg no filesystem base URI for external resources.
  const svg = await fs.readFile(input);
  const image = sharp(svg, { limitInputPixels: 32_000_000 });
  if ((await image.metadata()).format !== 'svg') throw Error('Expected SVG content');
  const { data, info: { width, height } } = await image.png().toBuffer({ resolveWithObject: true });
  const { isOpaque } = await sharp(data).stats();
  await fs.writeFile(dest, data, { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ path: path.relative(root, dest), width, height, transparent: !isOpaque,
    bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }));
}
render(...process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
