const fs = require('node:fs/promises');
const path = require('node:path');
const { Script } = require('node:vm');
const readPlan = require('./plan.cjs');

function within(root, name) {
  const file = path.resolve(root, name);
  const rel = path.relative(root, file);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw Error('路径超出工作目录');
  return file;
}

async function directory(dir) {
  if (await fs.realpath(dir) !== dir) throw Error('目录不能使用符号链接');
  return dir;
}

async function build(source, output) {
  const workspace = process.env.AGENTLOOP_WORKSPACE_ROOT;
  if (!path.isAbsolute(workspace || '') || !source || !/\.html$/i.test(output)) throw Error('需要工作区、源目录和 .html 输出路径');
  const root = await fs.realpath(workspace);
  const dir = await directory(within(root, source));
  const dest = within(root, output);
  await directory(path.dirname(dest));
  const read = async name => {
    const file = within(dir, name);
    if (await fs.realpath(file) !== file || !(await fs.lstat(file)).isFile()) throw Error('需要普通文件 ' + name);
    return fs.readFile(file);
  };
  const text = async name => {
    const bytes = await read(name);
    try {
      const value = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (value.includes('\uFFFD')) throw Error();
      return value;
    } catch { throw Error(name + ' 请检查 UTF-8 编码或替换字符'); }
  };
  const [body, css, js, plan] = await Promise.all(['body.html','style.css','app.js','check.json'].map(name =>
    text(name).catch(error => {
      if (error.code === 'ENOENT') throw Error('源目录缺少 ' + name + '，请先完成源稿');
      throw error;
    })));
  if (!body.trim() || /<\s*\/?\s*(?:html|head|body|style|script|!doctype)\b/i.test(body))
    throw Error('body.html 只放非空页面片段，移除文档外壳、style 和 script 标签');
  if (/<\/style\b/i.test(css)) throw Error('style.css 中不能包含 style 结束标签');
  if (/<\/script\b/i.test(js)) throw Error('app.js 中的 script 结束标签会截断脚本，请转义或移除');
  try { new Script(js, { filename: 'app.js' }); } // Parse only. Never run workspace code in Node.
  catch (e) {
    const [location,, caret] = e.stack.split('\n');
    const col = caret?.indexOf('^') + 1;
    throw Error(location + (col ? ':' + col : '') + ' ' + e.message + '，请检查本行及上一行的引号和括号');
  }
  const { checks, stepCount } = readPlan(plan);
  if (!checks.some(check => check.actions.length)) throw Error('check.json 需要 click 或 fill 验证真实变化');

  const ui = await fs.readFile(path.join(__dirname, 'ui.js'), 'utf8');
  const template = '<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>\n' +
    '[data-screen][hidden]{display:none!important}.safe-area{box-sizing:border-box;min-height:100dvh;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)}\n' +
    css + '\n</style></head><body>\n' + body + '\n<script>\n' + ui + '\n</script>\n' +
    '<script data-source="app.js">\n' + js + '\n</script></body></html>\n';
  const assets = new Map();
  const marker = /\{\{asset:([^{}\r\n]+)\}\}/g;
  const types = new Map([['.png','png'],['.jpg','jpeg'],['.jpeg','jpeg'],['.webp','webp'],['.gif','gif']]);
  const missing = new Map();
  for (const [file, value] of [['body.html', body], ['style.css', css], ['app.js', js]]) {
    for (const match of value.matchAll(marker)) {
      const name = match[1];
      if (assets.has(name) || missing.has(name)) continue;
      const type = types.get(path.extname(name).toLowerCase());
      if (!type) throw Error('素材仅支持 PNG、JPEG、WebP、GIF');
      try {
        assets.set(name, 'data:image/' + type + ';base64,' + (await read(name)).toString('base64'));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        const line = missing.size < 12 ? value.slice(0, match.index).split('\n').length : undefined;
        missing.set(name, line && file + ':' + line + ' ' + JSON.stringify(path.relative(dir, within(dir, name)).slice(0, 120)));
      }
    }
  }
  if (missing.size) throw Error('源目录缺少 ' + missing.size + ' 个素材，以下为各自首次引用位置（最多 12 个）\n' +
    [...missing.values()].filter(Boolean).join('\n') + '\n请补齐文件或修正相对路径。无需指定图片时可改用内联 SVG 或 CSS 后重新构建。');
  const html = template.replace(marker, (_, name) => assets.get(name));
  if (html.includes('{{asset:')) throw Error('素材占位未闭合');
  const options = { flag: 'wx', mode: 0o600 };
  const companion = dest + '.check.json';
  await fs.writeFile(companion, plan, options);
  try { await fs.writeFile(dest, html, options); }
  catch (error) { await fs.unlink(companion); throw error; }
  console.log(JSON.stringify({ path: path.relative(root, dest), bytes: Buffer.byteLength(html), steps: stepCount }));
}

build(...process.argv.slice(2)).catch(error => {
  console.error(error.code === 'EEXIST' ? '输出已存在，请另选新文件名' : error.message);
  process.exitCode = 1;
});
