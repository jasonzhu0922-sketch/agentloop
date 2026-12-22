import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execute = promisify(execFile);
test("PDF page workflow preserves ordered page data and fails without partial deliverables", async () => {
  const { stdout } = await execute("python3", ["-B", resolve(import.meta.dirname, "pdf_page_transform_test.py")], { timeout: 60_000 });
  const report = JSON.parse(stdout);
  assert.equal(report.passed, true);
  assert.equal(report.tests, 16);
});
