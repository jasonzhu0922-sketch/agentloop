const short = value => typeof value === 'string' && value.trim() && value.length <= 256;
const fields = new Set(['click', 'fill', 'value', 'expect', 'text']);

module.exports = function readPlan(source) {
  let plan;
  try { plan = source === undefined ? {} : JSON.parse(source); }
  catch { throw Error('check.json 不是有效 JSON'); }
  const { width = 390, height = 844, steps } = plan ?? {};
  for (const [key, n] of Object.entries({width, height})) {
    if (!Number.isInteger(n) || n < 240 || n > 2560) throw Error('check.json ' + key + ' 需为 240–2560 的整数');
  }
  if (source === undefined) return { viewport: {width, height}, checks: [], stepCount: 0 };
  if (!Array.isArray(steps) || !steps.length) throw Error('check.json steps 需要非空数组');

  // Measure browser work, independent of how adjacent actions and assertions are written.
  const checks = [];
  let actions = [], count = 0;
  for (const [index, row] of steps.entries()) {
    const step = index + 1;
    const fail = message => { throw Error('check.json 第 ' + step + ' 步：' + message); };
    if (!row || typeof row !== 'object' || Array.isArray(row)) fail('需要操作或预期结果对象');
    for (const [key, value] of Object.entries(row)) {
      if (!fields.has(key)) fail('只支持 click、fill、value、expect、text');
      if (!short(value)) fail(key + ' 需要 1–256 字符的非空字符串');
    }
    const { click, fill, value, expect, text } = row;
    if (click && fill) fail('click 与 fill 不可同时使用');
    if (!!fill !== !!value) fail('fill 和 value 需成对填写');
    if (!expect && (text || !(click || fill))) fail('缺少 expect 选择器');
    if (click || fill) {
      if (++count > 32) fail('click 和 fill 合计最多 32 次');
      actions.push({step, click, fill, value});
    }
    if (expect) {
      if (checks.length >= 32) fail('expect 最多 32 次');
      checks.push({step, actions, expect, text});
      actions = [];
    }
  }
  if (actions.length) throw Error('check.json 第 ' + steps.length + ' 步：最后一次操作需要在本步或后续提供 expect');
  return { viewport: {width, height}, checks, stepCount: steps.length };
};
