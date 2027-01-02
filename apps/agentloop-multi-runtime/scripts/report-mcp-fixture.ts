import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { loadHostIntegrationTools, RouterIntegrations } from "../src/runtime-host/service/router-integrations.ts";

// Native MCP protocol over loopback. All upstream requests terminate in synthetic fixtures.
export async function reportMcpFixture(python: string, reportAgentSourceRoot: string) {
  const exec = promisify(execFile);
  const serviceRoot = resolve(process.env.REPORT_DATA_MCP_SOURCE_ROOT ?? join(homedir(), "coding/shared-mcp/report-data-mcp"));
  const { createReportDataServer } = await import(pathToFileURL(join(serviceRoot, "src/server.mjs")).href);
  const fixtureProgram = `import json,sys
sys.path.insert(0,sys.argv[1])
from report_agent_runtime.mock_data import mock_call
operations={"finance-reports":["YFZK_RPT01","JR_RPT01","JR_RPT02","JR_RPT03"],"supplier-attachments":["S_BZ_OC_995","S_BZ_OC_996"],"enterprise-info":["search","detail","creditScore","entCreditRating","stockReport","investments","reportListByName","zCFZBList","zYCWZBList"]}
args={"params":{"companyCode":["DEMO001"],"updateTime":"202609","yMonEnd":"202609"},"billNos":["DEMO001-202609-1","DEMO001-202609-2"],"busiName":"模拟企业有限公司"}
print(json.dumps({source:{op:mock_call(source,op,({"billNos":args["billNos"]} if source=="supplier-attachments" else args)) for op in ops} for source,ops in operations.items()},ensure_ascii=False))`;
  const fixtures = JSON.parse((await exec(python, ["-I", "-B", "-c", fixtureProgram, join(reportAgentSourceRoot, "python")])).stdout);
  const config = JSON.parse(await readFile(join(serviceRoot, "config/upstream.example.json"), "utf8"));
  const environment: Record<string, string> = { REPORT_DATA_MCP_TOKEN: "isolated-fixture-token-1234567890" };
  for (const source of Object.values(config.sources) as any[]) {
    for (const name of [source.auth?.clientIdEnv, source.auth?.clientSecretEnv]) if (name) environment[name] = "isolated-fixture-credential";
    if (source.urlEnv) environment[source.urlEnv] = "https://fixture.invalid/hr";
  }
  const state = { sourceCalls: 0, directoryCalls: 0, bindingActive: true, emptyFinance: false };
  const service = createReportDataServer({ config, configRoot: serviceRoot, environment, fetchImpl: async (url: URL, init: RequestInit) => {
    state.sourceCalls++;
    const body = JSON.parse(String(init.body));
    if (String(url).endsWith("/token")) return Response.json({ success: true, code: 0, token: "fixture-enterprise-token" });
    if (body.sql) return Response.json({ __sys__: { status: 0, traceId: "hr-fixture-request" }, __blocks__: { result: { rows: [{ MONTH: "202509", ORGANIZATION_CODE: "TEST", ORGANIZATION_NAME: "测试组织", METRIC: "在岗员工人数", AMOUNT: 100 }], attr: { count: 1 } } } });
    if (body.apiCode) {
      const operation = ({ advSearchNew: "search", detailAndContactByName: "detail" } as Record<string, string>)[body.apiCode] ?? body.apiCode;
      return Response.json(fixtures["enterprise-info"][operation]);
    }
    const operation = [...Object.keys(fixtures["finance-reports"]), ...Object.keys(fixtures["supplier-attachments"])].find(operation => String(url).endsWith(operation));
    if (!operation) throw new Error("unknown_fixture_operation");
    const source = operation.startsWith("S_BZ") ? "supplier-attachments" : "finance-reports";
    if (operation === "S_BZ_OC_995") {
      assert.ok(body.billNos.length > 0);
      return Response.json({ __sys__: { status: 0, traceId: "audit-trace" }, __blocks__: {},
        result: Object.fromEntries(body.billNos.map((bill: string) => [bill, "1"])) });
    }
    if (state.emptyFinance && source === "finance-reports") return Response.json([]);
    return Response.json(fixtures[source][operation]);
  } });
  service.unref();
  service.listen(0, "127.0.0.1"); await once(service, "listening");
  const serverPort = service.address().port;
  const { createMcpHttpServer } = await import(pathToFileURL(join(serviceRoot, "../baowu-main-data-mcp/src/server.mjs")).href);
  const token = "fixture-directory-00000000000000000";

  const directory = createMcpHttpServer({ token, source: { lookup: async (period: string) => {
    state.directoryCalls++;
    const rows = Array.from({ length: 189 }, (_, index) => ({
      COMPANY_CODE: "DEMO" + String(index + 1).padStart(3, "0"),
      COMPANY_CODE_CN: index === 2 ? "测试企业2有限公司" : index ? "测试企业" + index : "模拟华东公司",
      COMPANY_ACCOUNT: "CNY", SHARE_CENTER_BRANCH_CN: index ? "其他" : "华东",
    }));
    return { rows, rowCount: rows.length, period, requestId: "fixture-accounts-" + state.directoryCalls,
      connector: "report-eplat-connector", operation: "YFZK_RPT02", dataMode: "live" };
  } } });
  directory.unref();
  directory.listen(0, "127.0.0.1"); await once(directory, "listening");
  const registrations = JSON.parse(await readFile("config/mcp-servers.example.json", "utf8")).servers;
  const mcpServers = [["report-data", serverPort, environment.REPORT_DATA_MCP_TOKEN],
    ["baowu-main-data-mcp", directory.address().port, token]].map(([key, port, credential]) => ({
      key, operationCapabilities: registrations.find((s: any) => s.key === key).operationCapabilities,
      transport: "http", url: "http://127.0.0.1:" + port + "/mcp", trust: "trusted",
      auth: { kind: "custom_headers", headers: { Authorization: "Bearer " + credential } },
    }));
  const stamp = "a".repeat(64);
  const initial = { schema: "agentloop.hostIntegrations/v1", revision: 1, mcpServers,
    stamps: { "mcp:report-data": stamp, "mcp:baowu-main-data-mcp": stamp } };
  const platform = new RouterIntegrations({ routerUrl: "http://fixture.invalid", runtimeId: "fixture", token: "fixture", fetchImpl: async (_,init) => Response.json(JSON.parse(String(init?.body)).accessOnly
    ? {schema:initial.schema,revision:initial.revision,stamps:state.bindingActive ? initial.stamps : {}} : initial) });
  const { tools, mcp: integration } = await loadHostIntegrationTools({ client: platform, webDisabled: true,
    webOptions: {}, warn: message => { throw Error(message); } });
  assert.deepEqual(integration.failedServers, []);
  assert.equal(tools.length, 5);
  return { tools, state, async close() {
    await integration.close();
    directory.closeAllConnections(); directory.close();
    await new Promise<void>(resolve => { service.close(resolve); service.closeAllConnections(); });
  } };
}
