import { ContextAssembler } from "../src/runtime/context-assembler.ts";
import { writeTableExtractionArtifact } from "../src/tools/visible-directory-tools.ts";
import { testOwner } from "./runtime-test-helpers.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { SourceIntakeService } from "../src/runtime/source-intake-service.ts";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { createRuntimeResult } from "../src/runtime/runtime-result.ts";
import { prepareBoundResults } from "../src/runtime/bound-result-preparation.ts";
import { workspaceInputs } from "../src/runtime/workspace-inputs.ts";
import { createSourceTools } from "../src/tools/source-tools.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { SourceRepository } from "../src/storage/repositories/source-repository.ts";
import { extractSpreadsheetTables, profileSpreadsheets } from "../src/computer/spreadsheet-inspector.ts";

const require = createRequire(import.meta.url);
const JSZip = require("jszip") as {
  new(): {
    file(path: string, content: string): unknown;
    generateAsync(options: { type: "nodebuffer" }): Promise<Buffer>;
  };
};

test("prefixed OOXML keeps populated records and exact sparse values while formatted trailing rows stay outside record counts", async t => {
  const root = await fs.mkdtemp(join(tmpdir(), "prefixed-ooxml-records-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const zip = new JSZip();
  const ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  zip.file("xl/workbook.xml", `<s:workbook xmlns:s="${ns}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><s:sheets><s:sheet name="&#x6D4B;&#35797;&amp;#65;" sheetId="1" r:id="r1" /></s:sheets></s:workbook>`);
  zip.file("xl/_rels/workbook.xml.rels", `<p:Relationships xmlns:p="http://schemas.openxmlformats.org/package/2006/relationships"><p:Relationship Id="r1" Target="/xl/worksheets/sheet1.xml" /></p:Relationships>`);
  zip.file("xl/sharedStrings.xml", `<s:sst xmlns:s="${ns}"><s:si><s:r><s:t>&#69;n</s:t></s:r><s:r><s:t>tity</s:t></s:r></s:si></s:sst>`);
  zip.file("xl/worksheets/sheet1.xml", `<s:worksheet xmlns:s="${ns}"><s:dimension ref="A1:D40"/><s:sheetData>
    <s:row r="1"><s:c r="A1" t="s"><s:v>0</s:v></s:c><s:c r="B1" t="inlineStr"><s:is><s:t>&#x47;roup</s:t></s:is></s:c><s:c r="C1" t="inlineStr"><s:is><s:t>Month</s:t></s:is></s:c><s:c r="D1" t="inlineStr"><s:is><s:t>Value</s:t></s:is></s:c></s:row>
    <s:row r="2"><s:c r="A2" t="inlineStr"><s:is><s:t>A</s:t></s:is></s:c><s:c r="B2" t="str"><s:v>G</s:v></s:c><s:c r="C2"><s:v>7</s:v></s:c><s:c r="D2"><s:v>0</s:v></s:c></s:row>
    <s:row r="3"><s:c r="A3" t="inlineStr"><s:is><s:r><s:t>A</s:t></s:r></s:is></s:c><s:c r="B3" s="1"/><s:c r="C3"><s:v>8</s:v></s:c><s:c r="D3" t="b"><s:v>0</s:v></s:c></s:row>
    <s:row r="4"><s:c r="A4" t="inlineStr"><s:is><s:t>B</s:t></s:is></s:c><s:c r="D4"><s:f>10+10</s:f><s:v>20</s:v></s:c></s:row>
    <s:row r="40"><s:c r="D40" s="1"/></s:row>
    </s:sheetData><s:mergeCells><s:mergeCell ref="F1:G1"/></s:mergeCells></s:worksheet>`);
  const content = await zip.generateAsync({ type: "nodebuffer" });
  await fs.writeFile(join(root, "prefixed.xlsx"), content);
  const files = [{ path: "prefixed.xlsx", bytes: content.length }];
  const extracted = await extractSpreadsheetTables(root, files);
  assert.equal(extracted.totalRecords, 3);
  assert.equal(extracted.totalRows, 4);
  assert.equal(extracted.truncated, false);
  const sheet = extracted.files[0].sheets[0];
  assert.equal(sheet.name, "测试&#65;", "decode numeric entities once, retaining literal references");
  assert.deepEqual(sheet.columns.map(column => column.name), ["Entity", "Group", "Month", "Value"]);
  assert.deepEqual(sheet.records[0].values, { Entity: "A", Group: "G", Month: 7, Value: 0 });
  assert.deepEqual(sheet.records[1].values, { Entity: "A", Month: 8, Value: false });
  assert.equal(sheet.records[2].values.Value, "20");
  assert.equal(sheet.rows[3].cells.find(cell => cell.column === 4)?.formula, "10+10");
  const profiled = await profileSpreadsheets(root, files);
  assert.equal(profiled.files[0].sheets[0].declaredRange, "A1:D40");
  assert.equal(profiled.files[0].sheets[0].observedRange, "A1:D4");
  assert.deepEqual(profiled.files[0].sheets[0].mergedCellSamples, ["F1:G1"]);
  const atLimit = await extractSpreadsheetTables(root, files, { maxRowsPerSheet: 4 });
  assert.equal(atLimit.totalRecords, 3);
  assert.equal(atLimit.truncated, false, "formatting-only trailing rows do not exhaust populated-row coverage");
  const belowLimit = await extractSpreadsheetTables(root, files, { maxRowsPerSheet: 3 });
  assert.equal(belowLimit.totalRecords, 2);
  assert.equal(belowLimit.truncated, true, "omitted populated rows remain explicitly truncated");
});

test("late missing keys remain visible in the bounded extraction view with their actual row and range", async t => {
  const root = await fs.mkdtemp(join(tmpdir(), "table-sparse-view-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const csv = ["id,value,label", ...Array.from({ length: 175 }, (_, i) =>
    [120, 129, 165].includes(i) ? i + ",," : i + ",0,ok")].join("\n");
  await fs.writeFile(join(root, "input.csv"), csv);
  const extraction = await extractSpreadsheetTables(root, [{ path: "input.csv", bytes: csv.length }]);
  const artifact = await writeTableExtractionArtifact(root, extraction);
  const table = artifact.manifest.tables[0];
  assert.deepEqual(table.fields.map(field => field.missingKeyCount), [0, 3, 3]);
  assert.deepEqual(table.fields.map(field => field.distinctNonNullCount), [175, 1, 1]);
  assert.ok(table.sourceRanges.includes("A122:A122"));
  const context = new ContextAssembler({ runId: "sparse", systemPrompt: "Analyze", runtimeContext: { phase: "execution", content: "state" },
    model: { limits: { contextWindowTokens: 64000, maxOutputTokens: 4096 }, complete: async () => { throw Error("Unexpected compaction"); } } });
  context.setPromptProjectionPolicy({ schema: "agentloop.promptProjectionPolicy/v1", policyId: "sparse", mode: "custom",
    instruction: "bound", adaptive: false, largeToolResultProjectionCharacters: 128, largeToolResultPreviewCharacters: 32 });
  const content = JSON.stringify({ ...extraction, artifact, evidenceReceipt: { sourceType: "uploaded_table_extraction" } });
  const name = "extract_source_tables";
  const assembly = await context.assemble([
    { role: "assistant", content: "", toolCalls: [{ id: "extract", name, arguments: {} }] },
    { role: "tool", toolCallId: "extract", name, content, isError: false },
    { role: "assistant", content: "", toolCalls: [{ id: "other", name: "inspect", arguments: {} }] },
    { role: "tool", toolCallId: "other", name: "inspect", content: "ok", isError: false },
  ], []);
  const message = assembly.messages.find(m => m.role === "tool" && m.toolCallId === "extract")!;
  const projected = JSON.parse(message.content.split("\n\n")[0]).tableInput.tables[0];
  assert.deepEqual(projected.fields.map((f: any) => f.missingKeyCount), [0, 3, 3]);
  assert.deepEqual(projected.sampleRecords.map((r: any) => r.row), [2, 122]);
  assert.equal(projected.sampleRecords[0].values.value, 0);
  assert.deepEqual(projected.sampleRecords[1].values, { id: 120 });
  assert.equal(projected.records, 175);
});

function blankBackgroundPdf(): Buffer {
  const stream = "0.97 0.98 0.99 rg 75 75 450 650 re f";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> /Contents 4 0 R >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ];
  const head = "%PDF-1.4\n";
  const offsets: number[] = [];
  let body = "";
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(head + body));
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const startXref = Buffer.byteLength(head + body);
  const xref = ["xref", `0 ${objects.length + 1}`, "0000000000 65535 f ", ...offsets.map((offset) => `${offset.toString().padStart(10, "0")} 00000 n `)].join("\n");
  return Buffer.from(`${head}${body}${xref}\ntrailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${startXref}\n%%EOF\n`);
}

