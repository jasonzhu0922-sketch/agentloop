import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { ArtifactAcceptanceService } from "../src/acceptance/artifact-acceptance.ts";
import type { ArtifactAcceptanceProvider } from "../src/acceptance/artifact-acceptance-provider.ts";
import { createPlaywrightArtifactAcceptanceProvider } from "../src/acceptance/playwright-artifact-acceptance-provider.ts";
import { buildCommandEnvironment, ComputerExecutor, parseGrepLine, parseRgJsonLine } from "../src/computer/computer-executor.ts";
import { profileSpreadsheets } from "../src/computer/spreadsheet-inspector.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { createCoreTools } from "../src/tools/compose.ts";
import { createVisibleDirectoryTools } from "../src/tools/visible-directory-tools.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { artifactMatchesExpectedKind, artifactMatchesExpectedTarget } from "../src/runtime/tool-progress-policy.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";

const require = createRequire(import.meta.url);
const JSZip = require("jszip") as { new(): { file(path: string, content: string): unknown; generateAsync(options: { type: "nodebuffer" }): Promise<Buffer> } };

test("code artifacts are classified by source extension while generic files stay distinct", () => {
  assert.equal(artifactMatchesExpectedKind({ path: "player.py", artifactKind: "code" }, "code"), true);
  assert.equal(artifactMatchesExpectedKind({ path: "player.java", artifactKind: "generic_file" }, "code"), true);
  assert.equal(artifactMatchesExpectedKind({ path: "player.tsx", artifactKind: undefined }, "code"), true);
  assert.equal(artifactMatchesExpectedKind({ path: "notes.txt", artifactKind: "generic_file" }, "code"), false);
  assert.equal(artifactMatchesExpectedKind({ path: "page.html", artifactKind: "html" }, "code"), false);
  assert.equal(artifactMatchesExpectedKind({ path: "southern_station.wav", artifactKind: "audio" }, "audio"), true);
  assert.equal(artifactMatchesExpectedKind({ path: "southern_station.mp3", artifactKind: "audio" }, "audio"), true);
  assert.equal(artifactMatchesExpectedKind({ path: "southern_station.m4a" }, "audio"), true);
  assert.equal(artifactMatchesExpectedKind({ path: "southern_station.opus" }, "audio"), true);
  assert.equal(artifactMatchesExpectedKind({ path: "southern_station_player.py", artifactKind: "code" }, "audio"), false);
  assert.equal(artifactMatchesExpectedTarget({ path: ".agentloop/tool-results/a1/stdout.txt", artifactKind: "generic_file" }, "document", "pdf"), false);
  assert.equal(artifactMatchesExpectedTarget({ path: "outputs/merged.pdf", artifactKind: "pdf" }, "document", "pdf"), true);
  assert.equal(artifactMatchesExpectedTarget({ path: "outputs/report.html", artifactKind: "html" }, "document", "html"), true);
  assert.equal(artifactMatchesExpectedTarget({ path: "outputs/receipt-standard.xlsx", artifactKind: "xlsx" }, "spreadsheet", "excel"), true);
  assert.equal(artifactMatchesExpectedTarget({ path: "outputs/deck.pptx", artifactKind: "pptx" }, undefined, "presentation"), true);
  assert.equal(artifactMatchesExpectedTarget({ path: "outputs/report.pdf", artifactKind: "pdf" }, undefined, "presentation"), false);
});

