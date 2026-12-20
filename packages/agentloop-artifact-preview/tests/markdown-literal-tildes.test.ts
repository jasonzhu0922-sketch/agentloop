import assert from "node:assert/strict";
import { test } from "node:test";
import { renderMarkdown, renderStructuredPreview } from "../src/index.ts";

test("preserves single tildes in numeric ranges in answers and Markdown previews", () => {
  const summary = "白天最高 6~11°C，夜间最低 0~6°C。";
  const source = `| 气温 |\n| --- |\n| ${summary} |\n\n${summary}`;
  const preview = { kind: "text" as const, name: "forecast.md", mimeType: "text/markdown", text: source, truncated: false };
  for (const html of [renderMarkdown(source), renderStructuredPreview(preview)]) {
    assert.ok(html.includes(`<td>${summary}</td>`));
    assert.ok(html.includes(`<p>${summary}</p>`));
    assert.doesNotMatch(html, /<del>/);
  }
});

test("keeps paired double tildes as strikethrough and leaves other tilde syntax intact", () => {
  assert.equal(
    renderMarkdown("~保留~，~~旧范围 6~11°C~~，~~**删除**~~，\\~转义\\~"),
    "<p>~保留~，<del>旧范围 6~11°C</del>，<del><strong>删除</strong></del>，~转义~</p>\n",
  );
  assert.equal(renderMarkdown("`~x~ ~~y~~`"), '<p><code class="md-inline">~x~ ~~y~~</code></p>\n');
  assert.equal(renderMarkdown("~~~txt\n~x~ ~~y~~\n~~~"), '<pre class="md-code"><code class="language-txt">~x~ ~~y~~</code></pre>\n');
});