test("read_source returns uploaded chunk content with receipt coverage and explicit caveats", async () => {
  const database = new AppDatabase(":memory:");
  try {

    const owner = testOwner();
    const repository = new SourceRepository(database);
    const now = Date.now();
    const source = await repository.insertSource({
      id: "src_11111111111111111111111111111111",
      ownerUserId: owner.user.id,
      originalName: "plan.csv",
      mimeType: "text/csv",
      extension: ".csv",
      byteSize: 22,
      sha256: "source-sha",
      storagePath: "/server-owned/upload/original",
      status: "ready",
      summary: "plan.csv has one task row.",
      tokenEstimate: 8,
      characterCount: 22,
      truncated: false,
      createdAt: now,
    });
    await repository.replaceChunks(source.id, [{
      chunk_index: 0,
      kind: "text",
      locator: "chars=1-22",
      content: "task,owner\nrisk,alice\n",
      token_estimate: 8,
      sha256: "chunk-sha",
    }], now);
    const tool = createSourceTools(repository)[0];
    const grant = createCapabilityGrant({
      actorUserId: owner.user.id,
      runId: "run-read-source",
      depth: 0,
      uploadedSources: [{
        id: source.id,
        originalName: source.original_name,
        mimeType: source.mime_type,
        extension: source.extension,
        byteSize: source.byte_size,
        sha256: source.sha256,
        status: source.status,
        summary: source.summary ?? undefined,
        chunkCount: 1,
        truncated: false,
      }],
      allowedToolNames: ["read_source"],
      allowedSkillIds: [],
    });

    const bound = tool.bindInputs!([], grant)!;
    assert.deepEqual(bound.inputSchema.required, []);
    assert.equal((bound.parse({}) as { sourceId: string }).sourceId, source.id);
    assert.throws(() => bound.parse({ sourceId: "foreign" }), /Unexpected/);
    assert.equal(tool.bindInputs!([], { ...grant, uploadedSources: [] }), undefined);
    const full = await tool.execute({ grant }, tool.parse({
      sourceId: source.id,
      chunkIndex: 0,
      maxChunks: 1,
    })) as {
      schema: string;
      totalChunks: number;
      returnedChunks: number;
      chunks: Array<{ chunkIndex: number; content: string }>;
      evidenceReceipt: {
        facts: Array<{ returnedChunkIndexes: number[] }>;
        evidenceKinds: { satisfied: string[]; caveated: string[] };
      };
    };
    assert.equal(full.schema, "agentloop.uploadedSourceRead/v1");
    assert.equal(full.totalChunks, 1);
    assert.equal(full.returnedChunks, 1);
    assert.equal(full.chunks[0]?.chunkIndex, 0);
    assert.match(full.chunks[0]?.content ?? "", /risk,alice/);
    assert.deepEqual(full.evidenceReceipt.facts[0]?.returnedChunkIndexes, [0]);
    assert.ok(full.evidenceReceipt.evidenceKinds.satisfied.includes("source_summary"));
    assert.ok(full.evidenceReceipt.evidenceKinds.satisfied.includes("explicit_caveats"));
    assert.deepEqual(full.evidenceReceipt.evidenceKinds.caveated, []);

    const missing = await tool.execute({ grant }, tool.parse({
      sourceId: source.id,
      chunkIndex: 10,
      maxChunks: 1,
    })) as {
      chunks: unknown[];
      evidenceReceipt: { caveats: string[]; evidenceKinds: { satisfied: string[]; caveated: string[] } };
    };
    assert.deepEqual(missing.chunks, []);
    assert.match(missing.evidenceReceipt.caveats.join("\n"), /No source chunks matched/);
    assert.deepEqual(missing.evidenceReceipt.evidenceKinds.satisfied, []);
    assert.ok(missing.evidenceReceipt.evidenceKinds.caveated.includes("source_summary"));
    assert.ok(missing.evidenceReceipt.evidenceKinds.caveated.includes("explicit_caveats"));
    const stale = { ...grant, uploadedSources: [{ ...grant.uploadedSources[0], sha256: "earlier" }] };
    await assert.rejects(tool.execute({ grant: stale }, bound.parse({})), /version changed/);
    await assert.rejects(tool.execute({ grant: { ...grant, uploadedSources: [] } }, bound.parse({})), /not authorized/);
    await assert.rejects(tool.execute({ grant, readAdmission: { take: () => 0, fits: () => false, commit: () => false } },
      bound.parse({})), /exceeds available read capacity/);
  } finally {
    await database.close();
  }
});

