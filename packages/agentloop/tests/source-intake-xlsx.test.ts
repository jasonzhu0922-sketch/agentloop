import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import JSZip from "jszip";
import { assertUploadedSourceContent, SourceIntakeService } from "../src/runtime/source-intake-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { SourceRepository } from "../src/storage/repositories/source-repository.ts";

async function workbook(prefix: string, empty = false): Promise<Buffer> {
  const zip = new JSZip();
  const tag = (name: string) => prefix ? `${prefix}:${name}` : name;
  const namespace = `xmlns${prefix ? `:${prefix}` : ""}="http://schemas.openxmlformats.org/spreadsheetml/2006/main"`;
  zip.file("xl/workbook.xml", `<${tag("workbook")} ${namespace} xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><${tag("sheets")}><${tag("sheet")} name="绩效汇总" sheetId="1" r:id="r1" /></${tag("sheets")}></${tag("workbook")}>`);
  zip.file("xl/_rels/workbook.xml.rels", '<p:Relationships xmlns:p="http://schemas.openxmlformats.org/package/2006/relationships"><p:Relationship Id="r1" Target="/xl/worksheets/sheet1.xml" /></p:Relationships>');
  zip.file("xl/sharedStrings.xml", `<${tag("sst")} ${namespace}><${tag("si")}><${tag("r")}><${tag("t")}>绩效</${tag("t")}></${tag("r")}><${tag("r")}><${tag("t")}>等级</${tag("t")}></${tag("r")}></${tag("si")}></${tag("sst")}>`);
  const cell = (address: string, type: string, content: string) => `<${tag("c")} r="${address}" t="${type}">${content}</${tag("c")}>`;
  const value = (text: string) => `<${tag("v")}>${text}</${tag("v")}>`;
  const rows = empty ? `<${tag("row")} r="1"><${tag("c")} r="A1" /></${tag("row")}>` : [
    `<${tag("row")} r="1">${cell("A1", "str", value("姓名"))}<${tag("c")} r="B1" />${cell("C1", "s", value("0"))}</${tag("row")}>`,
    `<${tag("row")} r="2">${cell("A2", "inlineStr", `<${tag("is")}><${tag("t")}>测试 &amp; 示例</${tag("t")}></${tag("is")}>`)}${cell("C2", "n", value("95.5"))}${cell("D2", "b", value("1"))}</${tag("row")}>`,
  ].join("");
  zip.file("xl/worksheets/sheet1.xml", `<${tag("worksheet")} ${namespace}><${tag("sheetData")}>${rows}</${tag("sheetData")}></${tag("worksheet")}>`);
  return zip.generateAsync({ type: "nodebuffer" });
}

for (const prefix of ["", "x", "sheetXml"]) {
  test(`XLSX ${prefix || "default"} namespace survives upload preflight and persisted source preview`, async () => {
    const database = new AppDatabase(":memory:");
    const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-xlsx-namespace-"));
    try {
      const repository = new SourceRepository(database);
      const intake = new SourceIntakeService(repository, workspace);
      const content = await workbook(prefix);
      await assertUploadedSourceContent({ originalName: "绩效汇总.xlsx", content });
      const source = await intake.upload({ ownerUserId: "owner", originalName: "绩效汇总.xlsx", content });
      assert.equal(source.status, "ready");
      const preview = (await repository.chunks(source.id)).map(chunk => chunk.content).join("\n");
      assert.equal(preview, 'Sheet: 绩效汇总\n["姓名","","绩效等级"]\n["测试 & 示例","","95.5","1"]');
      assert.deepEqual(await fs.readFile(join(workspace, "uploads", "owner", "sources", source.id, "original")), content);
    } finally {
      await database.close();
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });
}

test("an actually empty namespaced XLSX is still rejected before persistence", async () => {
  await assert.rejects(assertUploadedSourceContent({ originalName: "空表.xlsx", content: await workbook("x", true) }), /未检测到可用内容/);
});
