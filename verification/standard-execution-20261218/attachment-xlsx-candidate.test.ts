import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import JSZip from "jszip";
import { AppDatabase, SourceRepository } from "@zhujun/agentloop";
import { SourceIntakeService } from "./candidate-package/dist/runtime/source-intake-service.js";
import { createRouterHttpServer } from "../../apps/agentloop-multi-runtime/src/router/api/server.ts";
import { FileAttachmentBroker } from "../../apps/agentloop-multi-runtime/src/router/attachments/attachment-broker.ts";
import { HttpResourceImporter } from "../../apps/agentloop-multi-runtime/src/runtime-host/infrastructure/http-resource-importer.ts";

test("namespaced XLSX crosses Router upload, immutable attachment and Host source import", async () => {
  const root = await mkdtemp(join(tmpdir(), "mr-xlsx-upload-"));
  const database = new AppDatabase(":memory:");
  const repository = new SourceRepository(database);
  const intake = new SourceIntakeService(repository, join(root, "workspace"));
  const subject = { tenantId: "tenant", userId: "owner", email: "owner@example.test" };
  const token = "fixture-runtime-attachment-token";
  const authorized: unknown[][] = [];
  const server = createRouterHttpServer({
    async submit() { throw new Error("no model dispatch expected"); },
    async assignment() { return undefined; },
  }, {
    identity: {
      async authenticate() { return subject; },
      async login() { throw new Error("unused"); },
      async register() { throw new Error("unused"); },
      async revoke() {},
    },
    async authorizeConversation(...args) { authorized.push(args); },
    runtimeAttachmentToken: token,
    // Bound after the ephemeral port is allocated below.
    attachments: {
      upload: input => broker.upload(input),
      resolveForTask: input => broker.resolveForTask(input),
      readForRuntime: id => broker.readForRuntime(id),
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const broker = new FileAttachmentBroker(join(root, "attachments"), url);
  try {
    const zip = new JSZip();
    zip.file("xl/workbook.xml", '<x:workbook xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><x:sheets><x:sheet name="汇总" r:id="r1" /></x:sheets></x:workbook>');
    zip.file("xl/_rels/workbook.xml.rels", '<Relationships><Relationship Id="r1" Target="/xl/worksheets/sheet1.xml" /></Relationships>');
    zip.file("xl/worksheets/sheet1.xml", '<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData><x:row r="1"><x:c r="A1" t="str"><x:v>总分</x:v></x:c><x:c r="C1"><x:v>95.5</x:v></x:c></x:row></x:sheetData></x:worksheet>');
    const content = await zip.generateAsync({ type: "nodebuffer" });
    const response = await fetch(`${url}/v1/attachments`, {
      method: "POST", headers: { authorization: "Bearer fixture", "content-type": "application/json" },
      body: JSON.stringify({ conversationId: "conversation", agentId: "general-agent", originalName: "汇总.xlsx", contentBase64: content.toString("base64") }),
    });
    const body = await response.json() as { attachment: { id: string; byteSize: number } };
    assert.equal(response.status, 201, JSON.stringify(body));
    assert.equal(body.attachment.byteSize, content.length);
    assert.deepEqual(authorized, [["tenant", "owner", "conversation", "general-agent", true]]);
    const stored = await broker.readForRuntime(body.attachment.id);
    assert.deepEqual(stored.content, content);
    const importer = new HttpResourceImporter({ uploadSource: (ownerUserId, input) => intake.upload({ ownerUserId, ...input }) }, token, url);
    const ids = await importer.importForRun({
      subject, conversationId: "conversation",
      resources: broker.resolveForTask({ tenantId: "tenant", ownerUserId: "owner", conversationId: "conversation", attachmentIds: [body.attachment.id] }),
    });
    assert.equal(ids.length, 1);
    assert.equal((await repository.chunks(ids[0]!)).map(chunk => chunk.content).join("\n"), 'Sheet: 汇总\n["总分","","95.5"]');
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await database.close();
    await rm(root, { recursive: true, force: true });
  }
});