test("computer paths cannot escape the workspace lexically or through a symbolic link", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-computer-"));
  const outside = await fs.mkdtemp(join(tmpdir(), "agentloop-outside-"));
  try {
    await fs.writeFile(join(outside, "secret.txt"), "outside");
    await fs.symlink(outside, join(root, "escape"));
    const executor = new ComputerExecutor(root);
    await assert.rejects(() => executor.readFile("../secret.txt"), (error: unknown) => hasCode(error, "FORBIDDEN"));
    await assert.rejects(() => executor.readFile("escape/secret.txt"), (error: unknown) => hasCode(error, "FORBIDDEN"));
    await assert.rejects(() => executor.writeFile("escape/new.txt", "bad", false), (error: unknown) => hasCode(error, "FORBIDDEN"));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test("computer_read_file reports a missing path as actionable NOT_FOUND", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-missing-path-"));
  try {
    const executor = new ComputerExecutor(root);
    await assert.rejects(
      () => executor.readFile("missing.json"),
      (error: unknown) => hasCode(error, "NOT_FOUND")
        && error instanceof Error
        && error.message === "Path not found: missing.json",
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_read_file resolves a missing bare filename from a nested evidence file", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-read-basename-"));
  try {
    await fs.mkdir(join(root, "evidence"), { recursive: true });
    await fs.writeFile(join(root, "evidence", "content_distribution.json"), "{\"total\":61}");
    const executor = new ComputerExecutor(root);
    const result = await executor.readFile("content_distribution.json");
    assert.equal(result.content, "{\"total\":61}");
    assert.equal(result.requestedPath, "content_distribution.json");
    assert.equal(result.resolvedPath, "evidence/content_distribution.json");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_read_json returns structured pointer windows for durable artifacts", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-json-read-"));
  try {
    await fs.mkdir(join(root, ".agentloop", "table-extractions", "aa"), { recursive: true });
    await fs.writeFile(join(root, ".agentloop", "table-extractions", "aa", "artifact.json"), JSON.stringify({
      schema: "agentloop.visibleTableExtraction/v1",
      files: [{
        path: "scores.xlsx",
        sheets: [{
          name: "Scores",
          rows: [
            { row: 1, cells: [{ address: "A1", value: "Name" }, { address: "B1", value: "Score" }] },
            { row: 2, cells: [{ address: "A2", value: "Alice" }, { address: "B2", value: 91 }] },
            { row: 3, cells: [{ address: "A3", value: "Bob" }, { address: "B3", value: 82 }] },
          ],
          records: [
            { row: 2, values: { Name: "Alice", Score: 91 } },
            { row: 3, values: { Name: "Bob", Score: 82 } },
          ],
        }],
      }],
    }, null, 2));
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["computer_read_json"]));
    const schema = allowed.definitions[0]!.inputSchema as {
      properties: { queries: { items: { properties: { pointer: { minLength: number; pattern: string } } } } };
    };
    assert.equal(schema.properties.queries.items.properties.pointer.minLength, 0);
    assert.equal(new RegExp(schema.properties.queries.items.properties.pointer.pattern).test(""), true);
    const prepared = allowed.prepare({
      id: "read-json",
      name: "computer_read_json",
      arguments: {
        path: ".agentloop/table-extractions/aa/artifact.json",
        queries: [
          { pointer: "/schema" },
          { pointer: "/files/0/sheets/0/records", offset: 1, limit: 1 },
        ],
      },
    });
    const result = await prepared.tool.execute(
      grantContext(["computer_read_json"]),
      prepared.input,
    ) as {
      schema: string;
      root: { type: string; properties: Record<string, { type: string; length?: number }> };
      queries: Array<{ pointer: string; found: boolean; value: unknown; returned?: number; totalItems?: number; sourceRange?: string }>;
      caveats: string[];
    };

    assert.equal(result.schema, "agentloop.jsonRead/v1");
    assert.equal(result.root.type, "object");
    assert.equal(result.root.properties.files.length, 1);
    assert.deepEqual(result.queries[0], {
      pointer: "/schema",
      sourcePointer: "/schema",
      resultPointer: "/queries/0/value",
      found: true,
      complete: true,
      summary: { type: "string" },
      value: "agentloop.visibleTableExtraction/v1",
      sourceRange: "/schema",
    });
    assert.equal(result.queries[1]?.returned, 1);
    assert.equal(result.queries[1]?.totalItems, 2);
    assert.equal(result.queries[1]?.sourcePointer, "/files/0/sheets/0/records");
    assert.equal(result.queries[1]?.resultPointer, "/queries/1/value");
    assert.equal(result.queries[1]?.sourceRange, "/files/0/sheets/0/records[1:2]");
    assert.deepEqual(result.queries[1]?.value, [{ row: 3, values: { Name: "Bob", Score: 82 } }]);
    assert.match(result.caveats.join("\n"), /returned 1 of 2 array items/);
    const rootRead = allowed.prepare({
      id: "read-json-root",
      name: "computer_read_json",
      arguments: { path: ".agentloop/table-extractions/aa/artifact.json", queries: [{ pointer: "" }] },
    });
    const rootResult = await rootRead.tool.execute(grantContext(["computer_read_json"]), rootRead.input) as {
      queries: Array<{ sourcePointer: string; resultPointer: string; found: boolean; value: { schema: string } }>;
    };
    assert.equal(rootResult.queries[0]?.sourcePointer, "");
    assert.equal(rootResult.queries[0]?.resultPointer, "/queries/0/value");
    assert.equal(rootResult.queries[0]?.found, true);
    assert.equal(rootResult.queries[0]?.value.schema, "agentloop.visibleTableExtraction/v1");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_read_json reports continuation in the source array and stops at its last page", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-json-pagination-"));
  try {
    const rows = Array.from({ length: 73 }, (_, id) => ({ id, amount: 0 }));
    await fs.writeFile(join(root, "records.json"), JSON.stringify({ rows, empty: [] }));
    const allowed = new ToolRegistry(createComputerTools(new ComputerExecutor(root))).materialize(grant(["computer_read_json"]));
    const read = async (pointer: string, offset: number) => {
      const prepared = allowed.prepare({ id: "page", name: "computer_read_json", arguments: {
        path: "records.json", queries: [{ pointer, offset, limit: 50 }],
      } });
      return await prepared.tool.execute(grantContext(["computer_read_json"]), prepared.input) as {
        queries: Array<{ value: unknown[]; sourceRange: string; nextOffset: number | null }>;
        caveats: string[];
      };
    };
    const first = await read("/rows", 0);
    assert.equal(first.queries[0]?.nextOffset, 50);
    assert.match(first.caveats.join("\n"), /computer_read_json.*offset 50/);
    const last = await read("/rows", 50);
    assert.equal(last.queries[0]?.nextOffset, null);
    assert.equal(last.queries[0]?.sourceRange, "/rows[50:73]");
    assert.doesNotMatch(last.caveats.join("\n"), /request another|offset 73/);
    assert.deepEqual([...(first.queries[0]?.value ?? []), ...(last.queries[0]?.value ?? [])], rows);
    const empty = await read("/empty", 0);
    assert.deepEqual(empty.queries[0]?.value, []);
    assert.equal(empty.queries[0]?.nextOffset, null);
    assert.deepEqual(empty.caveats, []);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("computer_read_json distinguishes root values from profiles and preserves bounded root windows", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-json-root-"));
  try {
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["computer_read_json"]));
    const read = async (path: string, queries?: Array<{ pointer: string; offset?: number; limit?: number }>) => {
      const prepared = allowed.prepare({ id: "read-root", name: "computer_read_json", arguments: { path, ...(queries === undefined ? {} : { queries }) } });
      return await prepared.tool.execute(grantContext(["computer_read_json"]), prepared.input) as {
        queries: Array<{ value: unknown; returned?: number; totalItems?: number; sourcePointer: string }>;
        caveats: string[];
      };
    };
    await fs.writeFile(join(root, "object.json"), JSON.stringify({ rows: Array.from({ length: 60 }, (_, index) => index), text: "x".repeat(5000), "": "empty key", " ": "space key", "tail ": "trailing key" }));
    assert.deepEqual((await read("object.json")).queries, []);
    const object = await read("object.json", [{ pointer: "" }]);
    const value = object.queries[0]!.value as { rows: unknown[]; text: string };
    assert.equal(value.rows.length, 60);
    assert.equal(value.text.length, 5000);
    assert.equal((object.queries[0] as any).complete, true);
    assert.deepEqual(object.caveats, []);
    const deep = { a: { b: { c: { d: { exact: "essential leaf", uncertainty: "unverified" } } } } };
    await fs.writeFile(join(root, "deep.json"), JSON.stringify(deep));
    const selected = await read("deep.json", [{ pointer: "" }]);
    assert.deepEqual(selected.queries[0]?.value, deep);
    assert.equal((selected.queries[0] as any).complete, true);
    await fs.writeFile(join(root, "large.json"), JSON.stringify({ rows: Array.from({ length: 60 }, (_, i) => i), text: "x".repeat(15000) }));
    const large = await read("large.json", [{ pointer: "" }]);
    assert.equal((large.queries[0] as any).complete, false);
    assert.equal((large.queries[0]?.value as any).rows.length, 50);
    assert.equal((large.queries[0]?.value as any).text.length, 4003);
    assert.match(large.caveats.join("\n"), /truncated to 50 of 60/);
    assert.match(large.caveats.join("\n"), /truncated to 4000/);
    assert.equal((await read("object.json", [{ pointer: "/" }])).queries[0]?.value, "empty key");
    assert.equal((await read("object.json", [{ pointer: "/ " }])).queries[0]?.value, "space key");
    assert.equal((await read("object.json", [{ pointer: "/tail " }])).queries[0]?.value, "trailing key");
    await fs.writeFile(join(root, "array.json"), JSON.stringify([10, 20, 30, 40]));
    const array = await read("array.json", [{ pointer: "", offset: 1, limit: 2 }]);
    assert.deepEqual(array.queries[0]?.value, [20, 30]);
    assert.equal(array.queries[0]?.returned, 2);
    assert.equal(array.queries[0]?.totalItems, 4);
    assert.match(array.caveats.join("\n"), /returned 2 of 4/);
    for (const primitive of [null, 12, false, "原始文本"]) {
      await fs.writeFile(join(root, "primitive.json"), JSON.stringify(primitive));
      assert.equal((await read("primitive.json", [{ pointer: "" }])).queries[0]?.value, primitive);
    }
    for (const pointer of [undefined, null, 0, " ", "dataset/rows", "/".repeat(1001)]) {
      assert.throws(() => allowed.prepare({ id: "bad-pointer", name: "computer_read_json", arguments: { path: "object.json", queries: [{ pointer }] } }), /pointer/);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_read_file prefers ranked evidence paths over lower-priority duplicate basenames", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-read-basename-priority-"));
  try {
    await fs.mkdir(join(root, "archive"), { recursive: true });
    await fs.mkdir(join(root, "evidence"), { recursive: true });
    await fs.writeFile(join(root, "archive", "progress_stats.json"), "{\"source\":\"archive\"}");
    await fs.writeFile(join(root, "evidence", "progress_stats.json"), "{\"source\":\"evidence\"}");
    const executor = new ComputerExecutor(root);
    const result = await executor.readFile("progress_stats.json");
    assert.equal(result.content, "{\"source\":\"evidence\"}");
    assert.equal(result.resolvedPath, "evidence/progress_stats.json");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_read_file reports same-priority duplicate basenames as an explicit conflict", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-read-basename-conflict-"));
  try {
    await fs.mkdir(join(root, "alpha"), { recursive: true });
    await fs.mkdir(join(root, "beta"), { recursive: true });
    await fs.writeFile(join(root, "alpha", "summary.json"), "{\"source\":\"alpha\"}\n");
    await fs.writeFile(join(root, "beta", "summary.json"), "{\"source\":\"beta\"}\n");
    const executor = new ComputerExecutor(root);
    await assert.rejects(
      () => executor.readFile("summary.json"),
      (error: unknown) => hasCode(error, "CONFLICT")
        && error instanceof Error
        && /Multiple files named summary\.json/.test(error.message)
        && Array.isArray((error as { details?: { candidates?: unknown } }).details?.candidates),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer discovery tools normalize empty root paths to workspace root", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-computer-root-path-"));
  try {
    await fs.writeFile(join(root, "note.txt"), "hello root\n");
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["computer_list_directory", "computer_search_text"]));
    const listEmpty = allowed.prepare({
      id: "list-empty",
      name: "computer_list_directory",
      arguments: { path: "" },
    });
    const listSlash = allowed.prepare({
      id: "list-slash",
      name: "computer_list_directory",
      arguments: { path: "/" },
    });
    const searchEmpty = allowed.prepare({
      id: "search-empty",
      name: "computer_search_text",
      arguments: { path: "", query: "hello" },
    });

    const emptyResult = await listEmpty.tool.execute({ grant: grant(["computer_list_directory"]) }, listEmpty.input) as Array<{ name: string }>;
    const slashResult = await listSlash.tool.execute({ grant: grant(["computer_list_directory"]) }, listSlash.input) as Array<{ name: string }>;
    const searchResult = await searchEmpty.tool.execute({ grant: grant(["computer_search_text"]) }, searchEmpty.input) as Array<{ path: string; text: string }>;

    assert.deepEqual(emptyResult.map((entry) => entry.name), ["note.txt"]);
    assert.deepEqual(slashResult.map((entry) => entry.name), ["note.txt"]);
    assert.deepEqual(searchResult, [{ path: "note.txt", line: 1, text: "hello root" }]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("dangerous computer tools remain unavailable until the Run grant explicitly includes them", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-grant-"));
  try {
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const denied = registry.materialize(grant([]));
    assert.equal(denied.definitions.some((tool) => tool.name === "computer_patch_file"), false);
    assert.equal(denied.definitions.some((tool) => tool.name === "computer_write_file"), false);
    assert.throws(
      () => denied.prepare({
        id: "patch-1",
        name: "computer_patch_file",
        arguments: { path: "x", hunks: [{ startLine: 1, expectedLines: ["x"], replacementLines: ["y"] }] },
      }),
      (error: unknown) => hasCode(error, "FORBIDDEN"),
    );
    assert.throws(
      () => denied.prepare({ id: "write-1", name: "computer_write_file", arguments: { path: "x", content: "x" } }),
      (error: unknown) => hasCode(error, "FORBIDDEN"),
    );
    const allowed = registry.materialize(grant(["computer_write_file"]));
    const prepared = allowed.prepare({
      id: "write-2", name: "computer_write_file", arguments: { path: "created.txt", content: "kept\n" },
    });
    await prepared.tool.execute({ grant: grant(["computer_write_file"]) }, prepared.input);
    assert.equal(await fs.readFile(join(root, "created.txt"), "utf8"), "kept\n");

    const nested = allowed.prepare({
      id: "write-3", name: "computer_write_file", arguments: { path: "deliveries/issue-42/proof.txt", content: "nested\n" },
    });
    await nested.tool.execute({ grant: grant(["computer_write_file"]) }, nested.input);
    assert.equal(await fs.readFile(join(root, "deliveries/issue-42/proof.txt"), "utf8"), "nested\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_write_file rejects read-only artifact evidence projections as executable arguments", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-write-projection-"));
  try {
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["computer_write_file"]));

    assert.throws(
      () => allowed.prepare({
        id: "write-projection",
        name: "computer_write_file",
        arguments: {
          schema: "agentloop.contextArtifactToolCallArguments/v1",
          artifact: { path: "deliverables/report.md", bytes: 42_000 },
          originalArguments: { contentCharacters: 42_000 },
        },
      }),
      (error: unknown) => {
        assert.equal(hasCode(error, "BAD_REQUEST"), true);
        assert.match((error as Error).message, /read-only artifact evidence projection/);
        return true;
      },
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("convert_artifact converts an existing workspace artifact and returns a standard artifact receipt", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-convert-artifact-"));
  try {
    await fs.writeFile(join(root, "report.md"), "# Report\n\n⚠️ Evidence body.\n");
    const pandoc = await writeExecutableFixture(root, "fake-pandoc.cjs", [
      "#!/usr/bin/env node",
      "const fs = require('node:fs');",
      "const args = process.argv.slice(2);",
      "const output = args[args.indexOf('--output') + 1];",
      "const input = args[args.indexOf('--output') - 1];",
      "const source = fs.readFileSync(input, 'utf8');",
      "fs.writeFileSync(output, '<!doctype html><title>Converted</title><main>' + source + '</main>');",
      "",
    ].join("\n"));
    const weasyprint = await writeExecutableFixture(root, "fake-weasyprint.cjs", [
      "#!/usr/bin/env node",
      "const fs = require('node:fs');",
      "const { fileURLToPath } = require('node:url');",
      "const [, , input, output] = process.argv;",
      "const html = fs.readFileSync(input, 'utf8');",
      "if (!html.includes('[注意] Evidence body.') || html.includes('⚠') || html.includes('️')) process.exit(5);",
      "const stylesheet = html.match(/href=\"([^\"]+\\.typography\\.css)\"/);",
      "if (!stylesheet) process.exit(2);",
      "const cssPath = fileURLToPath(stylesheet[1]);",
      "const css = fs.readFileSync(cssPath, 'utf8');",
      "if (!css.includes('AgentLoopNotoSansSC') || !css.includes('table-header-group')) process.exit(3);",
      "if (!fs.existsSync(cssPath.replace(/\\.typography\\.css$/, '.NotoSansSC.ttf'))) process.exit(4);",
      "fs.writeFileSync(output, '%PDF-1.4\\n% converted ' + Buffer.byteLength(html) + '\\n%%EOF\\n');",
      "",
    ].join("\n"));
    const executor = new ComputerExecutor(root, { executableAliases: { pandoc, weasyprint } });
    const registry = new ToolRegistry(createCoreTools({ executor }));
    const denied = registry.materialize(grant(["computer_write_file", "verify_artifact_acceptance"]));
    assert.equal(denied.definitions.some((tool) => tool.name === "convert_artifact"), false);

    const allowed = registry.materialize(grant(["convert_artifact", "verify_artifact_acceptance"]));
    const definition = allowed.definitions.find((tool) => tool.name === "convert_artifact");
    assert.match(definition?.description ?? "", /Convert an existing artifact/);
    assert.match(definition?.description ?? "", /verify_artifact_acceptance/);
    const prepared = allowed.prepare({
      id: "convert-report",
      name: "convert_artifact",
      arguments: {
        inputPath: "report.md",
        outputPath: "deliverables/report.pdf",
        targetFormat: "pdf",
      },
    });
    const result = await prepared.tool.execute(grantContext(["convert_artifact", "verify_artifact_acceptance"]), prepared.input) as {
      schema: string;
      source: { path: string; format: string; bytes: number; sha256: string };
      output: { path: string; format: string; mimeType: string; bytes: number; sha256: string };
      engine: string;
      commands: Array<{ engine: string; args: readonly string[]; exitCode: number | null }>;
      artifactReceipt: {
        schema: string;
        sourceTool: string;
        artifact: { path: string; artifactKind: string; acceptanceProfile: string; bytes: number; sha256: string };
        evidenceKinds: { satisfied: string[]; caveated: string[]; failed: string[] };
        operation: { mode: string; writtenBytes: number; conversionEngine: string; sourcePath: string; sourceFormat: string; targetFormat: string };
      };
    };

    assert.equal(result.schema, "agentloop.artifactConversion/v1");
    assert.equal(result.source.path, "report.md");
    assert.equal(result.source.format, "markdown");
    assert.equal(result.output.path, "deliverables/report.pdf");
    assert.equal(result.output.format, "pdf");
    assert.equal(result.output.mimeType, "application/pdf");
    assert.equal(result.engine, "pandoc+weasyprint");
    assert.deepEqual(result.commands.map((command) => command.engine), ["pandoc", "weasyprint"]);
    assert.equal(result.artifactReceipt.schema, "agentloop.artifactReceipt/v1");
    assert.equal(result.artifactReceipt.sourceTool, "convert_artifact");
    assert.equal(result.artifactReceipt.artifact.path, "deliverables/report.pdf");
    assert.equal(result.artifactReceipt.artifact.acceptanceProfile, "pdf");
    assert.equal(result.artifactReceipt.evidenceKinds.satisfied.includes("artifact_path"), true);
    assert.equal(result.artifactReceipt.evidenceKinds.satisfied.includes("format_matches_request"), true);
    assert.equal(result.artifactReceipt.evidenceKinds.caveated.includes("artifact_inspection_requires_acceptance"), true);
    assert.deepEqual(result.artifactReceipt.operation, {
      mode: "create",
      writtenBytes: result.output.bytes,
      conversionEngine: "pandoc+weasyprint",
      sourcePath: "report.md",
      sourceFormat: "markdown",
      targetFormat: "pdf",
    });
    assert.match(await fs.readFile(join(root, "deliverables", "report.pdf"), "utf8"), /^%PDF-1\.4/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("convert_artifact converts a Markdown artifact to every supported non-PDF target", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-convert-markdown-targets-"));
  try {
    await fs.writeFile(join(root, "report.md"), "# Report\n\nReusable Markdown source.\n");
    const pandoc = await writeExecutableFixture(root, "fake-pandoc.cjs", [
      "#!/usr/bin/env node",
      "const fs = require('node:fs');",
      "const args = process.argv.slice(2);",
      "const output = args[args.indexOf('--output') + 1];",
      "const input = args[args.indexOf('--output') - 1];",
      "const target = args[args.indexOf('--to') + 1];",
      "const source = fs.readFileSync(input, 'utf8');",
      "fs.writeFileSync(output, 'target=' + target + '\\n' + source);",
      "",
    ].join("\n"));
    const registry = new ToolRegistry(createCoreTools({
      executor: new ComputerExecutor(root, { executableAliases: { pandoc } }),
    }));
    const allowed = registry.materialize(grant(["convert_artifact", "verify_artifact_acceptance"]));
    const definition = allowed.definitions.find((tool) => tool.name === "convert_artifact");
    assert.match(definition?.description ?? "", /Markdown input artifact can be converted to DOCX, PDF, HTML, normalized Markdown, or plain text/);

    const targets = [
      { format: "docx", path: "deliverables/report.docx", pandocTarget: "docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
      { format: "html", path: "deliverables/report.html", pandocTarget: "html", mimeType: "text/html; charset=utf-8" },
      { format: "markdown", path: "deliverables/report-normalized.md", pandocTarget: "gfm", mimeType: "text/markdown; charset=utf-8" },
      { format: "txt", path: "deliverables/report.txt", pandocTarget: "plain", mimeType: "text/plain; charset=utf-8" },
    ] as const;

    for (const target of targets) {
      const prepared = allowed.prepare({
        id: `convert-markdown-${target.format}`,
        name: "convert_artifact",
        arguments: {
          inputPath: "report.md",
          outputPath: target.path,
          targetFormat: target.format,
        },
      });
      const result = await prepared.tool.execute(grantContext(["convert_artifact", "verify_artifact_acceptance"]), prepared.input) as {
        schema: string;
        source: { path: string; format: string };
        output: { path: string; format: string; mimeType: string };
        engine: string;
        artifactReceipt: { operation: { sourcePath: string; sourceFormat: string; targetFormat: string } };
      };

      assert.equal(result.schema, "agentloop.artifactConversion/v1");
      assert.equal(result.source.path, "report.md");
      assert.equal(result.source.format, "markdown");
      assert.equal(result.output.path, target.path);
      assert.equal(result.output.format, target.format);
      assert.equal(result.output.mimeType, target.mimeType);
      assert.equal(result.engine, "pandoc");
      assert.equal(result.artifactReceipt.operation.sourcePath, "report.md");
      assert.equal(result.artifactReceipt.operation.sourceFormat, "markdown");
      assert.equal(result.artifactReceipt.operation.targetFormat, target.format);
      assert.match(await fs.readFile(join(root, target.path), "utf8"), new RegExp(`^target=${target.pandocTarget}`));
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("convert_artifact converts PPTX to PDF without routing through LibreOffice", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-convert-pptx-pdf-"));
  try {
    await fs.writeFile(join(root, "deck.pptx"), "PK\u0003\u0004 fake pptx payload");
    const python3 = await writeExecutableFixture(root, "fake-python3.cjs", [
      "#!/usr/bin/env node",
      "const fs = require('node:fs');",
      "const [, , mode, script, input, output] = process.argv;",
      "if (mode !== '-c' || !script.includes('python-pptx') && !script.includes('from pptx import Presentation')) process.exit(2);",
      "if (!fs.existsSync(input)) process.exit(3);",
      "fs.writeFileSync(output, '%PDF-1.4\\n% pptx renderer\\n%%EOF\\n');",
      "",
    ].join("\n"));
    const soffice = await writeExecutableFixture(root, "fake-soffice.cjs", [
      "#!/usr/bin/env node",
      "process.stderr.write('LibreOffice must not be invoked for PPTX PDF conversion');",
      "process.exit(9);",
      "",
    ].join("\n"));
    const executor = new ComputerExecutor(root, { executableAliases: { python3, soffice } });
    const registry = new ToolRegistry(createCoreTools({ executor }));
    const allowed = registry.materialize(grant(["convert_artifact", "verify_artifact_acceptance"]));
    const definition = allowed.definitions.find((tool) => tool.name === "convert_artifact");
    assert.match(definition?.description ?? "", /PPTX sources currently support PDF output/);
    const prepared = allowed.prepare({
      id: "convert-pptx",
      name: "convert_artifact",
      arguments: {
        inputPath: "deck.pptx",
        outputPath: "deliverables/deck.pdf",
        targetFormat: "pdf",
      },
    });
    const result = await prepared.tool.execute(grantContext(["convert_artifact", "verify_artifact_acceptance"]), prepared.input) as {
      schema: string;
      source: { format: string };
      output: { path: string; format: string; mimeType: string };
      engine: string;
      commands: Array<{ engine: string; exitCode: number | null }>;
      artifactReceipt: { operation: { conversionEngine: string; sourceFormat: string; targetFormat: string } };
    };

    assert.equal(result.schema, "agentloop.artifactConversion/v1");
    assert.equal(result.source.format, "pptx");
    assert.equal(result.output.path, "deliverables/deck.pdf");
    assert.equal(result.output.format, "pdf");
    assert.equal(result.output.mimeType, "application/pdf");
    assert.equal(result.engine, "python-pptx-reportlab");
    assert.deepEqual(result.commands.map((command) => [command.engine, command.exitCode]), [
      ["python-pptx-reportlab", 0],
    ]);
    assert.equal(result.artifactReceipt.operation.conversionEngine, "python-pptx-reportlab");
    assert.equal(result.artifactReceipt.operation.sourceFormat, "pptx");
    assert.equal(result.artifactReceipt.operation.targetFormat, "pdf");
    assert.match(await fs.readFile(join(root, "deliverables", "deck.pdf"), "utf8"), /^%PDF-1\.4/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("convert_artifact rejects unsupported PPTX target formats before spawning a converter", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-convert-pptx-target-"));
  try {
    await fs.writeFile(join(root, "deck.pptx"), "PK\u0003\u0004 fake pptx payload");
    const executor = new ComputerExecutor(root);
    const registry = new ToolRegistry(createCoreTools({ executor }));
    const allowed = registry.materialize(grant(["convert_artifact"]));
    const prepared = allowed.prepare({
      id: "convert-pptx-html",
      name: "convert_artifact",
      arguments: {
        inputPath: "deck.pptx",
        outputPath: "deck.html",
        targetFormat: "html",
      },
    });
    await assert.rejects(
      () => prepared.tool.execute(grantContext(["convert_artifact"]), prepared.input),
      (error: unknown) => hasCode(error, "BAD_REQUEST")
        && String((error as Error).message).includes("pptx source format currently supports only pdf target format"),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("convert_artifact falls back to lightweight ReportLab PDF generation when WeasyPrint fails", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-convert-reportlab-fallback-"));
  try {
    await fs.writeFile(join(root, "report.md"), "# 上海虹桥站\n\n| 指标 | 结果 |\n| --- | --- |\n| 总分 | 7.46 |\n");
    const pandoc = await writeExecutableFixture(root, "fake-pandoc.cjs", [
      "#!/usr/bin/env node",
      "const fs = require('node:fs');",
      "const args = process.argv.slice(2);",
      "const output = args[args.indexOf('--output') + 1];",
      "const input = args[args.indexOf('--output') - 1];",
      "const source = fs.readFileSync(input, 'utf8');",
      "fs.writeFileSync(output, '<!doctype html><title>Converted</title><main>' + source + '</main>');",
      "",
    ].join("\n"));
    const weasyprint = await writeExecutableFixture(root, "fake-weasyprint.cjs", [
      "#!/usr/bin/env node",
      "process.stderr.write('missing pango');",
      "process.exit(1);",
      "",
    ].join("\n"));
    const python3 = await writeExecutableFixture(root, "fake-python3.cjs", [
      "#!/usr/bin/env node",
      "const fs = require('node:fs');",
      "const [, , mode, script, input, output, sourceFormat, fontPath] = process.argv;",
      "if (mode !== '-c' || !script.includes('AgentLoopNotoSansSC') || sourceFormat !== 'html' || !fontPath.endsWith('.NotoSansSC.ttf') || !fs.existsSync(fontPath)) process.exit(2);",
      "const html = fs.readFileSync(input, 'utf8');",
      "fs.writeFileSync(output, '%PDF-1.4\\n% reportlab fallback ' + Buffer.byteLength(html) + '\\n%%EOF\\n');",
      "",
    ].join("\n"));
    const executor = new ComputerExecutor(root, { executableAliases: { pandoc, weasyprint, python3 } });
    const registry = new ToolRegistry(createCoreTools({ executor }));
    const allowed = registry.materialize(grant(["convert_artifact", "verify_artifact_acceptance"]));
    const prepared = allowed.prepare({
      id: "convert-report",
      name: "convert_artifact",
      arguments: {
        inputPath: "report.md",
        outputPath: "deliverables/report.pdf",
        targetFormat: "pdf",
      },
    });
    const result = await prepared.tool.execute(grantContext(["convert_artifact", "verify_artifact_acceptance"]), prepared.input) as {
      schema: string;
      output: { path: string; format: string; bytes: number };
      engine: string;
      commands: Array<{ engine: string; exitCode: number | null }>;
      artifactReceipt: {
        artifact: { path: string; artifactKind: string; bytes: number };
        evidenceKinds: { satisfied: string[]; caveated: string[]; failed: string[] };
        operation: { conversionEngine: string; targetFormat: string };
      };
    };

    assert.equal(result.schema, "agentloop.artifactConversion/v1");
    assert.equal(result.output.path, "deliverables/report.pdf");
    assert.equal(result.output.format, "pdf");
    assert.equal(result.engine, "pandoc+weasyprint+reportlab-fallback");
    assert.deepEqual(result.commands.map((command) => [command.engine, command.exitCode]), [
      ["pandoc", 0],
      ["weasyprint", 1],
      ["reportlab-fallback", 0],
    ]);
    assert.equal(result.artifactReceipt.artifact.path, "deliverables/report.pdf");
    assert.equal(result.artifactReceipt.artifact.artifactKind, "pdf");
    assert.equal(result.artifactReceipt.operation.conversionEngine, "pandoc+weasyprint+reportlab-fallback");
    assert.equal(result.artifactReceipt.operation.targetFormat, "pdf");
    assert.equal(result.artifactReceipt.evidenceKinds.satisfied.includes("artifact_path"), true);
    assert.equal(result.artifactReceipt.evidenceKinds.satisfied.includes("format_matches_request"), true);
    assert.match(await fs.readFile(join(root, "deliverables", "report.pdf"), "utf8"), /^%PDF-1\.4/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("convert_artifact validates source and target paths before spawning converters", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-convert-validate-"));
  try {
    await fs.writeFile(join(root, "report.md"), "# Report\n");
    const executor = new ComputerExecutor(root);
    const registry = new ToolRegistry(createCoreTools({ executor }));
    const allowed = registry.materialize(grant(["convert_artifact"]));

    assert.throws(
      () => allowed.prepare({
        id: "bad-extension",
        name: "convert_artifact",
        arguments: { inputPath: "report.md", outputPath: "report.html", targetFormat: "pdf" },
      }),
      (error: unknown) => hasCode(error, "BAD_REQUEST")
        && String((error as Error).message).includes("outputPath extension"),
    );

    assert.throws(
      () => allowed.prepare({
        id: "raw-markdown-is-not-an-artifact",
        name: "convert_artifact",
        arguments: {
          markdown: "# Report",
          outputPath: "report.pdf",
          targetFormat: "pdf",
        },
      }),
      (error: unknown) => hasCode(error, "BAD_REQUEST")
        && String((error as Error).message).includes("inputPath must be a string"),
    );

    const outside = allowed.prepare({
      id: "outside-source",
      name: "convert_artifact",
      arguments: { inputPath: "../report.md", outputPath: "report.pdf", targetFormat: "pdf" },
    });
    await assert.rejects(
      () => outside.tool.execute(grantContext(["convert_artifact"]), outside.input),
      (error: unknown) => hasCode(error, "FORBIDDEN"),
    );

    const samePath = allowed.prepare({
      id: "same-path",
      name: "convert_artifact",
      arguments: { inputPath: "report.md", outputPath: "report.md", targetFormat: "markdown" },
    });
    await assert.rejects(
      () => samePath.tool.execute(grantContext(["convert_artifact"]), samePath.input),
      (error: unknown) => hasCode(error, "BAD_REQUEST")
        && String((error as Error).message).includes("different from inputPath"),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_write_file remains the general HTML delivery path", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-html-write-"));
  try {
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["computer_write_file", "verify_artifact_acceptance"]));
    assert.equal(allowed.definitions.some((tool) => tool.name === "materialize_paginated_html"), false);
    const write = allowed.prepare({
      id: "write-deck",
      name: "computer_write_file",
      arguments: { path: "deliverables/deck.html", content: "<!doctype html><section class=\"slide\"><h1>Deck</h1></section>" },
    });
    const result = await write.tool.execute(grantContext(["computer_write_file", "verify_artifact_acceptance"]), write.input) as { artifactReceipt: { sourceTool: string } };
    assert.equal(result.artifactReceipt.sourceTool, "computer_write_file");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("verify_artifact_acceptance records aggregate HTML-PPT evidence and renderer caveats", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-html-"));
  try {
    const html = [
      "<!doctype html>",
      "<html><head><title>Deck</title></head><body>",
      "<main>",
      "<section class=\"slide active\"><h1>Intro</h1></section>",
      "<section class=\"slide\"><h1>Details</h1></section>",
      "</main>",
      "<button aria-label=\"Previous slide\">Prev</button>",
      "<button aria-label=\"Next slide\" data-action=\"next\">Next</button>",
      "<script>",
      "let currentSlide = 0;",
      "function nextSlide(){ currentSlide += 1; }",
      "window.addEventListener('keydown', event => { if (event.key === 'ArrowRight') nextSlide(); });",
      "</script>",
      "</body></html>",
    ].join("\n");
    await fs.mkdir(join(root, "deliverables"), { recursive: true });
    await fs.writeFile(join(root, "deliverables", "deck.html"), html);
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["verify_artifact_acceptance"]));
    const definition = allowed.definitions.find((tool) => tool.name === "verify_artifact_acceptance");
    assert.match(definition?.description ?? "", /aggregate artifact acceptance evidence/);
    assert.match(definition?.description ?? "", /skipped_unavailable/);
    const prepared = allowed.prepare({
      id: "accept-html-ppt",
      name: "verify_artifact_acceptance",
      arguments: { artifactPath: "deliverables/deck.html", profileId: "html_ppt" },
    });

    const result = await prepared.tool.execute(grantContext(["verify_artifact_acceptance"]), prepared.input) as {
      schema: string;
      verdict: string;
      artifact: { path: string; bytes: number; sha256: string; kind: string; profileId: string };
      evidenceKinds: { satisfied: string[]; caveated: string[]; failed: string[] };
      checks: Array<{ id: string; status: string; evidence: Record<string, unknown>; diagnostics?: string }>;
      caveats: string[];
    };

    assert.equal(result.schema, "agentloop.artifactAcceptance/v1");
    assert.equal(result.verdict, "caveated");
    assert.equal(result.artifact.path, "deliverables/deck.html");
    assert.equal(result.artifact.kind, "html_ppt");
    assert.equal(result.artifact.profileId, "html_ppt");
    assert.equal(result.artifact.bytes, Buffer.byteLength(html));
    assert.equal(result.artifact.sha256, createHash("sha256").update(html).digest("hex"));
    assert.deepEqual(result.evidenceKinds.failed, []);
    assert.ok(result.evidenceKinds.satisfied.includes("artifact_acceptance"));
    assert.ok(result.evidenceKinds.satisfied.includes("artifact_openable"));
    assert.ok(result.evidenceKinds.satisfied.includes("format_matches_request"));
    assert.ok(result.evidenceKinds.caveated.includes("basic_navigation"));
    assert.ok(result.evidenceKinds.caveated.includes("explicit_caveats"));
    assert.equal(check(result, "slide_structure")?.status, "passed");
    assert.deepEqual(check(result, "slide_structure")?.evidence.slideCount, 2);
    assert.equal(check(result, "static_navigation_signals")?.status, "passed");
    assert.equal(check(result, "basic_navigation")?.status, "skipped_unavailable");
    assert.match(result.caveats.join("\n"), /Browser-rendered navigation was not executed/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("HTML acceptance rejects CSS appended after a closed document without confusing embedded end-tag text", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-html-document-boundary-"));
  try {
    const service = new ArtifactAcceptanceService();
    const executor = new ComputerExecutor(root);
    const prefix = '<!doctype html><html><head><style>.nav{display:flex}</style></head><body></body></html>';
    const css = '\n.hero{display:grid}\n';
    const body = '<main class="hero">Portal</main><script>const endTag = "</html>";</script>';
    await fs.writeFile(join(root, "broken.html"), prefix + css + '</style></head><body>' + body + '</body></html>');
    const broken = await service.verify(executor, { artifactPath: "broken.html" });
    assert.equal(broken.verdict, "rejected");
    assert.ok(broken.evidenceKinds.failed.includes("artifact_acceptance"));
    assert.ok(broken.evidenceKinds.failed.includes("format_matches_request"));
    assert.equal(check(broken, "html_document_boundary")?.status, "failed");
    assert.equal(check(broken, "html_document_boundary")?.evidence.documentEndLine, 1);
    assert.equal(check(broken, "html_document_boundary")?.evidence.firstTrailingContentLine, 1);
    assert.match(check(broken, "html_document_boundary")?.diagnostics ?? "", /appended after/);
    const valid = '<!doctype html><html><head><style>.hero{display:grid}</style></head><body>' + body
      + '<div title="</html>">End</div><textarea></html></textarea></body></html>\n<!-- trailing comment: </html> -->';
    await fs.writeFile(join(root, "valid.html"), valid);
    const accepted = await service.verify(executor, { artifactPath: "valid.html" });
    assert.notEqual(accepted.verdict, "rejected");
    assert.equal(check(accepted, "html_document_boundary")?.status, "passed");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("verify_artifact_acceptance rejects HTML with invalid inline script syntax", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-html-script-"));
  try {
    await fs.writeFile(join(root, "report.html"), [
      "<!doctype html>",
      "<html><body>",
      "<main><div id=\"kpi-row\"></div><table><tbody id=\"table-body\"></tbody></table></main>",
      "<script>",
      "const RAW_DATA = [{ n: 1, title: 'Project' }];",
      "{n:2,title:'Duplicate tail'},",
      "document.getElementById('table-body').innerHTML = RAW_DATA.map(row => '<tr><td>' + row.title + '</td></tr>').join('');",
      "</script>",
      "</body></html>",
    ].join("\n"));
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["verify_artifact_acceptance"]));
    const prepared = allowed.prepare({
      id: "accept-invalid-html-script",
      name: "verify_artifact_acceptance",
      arguments: { artifactPath: "report.html", profileId: "html" },
    });

    const result = await prepared.tool.execute(grantContext(["verify_artifact_acceptance"]), prepared.input) as {
      verdict: string;
      evidenceKinds: { satisfied: string[]; failed: string[] };
      checks: Array<{ id: string; status: string; evidence: Record<string, unknown> }>;
    };

    assert.equal(result.verdict, "rejected");
    assert.ok(result.evidenceKinds.failed.includes("artifact_acceptance"));
    assert.ok(result.evidenceKinds.failed.includes("artifact_openable"));
    assert.equal(check(result, "inline_script_syntax")?.status, "failed");
    assert.match(String(check(result, "inline_script_syntax")?.evidence.diagnostics ?? ""), /Unexpected token/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("verify_artifact_acceptance accepts bounded human-readable check descriptions", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-checks-"));
  try {
    const html = [
      "<!doctype html>",
      "<html><head><title>Portal</title></head><body>",
      "<main><form><input aria-label=\"Email\"><button>Sign in</button></form></main>",
      "</body></html>",
    ].join("\n");
    await fs.writeFile(join(root, "portal.html"), html);
    const longCheck = [
      "single-page login portal renders the concrete product identity in the first viewport,",
      "keeps the sign-in form visible without overlapping controls, and preserves enough",
      "semantic markup for deterministic local acceptance before any browser provider runs",
    ].join(" ");
    assert.ok(longCheck.length > 128);

    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["verify_artifact_acceptance"]));
    const prepared = allowed.prepare({
      id: "accept-html-with-check-descriptions",
      name: "verify_artifact_acceptance",
      arguments: { artifactPath: "portal.html", profileId: "html", checks: [longCheck] },
    });

    const result = await prepared.tool.execute(grantContext(["verify_artifact_acceptance"]), prepared.input) as {
      verdict: string;
      requestedChecks?: string[];
    };

    assert.notEqual(result.verdict, "rejected");
    assert.deepEqual(result.requestedChecks, [longCheck]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("verify_artifact_acceptance does not mistake next-week content for a navigation requirement", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-next-week-"));
  try {
    await fs.writeFile(join(root, "weekly-report.html"), [
      "<!doctype html>",
      "<html><head><title>Weekly report</title></head><body>",
      "<main><h1>Weekly report</h1><section><h2>Next-week plan</h2></section></main>",
      "</body></html>",
    ].join("\n"));
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["verify_artifact_acceptance"]));
    const prepared = allowed.prepare({
      id: "accept-weekly-report",
      name: "verify_artifact_acceptance",
      arguments: {
        artifactPath: "weekly-report.html",
        profileId: "html",
        checks: ["Contains weekly report sections including the next-week plan"],
      },
    });

    const result = await prepared.tool.execute(grantContext(["verify_artifact_acceptance"]), prepared.input) as {
      verdict: string;
      evidenceKinds: { satisfied: string[]; caveated: string[]; failed: string[] };
      checks: Array<{ id: string; status: string }>;
    };

    assert.equal(result.verdict, "caveated");
    assert.ok(result.evidenceKinds.satisfied.includes("artifact_acceptance"));
    assert.equal(result.evidenceKinds.failed.includes("artifact_acceptance"), false);
    assert.equal(check(result, "basic_navigation"), undefined);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("verify_artifact_acceptance accepts ordinary in-page anchor navigation for HTML", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-anchor-nav-"));
  try {
    await fs.writeFile(join(root, "portal.html"), [
      "<!doctype html>",
      "<html><head><title>Portal</title></head><body>",
      "<nav><a href=\"#about\">About</a><a href=\"#products\">Products</a><a href=\"#careers\">Careers</a></nav>",
      "<main><section id=\"about\"><h1>About</h1></section><section id=\"products\"><h2>Products</h2></section><section id=\"careers\"><h2>Careers</h2></section></main>",
      "<footer><a href=\"#\">News</a></footer>",
      "</body></html>",
    ].join("\n"));
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["verify_artifact_acceptance"]));
    const prepared = allowed.prepare({
      id: "accept-portal-anchor-nav",
      name: "verify_artifact_acceptance",
      arguments: {
        artifactPath: "portal.html",
        profileId: "html",
        checks: ["页面含基本导航"],
      },
    });

    const result = await prepared.tool.execute(grantContext(["verify_artifact_acceptance"]), prepared.input) as {
      verdict: string;
      evidenceKinds: { satisfied: string[]; caveated: string[]; failed: string[] };
      checks: Array<{ id: string; status: string; evidence: Record<string, unknown> }>;
    };

    assert.notEqual(result.verdict, "rejected");
    assert.ok(result.evidenceKinds.satisfied.includes("basic_navigation"));
    assert.equal(result.evidenceKinds.failed.includes("basic_navigation"), false);
    assert.equal(check(result, "basic_navigation")?.status, "passed");
    assert.deepEqual(check(result, "basic_navigation")?.evidence.signals, ["anchor_navigation"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("verify_artifact_acceptance verifies self-contained HTML when requested", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-self-contained-"));
  try {
    await fs.writeFile(join(root, "portal.html"), [
      "<!doctype html>",
      "<html><head><title>Portal</title><style>body{font-family:sans-serif}</style></head><body>",
      "<nav><a href=\"#products\">Products</a><a href=\"#careers\">Careers</a></nav>",
      "<main><section id=\"products\">Products</section><section id=\"careers\">Careers</section></main>",
      "<script>document.documentElement.dataset.ready='true';</script>",
      "</body></html>",
    ].join("\n"));
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["verify_artifact_acceptance"]));
    const prepared = allowed.prepare({
      id: "accept-self-contained-html",
      name: "verify_artifact_acceptance",
      arguments: {
        artifactPath: "portal.html",
        profileId: "html",
        checks: ["所有CSS和JS均内联无外部CDN依赖"],
      },
    });

    const result = await prepared.tool.execute(grantContext(["verify_artifact_acceptance"]), prepared.input) as {
      verdict: string;
      evidenceKinds: { failed: string[] };
      checks: Array<{ id: string; status: string; evidence: Record<string, unknown> }>;
    };

    assert.notEqual(result.verdict, "rejected");
    assert.deepEqual(result.evidenceKinds.failed, []);
    assert.equal(check(result, "self_contained_resources")?.status, "passed");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("verify_artifact_acceptance rejects external HTML resources when self-contained output is requested", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-external-resource-"));
  try {
    await fs.writeFile(join(root, "portal.html"), [
      "<!doctype html>",
      "<html><head><title>Portal</title><script src=\"https://cdn.example/app.js\"></script></head><body>",
      "<main><h1>Portal</h1></main>",
      "</body></html>",
    ].join("\n"));
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["verify_artifact_acceptance"]));
    const prepared = allowed.prepare({
      id: "reject-external-html",
      name: "verify_artifact_acceptance",
      arguments: {
        artifactPath: "portal.html",
        profileId: "html",
        checks: ["No external CDN dependencies"],
      },
    });

    const result = await prepared.tool.execute(grantContext(["verify_artifact_acceptance"]), prepared.input) as {
      verdict: string;
      evidenceKinds: { failed: string[] };
      checks: Array<{ id: string; status: string; evidence: Record<string, unknown> }>;
    };

    assert.equal(result.verdict, "rejected");
    assert.ok(result.evidenceKinds.failed.includes("artifact_acceptance"));
    assert.equal(check(result, "self_contained_resources")?.status, "failed");
    assert.deepEqual(check(result, "self_contained_resources")?.evidence.externalResources, ["external_script_src"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("verify_artifact_acceptance merges injected provider checks into the aggregate evidence", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-provider-"));
  try {
    const html = [
      "<!doctype html>",
      "<html><body>",
      "<section class=\"slide active\"><h1>One</h1></section>",
      "<section class=\"slide\"><h1>Two</h1></section>",
      "<button id=\"prev\" aria-label=\"Previous slide\">Prev</button>",
      "<button id=\"next\" aria-label=\"Next slide\">Next</button>",
      "<script>document.addEventListener('keydown', event => history.replaceState(null,'','#2'));</script>",
      "</body></html>",
    ].join("\n");
    await fs.writeFile(join(root, "deck.html"), html);
    const seenProfiles: string[] = [];
    const provider: ArtifactAcceptanceProvider = {
      id: "test-browser-provider",
      supports: (query) => {
        seenProfiles.push(query.profileId);
        return query.profileId === "html_ppt";
      },
      verify: async (request) => ({
        providerId: "test-browser-provider",
        diagnostics: [`verified ${request.artifact.path}`],
        checks: [
          {
            id: "basic_navigation",
            status: "passed",
            evidence: {
              mode: "provider_browser_interaction",
              key: "ArrowRight",
              beforeHash: "#1",
              afterHash: "#2",
            },
          },
          {
            id: "rendered_interaction",
            status: "passed",
            evidence: {
              viewport: { width: 1280, height: 720 },
              screenshotPath: ".acceptance/deck.png",
            },
          },
        ],
      }),
    };
    const service = new ArtifactAcceptanceService({ providers: [provider] });
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root), undefined, service));
    const allowed = registry.materialize(grant(["verify_artifact_acceptance"]));
    const prepared = allowed.prepare({
      id: "accept-html-ppt-provider",
      name: "verify_artifact_acceptance",
      arguments: { artifactPath: "deck.html", profileId: "html_ppt" },
    });

    const result = await prepared.tool.execute(grantContext(["verify_artifact_acceptance"]), prepared.input) as {
      verdict: string;
      evidenceKinds: { satisfied: string[]; caveated: string[]; failed: string[] };
      checks: Array<{ id: string; status: string; evidence: Record<string, unknown>; diagnostics?: string }>;
      caveats: string[];
    };

    assert.deepEqual(seenProfiles, ["html_ppt"]);
    assert.equal(result.verdict, "accepted");
    assert.deepEqual(result.caveats, []);
    assert.ok(result.evidenceKinds.satisfied.includes("artifact_acceptance"));
    assert.ok(result.evidenceKinds.satisfied.includes("basic_navigation"));
    assert.equal(result.evidenceKinds.caveated.includes("basic_navigation"), false);
    assert.equal(check(result, "basic_navigation")?.status, "passed");
    assert.equal(check(result, "basic_navigation")?.evidence.providerId, "test-browser-provider");
    assert.equal(check(result, "rendered_interaction")?.status, "passed");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("verify_artifact_acceptance accepts Playwright provider evidence when injected", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-playwright-"));
  try {
    await fs.writeFile(join(root, "deck.html"), [
      "<!doctype html>",
      "<html><body>",
      "<section class=\"slide active\"><h1>One</h1></section>",
      "<section class=\"slide\"><h1>Two</h1></section>",
      "<button aria-label=\"Next slide\">Next</button>",
      "<script>document.addEventListener('keydown', () => location.hash = '#2');</script>",
      "</body></html>",
    ].join("\n"));
    const screenshot = Buffer.from("fake-png");
    let navigated = false;
    const provider = createPlaywrightArtifactAcceptanceProvider({
      moduleLoader: (async () => ({
        chromium: {
          launch: async () => ({
            newPage: async () => ({
              goto: async () => undefined,
              waitForLoadState: async () => undefined,
              waitForTimeout: async () => undefined,
              screenshot: async (options: { path: string }) => {
                await fs.writeFile(options.path, screenshot);
                return screenshot;
              },
              evaluate: async () => renderedState(navigated),
              keyboard: {
                press: async () => {
                  navigated = true;
                },
              },
            }),
            close: async () => undefined,
          }),
        },
      })) as unknown as NonNullable<Parameters<typeof createPlaywrightArtifactAcceptanceProvider>[0]>["moduleLoader"],
    });
    const service = new ArtifactAcceptanceService({ providers: [provider] });
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root), undefined, service));
    const allowed = registry.materialize(grant(["verify_artifact_acceptance"]));
    const prepared = allowed.prepare({
      id: "accept-html-ppt-playwright",
      name: "verify_artifact_acceptance",
      arguments: { artifactPath: "deck.html", profileId: "html_ppt" },
    });

    const result = await prepared.tool.execute(grantContext(["verify_artifact_acceptance"]), prepared.input) as {
      verdict: string;
      evidenceKinds: { satisfied: string[]; caveated: string[]; failed: string[] };
      checks: Array<{ id: string; status: string; evidence: Record<string, unknown> }>;
      caveats: string[];
    };

    assert.equal(result.verdict, "accepted");
    assert.deepEqual(result.caveats, []);
    assert.ok(result.evidenceKinds.satisfied.includes("basic_navigation"));
    assert.equal(check(result, "basic_navigation")?.status, "passed");
    assert.equal(check(result, "basic_navigation")?.evidence.mode, "playwright_chromium");
    assert.equal(check(result, "rendered_interaction")?.status, "passed");
    assert.match(String(check(result, "rendered_interaction")?.evidence.screenshotPath), /^\.agentloop\/acceptance-artifacts\/html_ppt-/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("verify_artifact_acceptance keeps Playwright runtime absence as an explicit caveat", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-playwright-missing-"));
  try {
    await fs.writeFile(join(root, "deck.html"), [
      "<!doctype html>",
      "<html><body>",
      "<section class=\"slide\"><h1>One</h1></section>",
      "<button aria-label=\"Next slide\">Next</button>",
      "</body></html>",
    ].join("\n"));
    const provider = createPlaywrightArtifactAcceptanceProvider({
      moduleLoader: async () => {
        throw new Error("playwright module is not installed");
      },
    });
    const service = new ArtifactAcceptanceService({ providers: [provider] });
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root), undefined, service));
    const allowed = registry.materialize(grant(["verify_artifact_acceptance"]));
    const prepared = allowed.prepare({
      id: "accept-html-ppt-playwright-missing",
      name: "verify_artifact_acceptance",
      arguments: { artifactPath: "deck.html", profileId: "html_ppt" },
    });

    const result = await prepared.tool.execute(grantContext(["verify_artifact_acceptance"]), prepared.input) as {
      verdict: string;
      checks: Array<{ id: string; status: string; evidence: Record<string, unknown>; diagnostics?: string }>;
      caveats: string[];
    };

    assert.equal(result.verdict, "caveated");
    assert.equal(check(result, "basic_navigation")?.status, "skipped_unavailable");
    assert.equal(check(result, "rendered_interaction")?.status, "skipped_unavailable");
    assert.match(result.caveats.join("\n"), /playwright module is not installed/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("verify_artifact_acceptance decodes image dimensions through the local image profile", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-image-"));
  try {
    await fs.writeFile(join(root, "pixel.png"), Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAADZSiLoAAAAD0lEQVR42mP8z8AARLJAgAEAGf0EA/hL4dIAAAAASUVORK5CYII=",
      "base64",
    ));
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["verify_artifact_acceptance"]));
    const prepared = allowed.prepare({
      id: "accept-image",
      name: "verify_artifact_acceptance",
      arguments: { artifactPath: "pixel.png", artifactKind: "image" },
    });

    const result = await prepared.tool.execute(grantContext(["verify_artifact_acceptance"]), prepared.input) as {
      verdict: string;
      evidenceKinds: { satisfied: string[]; caveated: string[]; failed: string[] };
      checks: Array<{ id: string; status: string; evidence: Record<string, unknown> }>;
    };

    assert.equal(result.verdict, "accepted");
    assert.equal(result.evidenceKinds.caveated.includes("explicit_caveats"), false);
    assert.equal(check(result, "artifact_openable")?.status, "passed");
    assert.equal(check(result, "artifact_openable")?.evidence.mode, "image_decoder");
    assert.equal(check(result, "rendered_open")?.status, "passed");
    assert.equal(check(result, "rendered_open")?.evidence.width, 2);
    assert.equal(check(result, "rendered_open")?.evidence.height, 3);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("verify_artifact_acceptance validates WAV headers and audio metadata", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-wav-"));
  try {
    const wav = Buffer.alloc(48);
    wav.write("RIFF", 0, "ascii");
    wav.writeUInt32LE(40, 4);
    wav.write("WAVEfmt ", 8, "ascii");
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8_000, 24);
    wav.writeUInt32LE(16_000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36, "ascii");
    wav.writeUInt32LE(4, 40);
    wav.writeInt16LE(0, 44);
    wav.writeInt16LE(0, 46);
    await fs.writeFile(join(root, "tone.wav"), wav);
    const result = await new ArtifactAcceptanceService().verify(new ComputerExecutor(root), { artifactPath: "tone.wav" });

    assert.equal(result.artifact.kind, "audio");
    assert.equal(result.artifact.profileId, "audio");
    assert.equal(result.verdict, "accepted");
    assert.equal(check(result, "format_matches_request")?.status, "passed");
    assert.equal(check(result, "artifact_openable")?.evidence.mode, "wav_header");
    assert.equal(check(result, "artifact_openable")?.evidence.sampleRate, 8_000);
    assert.equal(check(result, "artifact_openable")?.evidence.durationSeconds, 0.00025);

    await fs.writeFile(join(root, "broken.wav"), Buffer.from("not a wav"));
    const invalid = await new ArtifactAcceptanceService().verify(new ComputerExecutor(root), { artifactPath: "broken.wav" });
    assert.equal(invalid.verdict, "rejected");
    assert.equal(check(invalid, "format_matches_request")?.status, "failed");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("verify_artifact_acceptance accepts a valid large WAV from a truncated profile inspection", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-large-wav-"));
  try {
    const path = join(root, "large.wav");
    const declaredDataBytes = 20_000_056;
    const header = Buffer.alloc(44);
    header.write("RIFF", 0, "ascii");
    header.writeUInt32LE(36 + declaredDataBytes, 4);
    header.write("WAVEfmt ", 8, "ascii");
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(2, 22);
    header.writeUInt32LE(44_100, 24);
    header.writeUInt32LE(176_400, 28);
    header.writeUInt16LE(4, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36, "ascii");
    header.writeUInt32LE(declaredDataBytes, 40);
    await fs.writeFile(path, header);
    await fs.truncate(path, 44 + declaredDataBytes);

    const result = await new ArtifactAcceptanceService().verify(new ComputerExecutor(root), { artifactPath: "large.wav" });

    assert.equal(result.artifact.inspectionTruncated, true);
    assert.equal(result.verdict, "accepted");
    assert.equal(check(result, "format_matches_request")?.status, "passed");
    assert.equal(check(result, "artifact_openable")?.status, "passed");
    assert.equal(check(result, "artifact_openable")?.evidence.frameCount, declaredDataBytes / 4);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("verify_artifact_acceptance recognizes MP3 as audio rather than a generic file", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-mp3-"));
  try {
    // A valid MPEG-1 Layer III frame header. The acceptance profile validates
    // the container/frame structure; actual listening quality is a separate QA concern.
    await fs.writeFile(join(root, "tone.mp3"), Buffer.from([0xff, 0xfb, 0x90, 0x64, 0, 0, 0, 0]));
    const result = await new ArtifactAcceptanceService().verify(new ComputerExecutor(root), { artifactPath: "tone.mp3" });

    assert.equal(result.artifact.kind, "audio");
    assert.equal(result.artifact.profileId, "audio");
    assert.equal(result.verdict, "accepted");
    assert.equal(check(result, "format_matches_request")?.status, "passed");
    assert.equal(check(result, "artifact_openable")?.evidence.mode, "mpeg_audio_frame");

    await fs.writeFile(join(root, "broken.mp3"), Buffer.from("not an mp3"));
    const invalid = await new ArtifactAcceptanceService().verify(new ComputerExecutor(root), { artifactPath: "broken.mp3" });
    assert.equal(invalid.artifact.kind, "audio");
    assert.equal(invalid.verdict, "rejected");
    assert.equal(check(invalid, "format_matches_request")?.status, "failed");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("verify_artifact_acceptance keeps every previewable audio container in the audio family", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-audio-family-"));
  try {
    const fixtures: readonly [string, Buffer][] = [
      ["tone.aac", Buffer.from([0xff, 0xf1, 0x50, 0x80, 0, 0x1f, 0xfc])],
      ["tone.flac", Buffer.from("fLaC\0\0\0\0")],
      ["tone.m4a", Buffer.from([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20])],
      ["tone.oga", Buffer.from("OggS\0\0\0\0")],
      ["tone.ogg", Buffer.from("OggS\0\0\0\0")],
      ["tone.opus", Buffer.from("OggS\0\0\0\0OpusHead")],
      ["tone.weba", Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0])],
    ];
    const service = new ArtifactAcceptanceService();
    const executor = new ComputerExecutor(root);
    for (const [path, content] of fixtures) {
      await fs.writeFile(join(root, path), content);
      const result = await service.verify(executor, { artifactPath: path });
      assert.equal(result.artifact.kind, "audio", path);
      assert.equal(result.verdict, "accepted", path);
      assert.equal(check(result, "format_matches_request")?.status, "passed", path);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("verify_artifact_acceptance classifies source files as code", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-code-"));
  try {
    for (const path of ["player.py", "App.tsx", "Player.java"]) {
      await fs.writeFile(join(root, path), "// source artifact\n");
    }
    const service = new ArtifactAcceptanceService();
    const executor = new ComputerExecutor(root);

    for (const artifactPath of ["player.py", "App.tsx", "Player.java"]) {
      const result = await service.verify(executor, { artifactPath });
      assert.equal(result.artifact.kind, "code", artifactPath);
      assert.equal(result.artifact.profileId, "code", artifactPath);
      assert.equal(result.verdict, "accepted", artifactPath);
      assert.equal(check(result, "format_matches_request")?.status, "passed", artifactPath);
      assert.equal(check(result, "artifact_openable")?.status, "passed", artifactPath);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("verify_artifact_acceptance validates OpenXML package structure through the same tool", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-xlsx-"));
  try {
    const workbook = storedZip([
      ["[Content_Types].xml", "<Types></Types>"],
      ["xl/workbook.xml", "<workbook></workbook>"],
      ["xl/worksheets/sheet1.xml", "<worksheet></worksheet>"],
    ]);
    await fs.writeFile(join(root, "workbook.xlsx"), workbook);
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["verify_artifact_acceptance"]));
    const prepared = allowed.prepare({
      id: "accept-xlsx",
      name: "verify_artifact_acceptance",
      arguments: { artifactPath: "workbook.xlsx", artifactKind: "xlsx" },
    });

    const result = await prepared.tool.execute(grantContext(["verify_artifact_acceptance"]), prepared.input) as {
      verdict: string;
      artifact: { kind: string; profileId: string; bytes: number; sha256: string };
      evidenceKinds: { satisfied: string[]; caveated: string[]; failed: string[] };
      checks: Array<{ id: string; status: string; evidence: Record<string, unknown> }>;
    };

    assert.equal(result.verdict, "caveated");
    assert.equal(result.artifact.kind, "xlsx");
    assert.equal(result.artifact.profileId, "xlsx");
    assert.equal(result.artifact.bytes, workbook.length);
    assert.equal(result.artifact.sha256, createHash("sha256").update(workbook).digest("hex"));
    assert.ok(result.evidenceKinds.satisfied.includes("artifact_acceptance"));
    assert.ok(result.evidenceKinds.satisfied.includes("artifact_openable"));
    assert.ok(result.evidenceKinds.caveated.includes("explicit_caveats"));
    assert.equal(check(result, "format_matches_request")?.status, "passed");
    assert.deepEqual(check(result, "artifact_openable")?.evidence.worksheetCount, 1);
    assert.equal(check(result, "rendered_open")?.status, "skipped_unavailable");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("verify_artifact_acceptance classifies DOC and DOCX as one Word format family", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-word-family-"));
  try {
    const legacyDoc = Buffer.alloc(1_024);
    Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(legacyDoc, 0);
    legacyDoc.writeUInt16LE(3, 26);
    legacyDoc.writeUInt16LE(0xfffe, 28);
    Buffer.from("WordDocument", "utf16le").copy(legacyDoc, 512);
    const openXmlDocx = storedZip([
      ["[Content_Types].xml", "<Types></Types>"],
      ["word/document.xml", "<w:document><w:body><w:p><w:r><w:t>Word family</w:t></w:r></w:p></w:body></w:document>"],
    ]);
    await fs.writeFile(join(root, "legacy.doc"), legacyDoc);
    await fs.writeFile(join(root, "modern.docx"), openXmlDocx);
    await fs.writeFile(join(root, "fake.doc"), "plain text with a DOC extension");

    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["verify_artifact_acceptance"]));
    const verify = async (artifactPath: string) => {
      const prepared = allowed.prepare({
        id: `accept-${artifactPath}`,
        name: "verify_artifact_acceptance",
        arguments: { artifactPath, artifactKind: "auto" },
      });
      return prepared.tool.execute(grantContext(["verify_artifact_acceptance"]), prepared.input) as Promise<{
        verdict: string;
        artifact: { kind: string; profileId: string };
        evidenceKinds: { satisfied: string[]; caveated: string[]; failed: string[] };
        checks: Array<{ id: string; status: string; evidence: Record<string, unknown> }>;
      }>;
    };

    const legacy = await verify("legacy.doc");
    const modern = await verify("modern.docx");
    const fake = await verify("fake.doc");

    for (const result of [legacy, modern]) {
      assert.equal(result.artifact.kind, "word");
      assert.equal(result.artifact.profileId, "word");
      assert.equal(result.verdict, "caveated");
      assert.ok(result.evidenceKinds.satisfied.includes("artifact_acceptance"));
      assert.ok(result.evidenceKinds.satisfied.includes("artifact_openable"));
      assert.ok(result.evidenceKinds.satisfied.includes("format_matches_request"));
      assert.equal(check(result, "format_matches_request")?.status, "passed");
      assert.equal(check(result, "artifact_openable")?.status, "passed");
      assert.equal(check(result, "rendered_open")?.status, "skipped_unavailable");
    }
    assert.equal(check(legacy, "format_matches_request")?.evidence.physicalFormat, "doc_compound_file");
    assert.equal(check(modern, "artifact_openable")?.evidence.mode, "openxml_package_structure");
    assert.equal(fake.artifact.kind, "word");
    assert.equal(fake.verdict, "rejected");
    assert.ok(fake.evidenceKinds.failed.includes("artifact_acceptance"));
    assert.ok(fake.evidenceKinds.failed.includes("artifact_openable"));
    assert.ok(fake.evidenceKinds.failed.includes("format_matches_request"));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("verify_artifact_acceptance records PPTX slide sequence as basic navigation evidence", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-pptx-navigation-"));
  try {
    const deck = storedZip([
      ["[Content_Types].xml", "<Types></Types>"],
      ["ppt/presentation.xml", "<p:presentation><p:sldIdLst><p:sldId id=\"256\"/><p:sldId id=\"257\"/></p:sldIdLst></p:presentation>"],
      ["ppt/slides/slide1.xml", "<p:sld></p:sld>"],
      ["ppt/slides/slide2.xml", "<p:sld></p:sld>"],
    ]);
    await fs.writeFile(join(root, "deck.pptx"), deck);
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["verify_artifact_acceptance"]));
    const prepared = allowed.prepare({
      id: "accept-pptx",
      name: "verify_artifact_acceptance",
      arguments: { artifactPath: "deck.pptx", artifactKind: "pptx" },
    });

    const result = await prepared.tool.execute(grantContext(["verify_artifact_acceptance"]), prepared.input) as {
      verdict: string;
      evidenceKinds: { satisfied: string[]; caveated: string[]; failed: string[] };
      checks: Array<{ id: string; status: string; evidence: Record<string, unknown> }>;
    };

    assert.equal(result.verdict, "caveated");
    assert.ok(result.evidenceKinds.satisfied.includes("basic_navigation"));
    assert.equal(result.evidenceKinds.caveated.includes("basic_navigation"), false);
    assert.equal(check(result, "basic_navigation")?.status, "passed");
    assert.equal(check(result, "basic_navigation")?.evidence.mode, "openxml_slide_sequence");
    assert.equal(check(result, "basic_navigation")?.evidence.slideCount, 2);
    assert.equal(check(result, "rendered_open")?.status, "skipped_unavailable");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("verify_artifact_acceptance rejects PDF text-layer markup leaks", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-pdf-markup-"));
  try {
    await fs.writeFile(join(root, "bad-formula.pdf"), [
      "%PDF-1.4",
      "1 0 obj << /Type /Catalog >> endobj",
      "2 0 obj << /Length 54 >> stream",
      "BT /F1 12 Tf 72 720 Td (<super>v</super>=<super>s</super>/t) Tj ET",
      "endstream endobj",
      "%%EOF",
    ].join("\n"));
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["verify_artifact_acceptance"]));
    const prepared = allowed.prepare({
      id: "accept-bad-pdf",
      name: "verify_artifact_acceptance",
      arguments: { artifactPath: "bad-formula.pdf", profileId: "pdf" },
    });

    const result = await prepared.tool.execute(grantContext(["verify_artifact_acceptance"]), prepared.input) as {
      verdict: string;
      evidenceKinds: { failed: string[] };
      checks: Array<{ id: string; status: string; evidence: Record<string, unknown> }>;
    };

    assert.equal(result.verdict, "rejected");
    assert.ok(result.evidenceKinds.failed.includes("artifact_acceptance"));
    assert.equal(check(result, "pdf_static_text_sanity")?.status, "failed");
    assert.deepEqual(check(result, "pdf_static_text_sanity")?.evidence.rawMarkupLeak, true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("verify_artifact_acceptance does not mistake a PDF Subtype dictionary for a sub tag", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-pdf-subtype-"));
  try {
    await fs.writeFile(join(root, "font.pdf"), [
      "%PDF-1.4",
      "1 0 obj <</Type /Font /Subtype /OpenType /Length 0>> endobj",
      "%%EOF",
    ].join("\n"));
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["verify_artifact_acceptance"]));
    const prepared = allowed.prepare({
      id: "accept-pdf-subtype",
      name: "verify_artifact_acceptance",
      arguments: { artifactPath: "font.pdf", profileId: "pdf" },
    });

    const result = await prepared.tool.execute(grantContext(["verify_artifact_acceptance"]), prepared.input) as {
      verdict: string;
      evidenceKinds: { failed: string[] };
      checks: Array<{ id: string; status: string; evidence: Record<string, unknown> }>;
    };

    assert.notEqual(result.verdict, "rejected");
    assert.deepEqual(result.evidenceKinds.failed, []);
    assert.equal(check(result, "pdf_static_text_sanity")?.status, "passed");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("verify_artifact_acceptance keeps structurally valid PDF evidence caveated without text leaks", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-pdf-ok-"));
  try {
    await fs.writeFile(join(root, "plain.pdf"), [
      "%PDF-1.4",
      "1 0 obj << /Type /Catalog >> endobj",
      "%%EOF",
    ].join("\n"));
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["verify_artifact_acceptance"]));
    const prepared = allowed.prepare({
      id: "accept-plain-pdf",
      name: "verify_artifact_acceptance",
      arguments: { artifactPath: "plain.pdf", profileId: "pdf" },
    });

    const result = await prepared.tool.execute(grantContext(["verify_artifact_acceptance"]), prepared.input) as {
      verdict: string;
      evidenceKinds: { failed: string[]; caveated: string[] };
      checks: Array<{ id: string; status: string; evidence: Record<string, unknown> }>;
    };

    assert.equal(result.verdict, "caveated");
    assert.deepEqual(result.evidenceKinds.failed, []);
    assert.ok(result.evidenceKinds.caveated.includes("explicit_caveats"));
    assert.equal(check(result, "pdf_static_text_sanity")?.status, "passed");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("verify_artifact_acceptance preserves workspace escape rejection", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-root-"));
  const outside = await fs.mkdtemp(join(tmpdir(), "agentloop-artifact-acceptance-outside-"));
  try {
    await fs.writeFile(join(outside, "secret.html"), "<!doctype html><html></html>");
    await fs.symlink(outside, join(root, "escape"));
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["verify_artifact_acceptance"]));
    const prepared = allowed.prepare({
      id: "accept-escape",
      name: "verify_artifact_acceptance",
      arguments: { artifactPath: "escape/secret.html", artifactKind: "html" },
    });

    await assert.rejects(
      () => prepared.tool.execute(grantContext(["verify_artifact_acceptance"]), prepared.input),
      (error: unknown) => hasCode(error, "FORBIDDEN"),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test("computer command execution uses an enforced timeout instead of an unbounded child process", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-timeout-"));
  try {
    const executor = new ComputerExecutor(root);
    const result = await executor.runCommand({
      command: "node",
      args: ["-e", "process.stdout.write('before timeout');setInterval(() => {}, 1000)"],
      cwd: ".",
      timeoutMs: 100,
    });
    assert.equal(result.timedOut, true);
    assert.equal(result.stdout, "before timeout");
    assert.equal(result.executionReceipt.startState, "started");
    assert.equal(result.workflowEvidenceReceipt, undefined);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_write_file reports an existing target as an actionable conflict", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-write-conflict-"));
  try {
    const executor = new ComputerExecutor(root);
    await fs.writeFile(join(root, "measure.py"), "original\n");
    await assert.rejects(
      () => executor.writeFile("measure.py", "replacement\n", false),
      (error: unknown) => hasCode(error, "CONFLICT")
        && error instanceof Error
        && error.message === "File already exists; set mode=\"overwrite\" to replace it",
    );
    assert.equal(await fs.readFile(join(root, "measure.py"), "utf8"), "original\n");
    await executor.writeFile("measure.py", "replacement\n", "overwrite");
    assert.equal(await fs.readFile(join(root, "measure.py"), "utf8"), "replacement\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_write_file appends chunks and receipts the final file state", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-write-append-"));
  try {
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["computer_write_file"]));
    const definition = allowed.definitions.find((tool) => tool.name === "computer_write_file");
    assert.match(definition?.description ?? "", /Use only mode for write behavior/);
    assert.match(definition?.description ?? "", /Append requires an existing file/);
    assert.match(definition?.description ?? "", /48000-character bound/);
    assert.match(definition?.description ?? "", /final file sha256/);
    const writeSchemaProperties = definition?.inputSchema.properties as Record<string, unknown> | undefined;
    assert.equal(writeSchemaProperties?.overwrite, undefined);
    assert.equal((writeSchemaProperties?.content as { maxLength?: number })?.maxLength, 48_000);
    assert.throws(
      () => allowed.prepare({
        id: "write-too-large",
        name: "computer_write_file",
        arguments: { path: "reports/large.md", content: "x".repeat(48_001), mode: "create" },
      }),
      /at most 48000 characters/u,
    );

    const first = allowed.prepare({
      id: "write-first",
      name: "computer_write_file",
      arguments: { path: "reports/large.md", content: "# Report\npart one\n", mode: "create" },
    });
    await first.tool.execute(grantContext(["computer_write_file"]), first.input);

    const second = allowed.prepare({
      id: "write-second",
      name: "computer_write_file",
      arguments: { path: "reports/large.md", content: "## Tail\npart two\n", mode: "append" },
    });
    const result = await second.tool.execute(grantContext(["computer_write_file"]), second.input) as {
      path: string;
      mode: string;
      writtenBytes: number;
      bytes: number;
      sha256: string;
      totalLines: number;
      artifactReceipt: {
        artifact: { path: string; bytes: number; sha256: string; totalLines: number };
        operation?: { mode?: string; writtenBytes?: number };
      };
    };

    const finalContent = "# Report\npart one\n## Tail\npart two\n";
    assert.equal(await fs.readFile(join(root, "reports", "large.md"), "utf8"), finalContent);
    assert.equal(result.path, "reports/large.md");
    assert.equal(result.mode, "append");
    assert.equal(result.writtenBytes, Buffer.byteLength("## Tail\npart two\n"));
    assert.equal(result.bytes, Buffer.byteLength(finalContent));
    assert.equal(result.sha256, createHash("sha256").update(finalContent).digest("hex"));
    assert.equal(result.totalLines, 4);
    assert.equal(result.artifactReceipt.artifact.path, "reports/large.md");
    assert.equal(result.artifactReceipt.artifact.bytes, result.bytes);
    assert.equal(result.artifactReceipt.artifact.sha256, result.sha256);
    assert.equal(result.artifactReceipt.artifact.totalLines, result.totalLines);
    assert.deepEqual(result.artifactReceipt.operation, {
      mode: "append",
      writtenBytes: Buffer.byteLength("## Tail\npart two\n"),
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_patch_file transactionally applies exact revision-bound hunks and receipts the patched artifact", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-patch-file-"));
  try {
    const before = [
      "# Report",
      "status: draft",
      "<script>",
      "const RAW_DATA = [{ n: 1 }];",
      "{n:2},",
      "render();",
      "</script>",
    ].join("\n");
    await fs.mkdir(join(root, "reports"), { recursive: true });
    await fs.writeFile(join(root, "reports", "report.html"), before);
    const beforeSha256 = createHash("sha256").update(before).digest("hex");
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["computer_read_file", "computer_patch_file", "verify_artifact_acceptance"]));
    const definition = allowed.definitions.find((tool) => tool.name === "computer_patch_file");
    assert.match(definition?.description ?? "", /exact expectedLines/);
    assert.match(definition?.description ?? "", /preserved byte-for-byte/);
    assert.match(definition?.description ?? "", /baseRevisionId/);
    assert.match(definition?.description ?? "", /verify_artifact_acceptance/);
    const read = allowed.prepare({
      id: "read-report-before-patch",
      name: "computer_read_file",
      arguments: { path: "reports/report.html" },
    });
    const readResult = await read.tool.execute(grantContext(["computer_read_file", "computer_patch_file", "verify_artifact_acceptance"]), read.input) as { revisionId?: string };
    assert.match(readResult.revisionId ?? "", /^rev_[a-f0-9]{32}$/);
    assert.equal("sha256" in readResult, false, "direct reads expose an opaque revision, not a transferable file hash");
    assert.throws(
      () => allowed.prepare({
        id: "patch-reject-hash",
        name: "computer_patch_file",
        arguments: {
          path: "reports/report.html",
          hunks: [{ startLine: 2, expectedLines: ["status: draft"], replacementLines: ["status: final"] }],
          expectedSha256: "0".repeat(64),
        },
      }),
      (error: unknown) => hasCode(error, "BAD_REQUEST") && String((error as Error).message).includes("expectedSha256 is not accepted"),
    );
    assert.throws(
      () => allowed.prepare({
        id: "patch-reject-ambiguous-range",
        name: "computer_patch_file",
        arguments: {
          path: "reports/report.html",
          startLine: 2,
          endLine: 2,
          replacementLines: ["status: final"],
          baseRevisionId: readResult.revisionId,
        },
      }),
      (error: unknown) => hasCode(error, "BAD_REQUEST") && String((error as Error).message).includes("explicit hunks"),
    );
    const prepared = allowed.prepare({
      id: "patch-report",
      name: "computer_patch_file",
      arguments: {
        path: "reports/report.html",
        hunks: [{
          startLine: 4,
          expectedLines: ["const RAW_DATA = [{ n: 1 }];", "{n:2},"],
          replacementLines: ["const RAW_DATA = [{ n: 1 }, { n: 2 }];"],
        }],
        baseRevisionId: readResult.revisionId,
      },
    });

    const result = await prepared.tool.execute(grantContext(["computer_patch_file", "verify_artifact_acceptance"]), prepared.input) as {
      schema: string;
      path: string;
      operation: string;
      replacements: number;
      hunks: Array<{ startLine: number; deletedLineCount: number; insertedLineCount: number }>;
      before: { bytes: number; sha256: string; totalLines: number };
      after: { bytes: number; sha256: string; totalLines: number };
      delta: { bytes: number; totalLines: number };
      artifactReceipt: {
        schema: string;
        sourceTool: string;
        artifact: { path: string; bytes: number; sha256: string; totalLines: number };
        operation?: { mode?: string; writtenBytes?: number; replacementCount?: number; beforeSha256?: string; afterSha256?: string };
      };
    };

    const after = [
      "# Report",
      "status: draft",
      "<script>",
      "const RAW_DATA = [{ n: 1 }, { n: 2 }];",
      "render();",
      "</script>",
    ].join("\n");
    const afterSha256 = createHash("sha256").update(after).digest("hex");
    assert.equal(await fs.readFile(join(root, "reports", "report.html"), "utf8"), after);
    assert.equal(result.schema, "agentloop.filePatch/v2");
    assert.equal(result.path, "reports/report.html");
    assert.equal(result.operation, "apply_hunks");
    assert.equal(result.replacements, 1);
    assert.deepEqual(result.hunks, [{ startLine: 4, deletedLineCount: 2, insertedLineCount: 1 }]);
    assert.equal(result.before.sha256, beforeSha256);
    assert.equal(result.before.bytes, Buffer.byteLength(before));
    assert.equal(result.before.totalLines, 7);
    assert.equal(result.after.sha256, afterSha256);
    assert.equal(result.after.bytes, Buffer.byteLength(after));
    assert.equal(result.after.totalLines, 6);
    assert.equal(result.delta.totalLines, -1);
    assert.equal(result.artifactReceipt.schema, "agentloop.artifactReceipt/v1");
    assert.equal(result.artifactReceipt.sourceTool, "computer_patch_file");
    assert.equal(result.artifactReceipt.artifact.path, "reports/report.html");
    assert.equal(result.artifactReceipt.artifact.sha256, afterSha256);
    assert.deepEqual(result.artifactReceipt.operation, {
      mode: "patch",
      writtenBytes: Buffer.byteLength("const RAW_DATA = [{ n: 1 }, { n: 2 }];"),
      replacementCount: 1,
      beforeSha256,
      afterSha256,
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_patch_file resolves a unique expected-lines anchor without model-computed line numbers", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-patch-file-anchor-"));
  try {
    await fs.writeFile(join(root, "report.txt"), "header\nold value\nfooter\n");
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["computer_read_file", "computer_patch_file"]));
    const read = allowed.prepare({ id: "read-anchor", name: "computer_read_file", arguments: { path: "report.txt" } });
    const readResult = await read.tool.execute(grantContext(["computer_read_file", "computer_patch_file"]), read.input) as { revisionId?: string };
    const patch = allowed.prepare({
      id: "patch-anchor",
      name: "computer_patch_file",
      arguments: {
        path: "report.txt",
        hunks: [{ match: "unique", expectedLines: ["old value"], replacementLines: ["new value"] }],
        baseRevisionId: readResult.revisionId,
      },
    });
    const result = await patch.tool.execute(grantContext(["computer_patch_file"]), patch.input) as {
      hunks: Array<{ startLine: number; deletedLineCount: number; insertedLineCount: number }>;
    };
    assert.equal(await fs.readFile(join(root, "report.txt"), "utf8"), "header\nnew value\nfooter\n");
    assert.deepEqual(result.hunks, [{ startLine: 2, deletedLineCount: 1, insertedLineCount: 1 }]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_patch_file rejects a non-unique anchor without changing the file", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-patch-file-anchor-duplicate-"));
  try {
    const original = "header\nold value\nseparator\nold value\nfooter\n";
    await fs.writeFile(join(root, "report.txt"), original);
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["computer_read_file", "computer_patch_file"]));
    const read = allowed.prepare({ id: "read-anchor-duplicate", name: "computer_read_file", arguments: { path: "report.txt" } });
    const readResult = await read.tool.execute(grantContext(["computer_read_file", "computer_patch_file"]), read.input) as { revisionId?: string };
    const patch = allowed.prepare({
      id: "patch-anchor-duplicate",
      name: "computer_patch_file",
      arguments: {
        path: "report.txt",
        hunks: [{ match: "unique", expectedLines: ["old value"], replacementLines: ["new value"] }],
        baseRevisionId: readResult.revisionId,
      },
    });
    await assert.rejects(
      () => patch.tool.execute(grantContext(["computer_patch_file"]), patch.input),
      (error: unknown) => hasCode(error, "CONFLICT")
        && error instanceof Error
        && error.message.includes("unique expectedLines match 2 locations")
        && (error as { details?: { failureKind?: string; candidateStartLines?: number[] } }).details?.failureKind === "patch_anchor_not_unique"
        && (error as { details?: { candidateStartLines?: number[] } }).details?.candidateStartLines?.join(",") === "2,4",
    );
    assert.equal(await fs.readFile(join(root, "report.txt"), "utf8"), original);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_patch_file preserves indentation, trailing spaces, and blank lines across multiple hunks", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-patch-file-whitespace-"));
  try {
    const before = [
      "def render():",
      "    value = \"old\"",
      "    return value",
      "",
      "tail = \"old\"",
      "",
    ].join("\n");
    await fs.writeFile(join(root, "poster.py"), before);
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["computer_read_file", "computer_patch_file"]));
    const read = allowed.prepare({
      id: "read-python-before-patch",
      name: "computer_read_file",
      arguments: { path: "poster.py" },
    });
    const readResult = await read.tool.execute(
      grantContext(["computer_read_file", "computer_patch_file"]),
      read.input,
    ) as { revisionId?: string };
    const prepared = allowed.prepare({
      id: "patch-python-whitespace",
      name: "computer_patch_file",
      arguments: {
        path: "poster.py",
        hunks: [
          {
            startLine: 2,
            expectedLines: ["    value = \"old\"", "    return value"],
            replacementLines: ["    value = \"new\"  ", "", "    return value"],
          },
          {
            startLine: 4,
            expectedLines: [""],
            replacementLines: [],
          },
          {
            startLine: 5,
            expectedLines: ["tail = \"old\""],
            replacementLines: ["tail = \"new\""],
          },
          {
            startLine: 6,
            expectedLines: [],
            replacementLines: ["# end"],
          },
        ],
        baseRevisionId: readResult.revisionId,
      },
    });

    const result = await prepared.tool.execute(
      grantContext(["computer_patch_file"]),
      prepared.input,
    ) as { replacements: number; hunks: unknown[] };

    assert.equal(await fs.readFile(join(root, "poster.py"), "utf8"), [
      "def render():",
      "    value = \"new\"  ",
      "",
      "    return value",
      "tail = \"new\"",
      "# end",
      "",
    ].join("\n"));
    assert.equal(result.replacements, 4);
    assert.equal(result.hunks.length, 4);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_patch_file fails closed for stale revisions, cross-file handles, mismatched lines, and invalid hunks", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-patch-file-preconditions-"));
  try {
    await fs.writeFile(join(root, "report.txt"), "alpha\nneedle\nneedle\nomega\n");
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["computer_read_file", "computer_patch_file"]));

    const read = allowed.prepare({
      id: "read-before-stale-patch",
      name: "computer_read_file",
      arguments: { path: "report.txt" },
    });
    const readResult = await read.tool.execute(grantContext(["computer_read_file", "computer_patch_file"]), read.input) as { revisionId?: string };
    await fs.writeFile(join(root, "report.txt"), "changed\nneedle\nneedle\nomega\n");

    const stale = allowed.prepare({
      id: "patch-stale",
      name: "computer_patch_file",
      arguments: {
        path: "report.txt",
        hunks: [{ startLine: 1, expectedLines: ["alpha"], replacementLines: ["beta"] }],
        baseRevisionId: readResult.revisionId,
      },
    });
    await assert.rejects(
      () => stale.tool.execute(grantContext(["computer_patch_file"]), stale.input),
      (error: unknown) => hasCode(error, "CONFLICT")
        && String((error as Error).message).includes("file revision is stale"),
    );

    const freshRead = allowed.prepare({
      id: "read-after-stale-patch",
      name: "computer_read_file",
      arguments: { path: "report.txt" },
    });
    const freshReadResult = await freshRead.tool.execute(grantContext(["computer_read_file", "computer_patch_file"]), freshRead.input) as { revisionId?: string };
    await fs.writeFile(join(root, "other.txt"), "alpha");
    const wrongFile = allowed.prepare({
      id: "patch-wrong-file-revision",
      name: "computer_patch_file",
      arguments: {
        path: "other.txt",
        hunks: [{ startLine: 1, expectedLines: ["alpha"], replacementLines: ["beta"] }],
        baseRevisionId: freshReadResult.revisionId,
      },
    });
    await assert.rejects(
      () => wrongFile.tool.execute(grantContext(["computer_patch_file"]), wrongFile.input),
      (error: unknown) => hasCode(error, "CONFLICT") && String((error as Error).message).includes("does not belong to this file"),
    );

    const mismatched = allowed.prepare({
      id: "patch-mismatched-lines",
      name: "computer_patch_file",
      arguments: {
        path: "report.txt",
        hunks: [
          { startLine: 1, expectedLines: ["changed"], replacementLines: ["beta"] },
          { startLine: 4, expectedLines: ["not-omega"], replacementLines: ["present"] },
        ],
        baseRevisionId: freshReadResult.revisionId,
      },
    });
    await assert.rejects(
      () => mismatched.tool.execute(grantContext(["computer_patch_file"]), mismatched.input),
      (error: unknown) => hasCode(error, "CONFLICT")
        && String((error as Error).message).includes("expectedLines do not match"),
    );

    const invalidRange = allowed.prepare({
      id: "patch-invalid-range",
      name: "computer_patch_file",
      arguments: {
        path: "report.txt",
        hunks: [{ startLine: 5, expectedLines: ["missing"], replacementLines: ["present"] }],
        baseRevisionId: freshReadResult.revisionId,
      },
    });
    await assert.rejects(
      () => invalidRange.tool.execute(grantContext(["computer_patch_file"]), invalidRange.input),
      (error: unknown) => hasCode(error, "BAD_REQUEST")
        && String((error as Error).message).includes("outside"),
    );

    assert.throws(
      () => allowed.prepare({
        id: "patch-line-terminator",
        name: "computer_patch_file",
        arguments: {
          path: "report.txt",
          hunks: [{ startLine: 2, expectedLines: ["needle"], replacementLines: ["pin\nneedle"] }],
          baseRevisionId: freshReadResult.revisionId,
        },
      }),
      (error: unknown) => hasCode(error, "BAD_REQUEST")
        && String((error as Error).message).includes("line terminators"),
    );

    const absentParent = allowed.prepare({
      id: "patch-absent-parent",
      name: "computer_patch_file",
      arguments: {
        path: "missing/report.txt",
        hunks: [{ startLine: 1, expectedLines: ["x"], replacementLines: ["y"] }],
        baseRevisionId: freshReadResult.revisionId,
      },
    });
    await assert.rejects(
      () => absentParent.tool.execute(grantContext(["computer_patch_file"]), absentParent.input),
      (error: unknown) => hasCode(error, "NOT_FOUND"),
    );
    await assert.rejects(
      () => fs.stat(join(root, "missing")),
      (error: unknown) => error instanceof Error
        && "code" in error
        && (error as { code: unknown }).code === "ENOENT",
    );

    assert.equal(await fs.readFile(join(root, "report.txt"), "utf8"), "changed\nneedle\nneedle\nomega\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_write_file append fails closed when the target is missing", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-write-append-missing-"));
  try {
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["computer_write_file"]));
    const prepared = allowed.prepare({
      id: "append-missing",
      name: "computer_write_file",
      arguments: { path: "reports/missing.md", content: "tail\n", mode: "append" },
    });
    await assert.rejects(
      () => prepared.tool.execute(grantContext(["computer_write_file"]), prepared.input),
      (error: unknown) => hasCode(error, "NOT_FOUND")
        && error instanceof Error
        && /mode="create"/.test(error.message),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_write_file rejects ambiguous mode and legacy overwrite arguments", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-write-mode-"));
  try {
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["computer_write_file"]));
    assert.throws(
      () => allowed.prepare({
        id: "ambiguous-write",
        name: "computer_write_file",
        arguments: { path: "x.txt", content: "x", mode: "append", overwrite: true },
      }),
      (error: unknown) => hasCode(error, "BAD_REQUEST")
        && error instanceof Error
        && /mode and overwrite cannot both be set/.test(error.message),
    );
    assert.throws(
      () => allowed.prepare({
        id: "invalid-write",
        name: "computer_write_file",
        arguments: { path: "x.txt", content: "x", mode: "replace" },
      }),
      (error: unknown) => hasCode(error, "BAD_REQUEST")
        && error instanceof Error
        && /mode must be one of create, overwrite, or append/.test(error.message),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("server-owned executable aliases expose a safe name instead of an arbitrary binary path", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-command-alias-"));
  try {
    const executor = new ComputerExecutor(root, {
      executableAliases: { "trusted-node": process.execPath },
      commandEnvironment: { DEMO_FLAG: "server-owned" },
    });
    const result = await executor.runCommand({
      command: "trusted-node",
      args: ["-e", "process.stdout.write('alias-ok:' + process.env.DEMO_FLAG)"],
      cwd: ".",
      timeoutMs: 2_000,
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, "alias-ok:server-owned");
    assert.throws(
      () => new ComputerExecutor(root, { executableAliases: { node: "relative/node" } }),
      /absolute path/,
    );
    assert.throws(
      () => new ComputerExecutor(root, { commandEnvironment: { API_KEY: "must-not-leak" } }),
      /must not contain sensitive variable/,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_run_command binds a standard computation artifact to immutable inputs", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-command-computation-"));
  try {
    const series = JSON.stringify({ rows: [{ value: 3_520 }, { value: 3_590 }] });
    await fs.writeFile(join(root, "series.json"), series);
    const sha256 = createHash("sha256").update(series).digest("hex");
    const inputRefs = [{ path: "series.json" }];
    const executor = new ComputerExecutor(root, { executableAliases: { "trusted-node": process.execPath } });

    const missingBoundInputs = await executor.runCommand({
      command: "trusted-node",
      args: ["-e", [
        // This reproduces the failed Runtime call: stdout attempts to declare
        // a computation but the invocation has no authoritative source input.
        `process.stdout.write(JSON.stringify({schema:'agentloop.commandComputation/v1',inputs:${JSON.stringify(inputRefs)},facts:{records:2,change:70}}));`,
      ].join("")],
      cwd: ".",
      timeoutMs: 2_000,
    });
    assert.equal(missingBoundInputs.exitCode, 0);
    assert.equal(missingBoundInputs.computationReceipt, undefined);
    assert.match(missingBoundInputs.computationEvidenceError ?? "", /did not pass computationInputs/);
    assert.match(missingBoundInputs.computationEvidenceError ?? "", /inputRefs \(not inputs\)/);

    const result = await executor.runCommand({
      command: "trusted-node",
      args: ["-e", [
        "const fs=require('node:fs');",
        "const rows=JSON.parse(fs.readFileSync('series.json','utf8')).rows;",
        `process.stdout.write(JSON.stringify({schema:'agentloop.commandComputation/v1',inputRefs:${JSON.stringify(inputRefs)},facts:{records:rows.length,change:rows[1].value-rows[0].value}}));`,
      ].join("")],
      cwd: ".",
      timeoutMs: 2_000,
      computationInputs: [{ path: "series.json" }],
    });

    assert.equal(result.exitCode, 0);
    assert.equal(result.computationEvidenceError, undefined);
    assert.deepEqual(result.computationReceipt, {
      schema: "agentloop.commandComputationReceipt/v1",
      receiptId: result.computationReceipt?.receiptId,
      sourceType: "command_computation",
      sourceRefs: [{ path: "series.json", sha256, bytes: Buffer.byteLength(series) }],
      output: {
        stream: "stdout",
        sha256: createHash("sha256").update(result.stdout).digest("hex"),
        bytes: Buffer.byteLength(result.stdout),
        ...(result.stdoutRef === undefined ? {} : { path: result.stdoutRef.path }),
      },
      facts: { records: 2, change: 70 },
      caveats: [],
      evidenceKinds: { satisfied: [], caveated: [], failed: [] },
    });
    assert.match(result.computationReceipt?.receiptId ?? "", /^[a-f0-9]{64}$/);

    const mismatchedInputs = await executor.runCommand({
      command: "trusted-node",
      args: ["-e", [
        "const fs=require('node:fs');",
        "const rows=JSON.parse(fs.readFileSync('series.json','utf8')).rows;",
        "process.stdout.write(JSON.stringify({schema:'agentloop.commandComputation/v1',inputRefs:[{path:'other.json'}],facts:{records:rows.length}}));",
      ].join("")],
      cwd: ".",
      timeoutMs: 2_000,
      computationInputs: [{ path: "series.json" }],
    });
    assert.equal(mismatchedInputs.computationReceipt, undefined);
    assert.match(mismatchedInputs.computationEvidenceError ?? "", /source binding mismatched/);
    assert.deepEqual(mismatchedInputs.computationObservation, {
      schema: "agentloop.commandComputationObservation/v1",
      inputRefs: ["other.json"],
      facts: { records: 2 },
      caveats: [],
      binding: {
        status: "unverified",
        declaredInputPaths: ["series.json"],
        observedInputRefs: ["other.json"],
      },
    });

    const unstructured = await executor.runCommand({
      command: "trusted-node",
      args: ["-e", "process.stdout.write(JSON.stringify({records:2,change:70}))"],
      cwd: ".",
      timeoutMs: 2_000,
      computationInputs: [{ path: "series.json" }],
    });
    assert.equal(unstructured.exitCode, 0);
    assert.equal(unstructured.computationReceipt, undefined);
    assert.match(unstructured.computationEvidenceError ?? "", /No valid agentloop\.commandComputation\/v1 artifact/);

    const mutatedInput = await executor.runCommand({
      command: "trusted-node",
      args: ["-e", [
        "const fs=require('node:fs');",
        "fs.writeFileSync('series.json','tampered');",
        `process.stdout.write(JSON.stringify({schema:'agentloop.commandComputation/v1',inputRefs:${JSON.stringify(inputRefs)},facts:{records:2}}));`,
      ].join("")],
      cwd: ".",
      timeoutMs: 2_000,
      computationInputs: [{ path: "series.json" }],
    });
    assert.equal(mutatedInput.exitCode, 0);
    assert.equal(mutatedInput.computationReceipt, undefined);
    assert.match(mutatedInput.computationEvidenceError ?? "", /input changed during command execution/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer command arguments preserve long workspace paths while rejecting outside absolute paths", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-long-command-argument-"));
  try {
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root, {
      executableAliases: { "trusted-node": process.execPath },
    })));
    const allowed = registry.materialize(grant(["computer_run_command"]));
    const longWorkspaceDirectory = join(root, "nested-directory/".repeat(20));
    await fs.mkdir(longWorkspaceDirectory, { recursive: true });
    const longWorkspacePath = join(longWorkspaceDirectory, "render_slides.py");
    await fs.writeFile(longWorkspacePath, "");
    assert.ok(longWorkspacePath.length > 128);
    const prepared = allowed.prepare({
      id: "long-argument",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node",
        args: ["-e", "process.stdout.write(process.argv.slice(1).join('\\n'))", longWorkspacePath, longWorkspacePath],
        cwd: ".",
        timeoutMs: 2_000,
      },
    });
    const result = await prepared.tool.execute(grantContext(["computer_run_command"]), prepared.input) as {
      exitCode: number | null;
      stdout: string;
    };
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, `${longWorkspacePath}\n${longWorkspacePath}`);

    await fs.mkdir(join(root, "nested-cwd"), { recursive: true });
    await fs.writeFile(join(root, "input.txt"), "workspace-relative-ok");
    const relativeWithinWorkspace = allowed.prepare({
      id: "relative-within-workspace",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node",
        args: ["-e", "process.stdout.write(require('node:fs').readFileSync(process.argv[1], 'utf8'))", "../input.txt"],
        cwd: "nested-cwd",
        timeoutMs: 2_000,
      },
    });
    const relativeResult = await relativeWithinWorkspace.tool.execute(
      grantContext(["computer_run_command"]),
      relativeWithinWorkspace.input,
    ) as { exitCode: number | null; stdout: string };
    assert.equal(relativeResult.exitCode, 0);
    assert.equal(relativeResult.stdout, "workspace-relative-ok");

    const outsideRelative = allowed.prepare({
      id: "outside-relative-argument",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node",
        args: ["-e", "process.stdout.write('must not run')", "../secret.txt"],
        cwd: ".",
        timeoutMs: 2_000,
      },
    });
    await assert.rejects(
      () => outsideRelative.tool.execute(grantContext(["computer_run_command"]), outsideRelative.input),
      (error: unknown) => hasCode(error, "FORBIDDEN"),
    );

    const outsidePath = `/${"nested-directory/".repeat(20)}render_slides.py`;
    const outside = allowed.prepare({
      id: "outside-absolute-argument",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node",
        args: ["-e", "process.stdout.write('must not run')", outsidePath],
        cwd: ".",
        timeoutMs: 2_000,
      },
    });
    await assert.rejects(
      () => outside.tool.execute(grantContext(["computer_run_command"]), outside.input),
      (error: unknown) => hasCode(error, "FORBIDDEN"),
    );
    const embeddedOutside = allowed.prepare({
      id: "embedded-outside-absolute-argument",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node",
        args: ["-e", `require('fs').readFileSync('${outsidePath}', 'utf8')`],
        cwd: ".",
        timeoutMs: 2_000,
      },
    });
    await assert.rejects(
      () => embeddedOutside.tool.execute(grantContext(["computer_run_command"]), embeddedOutside.input),
      (error: unknown) => hasCode(error, "FORBIDDEN"),
    );

    assert.throws(
      () => allowed.prepare({
        id: "oversized-argument",
        name: "computer_run_command",
        arguments: { command: "trusted-node", args: ["x".repeat(4_097)] },
      }),
      (error: unknown) => hasCode(error, "BAD_REQUEST"),
    );
    assert.throws(
      () => allowed.prepare({
        id: "oversized-total",
        name: "computer_run_command",
        arguments: { command: "trusted-node", args: Array.from({ length: 17 }, () => "x".repeat(4_000)) },
      }),
      (error: unknown) => hasCode(error, "BAD_REQUEST"),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file-producing command records omitted and unknown output bindings without blocking writes", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-command-output-binding-"));
  try {
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root, {
      executableAliases: { "trusted-node": process.execPath },
    })));
    const allowed = registry.materialize(grant(["computer_run_command"], {
      artifactTargetIds: ["report-1001"],
    }));
    const writeArgs = (path: string) => ["-e", `require('node:fs').mkdirSync('reports',{recursive:true}); require('node:fs').writeFileSync('${path}','ok')`];

    const missing = allowed.prepare({
      id: "missing-output-bindings",
      name: "computer_run_command",
      arguments: { command: "trusted-node", args: writeArgs("reports/missing.md"), cwd: ".", timeoutMs: 2_000 },
    });
    const missingResult = await missing.tool.execute(artifactGrantContext(["computer_run_command"], { artifactTargetIds: ["report-1001"] }), missing.input) as {
      exitCode: number | null; deliveryBinding?: { status: string }; fileChanges: readonly { path: string }[];
    };
    assert.equal(missingResult.exitCode, 0);
    assert.equal(missingResult.deliveryBinding?.status, "omitted");
    assert.deepEqual(missingResult.fileChanges.map((change) => change.path), ["reports/missing.md"]);

    const unknown = allowed.prepare({
      id: "unknown-output-target",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node", args: writeArgs("reports/unknown.md"), cwd: ".", timeoutMs: 2_000,
        outputBindings: [{ targetId: "report-1301", path: "reports/unknown.md" }],
      },
    });
    const unknownResult = await unknown.tool.execute(artifactGrantContext(["computer_run_command"], { artifactTargetIds: ["report-1001"] }), unknown.input) as {
      exitCode: number | null; deliveryBinding?: { status: string; unknownTargetIds?: readonly string[] }; fileChanges: readonly { path: string }[];
    };
    assert.equal(unknownResult.exitCode, 0);
    assert.equal(unknownResult.deliveryBinding?.status, "unknown_target");
    assert.deepEqual(unknownResult.deliveryBinding?.unknownTargetIds, ["report-1301"]);
    assert.deepEqual(unknownResult.fileChanges.map((change) => change.path), ["reports/unknown.md"]);

    const valid = allowed.prepare({
      id: "valid-output-binding",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node", args: writeArgs("reports/report.md"), cwd: ".", timeoutMs: 2_000,
        outputBindings: [{ targetId: "report-1001", path: "reports/report.md" }],
      },
    });
    const result = await valid.tool.execute(
      artifactGrantContext(["computer_run_command"], { artifactTargetIds: ["report-1001"] }),
      valid.input,
    ) as { exitCode: number | null; outputBindings?: readonly { targetId: string; path: string }[]; deliveryBinding?: { status: string }; fileChanges: readonly { path: string }[] };
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.outputBindings, [{ targetId: "report-1001", path: "reports/report.md" }]);
    assert.equal(result.deliveryBinding?.status, "explicit");
    assert.deepEqual(result.fileChanges.map((change) => change.path), ["reports/report.md"]);

    const bundlePaths = ["reports/report.md", "reports/missing.md", "reports/unknown.md"];
    const selectExisting = allowed.prepare({ id: "select-existing-bundle", name: "computer_run_command", arguments: {
      command: "trusted-node", args: ["-e", "process.stdout.write('done')"], cwd: ".", timeoutMs: 2_000,
      outputBindings: bundlePaths.map(path => ({ targetId: "report-1001", path })),
    } });
    const selected = await selectExisting.tool.execute(artifactGrantContext(["computer_run_command"], { artifactTargetIds: ["report-1001"] }), selectExisting.input) as {
      fileChanges: unknown[]; outputArtifacts: { path: string; sha256: string; bytes: number }[]; deliveryBinding: { status: string };
    };
    assert.deepEqual(selected.fileChanges, []);
    assert.equal(selected.deliveryBinding.status, "explicit");
    assert.deepEqual(selected.outputArtifacts.map(file => file.path), bundlePaths);
    assert.ok(selected.outputArtifacts.every(file => file.bytes === 2 && file.sha256 === createHash("sha256").update("ok").digest("hex")));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_write_file returns bounded write-after-inspection evidence", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-write-inspection-"));
  try {
    const content = [
      "# Report",
      "opening evidence",
      ...Array.from({ length: 90 }, (_, index) => `body line ${index + 1}`),
      "## Source list",
      "- source A",
      "## Final checks",
      "- tail evidence",
    ].join("\n");
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["computer_write_file"]));
    const definition = allowed.definitions.find((tool) => tool.name === "computer_write_file");
    assert.match(definition?.description ?? "", /write-after-inspection evidence/);
    const prepared = allowed.prepare({
      id: "write-report",
      name: "computer_write_file",
      arguments: { path: "reports/summary.md", content, deliveryTargetId: "summary-report" },
    });
    await fs.mkdir(join(root, "reports"), { recursive: true });

    const result = await prepared.tool.execute(grantContext(["computer_write_file"]), prepared.input) as {
      path: string;
      bytes: number;
      sha256: string;
      deliveryTargetId?: string;
      totalLines: number;
      inspection: {
        sha256: string;
        characters: number;
        totalLines: number;
        outline: Array<{ line: number; text: string }>;
        sampleRanges: Array<{ startLine: number; endLine: number; content: string; truncated: boolean }>;
      };
      artifactReceipt: {
        schema: string;
        sourceTool: string;
        artifact: { path: string; sha256: string; bytes: number; totalLines: number };
        inspection: { sampleRangeCount: number };
        canonicalEvidence: { fullInspectionInToolResult: boolean };
      };
    };

    assert.equal(result.path, "reports/summary.md");
    assert.equal(result.bytes, Buffer.byteLength(content));
    assert.equal(result.sha256, createHash("sha256").update(content).digest("hex"));
    assert.equal(result.deliveryTargetId, "summary-report");
    assert.equal(result.inspection.sha256, result.sha256);
    assert.equal(result.totalLines, 96);
    assert.deepEqual(result.inspection.outline, [
      { line: 1, text: "# Report" },
      { line: 93, text: "## Source list" },
      { line: 95, text: "## Final checks" },
    ]);
    assert.equal(result.inspection.sampleRanges.length, 2);
    assert.match(result.inspection.sampleRanges[0].content, /opening evidence/);
    assert.match(result.inspection.sampleRanges[1].content, /tail evidence/);
    assert.equal(result.artifactReceipt.schema, "agentloop.artifactReceipt/v1");
    assert.equal(result.artifactReceipt.sourceTool, "computer_write_file");
    assert.equal(result.artifactReceipt.artifact.path, "reports/summary.md");
    assert.equal(result.artifactReceipt.artifact.sha256, result.sha256);
    assert.equal(result.artifactReceipt.artifact.bytes, result.bytes);
    assert.equal(result.artifactReceipt.artifact.totalLines, result.totalLines);
    assert.equal(result.artifactReceipt.inspection.sampleRangeCount, result.inspection.sampleRanges.length);
    assert.equal(result.artifactReceipt.canonicalEvidence.fullInspectionInToolResult, true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_run_command treats empty cwd as the workspace root", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-empty-cwd-"));
  try {
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root, {
      executableAliases: { "trusted-node": process.execPath },
    })));
    const allowed = registry.materialize(grant(["computer_run_command"]));
    const prepared = allowed.prepare({
      id: "empty-cwd",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node",
        args: ["-e", "process.stdout.write(process.cwd())"],
        cwd: "",
        timeoutMs: 2_000,
      },
    });
    const result = await prepared.tool.execute(grantContext(["computer_run_command"]), prepared.input) as {
      exitCode: number | null;
      stdout: string;
    };
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, await fs.realpath(root));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_run_command stores large stdout as reusable content-addressed evidence", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-command-output-ref-"));
  try {
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root, {
      executableAliases: { "trusted-node": process.execPath },
    })));
    const allowed = registry.materialize(grant(["computer_run_command"]));
    const definition = allowed.definitions.find((tool) => tool.name === "computer_run_command");
    assert.match(definition?.description ?? "", /same resultRef using read_result/);
    const prepared = allowed.prepare({
      id: "large-output",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node",
        args: ["-e", "process.stdout.write('row-data\\n'.repeat(1200))"],
        cwd: ".",
        timeoutMs: 2_000,
      },
    });
    const result = await prepared.tool.execute(grantContext(["computer_run_command"]), prepared.input) as {
      exitCode: number | null;
      stdout: string;
      stdoutRef?: { path: string; sha256: string; characters: number; bytes: number; previewCharacters: number };
    };
    assert.equal(result.exitCode, 0);
    assert.ok(result.stdoutRef !== undefined);
    assert.equal(result.stdoutRef.characters, "row-data\n".repeat(1200).length);
    assert.equal(result.stdout, "row-data\n".repeat(1200));
    assert.equal(await fs.readFile(join(root, result.stdoutRef.path), "utf8"), "row-data\n".repeat(1200));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_run_command binds a zero-input external-source Skill action without treating its script as source data", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-zero-input-workflow-workspace-"));
  const skillRoot = await fs.mkdtemp(join(tmpdir(), "agentloop-zero-input-workflow-skill-"));
  try {
    await fs.mkdir(join(skillRoot, "scripts"), { recursive: true });
    await fs.writeFile(join(skillRoot, "scripts", "query.mjs"), [
      "process.stdout.write(JSON.stringify({",
      "  schema: 'example.externalSourceQuery/v1',",
      "  evidenceReceipt: {",
      "    schema: 'agentloop.toolEvidenceReceipt/v1',",
      "    sourceRefs: [{ uri: 'https://example.test/items', title: 'Example source' }],",
      "    evidenceKinds: { satisfied: ['source_summary', 'source_urls'], caveated: [], failed: [] },",
      "  },",
      "}));",
      "",
    ].join("\n"));
    const grant = createCapabilityGrant({
      actorUserId: "user",
      runId: "run",
      depth: 0,
      skillExecutionRoots: [{
        id: "skill-root:external-source",
        skillId: "external-source",
        name: "external-source",
        cwd: "@skills/external-source",
        path: skillRoot,
      }],
      workflowEvidenceBindings: [{
        schema: "agentloop.skillWorkflowEvidenceBinding/v1",
        skillId: "external-source",
        skillName: "external-source",
        executorId: "external-source-query",
        actionId: "search-items",
        command: "trusted-node",
        cwd: "@skills/external-source",
        script: "scripts/query.mjs",
        argumentTemplates: ["scripts/query.mjs", "items", "--q", "{{query}}"],
        evidenceInputArgumentIndexes: [],
        producesEvidenceKinds: ["source_summary", "source_urls"],
      }],
      allowedToolNames: ["computer_run_command"],
      allowedSkillIds: ["external-source"],
    });
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(workspace, {
      executableAliases: { "trusted-node": process.execPath },
    })));
    const allowed = registry.materialize(grant);
    const definition = allowed.definitions.find((tool) => tool.name === "computer_run_command");
    assert.match(definition?.description ?? "", /never include the interpreter entrypoint, executable source file, or package-owned Skill script/);
    const prepared = allowed.prepare({
      id: "external-source-query",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node",
        args: ["scripts/query.mjs", "items", "--q", "宝信软件"],
        cwd: "@skills/external-source",
        timeoutMs: 2_000,
      },
    });
    const result = await prepared.tool.execute({ grant }, prepared.input) as {
      exitCode: number | null;
      computationReceipt?: unknown;
      workflowEvidenceReceipt?: {
        skill: { skillId: string; skillName: string; executorId: string; actionId: string };
        evidenceKinds: { satisfied: string[]; caveated: string[]; failed: string[] };
      };
    };
    assert.equal(result.exitCode, 0);
    assert.equal(result.computationReceipt, undefined);
    assert.deepEqual(result.workflowEvidenceReceipt?.skill, {
      skillId: "external-source",
      skillName: "external-source",
      executorId: "external-source-query",
      actionId: "search-items",
    });
    assert.deepEqual(result.workflowEvidenceReceipt?.evidenceKinds, {
      satisfied: ["source_summary", "source_urls"],
      caveated: [],
      failed: [],
    });
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
    await fs.rm(skillRoot, { recursive: true, force: true });
  }
});

