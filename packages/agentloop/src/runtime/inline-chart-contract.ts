/**
 * The conversation renderer accepts a deliberately small chart dialect. Keep
 * this contract in Runtime too: a completed answer must not persist a chart
 * block that the client can only render as an error message.
 */
export interface InlineChartValidationIssue {
  readonly block: number;
  readonly message: string;
}

const MAX_CHART_SOURCE_CHARACTERS = 64_000;
const MAX_LABELS = 48;
const MAX_TEXT = 120;
const MAX_TITLE = 160;

export function validateInlineCharts(markdown: string): readonly InlineChartValidationIssue[] {
  const lines = markdown.split(/\r?\n/u);
  const issues: InlineChartValidationIssue[] = [];
  let block = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const opener = /^(?: {0,3})(`{3,}|~{3,})[ \t]*([^\s]+)?[^\r\n]*$/u.exec(lines[index]!);
    if (opener === null || opener[2]?.toLowerCase() !== "chart") continue;
    block += 1;
    const fence = opener[1]!;
    const close = new RegExp(`^ {0,3}${fence[0] === "`" ? "`" : "~"}{${fence.length},}[ \\t]*$`, "u");
    let end = index + 1;
    while (end < lines.length && !close.test(lines[end]!)) end += 1;
    if (end === lines.length) {
      issues.push({ block, message: "chart 代码块缺少闭合围栏" });
      continue;
    }
    const source = lines.slice(index + 1, end).join("\n");
    const message = validateChartSource(source);
    if (message !== undefined) issues.push({ block, message });
    index = end;
  }
  return issues;
}

/**
 * The browser renderer has bounded chart ergonomics, but a chart that exceeds
 * those bounds is still part of the model's observed answer.  Callers must
 * treat this as presentation telemetry, not as a semantic rejection or an
 * instruction to rewrite/drop evidence.
 */
export function inlineChartPresentationWarning(issues: readonly InlineChartValidationIssue[]): string | undefined {
  if (issues.length === 0) return undefined;
  const detail = issues.map(issue => `第 ${issue.block} 个 chart：${issue.message}`).join("；");
  return `最终答复含有客户端可能无法完整渲染的内联图表：${detail}。已保留原始答复和观测数据；客户端可降级展示图表源数据。后续生成图表时，建议每个图表不超过 6 个系列，或使用表格。`;
}

function validateChartSource(source: string): string | undefined {
  if (source.length > MAX_CHART_SOURCE_CHARACTERS) return "图表数据超过 64000 字符限制";
  let chart: unknown;
  try { chart = JSON.parse(source); } catch { return "chart 必须是有效 JSON"; }
  if (!isRecord(chart) || !["line", "bar", "pie"].includes(String(chart.type))) return "type 必须为 line、bar 或 pie";
  const type = chart.type as "line" | "bar" | "pie";
  if (!validText(chart.title ?? "", MAX_TITLE) || !validText(chart.xLabel ?? "", MAX_TEXT) || !validText(chart.yLabel ?? "", MAX_TEXT)) {
    return "标题、坐标轴标签必须是规定长度内的字符串";
  }
  if (!Array.isArray(chart.labels) || chart.labels.length < 1 || chart.labels.length > MAX_LABELS || !chart.labels.every(label => validText(label, MAX_TEXT))) {
    return "需要 1–48 个有效标签";
  }
  if (!Array.isArray(chart.series) || chart.series.length < 1) return "至少需要一个系列";
  for (const series of chart.series) {
    if (!isRecord(series) || !validText(series.name ?? "", MAX_TEXT) || !Array.isArray(series.values) || series.values.length !== chart.labels.length) {
      return "每个系列需有有效名称，并与标签一一对应";
    }
    if (series.values.some(value => value === null ? type !== "line" : typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 1e100)) {
      return "数值必须有限；仅折线图允许 null 表示缺失观测";
    }
  }
  if (type === "pie") {
    const values = (chart.series[0] as Record<string, unknown>).values as readonly number[];
    if (values.some(value => value < 0) || values.reduce((sum, value) => sum + value, 0) <= 0) return "饼图需要非负数值且总和大于零";
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max;
}
