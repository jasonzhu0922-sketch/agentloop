import assert from "node:assert/strict";
import test from "node:test";
import { inlineChartPresentationWarning, validateInlineCharts } from "../src/runtime/inline-chart-contract.ts";

test("inline chart contract accepts renderer-compatible blocks without imposing a series-count limit", () => {
  const valid = '```chart\n{"type":"line","labels":["一"],"series":[{"name":"甲","values":[1]}]}\n```';
  assert.deepEqual(validateInlineCharts(valid), []);
  const dense = '```chart\n{"type":"bar","labels":["一"],"series":[{"name":"1","values":[1]},{"name":"2","values":[2]},{"name":"3","values":[3]},{"name":"4","values":[4]},{"name":"5","values":[5]},{"name":"6","values":[6]},{"name":"7","values":[7]}]}\n```';
  assert.deepEqual(validateInlineCharts(dense), []);
  assert.equal(inlineChartPresentationWarning([]), undefined);
});