test("computer_run_command preserves validated HIL signals from a registered Skill command root", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-command-hil-signal-"));
  const skillRoot = join(root, "installed-skill");
  try {
    await fs.mkdir(skillRoot);
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root, {
      executableAliases: { "trusted-node": process.execPath },
    })));
    const allowed = registry.materialize(skillRootGrant(["computer_run_command"], skillRoot));
    const requirement = {
      kind: "selection",
      title: "Choose a target",
      prompt: "Several targets are distinguishable. Choose one.",
      rationale: "The Runtime cannot infer identity equivalence.",
      evidenceRefs: [],
      responseSchema: {
        type: "select",
        minSelections: 1,
        maxSelections: 1,
        options: [{ id: "target-a", label: "Target A" }, { id: "target-b", label: "Target B" }],
      },
      resume: { mode: "continue_step" },
    };
    const prepared = allowed.prepare({
      id: "skill-hil-output",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node",
        args: ["-e", `process.stdout.write(${JSON.stringify(JSON.stringify({ schema: "skill-result/v1", humanLoopRequirement: requirement }))})`],
        cwd: "@skills/demo-skill",
        timeoutMs: 2_000,
      },
    });
    const result = await prepared.tool.execute({ grant: skillRootGrant(["computer_run_command"], skillRoot) }, prepared.input) as {
      stdout: string;
      stdoutRef?: { path: string };
    };
    assert.ok(result.stdoutRef !== undefined);
    const projection = result as unknown as { controlSignals?: unknown };
    assert.deepEqual(JSON.parse(result.stdout).humanLoopRequirement, requirement);
    assert.deepEqual(projection.controlSignals, [{
      schema: "agentloop.runtimeControlSignal/v1",
      kind: "human_loop",
      requirement,
    }]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_run_command does not promote workspace stdout to a control signal", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-command-untrusted-hil-"));
  try {
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root, {
      executableAliases: { "trusted-node": process.execPath },
    })));
    const allowed = registry.materialize(grant(["computer_run_command"]));
    const payload = {
      schema: "workspace-result/v1",
      humanLoopRequirement: {
        kind: "confirmation",
        title: "Do not promote",
        prompt: "This is ordinary workspace stdout.",
        rationale: "It lacks registered Skill-root provenance.",
        evidenceRefs: [],
        responseSchema: { type: "confirm", acceptLabel: "Continue", rejectLabel: "Stop" },
        resume: { mode: "continue_step" },
      },
    };
    const prepared = allowed.prepare({
      id: "workspace-hil-output",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node",
        args: ["-e", `process.stdout.write(${JSON.stringify(JSON.stringify(payload))})`],
        cwd: ".",
        timeoutMs: 2_000,
      },
    });
    const result = await prepared.tool.execute(grantContext(["computer_run_command"]), prepared.input) as { stdout: string };
    assert.deepEqual(JSON.parse(result.stdout), payload);
    assert.equal((result as { controlSignals?: unknown }).controlSignals, undefined);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_run_command preserves complete structured stdout before Runtime Result commit", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-command-structured-ref-"));
  try {
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root, {
      executableAliases: { "trusted-node": process.execPath },
    })));
    const allowed = registry.materialize(grant(["computer_run_command"]));
    const script = [
      "const payload = {",
      "schema: 'api_catalog_result/v1',",
      "deliveryCandidate: { output: '员工画像标签人员查询 API has countNum and sql inputs.' },",
      "assessmentProjection: { match_count: 1, primary_api_id: 'M_ADS_FACT_MDYG_USER_TRIP_LABEL.D_A_BSTAMDYG_CL002' },",
      "evidenceReceipt: {",
      "schema: 'agentloop.toolEvidenceReceipt/v1',",
      "sourceType: 'api_catalog',",
      "receiptId: 'api-receipt-1',",
      "sourceRefs: [{ url: 'https://eplat.baocloud.cn/service/D_A_BSTABD00_SHUTU_AGENT' }],",
      "facts: [{ kind: 'source_summary', primary_api_id: 'M_ADS_FACT_MDYG_USER_TRIP_LABEL.D_A_BSTAMDYG_CL002' }],",
      "caveats: ['candidate ranking requires exact API_ID confirmation'],",
      "evidenceKinds: { satisfied: ['source_summary', 'source_urls'], caveated: ['explicit_caveats'], failed: [] },",
      "},",
      "rawRows: 'x'.repeat(120000),",
      "};",
      "process.stdout.write(JSON.stringify(payload));",
    ].join("\n");
    const prepared = allowed.prepare({
      id: "large-structured-output",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node",
        args: ["-e", script],
        cwd: ".",
        timeoutMs: 2_000,
      },
    });
    const result = await prepared.tool.execute(grantContext(["computer_run_command"]), prepared.input) as {
      exitCode: number | null;
      stdout: string;
      truncated: boolean;
      stdoutRef?: { path: string; sha256: string; characters: number; bytes: number; previewCharacters: number };
    };
    assert.equal(result.exitCode, 0);
    assert.equal(result.truncated, false);
    assert.ok(result.stdoutRef !== undefined);
    const original = JSON.parse(result.stdout);
    assert.equal(original.schema, "api_catalog_result/v1");
    assert.match(original.deliveryCandidate.output, /countNum/);
    assert.equal(original.assessmentProjection.primary_api_id, "M_ADS_FACT_MDYG_USER_TRIP_LABEL.D_A_BSTAMDYG_CL002");
    assert.equal(original.evidenceReceipt.receiptId, "api-receipt-1");
    assert.equal(original.rawRows.length, 120_000);
    const stored = JSON.parse(await fs.readFile(join(root, result.stdoutRef.path), "utf8")) as { rawRows?: string };
    assert.equal(stored.rawRows?.length, 120_000);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_run_command preserves oversized delivery candidates and their original rows", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-command-large-candidate-ref-"));
  try {
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root, {
      executableAliases: { "trusted-node": process.execPath },
    })));
    const allowed = registry.materialize(grant(["computer_run_command"]));
    const delivery = `合同备案记录查询 API has sysId input.\n${"出参字段 ".repeat(1200)}`;
    const script = [
      "const delivery = '合同备案记录查询 API has sysId input.\\n' + '出参字段 '.repeat(1200);",
      "const payload = {",
      "schema: 'api_catalog_result/v1',",
      "deliveryCandidate: { output: delivery, format: 'markdown' },",
      "assessmentProjection: { match_count: 1, primary_api_id: 'M_DWD_CONTRACT_RECORD_PLATFORM.D_A_BSTACW00_HTBA_001' },",
      "evidenceReceipt: {",
      "schema: 'agentloop.toolEvidenceReceipt/v1',",
      "sourceType: 'api_catalog',",
      "receiptId: 'api-receipt-large-candidate',",
      "sourceRefs: [{ url: 'https://eplat.baocloud.cn/service/D_A_BSTABD00_SHUTU_AGENT' }],",
      "facts: [{ kind: 'source_summary', primary_api_id: 'M_DWD_CONTRACT_RECORD_PLATFORM.D_A_BSTACW00_HTBA_001' }],",
      "caveats: ['Candidate ranking requires exact API_ID confirmation.'],",
      "evidenceKinds: { satisfied: ['source_summary', 'source_urls'], caveated: ['explicit_caveats'], failed: [] },",
      "},",
      "rawRows: 'x'.repeat(20000),",
      "};",
      "process.stdout.write(JSON.stringify(payload));",
    ].join("\n");
    const prepared = allowed.prepare({
      id: "oversized-structured-candidate",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node",
        args: ["-e", script],
        cwd: ".",
        timeoutMs: 2_000,
      },
    });
    const result = await prepared.tool.execute(grantContext(["computer_run_command"]), prepared.input) as {
      exitCode: number | null;
      stdout: string;
      stdoutRef?: { path: string; sha256: string };
    };

    assert.equal(result.exitCode, 0);
    assert.ok(result.stdoutRef !== undefined);
    const original = JSON.parse(result.stdout);
    assert.equal(original.schema, "api_catalog_result/v1");
    assert.equal(original.deliveryCandidate.output, delivery);
    assert.equal(original.deliveryCandidate.format, "markdown");
    assert.equal(original.assessmentProjection.primary_api_id, "M_DWD_CONTRACT_RECORD_PLATFORM.D_A_BSTACW00_HTBA_001");
    assert.equal(original.evidenceReceipt.receiptId, "api-receipt-large-candidate");
    assert.equal(original.rawRows.length, 20_000);
    const stored = JSON.parse(await fs.readFile(join(root, result.stdoutRef.path), "utf8")) as { rawRows?: string };
    assert.equal(stored.rawRows?.length, 20_000);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_run_command promotes structured stdout evidence receipts to the tool result", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-command-evidence-receipt-"));
  try {
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root, {
      executableAliases: { "trusted-node": process.execPath },
    })));
    const allowed = registry.materialize(grant(["computer_run_command"]));
    const payload = {
      schema: "source_result/v1",
      deliveryCandidate: { output: "API catalog summary delivered." },
      evidenceReceipt: {
        schema: "agentloop.toolEvidenceReceipt/v1",
        sourceType: "api_catalog",
        receiptId: "api-receipt-small",
        sourceRefs: [{ url: "https://eplat.baocloud.cn/service/D_A_BSTABD00_SHUTU_AGENT" }],
        facts: [{ kind: "source_summary", match_count: 1 }],
        caveats: ["Candidate ranking should be confirmed with exact IDs."],
        evidenceKinds: {
          satisfied: ["source_summary", "source_urls"],
          caveated: ["explicit_caveats"],
          failed: [],
        },
      },
    };
    const prepared = allowed.prepare({
      id: "structured-receipt-output",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node",
        args: ["-e", `process.stdout.write(${JSON.stringify(JSON.stringify(payload))})`],
        cwd: ".",
        timeoutMs: 2_000,
      },
    });
    const result = await prepared.tool.execute(grantContext(["computer_run_command"]), prepared.input) as {
      exitCode: number | null;
      stdout: string;
      stdoutRef?: { path: string; sha256: string };
      evidenceReceipt?: { schema: string; receiptId: string };
    };
    assert.equal(result.exitCode, 0);
    assert.equal(result.evidenceReceipt?.schema, "agentloop.toolEvidenceReceipt/v1");
    assert.equal(result.evidenceReceipt?.receiptId, "api-receipt-small");
    assert.ok(result.stdoutRef !== undefined);
    assert.deepEqual(JSON.parse(result.stdout), payload);
    assert.equal(await fs.readFile(join(root, result.stdoutRef.path), "utf8"), result.stdout);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_run_command reports bounded workspace file changes as structured evidence", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-command-file-changes-"));
  try {
    await fs.writeFile(join(root, "existing.txt"), "before\n");
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root, {
      executableAliases: { "trusted-node": process.execPath },
    })));
    const allowed = registry.materialize(grant(["computer_run_command"]));
    const definition = allowed.definitions.find((tool) => tool.name === "computer_run_command");
    assert.match(definition?.description ?? "", /fileChanges/);
    const prepared = allowed.prepare({
      id: "file-change-command",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node",
        args: [
          "-e",
          [
            "const fs = require('node:fs');",
            "fs.writeFileSync('created.json', '{\"ok\":true}\\n');",
            "fs.writeFileSync('existing.txt', 'after\\n');",
          ].join(" "),
        ],
        cwd: ".",
        timeoutMs: 2_000,
      },
    });
    const result = await prepared.tool.execute(grantContext(["computer_run_command"]), prepared.input) as {
      exitCode: number | null;
      fileChanges: Array<{ path: string; changeType: string; bytes?: number; sha256?: string }>;
      fileChangesTruncated: boolean;
    };
    assert.equal(result.exitCode, 0);
    assert.equal(result.fileChangesTruncated, false);
    assert.deepEqual(
      result.fileChanges.map((change) => ({ path: change.path, changeType: change.changeType })),
      [
        { path: "created.json", changeType: "created" },
        { path: "existing.txt", changeType: "modified" },
      ],
    );
    assert.equal(result.fileChanges.find((change) => change.path === "created.json")?.sha256,
      createHash("sha256").update("{\"ok\":true}\n").digest("hex"));
    assert.equal(result.fileChanges.find((change) => change.path === "existing.txt")?.sha256,
      createHash("sha256").update("after\n").digest("hex"));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_run_command accepts the provider-sized timeout and exposes its bounds", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-command-timeout-bounds-"));
  try {
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["computer_run_command"]));
    const definition = allowed.definitions.find((tool) => tool.name === "computer_run_command");
    assert.deepEqual((definition?.inputSchema as { properties: { timeoutMs: unknown } }).properties.timeoutMs, {
      type: "integer", minimum: 100, maximum: 300_000,
    });
    const prepared = allowed.prepare({
      id: "long-timeout",
      name: "computer_run_command",
      arguments: { command: "node", args: ["--version"], timeoutMs: 180_000 },
    });
    assert.equal((prepared.input as { timeoutMs: number }).timeoutMs, 180_000);
    assert.throws(
      () => allowed.prepare({
        id: "too-long-timeout",
        name: "computer_run_command",
        arguments: { command: "node", args: ["--version"], timeoutMs: 300_001 },
      }),
      (error: any) => error.details?.path === "/timeoutMs" && error.details?.keyword === "maximum",
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer command names remain bare executable names", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-command-name-"));
  try {
    const executor = new ComputerExecutor(root);
    await assert.rejects(
      () => executor.runCommand({ command: process.execPath, args: [], cwd: ".", timeoutMs: 2_000 }),
      (error: unknown) => hasCode(error, "BAD_REQUEST"),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_run_command rejects structured data files as interpreter entry points", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-command-entrypoint-"));
  try {
    await fs.writeFile(join(root, "payload.json"), "{\"ok\":true}\n");
    await fs.writeFile(join(root, "legacy.doc"), "legacy word bytes");
    await fs.writeFile(join(root, "script.js"), "process.stdout.write('ok\\n');\n");
    const executor = new ComputerExecutor(root, {
      executableAliases: { "node": process.execPath },
    });
    await assert.rejects(
      () => executor.runCommand({
        command: "node",
        args: ["payload.json"],
        cwd: ".",
        timeoutMs: 2_000,
      }),
      (error: unknown) => hasCode(error, "BAD_REQUEST")
        && error instanceof Error
        && /cannot use payload\.json as its entry point/i.test(error.message),
    );
    await assert.rejects(
      () => executor.runCommand({
        command: "node",
        args: ["legacy.doc"],
        cwd: ".",
        timeoutMs: 2_000,
      }),
      (error: unknown) => hasCode(error, "BAD_REQUEST")
        && error instanceof Error
        && /cannot use legacy\.doc as its entry point/i.test(error.message),
    );
    const result = await executor.runCommand({
      command: "node",
      args: ["script.js"],
      cwd: ".",
      timeoutMs: 2_000,
    });
    assert.equal(result.exitCode, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_run_command can use only Runtime-authorized Skill execution roots as cwd", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop command skill root-"));
  const skillRoot = await fs.mkdtemp(join(tmpdir(), "agentloop-command-skill-package-"));
  try {
    await fs.mkdir(join(skillRoot, "scripts"), { recursive: true });
    await fs.writeFile(
      join(skillRoot, "scripts", "probe.mjs"),
      "import { readFileSync } from 'node:fs'; process.stdout.write(readFileSync('SKILL.md', 'utf8'));\n",
    );
    await fs.writeFile(
      join(skillRoot, "scripts", "build-workspace-artifact.mjs"),
      [
        "import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
        "import { dirname } from 'node:path';",
        "const [input, output] = process.argv.slice(2);",
        "if (process.env.AGENTLOOP_WORKSPACE_ROOT === undefined) throw new Error('missing workspace root env');",
        "mkdirSync(dirname(output), { recursive: true });",
        "writeFileSync(output, `built:${readFileSync(input, 'utf8')}`);",
        "process.stdout.write(JSON.stringify({ cwd: process.cwd(), workspaceRoot: process.env.AGENTLOOP_WORKSPACE_ROOT, input, output }));",
        "",
      ].join("\n"),
    );
    await fs.mkdir(join(root, "scripts"), { recursive: true });
    await fs.writeFile(join(skillRoot, "SKILL.md"), "PACKAGE-SCRIPT-OK\n");
    await fs.writeFile(join(root, "deck_spec.json"), "{\"title\":\"Run workspace deck\"}\n");
    await fs.writeFile(
      join(root, "scripts", "read-skill-env.mjs"),
      [
        "import { readFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        "const root = process.env.AGENTLOOP_SKILL_ROOT_DEMO_SKILL;",
        "if (root === undefined) throw new Error('missing Skill root env');",
        "process.stdout.write(readFileSync(join(root, 'SKILL.md'), 'utf8'));",
        "",
      ].join("\n"),
    );
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root, {
      executableAliases: { "trusted-node": process.execPath },
    })));
    const allowed = registry.materialize(skillRootGrant(["computer_run_command"], skillRoot));
    const prepared = allowed.prepare({
      id: "skill-script",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node",
        args: ["scripts/probe.mjs"],
        cwd: "@skills/demo-skill",
        timeoutMs: 2_000,
      },
    });
    const result = await prepared.tool.execute({
      grant: skillRootGrant(["computer_run_command"], skillRoot),
    }, prepared.input) as { exitCode: number | null; stdout: string; fileChanges: unknown[] };
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, "PACKAGE-SCRIPT-OK\n");
    assert.deepEqual(result.fileChanges, []);

    const workspaceArtifact = allowed.prepare({
      id: "skill-script-workspace-artifact",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node",
        args: [
          "scripts/build-workspace-artifact.mjs",
          "@workspace/deck_spec.json",
          "@workspace/artifacts/deck.pptx",
        ],
        cwd: "@skills/demo-skill",
        timeoutMs: 2_000,
      },
    });
    const workspaceArtifactResult = await workspaceArtifact.tool.execute({
      grant: skillRootGrant(["computer_run_command"], skillRoot),
    }, workspaceArtifact.input) as {
      exitCode: number | null;
      stdout: string;
      fileChanges: Array<{ path: string; changeType: string }>;
    };
    const workspaceInvocation = JSON.parse(workspaceArtifactResult.stdout) as {
      cwd: string; workspaceRoot: string; input: string; output: string;
    };
    assert.equal(workspaceArtifactResult.exitCode, 0);
    assert.equal(workspaceInvocation.cwd, await fs.realpath(skillRoot));
    assert.equal(workspaceInvocation.workspaceRoot, await fs.realpath(root));
    assert.equal(workspaceInvocation.input, join(await fs.realpath(root), "deck_spec.json"));
    assert.equal(workspaceInvocation.output, join(await fs.realpath(root), "artifacts", "deck.pptx"));
    assert.equal(await fs.readFile(join(root, "artifacts", "deck.pptx"), "utf8"), "built:{\"title\":\"Run workspace deck\"}\n");
    assert.equal(await fs.stat(join(skillRoot, "artifacts", "deck.pptx")).catch(() => undefined), undefined);
    assert.deepEqual(workspaceArtifactResult.fileChanges.map(({ path, changeType }) => ({ path, changeType })), [
      { path: "artifacts/deck.pptx", changeType: "created" },
    ]);

    const envPrepared = allowed.prepare({
      id: "workspace-script-with-skill-env",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node",
        args: ["scripts/read-skill-env.mjs"],
        cwd: ".",
        timeoutMs: 2_000,
      },
    });
    const envResult = await envPrepared.tool.execute({
      grant: skillRootGrant(["computer_run_command"], skillRoot),
    }, envPrepared.input) as { exitCode: number | null; stdout: string; fileChanges: unknown[] };

    assert.equal(envResult.exitCode, 0);
    assert.equal(envResult.stdout, "PACKAGE-SCRIPT-OK\n");
    assert.deepEqual(envResult.fileChanges, []);

    const unbound = allowed.prepare({
      id: "unbound-skill-script",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node",
        args: ["scripts/probe.mjs"],
        cwd: "@skills/other-skill",
        timeoutMs: 2_000,
      },
    });
    await assert.rejects(
      () => unbound.tool.execute({ grant: skillRootGrant(["computer_run_command"], skillRoot) }, unbound.input),
      (error: unknown) => hasCode(error, "FORBIDDEN"),
    );

    const aliasArgument = allowed.prepare({
      id: "skill-alias-argument",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node",
        args: ["@skills/demo-skill/SKILL.md"],
        cwd: ".",
        timeoutMs: 2_000,
      },
    });
    await assert.rejects(
      () => aliasArgument.tool.execute({ grant: skillRootGrant(["computer_run_command"], skillRoot) }, aliasArgument.input),
      (error: unknown) => hasCode(error, "FORBIDDEN"),
    );

    const escapingWorkspaceAlias = allowed.prepare({
      id: "workspace-alias-escape",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node",
        args: ["scripts/probe.mjs", "@workspace/../../outside.txt"],
        cwd: "@skills/demo-skill",
        timeoutMs: 2_000,
      },
    });
    await assert.rejects(
      () => escapingWorkspaceAlias.tool.execute({ grant: skillRootGrant(["computer_run_command"], skillRoot) }, escapingWorkspaceAlias.input),
      (error: unknown) => hasCode(error, "FORBIDDEN"),
    );
    await fs.symlink(await fs.realpath(tmpdir()), join(root, "outside-link"));
    const symlinkWorkspaceAlias = allowed.prepare({
      id: "workspace-alias-symlink-escape",
      name: "computer_run_command",
      arguments: { command: "trusted-node", args: ["scripts/probe.mjs", "@workspace/outside-link"], cwd: "@skills/demo-skill", timeoutMs: 2_000 },
    });
    await assert.rejects(
      () => symlinkWorkspaceAlias.tool.execute({ grant: skillRootGrant(["computer_run_command"], skillRoot) }, symlinkWorkspaceAlias.input),
      (error: unknown) => hasCode(error, "FORBIDDEN"),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(skillRoot, { recursive: true, force: true });
  }
});