test("materialize_source_file exposes authorized original bytes through an integrity-checked workspace path", async () => {
  const database = new AppDatabase(":memory:");
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-source-materialization-"));
  const workspace = join(root, "workspace");
  const storage = join(root, "server-store", "original");
  try {
    await fs.mkdir(join(root, "server-store"), { recursive: true });
    await fs.mkdir(workspace, { recursive: true });
    const content = Buffer.from("%PDF-1.4\nimmutable uploaded bytes\n%%EOF\n");
    const sha256 = createHash("sha256").update(content).digest("hex");
    await fs.writeFile(storage, content);
    const owner = testOwner();
    const repository = new SourceRepository(database);
    const source = await repository.insertSource({
      id: "src_12121212121212121212121212121212",
      ownerUserId: owner.user.id,
      originalName: "uploaded report.pdf",
      mimeType: "application/pdf",
      extension: ".pdf",
      byteSize: content.byteLength,
      sha256,
      storagePath: storage,
      status: "ready",
      summary: "Uploaded PDF is ready.",
      tokenEstimate: 4,
      characterCount: 16,
      truncated: false,
      createdAt: Date.now(),
    });
    const tool = createSourceTools(repository).find((item) => item.name === "materialize_source_file");
    if (tool === undefined) throw new Error("materialize_source_file is missing");
    const grant = createCapabilityGrant({
      actorUserId: owner.user.id,
      runId: "run-materialize-source",
      depth: 0,
      workspaceRoot: workspace,
      uploadedSources: [{
        id: source.id,
        originalName: source.original_name,
        mimeType: source.mime_type,
        extension: source.extension,
        byteSize: source.byte_size,
        sha256: source.sha256,
        status: source.status,
        summary: source.summary ?? undefined,
        chunkCount: 1,
        truncated: false,
      }],
      allowedToolNames: ["materialize_source_file"],
      allowedSkillIds: [],
    });

    const single = new ToolRegistry([tool]).materialize(grant);
    assert.deepEqual(single.definitions[0].inputSchema.properties, {});
    assert.throws(() => single.prepare({ id: "copy", name: tool.name, arguments: { sourceId: "foreign" } }));
    const first = await tool.execute({ grant }, tool.parse({ sourceId: source.id })) as {
      schema: string;
      path: string;
      bytes: number;
      sha256: string;
      evidenceReceipt: { sourceRefs: Array<{ path: string; sha256: string }> };
    };
    const second = await tool.execute({ grant }, tool.parse({ sourceId: source.id })) as typeof first;

    assert.equal(first.schema, "agentloop.uploadedSourceMaterialization/v1");
    assert.equal(first.path, `inputs/${source.id}/uploaded report.pdf`);
    assert.equal(first.bytes, content.byteLength);
    assert.equal(first.sha256, sha256);
    assert.deepEqual(await fs.readFile(join(workspace, first.path)), content);
    assert.equal(first.evidenceReceipt.sourceRefs[0]?.path, first.path);
    assert.equal(first.evidenceReceipt.sourceRefs[0]?.sha256, sha256);
    assert.deepEqual(second, first);
  } finally {
    await database.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("extract_source_tables preserves sparse uploaded XLSX columns and embedded delimiters", async () => {
  const database = new AppDatabase(":memory:");
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-uploaded-table-workspace-"));
  const storage = join(workspace, "server-owned-original");
  try {
    const owner = testOwner();
    const repository = new SourceRepository(database);
    const workbook = await sparsePlanWorkbook();
    await fs.writeFile(storage, workbook);
    const now = Date.now();
    const source = await repository.insertSource({
      id: "src_44444444444444444444444444444444",
      ownerUserId: owner.user.id,
      originalName: "7月产品组推进计划.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      extension: ".xlsx",
      byteSize: workbook.length,
      sha256: createHash("sha256").update(workbook).digest("hex"),
      storagePath: storage,
      status: "ready",
      summary: "Uploaded workbook is ready.",
      tokenEstimate: 10,
      characterCount: 20,
      truncated: false,
      createdAt: now,
    });
    const tool = createSourceTools(repository).find((item) => item.name === "extract_source_tables");
    if (tool === undefined) throw new Error("extract_source_tables is missing");
    const grant = createCapabilityGrant({
      actorUserId: owner.user.id,
      runId: "run-uploaded-table",
      depth: 0,
      workspaceRoot: workspace,
      uploadedSources: [{
        id: source.id,
        originalName: source.original_name,
        mimeType: source.mime_type,
        extension: source.extension,
        byteSize: source.byte_size,
        sha256: source.sha256,
        status: source.status,
        summary: source.summary ?? undefined,
        chunkCount: 1,
        truncated: false,
      }],
      allowedToolNames: ["extract_source_tables"],
      allowedSkillIds: [],
    });

    const uploadTools = new ToolRegistry([tool]);
    const only = uploadTools.materialize(grant);
    assert.equal(Object.hasOwn((only.definitions[0].inputSchema as any).properties, "sourceId"), false);
    assert.throws(() => only.prepare({ id: "source", name: tool.name, arguments: { sourceId: source.id } }), /Unexpected/);
    const second = { ...grant.uploadedSources[0], id: "src_" + "5".repeat(32) };
    const multiple = uploadTools.materialize({ ...grant, uploadedSources: [...grant.uploadedSources, second] });
    assert.deepEqual((multiple.definitions[0].inputSchema as any).properties.sourceId.enum, [source.id, second.id]);
    assert.throws(() => multiple.prepare({ id: "source", name: tool.name, arguments: {} }), /sourceId/);
    assert.equal(uploadTools.materialize({ ...grant, uploadedSources: [] }).definitions.length, 0);
    const result = await only.prepare({ id: "source", name: tool.name, arguments: {} }).execute({ grant }) as {
      sourceId: string;
      originalName: string;
      totalRecords: number;
      files: Array<{
        path: string;
        sheets: Array<{
          columns: Array<{ name: string; index: number }>;
          records: Array<{ row: number; values: Record<string, string | number | boolean> }>;
        }>;
      }>;
      artifact: { path: string; manifest: { tables: Array<{ recordsPointer: string; fields: Array<{ name: string }> }> } };
      evidenceReceipt: { sourceType: string; evidenceKinds: { satisfied: string[] } };
    };

    assert.equal(result.sourceId, source.id);
    assert.equal(result.originalName, "7月产品组推进计划.xlsx");
    assert.equal(result.totalRecords, 2);
    const sheet = result.files[0]?.sheets[0];
    assert.deepEqual(sheet?.columns.map((column) => [column.name, column.index]), [
      ["序号", 1], ["任务名称", 2], ["责任人", 3], ["月度目标", 4],
    ]);
    assert.deepEqual(sheet?.records[0]?.values, {
      "序号": 1,
      "任务名称": "平台建设",
      "责任人": "王明杰",
      "月度目标": "数据查询执行适配,标准化查询执行",
    });
    assert.deepEqual(sheet?.records[1]?.values, {
      "序号": 2,
      "责任人": "王乙茜",
      "月度目标": "连接器迁移适配",
    });
    assert.match(result.artifact.path, /^\.agentloop\/table-extractions\//);
    assert.equal(result.artifact.manifest.tables[0]?.recordsPointer, "/files/0/sheets/0/records");
    assert.deepEqual(result.artifact.manifest.tables[0]?.fields.map((field) => field.name), ["序号", "任务名称", "责任人", "月度目标"]);
    assert.equal(result.evidenceReceipt.sourceType, "uploaded_table_extraction");
    assert.ok(result.evidenceReceipt.evidenceKinds.satisfied.includes("structured_extraction_artifact"));

    const registry = new ToolRegistry([tool, ...createComputerTools(new ComputerExecutor(workspace))]);
    const lookup = (name: string) => registry.getTool(name);
    const compute = "computer_compute_table";
    const record = createRuntimeResult({ kind: "tool", value: result, publication: { status: "committed" },
      producer: { runId: grant.runId, planId: "original", stepId: "extract", toolName: tool.name, toolCallId: "source" } });
    const evidence = { toolName: tool.name, toolCallId: "source", resultRef: record.ref, result: record.payload.content,
      isError: false, invocationStatus: "completed" as const, operationStatus: "succeeded" as const };
    const current = { ...grant, allowedToolNames: new Set([tool.name, compute]) };
    assert.ok(!registry.materialize(current).definitions.some(t => t.name === compute));
    const direct = workspaceInputs([evidence], current, lookup);
    assert.equal(direct.length, 1);
    const call = { id: "count", name: compute, arguments: { queries: [{ operation: "count_distinct", field: "责任人" }] } };
    const single = registry.materialize(current, { workspaceInputs: direct });
    assert.deepEqual(Object.keys((single.definitions.find(d => d.name === compute)!.inputSchema as any).properties), ["queries"]);

    // A repair selects the exact saved Result, with no grant to repeat extraction.
    const step = { id: "consume", dependencies: [], executionBinding: { inputResultRefs: [record.ref] } };
    const repair = { ...grant, planId: "repair", stepId: step.id, allowedToolNames: new Set(["read_result", compute]) };
    const bound = await prepareBoundResults({ repository: { readAuthorized: async () => record },
      plan: { id: repair.planId, version: 2, runId: grant.runId, steps: [step] } as any, step: step as any,
      actorUserId: grant.actorUserId, origin: "runtime_input", budgetCharacters: 2400 });
    assert.equal(bound.entries[0].complete, false);
    assert.equal(workspaceInputs([evidence], repair, lookup).length, 0);
    const inputs = workspaceInputs([evidence], repair, lookup, bound);
    assert.equal(inputs.length, 1);
    const tools = registry.materialize(repair, { workspaceInputs: inputs });
    assert.deepEqual(tools.definitions.map(d => d.name), [compute]);
    const aggregation = await tools.prepare(call).execute({ grant: repair }) as any;
    assert.equal(aggregation.results[0].value, 2);
    for (const changed of [{ ...repair, stepId: "other" }, { ...repair, actorUserId: "other" },
      { ...repair, uploadedSources: [] }, { ...repair, allowedToolNames: new Set([compute]) },
      { ...repair, uploadedSources: [{ ...repair.uploadedSources[0], sha256: "0".repeat(64) }] }]) {
      const narrowed = registry.materialize(changed, { workspaceInputs: inputs });
      assert.equal(narrowed.definitions.length, 0);
      assert.throws(() => narrowed.prepare(call), /No authorized input/);
      await assert.rejects(() => tools.prepare(call).execute({ grant: changed }));
    }
    assert.equal(workspaceInputs([{ ...evidence, result: evidence.result + " " }], repair, lookup, bound).length, 0);
    assert.equal(workspaceInputs([{ ...evidence, toolCallId: "other" }], repair, lookup, bound).length, 0);
    assert.equal(workspaceInputs([evidence], repair, lookup, { ...bound, origin: "assessment_evidence" }).length, 0);
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("XLSX source preview keeps sparse physical columns as JSON rows", async () => {
  const database = new AppDatabase(":memory:");
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-uploaded-xlsx-preview-"));
  try {
    const owner = testOwner();
    const repository = new SourceRepository(database);
    const intake = new SourceIntakeService(repository, workspace);
    const source = await intake.upload({
      ownerUserId: owner.user.id,
      originalName: "7月产品组推进计划.xlsx",
      content: await sparsePlanWorkbook(),
    });

    const preview = (await repository.chunks(source.id)).map((chunk) => chunk.content).join("\n");
    assert.match(preview, /\["1","平台建设","王明杰","数据查询执行适配,标准化查询执行"\]/);
    assert.match(preview, /\["2","","王乙茜","连接器迁移适配"\]/);
    assert.doesNotMatch(preview, /2,王乙茜,连接器迁移适配/);
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("source intake rejects a PDF containing only a page background without persisting it", async () => {
  const database = new AppDatabase(":memory:");
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-empty-pdf-upload-"));
  try {
    const repository = new SourceRepository(database);
    const intake = new SourceIntakeService(repository, workspace);
    await assert.rejects(
      () => intake.upload({
        ownerUserId: testOwner().user.id,
        originalName: "空白.pdf",
        content: blankBackgroundPdf(),
      }),
      /文件「空白\.pdf」上传失败：未检测到可用内容。/,
    );
    assert.equal((await repository.listForConversation(testOwner().user.id, "unused-conversation")).length, 0);
  } finally {
    database.close();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("read_source treats chunkIndex and maxChunks as a consecutive read window", async () => {
  const database = new AppDatabase(":memory:");
  try {

    const owner = testOwner();
    const repository = new SourceRepository(database);
    const now = Date.now();
    const source = await repository.insertSource({
      id: "src_22222222222222222222222222222222",
      ownerUserId: owner.user.id,
      originalName: "paper.txt",
      mimeType: "text/plain",
      extension: ".txt",
      byteSize: 60,
      sha256: "source-sha-window",
      storagePath: "/server-owned/upload/window-original",
      status: "ready",
      summary: "paper.txt has four chunks.",
      tokenEstimate: 20,
      characterCount: 60,
      truncated: false,
      createdAt: now,
    });
    await repository.replaceChunks(source.id, [
      {
        chunk_index: 0,
        kind: "text",
        locator: "chars=1-15",
        content: "chunk zero",
        token_estimate: 3,
        sha256: "chunk-sha-0",
      },
      {
        chunk_index: 1,
        kind: "text",
        locator: "chars=16-30",
        content: "chunk one",
        token_estimate: 3,
        sha256: "chunk-sha-1",
      },
      {
        chunk_index: 2,
        kind: "text",
        locator: "chars=31-45",
        content: "chunk two",
        token_estimate: 3,
        sha256: "chunk-sha-2",
      },
      {
        chunk_index: 3,
        kind: "text",
        locator: "chars=46-60",
        content: "chunk three",
        token_estimate: 3,
        sha256: "chunk-sha-3",
      },
    ], now);
    const tool = createSourceTools(repository)[0];
    const grant = createCapabilityGrant({
      actorUserId: owner.user.id,
      runId: "run-read-source-window",
      depth: 0,
      uploadedSources: [{
        id: source.id,
        originalName: source.original_name,
        mimeType: source.mime_type,
        extension: source.extension,
        byteSize: source.byte_size,
        sha256: source.sha256,
        status: source.status,
        summary: source.summary ?? undefined,
        chunkCount: 4,
        truncated: false,
      }],
      allowedToolNames: ["read_source"],
      allowedSkillIds: [],
    });

    const result = await tool.execute({ grant }, tool.parse({
      sourceId: source.id,
      chunkIndex: 1,
      maxChunks: 2,
    })) as {
      returnedChunks: number;
      selectedChunks: number;
      chunks: Array<{ chunkIndex: number; content: string }>;
      evidenceReceipt: {
        facts: Array<{ returnedChunkIndexes: number[] }>;
        caveats: string[];
        evidenceKinds: { satisfied: string[]; caveated: string[] };
      };
    };

    assert.equal(result.selectedChunks, 2);
    assert.equal(result.returnedChunks, 2);
    assert.deepEqual(result.chunks.map((chunk) => chunk.chunkIndex), [1, 2]);
    assert.deepEqual(result.chunks.map((chunk) => chunk.content), ["chunk one", "chunk two"]);
    assert.deepEqual(result.evidenceReceipt.facts[0]?.returnedChunkIndexes, [1, 2]);
    assert.deepEqual(result.evidenceReceipt.caveats, []);
    assert.ok(result.evidenceReceipt.evidenceKinds.satisfied.includes("source_summary"));
    assert.ok(result.evidenceReceipt.evidenceKinds.satisfied.includes("explicit_caveats"));
    assert.deepEqual(result.evidenceReceipt.evidenceKinds.caveated, []);

    const windowedQuery = await tool.execute({ grant }, tool.parse({
      sourceId: source.id,
      chunkIndex: 1,
      maxChunks: 2,
      query: "three",
    })) as {
      returnedChunks: number;
      selectedChunks: number;
      chunks: Array<{ chunkIndex: number; content: string }>;
      evidenceReceipt: { caveats: string[]; evidenceKinds: { satisfied: string[]; caveated: string[] } };
    };
    assert.equal(windowedQuery.selectedChunks, 1);
    assert.equal(windowedQuery.returnedChunks, 1);
    assert.deepEqual(windowedQuery.chunks.map(chunk => chunk.chunkIndex), [3],
      "maxChunks limits returned matches, not the search span");
  } finally {
    await database.close();
  }
});

test("read_source treats blank query as omitted and defaults unfiltered reads to full small sources", async () => {
  const database = new AppDatabase(":memory:");
  try {

    const owner = testOwner();
    const repository = new SourceRepository(database);
    const now = Date.now();
    const source = await repository.insertSource({
      id: "src_33333333333333333333333333333333",
      ownerUserId: owner.user.id,
      originalName: "brief.md",
      mimeType: "text/markdown",
      extension: ".md",
      byteSize: 90,
      sha256: "source-sha-small-full",
      storagePath: "/server-owned/upload/small-full-original",
      status: "ready",
      summary: "brief.md has three chunks.",
      tokenEstimate: 30,
      characterCount: 90,
      truncated: false,
      createdAt: now,
    });
    await repository.replaceChunks(source.id, [
      {
        chunk_index: 0,
        kind: "text",
        locator: "chars=1-30",
        content: "alpha overview",
        token_estimate: 5,
        sha256: "chunk-sha-alpha",
      },
      {
        chunk_index: 1,
        kind: "text",
        locator: "chars=31-60",
        content: "beta details",
        token_estimate: 5,
        sha256: "chunk-sha-beta",
      },
      {
        chunk_index: 2,
        kind: "text",
        locator: "chars=61-90",
        content: "gamma caveats",
        token_estimate: 5,
        sha256: "chunk-sha-gamma",
      },
    ], now);
    const tool = createSourceTools(repository)[0];
    const grant = createCapabilityGrant({
      actorUserId: owner.user.id,
      runId: "run-read-source-blank-query",
      depth: 0,
      uploadedSources: [{
        id: source.id,
        originalName: source.original_name,
        mimeType: source.mime_type,
        extension: source.extension,
        byteSize: source.byte_size,
        sha256: source.sha256,
        status: source.status,
        summary: source.summary ?? undefined,
        chunkCount: 3,
        truncated: false,
      }],
      allowedToolNames: ["read_source"],
      allowedSkillIds: [],
    });

    const blankQuery = await tool.execute({ grant }, tool.parse({
      sourceId: source.id,
      query: "   ",
    })) as {
      returnedChunks: number;
      selectedChunks: number;
      chunks: Array<{ chunkIndex: number; content: string }>;
      evidenceReceipt: {
        facts: Array<{ selectedBy: string; returnedChunkIndexes: number[] }>;
        caveats: string[];
      };
    };

    assert.equal(blankQuery.selectedChunks, 3);
    assert.equal(blankQuery.returnedChunks, 3);
    assert.deepEqual(blankQuery.chunks.map((chunk) => chunk.chunkIndex), [0, 1, 2]);
    assert.deepEqual(blankQuery.evidenceReceipt.facts[0]?.returnedChunkIndexes, [0, 1, 2]);
    assert.equal(blankQuery.evidenceReceipt.facts[0]?.selectedBy, "chunkIndex");
    assert.deepEqual(blankQuery.evidenceReceipt.caveats, []);

    const windowFromSecondChunk = await tool.execute({ grant }, tool.parse({
      sourceId: source.id,
      chunkIndex: 1,
      query: "",
    })) as {
      returnedChunks: number;
      selectedChunks: number;
      chunks: Array<{ chunkIndex: number; content: string }>;
      evidenceReceipt: { facts: Array<{ selectedBy: string; returnedChunkIndexes: number[] }> };
    };

    assert.equal(windowFromSecondChunk.selectedChunks, 2);
    assert.equal(windowFromSecondChunk.returnedChunks, 2);
    assert.deepEqual(windowFromSecondChunk.chunks.map((chunk) => chunk.content), ["beta details", "gamma caveats"]);
    assert.deepEqual(windowFromSecondChunk.evidenceReceipt.facts[0]?.returnedChunkIndexes, [1, 2]);
    assert.equal(windowFromSecondChunk.evidenceReceipt.facts[0]?.selectedBy, "chunkIndex");
  } finally {
    await database.close();
  }
});

async function sparsePlanWorkbook(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8"?>
    <workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
      <sheets><sheet name="工作表1" sheetId="1" r:id="rId1"/></sheets>
    </workbook>`);
  zip.file("xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
    </Relationships>`);
  zip.file("xl/worksheets/sheet1.xml", `<?xml version="1.0" encoding="UTF-8"?>
    <worksheet><sheetData>
      <row r="1">
        <c r="A1" t="inlineStr"><is><t>序号</t></is></c>
        <c r="B1" t="inlineStr"><is><t>任务名称</t></is></c>
        <c r="C1" t="inlineStr"><is><t>责任人</t></is></c>
        <c r="D1" t="inlineStr"><is><t>月度目标</t></is></c>
      </row>
      <row r="2">
        <c r="A2"><v>1</v></c>
        <c r="B2" t="inlineStr"><is><t>平台建设</t></is></c>
        <c r="C2" t="inlineStr"><is><t>王明杰</t></is></c>
        <c r="D2" t="inlineStr"><is><t>数据查询执行适配,标准化查询执行</t></is></c>
      </row>
      <row r="3">
        <c r="A3"><v>2</v></c>
        <c r="C3" t="inlineStr"><is><t>王乙茜</t></is></c>
        <c r="D3" t="inlineStr"><is><t>连接器迁移适配</t></is></c>
      </row>
    </sheetData></worksheet>`);
  return zip.generateAsync({ type: "nodebuffer" });
}