test("computer read tools share authorized Skill root path semantics with command cwd", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-readable-skill-workspace-"));
  const skillRoot = await fs.mkdtemp(join(tmpdir(), "agentloop-readable-skill-package-"));
  const outside = await fs.mkdtemp(join(tmpdir(), "agentloop-readable-skill-outside-"));
  try {
    await fs.mkdir(join(skillRoot, "references"), { recursive: true });
    await fs.writeFile(join(skillRoot, "SKILL.md"), "# Demo Skill\n");
    await fs.writeFile(join(skillRoot, "references", "outline_schema.md"), "# Outline\nneedle: skill reference\n");
    await fs.writeFile(join(outside, "secret.txt"), "outside\n");
    await fs.symlink(outside, join(skillRoot, "escape"));

    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const tools = [
      "computer_read_file",
      "computer_list_directory",
      "computer_find_files",
      "computer_search_text",
      "computer_write_file",
    ];
    const allowed = registry.materialize(skillRootGrant(tools, skillRoot));

    const read = allowed.prepare({
      id: "read-skill-reference",
      name: "computer_read_file",
      arguments: { path: "@skills/demo-skill/references/outline_schema.md" },
    });
    const readResult = await read.tool.execute(
      { grant: skillRootGrant(tools, skillRoot) },
      read.input,
    ) as { content: string };
    assert.equal(readResult.content, "# Outline\nneedle: skill reference\n");

    const list = allowed.prepare({
      id: "list-skill-reference-directory",
      name: "computer_list_directory",
      arguments: { path: "@skills/demo-skill/references" },
    });
    const listResult = await list.tool.execute(
      { grant: skillRootGrant(tools, skillRoot) },
      list.input,
    ) as Array<{ name: string; type: string }>;
    assert.deepEqual(listResult, [{ name: "outline_schema.md", type: "file" }]);

    const find = allowed.prepare({
      id: "find-skill-reference",
      name: "computer_find_files",
      arguments: { path: "@skills/demo-skill", pattern: "references/*.md" },
    });
    const findResult = await find.tool.execute(
      { grant: skillRootGrant(tools, skillRoot) },
      find.input,
    ) as { matches: string[] };
    assert.deepEqual(findResult.matches, ["@skills/demo-skill/references/outline_schema.md"]);

    const search = allowed.prepare({
      id: "search-skill-reference",
      name: "computer_search_text",
      arguments: { path: "@skills/demo-skill", query: "needle" },
    });
    const searchResult = await search.tool.execute(
      { grant: skillRootGrant(tools, skillRoot) },
      search.input,
    ) as Array<{ path: string; line: number; text: string }>;
    assert.deepEqual(searchResult, [{
      path: "@skills/demo-skill/references/outline_schema.md",
      line: 2,
      text: "needle: skill reference",
    }]);

    const unbound = allowed.prepare({
      id: "read-unbound-skill-reference",
      name: "computer_read_file",
      arguments: { path: "@skills/other-skill/SKILL.md" },
    });
    await assert.rejects(
      () => unbound.tool.execute({ grant: skillRootGrant(tools, skillRoot) }, unbound.input),
      (error: unknown) => hasCode(error, "FORBIDDEN"),
    );

    const escaped = allowed.prepare({
      id: "read-skill-escape",
      name: "computer_read_file",
      arguments: { path: "@skills/demo-skill/escape/secret.txt" },
    });
    await assert.rejects(
      () => escaped.tool.execute({ grant: skillRootGrant(tools, skillRoot) }, escaped.input),
      (error: unknown) => hasCode(error, "FORBIDDEN"),
    );

    const write = allowed.prepare({
      id: "write-skill-reference",
      name: "computer_write_file",
      arguments: { path: "@skills/demo-skill/generated.txt", content: "bad\n" },
    });
    await assert.rejects(
      () => write.tool.execute({ grant: skillRootGrant(tools, skillRoot) }, write.input),
      (error: unknown) => hasCode(error, "FORBIDDEN"),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(skillRoot, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test("computer_run_command can use an authorized visible directory as read-only cwd", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-command-visible-workspace-"));
  const visible = await fs.mkdtemp(join(tmpdir(), "agentloop-command-visible-root-"));
  try {
    await fs.mkdir(join(visible, "nested"), { recursive: true });
    await fs.writeFile(join(visible, "nested", "source.txt"), "VISIBLE-SOURCE-OK\n");
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root, {
      executableAliases: { "trusted-node": process.execPath },
    })));
    const allowed = registry.materialize(visibleGrant(["computer_run_command"], visible));
    const prepared = allowed.prepare({
      id: "visible-script",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node",
        args: ["-e", "process.stdout.write(require('node:fs').readFileSync('nested/source.txt', 'utf8'))"],
        cwd: "@visible/visible_dir_1",
        timeoutMs: 2_000,
      },
    });
    const result = await prepared.tool.execute({
      grant: visibleGrant(["computer_run_command"], visible),
    }, prepared.input) as { exitCode: number | null; stdout: string; fileChanges: unknown[] };
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, "VISIBLE-SOURCE-OK\n");
    assert.deepEqual(result.fileChanges, []);

    const unbound = allowed.prepare({
      id: "unbound-visible-script",
      name: "computer_run_command",
      arguments: {
        command: "trusted-node",
        args: ["-e", "process.stdout.write('bad')"],
        cwd: "@visible/missing",
        timeoutMs: 2_000,
      },
    });
    await assert.rejects(
      () => unbound.tool.execute({ grant: visibleGrant(["computer_run_command"], visible) }, unbound.input),
      (error: unknown) => hasCode(error, "FORBIDDEN"),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(visible, { recursive: true, force: true });
  }
});

test("computer_search_text walks recursively and skips .git/node_modules", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-search-"));
  try {
    await fs.writeFile(join(root, "a.txt"), "hello world\nfoo\n");
    await fs.mkdir(join(root, "sub"));
    await fs.writeFile(join(root, "sub", "b.txt"), "hello again\n");
    await fs.mkdir(join(root, "node_modules"));
    await fs.writeFile(join(root, "node_modules", "c.txt"), "hello node\n");
    await fs.mkdir(join(root, ".git"));
    await fs.writeFile(join(root, ".git", "d.txt"), "hello git\n");
    const executor = new ComputerExecutor(root);
    const matches = await executor.searchText(".", "hello");
    assert.deepEqual(matches, [
      { path: "a.txt", line: 1, text: "hello world" },
      { path: "sub/b.txt", line: 1, text: "hello again" },
    ]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_read_file supports small line windows", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-read-window-"));
  try {
    await fs.writeFile(join(root, "profile.json"), ["one", "two", "three", "four"].join("\n"));
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["computer_read_file"]));
    const definition = allowed.definitions.find((tool) => tool.name === "computer_read_file");
    assert.deepEqual((definition?.inputSchema as { properties: Record<string, unknown> }).properties.offset, {
      type: "integer", minimum: 1,
    });
    const prepared = allowed.prepare({
      id: "read-window",
      name: "computer_read_file",
      arguments: { path: "profile.json", offset: 2, limit: 2 },
    });
    const result = await prepared.tool.execute(grantContext(["computer_read_file"]), prepared.input) as {
      content: string;
      nextOffset?: number;
      truncated: boolean;
    };
    assert.match(result.content, /^two\nthree/);
    assert.equal(result.nextOffset, 4);
    assert.equal(result.truncated, true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("read_file schemas reject mixed single-window and range-window arguments", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-read-schema-"));
  try {
    const computerRegistry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const computerAllowed = computerRegistry.materialize(grant(["computer_read_file"]));
    const computerDefinition = computerAllowed.definitions.find((tool) => tool.name === "computer_read_file");
    assertReadFileSchemaForbidsMixedWindows(computerDefinition?.inputSchema);
    assert.throws(
      () => computerAllowed.prepare({
        id: "mixed-computer-read",
        name: "computer_read_file",
        arguments: { path: "profile.json", offset: 1, ranges: [{ offset: 1, limit: 1 }] },
      }),
      (error: unknown) => hasCode(error, "BAD_REQUEST")
        && error instanceof Error
        && /ranges cannot be combined with offset or limit/.test(error.message),
    );

    const visibleRegistry = new ToolRegistry(createVisibleDirectoryTools());
    const visibleAllowed = visibleRegistry.materialize(visibleGrant(["visible_read_file"], root));
    const visibleDefinition = visibleAllowed.definitions.find((tool) => tool.name === "visible_read_file");
    assertReadFileSchemaForbidsMixedWindows(visibleDefinition?.inputSchema);
    assert.throws(
      () => visibleAllowed.prepare({
        id: "mixed-visible-read",
        name: "visible_read_file",
        arguments: { rootId: "visible_dir_1", path: "profile.json", limit: 1, ranges: [{ offset: 1 }] },
      }),
      (error: unknown) => hasCode(error, "BAD_REQUEST")
        && error instanceof Error
        && /ranges cannot be combined with offset or limit/.test(error.message),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_read_file reads line windows beyond the default byte prefix", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-read-late-window-"));
  try {
    const lines = Array.from({ length: 30_050 }, (_, index) =>
      index === 30_020 ? "target: late evidence" : `filler ${index.toString().padStart(5, "0")} ${"x".repeat(20)}`
    );
    await fs.writeFile(join(root, "large.md"), lines.join("\n"));
    const executor = new ComputerExecutor(root);

    const prefix = await executor.readFile("large.md");
    assert.equal(prefix.truncated, true);
    assert.equal(prefix.content.includes("target: late evidence"), false);

    const window = await executor.readFile("large.md", undefined, { offset: 30_020, limit: 3 });
    assert.match(window.content, /target: late evidence/);
    assert.equal(window.offset, 30_020);
    assert.equal(window.limit, 3);
    assert.equal(window.totalLines, 30_050);
    assert.equal(window.nextOffset, 30_023);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_read_file preserves trailing spaces and blank lines in patchable line windows", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-read-whitespace-window-"));
  try {
    await fs.writeFile(join(root, "whitespace.txt"), "first\n\nlast  ");
    const window = await new ComputerExecutor(root).readFile("whitespace.txt", undefined, { offset: 1, limit: 3 });
    assert.equal(window.content, "first\n\nlast  ");
    assert.deepEqual(window.ranges?.[0], {
      offset: 1,
      limit: 3,
      startLine: 1,
      endLine: 3,
      content: "first\n\nlast  ",
      truncated: false,
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_read_file supports multiple evidence ranges in one call", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-read-ranges-"));
  try {
    await fs.writeFile(join(root, "brief.md"), ["one", "two", "three", "four", "five"].join("\n"));
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["computer_read_file"]));
    const prepared = allowed.prepare({
      id: "read-ranges",
      name: "computer_read_file",
      arguments: {
        path: "brief.md",
        ranges: [
          { offset: 2, limit: 1 },
          { offset: 5, limit: 1 },
        ],
      },
    });
    const result = await prepared.tool.execute(grantContext(["computer_read_file"]), prepared.input) as {
      content: string;
      ranges: Array<{ content: string; startLine: number; endLine: number }>;
    };
    assert.match(result.content, /brief\.md lines 2-2/);
    assert.match(result.content, /brief\.md lines 5-5/);
    assert.deepEqual(result.ranges.map((range) => [range.startLine, range.endLine, range.content]), [
      [2, 2, "two"],
      [5, 5, "five"],
    ]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_find_files finds files by glob without dumping directory trees", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-find-files-"));
  try {
    await fs.mkdir(join(root, "reports"), { recursive: true });
    await fs.mkdir(join(root, "node_modules"), { recursive: true });
    await fs.writeFile(join(root, "reports", "scenario.json"), "{}");
    await fs.writeFile(join(root, "reports", "scenario.md"), "# report\n");
    await fs.writeFile(join(root, "node_modules", "ignored.json"), "{}");
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["computer_find_files"]));
    const prepared = allowed.prepare({
      id: "find-json",
      name: "computer_find_files",
      arguments: { pattern: "**/*.json", limit: 10 },
    });
    const result = await prepared.tool.execute(grantContext(["computer_find_files"]), prepared.input) as {
      matches: string[];
      truncated: boolean;
    };
    assert.deepEqual(result.matches, ["reports/scenario.json"]);
    assert.equal(result.truncated, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_find_files treats an empty path as the workspace root", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-find-files-empty-path-"));
  try {
    await fs.mkdir(join(root, "reports"), { recursive: true });
    await fs.writeFile(join(root, "reports", "scenario.json"), "{}");
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["computer_find_files"]));
    const prepared = allowed.prepare({
      id: "find-json-empty-path",
      name: "computer_find_files",
      arguments: { pattern: "**/*.json", path: "", limit: 10 },
    });
    const result = await prepared.tool.execute(grantContext(["computer_find_files"]), prepared.input) as {
      matches: string[];
      truncated: boolean;
    };
    assert.deepEqual(result.matches, ["reports/scenario.json"]);
    assert.equal(result.truncated, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("visible directory tools read only from explicitly granted local directories", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-visible-root-"));
  const outside = await fs.mkdtemp(join(tmpdir(), "agentloop-visible-outside-"));
  try {
    await fs.mkdir(join(root, "materials"), { recursive: true });
    await fs.writeFile(join(root, "materials", "brief.md"), "# Brief\nlocal evidence\n");
    await fs.writeFile(join(outside, "secret.md"), "not granted\n");
    const registry = new ToolRegistry(createVisibleDirectoryTools());
    const allowed = registry.materialize(visibleGrant(["visible_list_directory", "visible_find_files", "visible_read_file"], root));

    const listRoot = allowed.prepare({
      id: "list-visible-root",
      name: "visible_list_directory",
      arguments: { rootId: "visible_dir_1", path: "/" },
    });
    const listed = await listRoot.tool.execute(
      { grant: visibleGrant(["visible_list_directory", "visible_find_files", "visible_read_file"], root) },
      listRoot.input,
    ) as { entries: Array<{ name: string; type: string }> };
    assert.ok(listed.entries.some((entry) => entry.name === "materials" && entry.type === "directory"));

    const find = allowed.prepare({
      id: "find-visible",
      name: "visible_find_files",
      arguments: { rootId: "visible_dir_1", pattern: "**/brief.md" },
    });
    const found = await find.tool.execute(
      { grant: visibleGrant(["visible_find_files", "visible_read_file"], root) },
      find.input,
    ) as {
      schema: string;
      rootId: string;
      matches: string[];
      limit: number;
      returned: number;
      totalMatches: number;
      truncated: boolean;
      evidenceReceipt: { schema: string; sourceRefs: Array<{ path: string }> };
    };
    assert.equal(found.schema, "agentloop.visibleFindFiles/v1");
    assert.deepEqual(found.matches, ["materials/brief.md"]);
    assert.deepEqual({
      rootId: found.rootId,
      limit: found.limit,
      returned: found.returned,
      totalMatches: found.totalMatches,
      truncated: found.truncated,
    }, {
      rootId: "visible_dir_1",
      limit: 1000,
      returned: 1,
      totalMatches: 1,
      truncated: false,
    });
    assert.equal(found.evidenceReceipt.schema, "agentloop.toolEvidenceReceipt/v1");
    assert.equal(found.evidenceReceipt.sourceRefs[0]?.path, "materials/brief.md");

    const read = allowed.prepare({
      id: "read-visible",
      name: "visible_read_file",
      arguments: { rootId: "visible_dir_1", path: "materials/brief.md" },
    });
    const content = await read.tool.execute(
      { grant: visibleGrant(["visible_find_files", "visible_read_file"], root) },
      read.input,
    ) as { content: string; path: string; evidenceReceipt: { schema: string; sourceRefs: Array<{ sourceRefId: string; path: string; rootId: string }>; evidenceKinds: { satisfied: string[] } } };
    assert.equal(content.path, "materials/brief.md");
    assert.match(content.content, /local evidence/);
    assert.equal(content.evidenceReceipt.schema, "agentloop.toolEvidenceReceipt/v1");
    assert.deepEqual(content.evidenceReceipt.evidenceKinds.satisfied, ["source_read", "source_summary", "source_refs"]);
    assert.equal(content.evidenceReceipt.sourceRefs[0].path, "materials/brief.md");
    assert.equal(content.evidenceReceipt.sourceRefs[0].rootId, "visible_dir_1");
    assert.match(content.evidenceReceipt.sourceRefs[0].sourceRefId, /^visible-source:/);

    const readByRef = allowed.prepare({
      id: "read-visible-ref",
      name: "visible_read_file",
      arguments: { sourceRef: found.evidenceReceipt.sourceRefs[0] },
    });
    const contentByRef = await readByRef.tool.execute(
      { grant: visibleGrant(["visible_find_files", "visible_read_file"], root) },
      readByRef.input,
    ) as { content: string; path: string };
    assert.equal(contentByRef.path, "materials/brief.md");
    assert.match(contentByRef.content, /local evidence/);

    await assert.rejects(
      () => read.tool.execute(
        { grant: visibleGrant(["visible_list_directory", "visible_find_files", "visible_read_file"], root) },
        { rootId: "missing", path: "materials/brief.md" },
      ),
      (error: unknown) => hasCode(error, "FORBIDDEN"),
    );
    await assert.rejects(
      () => read.tool.execute(
        { grant: visibleGrant(["visible_list_directory", "visible_find_files", "visible_read_file"], root) },
        { rootId: "visible_dir_1", path: "../" + join(outside, "secret.md") },
      ),
      (error: unknown) => hasCode(error, "FORBIDDEN"),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test("visible directory indexing creates source summary evidence for large directory analysis", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-visible-index-"));
  try {
    await fs.mkdir(join(root, "kb"), { recursive: true });
    for (let index = 1; index <= 5; index += 1) {
      const category = index <= 3 ? "财税业务 > 报账平台" : "行政业务 > 商旅";
      await fs.writeFile(join(root, "kb", `KB-${String(index).padStart(4, "0")} topic ${index}.md`), `# Topic ${index}\n分类：${category}\n问题：如何处理 ${index}\n`);
    }
    await fs.writeFile(join(root, "notes.txt"), "plain note\n");
    const registry = new ToolRegistry(createVisibleDirectoryTools());
    const allowed = registry.materialize(visibleGrant(["visible_index_directory"], root));
    const prepared = allowed.prepare({
      id: "index-visible",
      name: "visible_index_directory",
      arguments: { rootId: "visible_dir_1", path: ".", sampleLimit: 3, groupPrefixLength: 7 },
    });
    const result = await prepared.tool.execute(
      { grant: visibleGrant(["visible_index_directory"], root) },
      prepared.input,
    ) as {
      schema: string;
      rootId: string;
      totalFiles: number;
      indexRef: string;
      extensions: Record<string, number>;
      samplePaths: string[];
      fieldProfiles: Array<{
        field: string;
        observed: number;
        uniqueValues: number;
        topValues: Array<{ value: string; count: number; samplePaths: string[] }>;
        hierarchy?: { nodes: Array<{ path: string[]; count: number }> };
      }>;
      evidenceKinds: { satisfied: string[]; caveated: string[]; failed: string[] };
      caveats: string[];
      evidenceReceipt: {
        schema: string;
        sourceType: string;
        facts: Array<{ kind: string; indexRef: string }>;
        evidenceKinds: { satisfied: string[]; caveated: string[]; failed: string[] };
      };
    };

    assert.equal(result.schema, "agentloop.sourceSummary/v1");
    assert.equal(result.rootId, "visible_dir_1");
    assert.equal(result.totalFiles, 6);
    assert.equal(result.extensions[".md"], 5);
    assert.equal(result.extensions[".txt"], 1);
    assert.equal(result.samplePaths.length, 3);
    const categoryProfile = result.fieldProfiles.find((profile) => profile.field === "分类");
    assert.equal(categoryProfile?.observed, 5);
    assert.equal(categoryProfile?.uniqueValues, 2);
    assert.equal(categoryProfile?.topValues[0]?.value, "财税业务 > 报账平台");
    assert.equal(categoryProfile?.topValues[0]?.count, 3);
    assert.equal(categoryProfile?.topValues[0]?.samplePaths.length, 2);
    assert.ok(categoryProfile?.topValues[0]?.samplePaths.every((path) => /^kb\/KB-000[123] topic [123]\.md$/.test(path)));
    assert.ok(categoryProfile?.hierarchy?.nodes.some((node) => node.path.join(" > ") === "财税业务" && node.count === 3));
    assert.ok(result.evidenceKinds.satisfied.includes("source_summary"));
    assert.ok(result.evidenceKinds.satisfied.includes("record_counts"));
    assert.ok(result.evidenceKinds.caveated.includes("explicit_caveats"));
    assert.equal(result.evidenceKinds.failed.length, 0);
    assert.ok(result.caveats.some((item) => /does not read every file body/.test(item)));
    assert.equal(result.evidenceReceipt.schema, "agentloop.toolEvidenceReceipt/v1");
    assert.equal(result.evidenceReceipt.sourceType, "visible_directory");
    assert.equal(result.evidenceReceipt.facts[0]?.kind, "source_summary");
    assert.equal(result.evidenceReceipt.facts[0]?.indexRef, result.indexRef);
    assert.ok(result.evidenceReceipt.evidenceKinds.satisfied.includes("record_counts"));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("visible directory indexing does not claim complete record counts after a bounded scan", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-visible-index-truncated-"));
  try {
    for (let index = 1; index <= 3; index += 1) {
      await fs.writeFile(join(root, `doc-${index}.md`), `# ${index}\n`);
    }
    const registry = new ToolRegistry(createVisibleDirectoryTools());
    const allowed = registry.materialize(visibleGrant(["visible_index_directory"], root));
    const prepared = allowed.prepare({
      id: "index-visible-truncated",
      name: "visible_index_directory",
      arguments: { rootId: "visible_dir_1", path: ".", maxFiles: 2 },
    });
    const result = await prepared.tool.execute(
      { grant: visibleGrant(["visible_index_directory"], root) },
      prepared.input,
    ) as {
      truncated: boolean;
      evidenceKinds: { satisfied: string[] };
      evidenceReceipt: { evidenceKinds: { satisfied: string[] } };
    };

    assert.equal(result.truncated, true);
    assert.equal(result.evidenceKinds.satisfied.includes("record_counts"), false);
    assert.equal(result.evidenceReceipt.evidenceKinds.satisfied.includes("record_counts"), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("visible directory indexing profiles spreadsheet structure generically", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-visible-spreadsheet-profile-"));
  try {
    await writeMinimalXlsx(join(root, "scores.xlsx"), "Scores", [
      ["Name", "Score", "Weighted"],
      ["Alice", 91, { formula: "B2*0.5", value: 45.5 }],
      ["Bob", 82, { formula: "B3*0.5", value: 41 }],
    ], ["A1:C1"]);
    await fs.writeFile(join(root, "raw.csv"), "dept,count\n研发,20\n设计,3\n");
    const registry = new ToolRegistry(createVisibleDirectoryTools());
    const allowed = registry.materialize(visibleGrant(["visible_index_directory"], root));
    const prepared = allowed.prepare({
      id: "index-spreadsheets",
      name: "visible_index_directory",
      arguments: { rootId: "visible_dir_1", path: ".", sampleLimit: 10, spreadsheetProfile: true },
    });
    const result = await prepared.tool.execute(
      { grant: visibleGrant(["visible_index_directory"], root) },
      prepared.input,
    ) as {
      spreadsheetProfile: {
        schema: string;
        workbookCount: number;
        profiledWorkbookCount: number;
        signatures: Array<{ count: number; samplePaths: string[]; sheetNames: string[]; sheetShapes: string[] }>;
        files: Array<{
          path: string;
          workbookType: string;
          sheetCount: number;
          sheets: Array<{
            name: string;
            rowCount: number;
            columnCount: number;
            mergedCellCount: number;
            formulaCellCount: number;
            valueKinds: Record<string, number>;
            candidateHeaders: Array<{ row: number; range: string; values: string[] }>;
          }>;
        }>;
      };
      evidenceKinds: { satisfied: string[] };
      evidenceReceipt: { facts: Array<{ spreadsheetProfile?: { workbookCount: number } }>; evidenceKinds: { satisfied: string[] } };
    };

    assert.equal(result.spreadsheetProfile.schema, "agentloop.spreadsheetProfile/v1");
    assert.equal(result.spreadsheetProfile.workbookCount, 2);
    assert.equal(result.spreadsheetProfile.profiledWorkbookCount, 2);
    assert.ok(result.spreadsheetProfile.signatures.length >= 1);
    const workbook = result.spreadsheetProfile.files.find((file) => file.path === "scores.xlsx");
    assert.equal(workbook?.workbookType, "xlsx");
    assert.equal(workbook?.sheetCount, 1);
    assert.equal(workbook?.sheets[0]?.name, "Scores");
    assert.equal(workbook?.sheets[0]?.rowCount, 3);
    assert.equal(workbook?.sheets[0]?.columnCount, 3);
    assert.equal(workbook?.sheets[0]?.mergedCellCount, 1);
    assert.equal(workbook?.sheets[0]?.formulaCellCount, 2);
    assert.equal(workbook?.sheets[0]?.candidateHeaders[0]?.range, "A1:C1");
    assert.deepEqual(workbook?.sheets[0]?.candidateHeaders[0]?.values, ["Name", "Score", "Weighted"]);
    const csv = result.spreadsheetProfile.files.find((file) => file.path === "raw.csv");
    assert.equal(csv?.workbookType, "csv");
    assert.deepEqual(csv?.sheets[0]?.candidateHeaders[0]?.values, ["dept", "count"]);
    assert.ok(result.evidenceKinds.satisfied.includes("schema_summary"));
    assert.ok(result.evidenceKinds.satisfied.includes("record_counts"));
    assert.equal(result.evidenceReceipt.facts[0]?.spreadsheetProfile?.workbookCount, 2);
    assert.ok(result.evidenceReceipt.evidenceKinds.satisfied.includes("schema_summary"));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("profileSpreadsheets reads multiple workbooks with bounded concurrency", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-spreadsheet-profile-concurrency-"));
  try {
    for (const name of ["a.xlsx", "b.xlsx", "c.xlsx", "d.xlsx"]) {
      await writeMinimalXlsx(join(root, name), "Sheet1", [
        ["Name", "Score"],
        ["Alice", 91],
      ]);
    }
    const files = await Promise.all(["a.xlsx", "b.xlsx", "c.xlsx", "d.xlsx"].map(async (path) => ({
      path,
      bytes: (await fs.stat(join(root, path))).size,
    })));
    const result = await profileSpreadsheets(root, files, { maxFiles: 4 });
    assert.equal(result.profiledWorkbookCount, 4);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("visible_extract_tables writes durable generic spreadsheet extraction evidence", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-visible-table-source-"));
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-visible-table-workspace-"));
  try {
    await writeMinimalXlsx(join(root, "scores.xlsx"), "Scores", [
      ["Name", "Score"],
      ["Alice", 91],
      ["Bob", 82],
    ]);
    const registry = new ToolRegistry(createVisibleDirectoryTools());
    const runtimeGrant = visibleGrant(["visible_extract_tables"], root, workspace);
    const allowed = registry.materialize(runtimeGrant);
    const prepared = allowed.prepare({
      id: "extract-tables",
      name: "visible_extract_tables",
      arguments: {
        rootId: "visible_dir_1",
        files: [{ path: "scores.xlsx" }],
        maxRowsPerSheet: 10,
        maxTotalCells: 100,
      },
    });
    const result = await prepared.tool.execute(
      { grant: runtimeGrant },
      prepared.input,
    ) as {
      schema: string;
      totalRows: number;
      totalRecords: number;
      totalCells: number;
      artifact: {
        path: string;
        sha256: string;
        bytes: number;
        schema: string;
        manifest: {
          schema: string;
          totalTables: number;
          totalRecords: number;
          tables: Array<{
            filePath: string;
            sheetName: string;
            recordsPointer: string;
            rowsPointer: string;
            columnsPointer: string;
            sourceRange?: string;
            headerRange?: string;
            recordRows?: { first: number; last: number };
            fields: Array<{ name: string; address: string; valueKinds: Record<string, number> }>;
            sampleRecords: Array<{ row: number; sourceRange: string; values: Record<string, string | number> }>;
            sourceRanges: string[];
          }>;
        };
      };
      files: Array<{ sheets: Array<{
        columns: Array<{ name: string }>;
        rows: Array<{ cells: Array<{ value: string | number }> }>;
        records: Array<{ row: number; values: Record<string, string | number> }>;
      }> }>;
      evidenceReceipt: {
        evidenceKinds: { satisfied: string[]; caveated: string[] };
        facts: Array<{
          artifact: {
            path: string;
            manifest: {
              schema: string;
              tables: Array<{ recordsPointer: string; sampleRecords: Array<{ values: Record<string, string | number> }> }>;
            };
          };
        }>;
      };
    };

    assert.equal(result.schema, "agentloop.visibleTableExtraction/v1");
    assert.equal(result.totalRows, 3);
    assert.equal(result.totalRecords, 2);
    assert.equal(result.totalCells, 6);
    assert.deepEqual(result.files[0]?.sheets[0]?.columns.map((column) => column.name), ["Name", "Score"]);
    assert.equal(result.files[0]?.sheets[0]?.rows[1]?.cells[0]?.value, "Alice");
    assert.deepEqual(result.files[0]?.sheets[0]?.records[0]?.values, { Name: "Alice", Score: 91 });
    assert.equal(result.artifact.schema, "agentloop.tableExtractionArtifact/v1");
    assert.equal(result.artifact.manifest.schema, "agentloop.tableExtractionArtifactManifest/v1");
    assert.equal(result.artifact.manifest.totalTables, 1);
    assert.equal(result.artifact.manifest.totalRecords, 2);
    assert.equal(result.artifact.manifest.tables[0]?.filePath, "scores.xlsx");
    assert.equal(result.artifact.manifest.tables[0]?.sheetName, "Scores");
    assert.equal(result.artifact.manifest.tables[0]?.recordsPointer, "/files/0/sheets/0/records");
    assert.equal(result.artifact.manifest.tables[0]?.rowsPointer, "/files/0/sheets/0/rows");
    assert.equal(result.artifact.manifest.tables[0]?.columnsPointer, "/files/0/sheets/0/columns");
    assert.equal(result.artifact.manifest.tables[0]?.sourceRange, "A1:B3");
    assert.equal(result.artifact.manifest.tables[0]?.headerRange, "A1:B1");
    assert.deepEqual(result.artifact.manifest.tables[0]?.recordRows, { first: 2, last: 3 });
    assert.deepEqual(result.artifact.manifest.tables[0]?.fields.map((field) => field.name), ["Name", "Score"]);
    assert.deepEqual(result.artifact.manifest.tables[0]?.sampleRecords[0]?.values, { Name: "Alice", Score: 91 });
    assert.ok(result.artifact.manifest.tables[0]?.sourceRanges.includes("A1:B3"));
    const artifactContent = await fs.readFile(join(workspace, result.artifact.path), "utf8");
    assert.equal(createHash("sha256").update(artifactContent).digest("hex"), result.artifact.sha256);
    assert.ok(result.evidenceReceipt.evidenceKinds.satisfied.includes("schema_summary"));
    assert.ok(result.evidenceReceipt.evidenceKinds.satisfied.includes("record_counts"));
    assert.ok(result.evidenceReceipt.evidenceKinds.satisfied.includes("structured_extraction_artifact"));
    assert.ok(result.evidenceReceipt.evidenceKinds.satisfied.includes("explicit_caveats"));
    assert.equal(result.evidenceReceipt.evidenceKinds.caveated.includes("explicit_caveats"), false);
    assert.equal(result.evidenceReceipt.facts[0]?.artifact.path, result.artifact.path);
    assert.equal(result.evidenceReceipt.facts[0]?.artifact.manifest.schema, "agentloop.tableExtractionArtifactManifest/v1");
    assert.equal(result.evidenceReceipt.facts[0]?.artifact.manifest.tables[0]?.recordsPointer, "/files/0/sheets/0/records");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("computer_summarize_table_artifact covers all extracted tables with compact generic statistics", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-table-artifact-summary-"));
  try {
    const artifactPath = join(root, ".agentloop", "table-extractions", "aa");
    await fs.mkdir(artifactPath, { recursive: true });
    await fs.writeFile(join(artifactPath, "artifact.json"), JSON.stringify({
      schema: "agentloop.visibleTableExtraction/v1",
      requested: 2,
      returned: 2,
      totalRows: 6,
      totalRecords: 4,
      totalCells: 12,
      truncated: false,
      caveats: [],
      files: [
        {
          path: "a.xlsx",
          sheets: [{
            name: "Scores",
            index: 0,
            sourceRange: "A1:B3",
            columns: [
              { index: 1, address: "A", name: "Name", nonEmptyCellCount: 2, valueKinds: { text: 2 } },
              { index: 2, address: "B", name: "Score", nonEmptyCellCount: 2, valueKinds: { number: 2 } },
            ],
            records: [
              { row: 2, sourceRange: "A2:B2", values: { Name: "Alice", Score: 91 }, cellCount: 2 },
              { row: 3, sourceRange: "A3:B3", values: { Name: "Bob", Score: 82 }, cellCount: 2 },
            ],
            rowCount: 3,
            recordCount: 2,
            cellCount: 6,
            truncated: false,
          }],
        },
        {
          path: "b.xlsx",
          sheets: [{
            name: "Scores",
            index: 0,
            sourceRange: "A1:B3",
            columns: [
              { index: 1, address: "A", name: "Name", nonEmptyCellCount: 2, valueKinds: { text: 2 } },
              { index: 2, address: "B", name: "Score", nonEmptyCellCount: 2, valueKinds: { number: 2 } },
            ],
            records: [
              { row: 2, sourceRange: "A2:B2", values: { Name: "Carol", Score: 88 }, cellCount: 2 },
              { row: 3, sourceRange: "A3:B3", values: { Name: "Dave", Score: 95 }, cellCount: 2 },
            ],
            rowCount: 3,
            recordCount: 2,
            cellCount: 6,
            truncated: false,
          }],
        },
      ],
    }));
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["computer_summarize_table_artifact"]));
    const prepared = allowed.prepare({
      id: "summarize-table-artifact",
      name: "computer_summarize_table_artifact",
      arguments: {
        path: ".agentloop/table-extractions/aa/artifact.json",
        sampleRecords: 1,
      },
    });
    const result = await prepared.tool.execute(
      grantContext(["computer_summarize_table_artifact"]),
      prepared.input,
    ) as {
      schema: string;
      requested: number;
      returned: number;
      tableCount: number;
      returnedTables: number;
      tables: Array<{
        filePath: string;
        recordsPointer: string;
        recordCount: number;
        fields: Array<{ name: string }>;
        numericFields: Array<{ name: string; count: number; min: number; max: number; mean: number }>;
        textSamples: Record<string, string[]>;
        sampleRecords: Array<{ values: Record<string, string | number> }>;
      }>;
      evidenceReceipt: {
        sourceRefs: Array<{ filePath: string; recordsPointer: string; recordCount: number }>;
        facts: Array<{ fullTableCoverage: boolean; tableCount: number; returnedTables: number }>;
        evidenceKinds: { satisfied: string[]; caveated: string[] };
      };
    };

    assert.equal(result.schema, "agentloop.tableArtifactSummary/v1");
    assert.equal(result.requested, 2);
    assert.equal(result.returned, 2);
    assert.equal(result.tableCount, 2);
    assert.equal(result.returnedTables, 2);
    assert.deepEqual(result.tables.map((table) => table.filePath), ["a.xlsx", "b.xlsx"]);
    assert.equal(result.tables[0]?.recordsPointer, "/files/0/sheets/0/records");
    assert.deepEqual(result.tables[0]?.fields.map((field) => field.name), ["Name", "Score"]);
    assert.deepEqual(result.tables[0]?.numericFields[0], { name: "Score", count: 2, min: 82, max: 91, sum: 173, mean: 86.5 });
    assert.deepEqual(result.tables[1]?.textSamples.Name, ["Carol", "Dave"]);
    assert.deepEqual(result.tables[1]?.sampleRecords[0]?.values, { Name: "Carol", Score: 88 });
    assert.equal(result.evidenceReceipt.facts[0]?.fullTableCoverage, true);
    assert.equal(result.evidenceReceipt.facts[0]?.tableCount, 2);
    assert.equal(result.evidenceReceipt.sourceRefs[1]?.recordsPointer, "/files/1/sheets/0/records");
    assert.ok(result.evidenceReceipt.evidenceKinds.satisfied.includes("record_counts"));
    assert.ok(result.evidenceReceipt.evidenceKinds.satisfied.includes("structured_extraction_artifact"));
    assert.equal(result.evidenceReceipt.evidenceKinds.caveated.length, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_aggregate_table_artifact derives complete group counts from structured records", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-table-artifact-aggregate-"));
  try {
    const directory = join(root, ".agentloop", "table-extractions", "aa");
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(join(directory, "artifact.json"), JSON.stringify({
      schema: "agentloop.visibleTableExtraction/v1",
      requested: 1,
      returned: 1,
      totalRows: 5,
      totalRecords: 4,
      totalCells: 8,
      truncated: false,
      caveats: [],
      files: [{
        path: "tasks.xlsx",
        sheets: [{
          name: "Tasks",
          index: 0,
          sourceRange: "A1:B5",
          columns: [
            { index: 1, address: "A", name: "Owner", nonEmptyCellCount: 4, valueKinds: { text: 4 } },
            { index: 2, address: "B", name: "State", nonEmptyCellCount: 4, valueKinds: { text: 4 } },
          ],
          records: [
            { row: 2, sourceRange: "A2:B2", values: { Owner: "A", State: "failed" }, cellCount: 2 },
            { row: 3, sourceRange: "A3:B3", values: { Owner: "B", State: "done" }, cellCount: 2 },
            { row: 4, sourceRange: "A4:B4", values: { Owner: "A", State: "failed" }, cellCount: 2 },
            { row: 5, sourceRange: "A5:B5", values: { Owner: "C", State: "done" }, cellCount: 2 },
          ],
          rowCount: 5,
          recordCount: 4,
          cellCount: 10,
          truncated: false,
        }],
      }],
    }));
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["computer_aggregate_table_artifact"]));
    const prepared = allowed.prepare({
      id: "aggregate-table-artifact",
      name: "computer_aggregate_table_artifact",
      arguments: {
        path: ".agentloop/table-extractions/aa/artifact.json",
        queries: [{ operation: "count", groupBy: "Owner" }, { operation: "count", where: [{ field: "State", equals: "failed" }] }],
      },
    });
    const result = await prepared.tool.execute(
      grantContext(["computer_aggregate_table_artifact"]),
      prepared.input,
    ) as {
      schema: string;
      coverage: { complete: boolean; totalRecords: number; truncated: boolean };
      results: Array<{ groupBy?: string; groups?: Array<{ value: string; count: number }>; value?: number; complete: boolean }>;
      resultRef: { schema: string; path: string; sha256: string; results: Array<{ groupsPointer?: string }> };
      evidenceReceipt: { evidenceKinds: { satisfied: string[]; failed: string[] } };
    };

    assert.equal(result.schema, "agentloop.tableArtifactAggregation/v1");
    assert.deepEqual(result.coverage, { complete: true, totalTables: 1, totalRecords: 4, truncated: false });
    assert.deepEqual(result.results[0]?.groups, [{ value: "A", count: 2 }, { value: "B", count: 1 }, { value: "C", count: 1 }]);
    assert.equal(result.results[1]?.value, 2);
    assert.ok(result.results.every((item) => item.complete));
    assert.equal(result.resultRef.schema, "agentloop.tableAggregationResultRef/v1");
    assert.equal(result.resultRef.results[0]?.groupsPointer, "/results/0/groups");
    const materialized = JSON.parse(await fs.readFile(join(root, result.resultRef.path), "utf8")) as {
      schema: string;
      results: Array<{ groups?: Array<{ value: string; count: number }> }>;
    };
    assert.equal(materialized.schema, "agentloop.tableAggregationResult/v1");
    assert.deepEqual(materialized.results[0]?.groups, [{ value: "A", count: 2 }, { value: "B", count: 1 }, { value: "C", count: 1 }]);
    const reader = registry.materialize(grant(["computer_read_json"]));
    const readGroups = reader.prepare({
      id: "read-materialized-groups",
      name: "computer_read_json",
      arguments: {
        path: result.resultRef.path,
        queries: [{ pointer: "/results/0/groups", offset: 1, limit: 1 }],
      },
    });
    const groupWindow = await readGroups.tool.execute(
      grantContext(["computer_read_json"]),
      readGroups.input,
    ) as { queries: Array<{ value?: Array<{ value: string; count: number }>; returned?: number; totalItems?: number }> };
    assert.equal(groupWindow.queries[0]?.totalItems, 3);
    assert.deepEqual(groupWindow.queries[0]?.value, [{ value: "B", count: 1 }]);
    assert.ok(result.evidenceReceipt.evidenceKinds.satisfied.includes("table_coverage"));
    assert.equal(result.evidenceReceipt.evidenceKinds.failed.includes("table_coverage"), false);

    const limited = allowed.prepare({
      id: "aggregate-table-artifact-window",
      name: "computer_aggregate_table_artifact",
      arguments: {
        path: ".agentloop/table-extractions/aa/artifact.json",
        queries: [{ operation: "count", groupBy: "Owner", maxGroups: 2 }],
      },
    });
    const limitedResult = await limited.tool.execute(
      grantContext(["computer_aggregate_table_artifact"]),
      limited.input,
    ) as {
      results: Array<{ groups?: Array<{ value: string; count: number }>; complete: boolean; groupCount?: number; returnedGroupCount?: number; nextGroupOffset?: number }>;
      resultRef: { path: string };
      evidenceReceipt: { evidenceKinds: { satisfied: string[]; failed: string[] } };
    };
    assert.equal(limitedResult.results[0]?.groups?.length, 2);
    assert.equal(limitedResult.results[0]?.groupCount, 3);
    assert.equal(limitedResult.results[0]?.returnedGroupCount, 2);
    assert.equal(limitedResult.results[0]?.nextGroupOffset, 2);
    assert.equal(limitedResult.results[0]?.complete, false);
    assert.equal(limitedResult.evidenceReceipt.evidenceKinds.satisfied.includes("table_coverage"), false);
    assert.ok(limitedResult.evidenceReceipt.evidenceKinds.failed.includes("table_coverage"));
    const completeWindowSource = JSON.parse(await fs.readFile(join(root, limitedResult.resultRef.path), "utf8")) as {
      results: Array<{ groups?: Array<{ value: string; count: number }> }>;
    };
    assert.equal(completeWindowSource.results[0]?.groups?.length, 3);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("visible_find_files reports total matches when returned paths are truncated", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-visible-find-total-"));
  try {
    for (let index = 1; index <= 4; index += 1) {
      await fs.writeFile(join(root, `doc-${index}.md`), `# ${index}\n`);
    }
    const registry = new ToolRegistry(createVisibleDirectoryTools());
    const allowed = registry.materialize(visibleGrant(["visible_find_files"], root));
    const prepared = allowed.prepare({
      id: "find-visible",
      name: "visible_find_files",
      arguments: { rootId: "visible_dir_1", pattern: "*.md", limit: 2 },
    });
    const result = await prepared.tool.execute(
      { grant: visibleGrant(["visible_find_files"], root) },
      prepared.input,
    ) as { matches: string[]; returned: number; totalMatches: number; truncated: boolean };

    assert.equal(result.returned, 2);
    assert.equal(result.totalMatches, 4);
    assert.equal(result.truncated, true);
    assert.deepEqual(result.matches, ["doc-1.md", "doc-2.md"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("visible_search_text normalizes empty path and caps broad maxMatches", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-visible-search-normalize-"));
  try {
    for (let index = 1; index <= 3; index += 1) {
      await fs.writeFile(join(root, `KB-${index}.md`), `# ${index}\n分类：财税业务 > 报账平台\n`);
    }
    const registry = new ToolRegistry(createVisibleDirectoryTools());
    const allowed = registry.materialize(visibleGrant(["visible_search_text"], root));
    const prepared = allowed.prepare({
      id: "search-visible",
      name: "visible_search_text",
      arguments: {
        rootId: "visible_dir_1",
        path: "",
        query: "分类：财税业务 > 报账平台",
        maxMatches: 500,
      },
    });
    const result = await prepared.tool.execute(
      { grant: visibleGrant(["visible_search_text"], root) },
      prepared.input,
    ) as { schema: string; matches: Array<{ path: string; text: string }>; evidenceReceipt: { schema: string; facts: Array<{ kind: string; returnedMatches: number }> } };

    assert.equal(result.schema, "agentloop.visibleSearchText/v1");
    assert.equal(result.matches.length, 3);
    assert.match(result.matches[0].text, /报账平台/);
    assert.equal(result.evidenceReceipt.schema, "agentloop.toolEvidenceReceipt/v1");
    assert.equal(result.evidenceReceipt.facts[0]?.kind, "text_search");
    assert.equal(result.evidenceReceipt.facts[0]?.returnedMatches, 3);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("visible_search_text auto-compacts broad results unless full matches are requested", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-visible-search-compact-"));
  try {
    for (let index = 1; index <= 80; index += 1) {
      const category = index <= 60 ? "财税业务 > 标财系统" : "行政业务 > 商旅";
      await fs.writeFile(join(root, `KB-${String(index).padStart(4, "0")}.md`), `# ${index}\n分类：${category}\n`);
    }
    const registry = new ToolRegistry(createVisibleDirectoryTools());
    const allowed = registry.materialize(visibleGrant(["visible_search_text"], root));
    const compact = allowed.prepare({
      id: "search-visible-compact",
      name: "visible_search_text",
      arguments: {
        rootId: "visible_dir_1",
        query: "分类：",
      },
    });
    const compactResult = await compact.tool.execute(
      { grant: visibleGrant(["visible_search_text"], root) },
      compact.input,
    ) as {
      schema: string;
      resultMode: string;
      returnedMatches: number;
      truncated: boolean;
      matches?: unknown;
      sampleMatches: Array<{ path: string; text: string }>;
      textGroups: Array<{ text: string; count: number }>;
      caveats: string[];
      evidenceReceipt: { schema: string; sourceType: string };
    };

    assert.equal(compactResult.schema, "agentloop.visibleSearchSummary/v1");
    assert.equal(compactResult.resultMode, "compact");
    assert.equal(compactResult.returnedMatches, 80);
    assert.equal(compactResult.truncated, false);
    assert.equal(compactResult.matches, undefined);
    assert.equal(compactResult.sampleMatches.length, 12);
    assert.equal(compactResult.textGroups[0]?.text, "分类：财税业务 > 标财系统");
    assert.equal(compactResult.textGroups[0]?.count, 60);
    assert.ok(compactResult.caveats.some((item) => /compacted/.test(item)));
    assert.equal(compactResult.evidenceReceipt.schema, "agentloop.toolEvidenceReceipt/v1");
    assert.equal(compactResult.evidenceReceipt.sourceType, "visible_search_text");

    const full = allowed.prepare({
      id: "search-visible-full",
      name: "visible_search_text",
      arguments: {
        rootId: "visible_dir_1",
        query: "分类：",
        resultMode: "matches",
      },
    });
    const fullResult = await full.tool.execute(
      { grant: visibleGrant(["visible_search_text"], root) },
      full.input,
    ) as { matches: Array<{ path: string; text: string }> };

    assert.equal(fullResult.matches.length, 80);
    assert.match(fullResult.matches[0].text, /分类：/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("visible_read_files reads bounded windows from multiple discovered files", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-visible-read-files-"));
  try {
    await fs.writeFile(join(root, "a.md"), "# A\nfirst\nsecond\n");
    await fs.writeFile(join(root, "b.md"), "# B\nthird\nfourth\n");
    const registry = new ToolRegistry(createVisibleDirectoryTools());
    const allowed = registry.materialize(visibleGrant(["visible_read_files"], root));
    const prepared = allowed.prepare({
      id: "read-visible-batch",
      name: "visible_read_files",
      arguments: {
        rootId: "visible_dir_1",
        files: [
          { path: "a.md", offset: 1, limit: 2 },
          { path: "b.md", ranges: [{ offset: 2, limit: 1 }] },
        ],
        maxTotalCharacters: 10_000,
      },
    });
    const result = await prepared.tool.execute(
      { grant: visibleGrant(["visible_read_files"], root) },
      prepared.input,
    ) as {
      schema: string;
      requested: number;
      returned: number;
      files: Array<{ path: string; content: string; sha256: string }>;
      evidenceReceipt: {
        schema: string;
        sourceRefs: Array<{ path: string; sha256: string }>;
        facts: Array<{ path: string; title?: string; outline: Array<{ line: number; text: string }> }>;
      };
    };

    assert.equal(result.schema, "agentloop.visibleReadFiles/v1");
    assert.equal(result.requested, 2);
    assert.equal(result.returned, 2);
    assert.match(result.files[0].content, /# A/);
    assert.match(result.files[1].content, /third/);
    assert.equal(result.evidenceReceipt.schema, "agentloop.toolEvidenceReceipt/v1");
    assert.equal(result.evidenceReceipt.sourceRefs[0].sha256, result.files[0].sha256);
    assert.equal(result.evidenceReceipt.facts[0].title, "A");
    assert.equal(result.evidenceReceipt.sourceRefs[1].path, "b.md");
    assert.deepEqual(result.evidenceReceipt.facts[0].outline, [{ line: 1, text: "# A" }]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("ComputerExecutor.readFiles uses bounded file-level concurrency while preserving result order", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-read-files-concurrency-"));
  try {
    const executor = new ComputerExecutor(root);
    let active = 0;
    let peak = 0;
    const started: string[] = [];
    executor.readFile = async (path: string) => {
      active += 1;
      peak = Math.max(peak, active);
      started.push(path);
      await delay(path === "a.md" ? 30 : 5);
      active -= 1;
      return {
        content: `content:${path}`,
        bytes: 100,
        truncated: false,
      };
    };

    const result = await executor.readFiles([
      { path: "a.md" },
      { path: "b.md" },
      { path: "c.md" },
      { path: "d.md" },
    ], { maxTotalCharacters: 1_000 });

    assert.equal(peak >= 2, true);
    assert.deepEqual(started, ["a.md", "b.md", "c.md", "d.md"]);
    assert.deepEqual(result.files.map((file) => file.path), ["a.md", "b.md", "c.md", "d.md"]);
    assert.deepEqual(result.files.map((file) => file.content), [
      "content:a.md",
      "content:b.md",
      "content:c.md",
      "content:d.md",
    ]);
    assert.equal(result.returned, 4);
    assert.equal(result.truncated, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_search_text searches a single file path", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-search-file-"));
  try {
    await fs.writeFile(join(root, "only.txt"), "line one\nhello there\nline three\n");
    const executor = new ComputerExecutor(root);
    assert.deepEqual(await executor.searchText("only.txt", "hello"), [
      { path: "only.txt", line: 2, text: "hello there" },
    ]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_search_text returns bounded context windows and read ranges", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-search-context-"));
  try {
    await fs.writeFile(join(root, "plan.md"), [
      "# Plan",
      "before",
      "target decision",
      "after",
      "tail",
    ].join("\n"));
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["computer_search_text"]));
    const prepared = allowed.prepare({
      id: "search-context",
      name: "computer_search_text",
      arguments: { path: ".", query: "target", contextBefore: 1, contextAfter: 1, maxMatches: 5 },
    });
    const result = await prepared.tool.execute(grantContext(["computer_search_text"]), prepared.input) as Array<{
      path: string;
      line: number;
      context?: { startLine: number; endLine: number; content: string };
      readRange?: { offset: number; limit?: number };
    }>;
    assert.deepEqual(result, [{
      path: "plan.md",
      line: 3,
      text: "target decision",
      context: { startLine: 2, endLine: 4, content: "before\ntarget decision\nafter" },
      readRange: { offset: 2, limit: 3 },
    }]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_search_text rejects invalid line and match bounds with structured diagnostics", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-search-arguments-"));
  try {
    const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
    const allowed = registry.materialize(grant(["computer_search_text"]));
    const cases = [
      { field: "contextBefore", value: 21, path: "/contextBefore", minimum: 0, maximum: 20 },
      { field: "contextAfter", value: -1, path: "/contextAfter", minimum: 0, maximum: 20 },
      { field: "maxMatches", value: 201, path: "/maxMatches", minimum: 1, maximum: 200 },
    ] as const;
    for (const item of cases) {
      assert.throws(
        () => allowed.prepare({ id: `invalid-${item.field}`, name: "computer_search_text", arguments: {
          path: "records.json", query: "needle", [item.field]: item.value,
        } }),
        (error: unknown) => {
          assert.equal(hasCode(error, "BAD_REQUEST"), true);
          const details = (error as { details?: Record<string, unknown> }).details;
          assert.equal(details?.code, "invalid_tool_argument");
          assert.equal(details?.tool, "computer_search_text");
          assert.equal(details?.path, item.path);
          assert.equal(details?.received, item.value);
          assert.deepEqual(details?.expected, {
            type: "integer", minimum: item.minimum, maximum: item.maximum,
            ...(item.field === "maxMatches" ? {} : { unit: "lines" }),
          });
          assert.equal(details?.suggested_tool, "computer_read_json");
          assert.equal(details?.reason, "Use computer_read_json for structured JSON artifacts");
          return true;
        },
      );
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_search_text description routes structured results and distinguishes line windows from character windows", () => {
  const root = process.cwd();
  const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
  const definition = registry.materialize(grant(["computer_search_text"])).definitions[0]!;
  assert.match(definition.description, /pure-text search/i);
  assert.match(definition.description, /JSON.*computer_read_json/i);
  assert.match(definition.description, /contextBefore.*contextAfter.*0 through 20/i);
  assert.match(definition.description, /maxMatches.*1 through 200/i);
  assert.match(definition.description, /computer_read_file or read_result/i);
  assert.match(definition.description, /character counts|character offsets|token counts/i);
});

test("computer search executor rejects out-of-range windows instead of truncating them", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-search-executor-bounds-"));
  try {
    const executor = new ComputerExecutor(root);
    await assert.rejects(
      () => executor.searchText(".", "needle", { contextBefore: 21 }),
      (error: unknown) => {
        assert.equal(hasCode(error, "BAD_REQUEST"), true);
        assert.equal((error as { details?: Record<string, unknown> }).details?.path, "/contextBefore");
        return true;
      },
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("computer_search_text delegates to a trusted grep and matches the JS walk", async () => {
  const grep = await findGrep();
  if (grep === undefined) return;
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-search-grep-"));
  try {
    await fs.writeFile(join(root, "a.txt"), "hello world\nfoo bar\n");
    await fs.mkdir(join(root, "sub"));
    await fs.writeFile(join(root, "sub", "b.txt"), "say hello\n");
    await fs.mkdir(join(root, "node_modules"));
    await fs.writeFile(join(root, "node_modules", "c.txt"), "hello node\n");
    const plain = new ComputerExecutor(root);
    const fast = new ComputerExecutor(root, { executableAliases: { grep } });
    const expected = await plain.searchText(".", "hello");
    const actual = await fast.searchText(".", "hello");
    assert.deepEqual(actual, expected);
    assert.ok(actual.length > 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("parseRgJsonLine extracts fields without colon ambiguity", () => {
  const workspaceRoot = "/tmp/ws:root";
  const match = parseRgJsonLine(JSON.stringify({
    type: "match",
    data: {
      path: { text: "/tmp/ws:root/a.txt" },
      lines: { text: "hello: world\n" },
      line_number: 2,
      absolute_offset: 0,
      submatches: [],
    },
  }), workspaceRoot);
  assert.deepEqual(match, { path: "a.txt", line: 2, text: "hello: world" });
});

test("parseGrepLine strips a search root containing ':' before splitting fields", () => {
  const workspaceRoot = "/tmp";
  const searchRoot = "/tmp/ws:root";
  const match = parseGrepLine("/tmp/ws:root/a.txt:3:hello", searchRoot, workspaceRoot);
  assert.deepEqual(match, { path: "ws:root/a.txt", line: 3, text: "hello" });
});

test("buildCommandEnvironment is platform-aware and lets server env override", () => {
  const env = buildCommandEnvironment({});
  assert.equal(typeof env.PATH, "string");
  assert.equal(env.LANG, process.env.LANG ?? "C.UTF-8");
  assert.equal(env.LC_ALL, process.env.LC_ALL ?? "C.UTF-8");
  assert.equal(env.PYTHONDONTWRITEBYTECODE, "1");
  assert.ok(env.TMPDIR);
  assert.equal("TEMP" in env, false);
  assert.equal("SystemRoot" in env, false);
  const overridden = buildCommandEnvironment({ DEMO_FLAG: "x", PATH: "/custom" });
  assert.equal(overridden.DEMO_FLAG, "x");
  assert.equal(overridden.PATH, "/custom");
});

async function findGrep(): Promise<string | undefined> {
  for (const candidate of ["/usr/bin/grep", "/bin/grep", "/usr/local/bin/grep"]) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // try next
    }
  }
  return undefined;
}

function grant(toolNames: readonly string[], options: { artifactTargetIds?: readonly string[] } = {}) {
  return createCapabilityGrant({
    actorUserId: "user", runId: "run", depth: 0,
    ...(options.artifactTargetIds === undefined ? {} : { artifactTargetIds: options.artifactTargetIds }),
    allowedToolNames: toolNames, allowedSkillIds: [],
  });
}

function visibleGrant(toolNames: readonly string[], path: string, workspaceRoot?: string) {
  return createCapabilityGrant({
    actorUserId: "user",
    runId: "run",
    depth: 0,
    ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
    visibleDirectories: [{ id: "visible_dir_1", name: "visible", path }],
    allowedToolNames: toolNames,
    allowedSkillIds: [],
  });
}

function skillRootGrant(toolNames: readonly string[], path: string) {
  return createCapabilityGrant({
    actorUserId: "user",
    runId: "run",
    depth: 0,
    skillExecutionRoots: [{
      id: "skill-root:demo",
      skillId: "demo-skill",
      name: "demo-skill",
      cwd: "@skills/demo-skill",
      path,
    }],
    allowedToolNames: toolNames,
    allowedSkillIds: ["demo-skill"],
  });
}

type MinimalXlsxCell = string | number | boolean | { readonly formula: string; readonly value: string | number | boolean };

async function writeMinimalXlsx(
  path: string,
  sheetName: string,
  rows: readonly (readonly MinimalXlsxCell[])[],
  mergeRefs: readonly string[] = [],
): Promise<void> {
  const zip = new JSZip();
  const sharedStrings: string[] = [];
  const sharedIndex = new Map<string, number>();
  const sharedStringIndex = (value: string): number => {
    const existing = sharedIndex.get(value);
    if (existing !== undefined) return existing;
    const index = sharedStrings.length;
    sharedStrings.push(value);
    sharedIndex.set(value, index);
    return index;
  };
  const sheetRows = rows.map((row, rowIndex) => {
    const cells = row.map((cell, columnIndex) => {
      const address = `${minimalColumnName(columnIndex + 1)}${rowIndex + 1}`;
      if (typeof cell === "string") {
        return `<c r="${address}" t="s"><v>${sharedStringIndex(cell)}</v></c>`;
      }
      if (typeof cell === "boolean") {
        return `<c r="${address}" t="b"><v>${cell ? "1" : "0"}</v></c>`;
      }
      if (typeof cell === "number") {
        return `<c r="${address}"><v>${cell}</v></c>`;
      }
      return `<c r="${address}"><f>${escapeXml(cell.formula)}</f><v>${cell.value}</v></c>`;
    }).join("");
    return `<row r="${rowIndex + 1}">${cells}</row>`;
  }).join("");
  const maxColumns = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const dimension = `A1:${minimalColumnName(maxColumns)}${rows.length}`;
  zip.file("[Content_Types].xml", [
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
    "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">",
    "<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>",
    "<Default Extension=\"xml\" ContentType=\"application/xml\"/>",
    "</Types>",
  ].join(""));
  zip.file("xl/workbook.xml", [
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
    "<workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\">",
    "<sheets>",
    `<sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/>`,
    "</sheets>",
    "</workbook>",
  ].join(""));
  zip.file("xl/_rels/workbook.xml.rels", [
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
    "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">",
    "<Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet1.xml\"/>",
    "</Relationships>",
  ].join(""));
  zip.file("xl/sharedStrings.xml", [
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
    `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">`,
    ...sharedStrings.map((value) => `<si><t>${escapeXml(value)}</t></si>`),
    "</sst>",
  ].join(""));
  zip.file("xl/worksheets/sheet1.xml", [
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
    "<worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\">",
    `<dimension ref="${dimension}"/>`,
    `<sheetData>${sheetRows}</sheetData>`,
    mergeRefs.length > 0 ? `<mergeCells count="${mergeRefs.length}">${mergeRefs.map((ref) => `<mergeCell ref="${ref}"/>`).join("")}</mergeCells>` : "",
    "</worksheet>",
  ].join(""));
  await fs.writeFile(path, await zip.generateAsync({ type: "nodebuffer" }));
}

function minimalColumnName(value: number): string {
  let output = "";
  let current = value;
  while (current > 0) {
    const remainder = (current - 1) % 26;
    output = String.fromCharCode(65 + remainder) + output;
    current = Math.floor((current - 1) / 26);
  }
  return output || "A";
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function artifactGrantContext(toolNames: readonly string[], options: { artifactTargetIds?: readonly string[] }) {
  return { grant: grant(toolNames, options) };
}

function grantContext(toolNames: readonly string[]) {
  return { grant: grant(toolNames) };
}

function check(
  result: { checks: Array<{ id: string; status: string; evidence: Record<string, unknown>; diagnostics?: string }> },
  id: string,
) {
  return result.checks.find((item) => item.id === id);
}

function storedZip(entries: readonly (readonly [string, string])[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const nameBuffer = Buffer.from(name, "utf8");
    const contentBuffer = Buffer.from(content, "utf8");
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(contentBuffer.length, 18);
    localHeader.writeUInt32LE(contentBuffer.length, 22);
    localHeader.writeUInt16LE(nameBuffer.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuffer, contentBuffer);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(contentBuffer.length, 20);
    centralHeader.writeUInt32LE(contentBuffer.length, 24);
    centralHeader.writeUInt16LE(nameBuffer.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuffer);
    offset += localHeader.length + nameBuffer.length + contentBuffer.length;
  }
  const centralDirectoryOffset = offset;
  const centralDirectorySize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectorySize, 12);
  end.writeUInt32LE(centralDirectoryOffset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, ...centralParts, end]);
}

function renderedState(navigated: boolean) {
  return {
    url: navigated ? "file:///deck.html#2" : "file:///deck.html",
    hash: navigated ? "#2" : "",
    title: "Deck",
    scrollX: 0,
    scrollY: 0,
    bodyWidth: 1280,
    bodyHeight: 720,
    visible: [{
      index: navigated ? 1 : 0,
      id: navigated ? "slide-2" : "slide-1",
      className: "slide",
      text: navigated ? "Two" : "One",
      x: 0,
      y: 0,
      width: 1280,
      height: 720,
    }],
  };
}

function assertReadFileSchemaForbidsMixedWindows(schema: unknown) {
  assert.equal(schema !== null && typeof schema === "object", true);
  const allOf = (schema as { allOf?: unknown }).allOf;
  assert.deepEqual(allOf, [
    { not: { required: ["ranges", "offset"] } },
    { not: { required: ["ranges", "limit"] } },
  ]);
}

async function writeExecutableFixture(root: string, name: string, content: string): Promise<string> {
  const path = join(root, name);
  await fs.writeFile(path, content);
  await fs.chmod(path, 0o700);
  return path;
}

function hasCode(error: unknown, code: string): boolean {
  return error !== null && typeof error === "object" && "code" in error
    && (error as { code: unknown }).code === code;
}
