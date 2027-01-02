import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { startDesktop } from "../src/application.ts";
import { desktopAgentOptions } from "../src/builtin-agents.ts";
import { fixtureAuth } from "./fixtures/auth.ts";
import { modelPort } from "../../../packages/agentloop-local-runtime/tests/fixtures/models.ts";

const executablePath = process.env.AGENT_BROWSER_TEST_CHROME;
test("create and recover assistants, share one Skill and revoke it independently", { skip: !executablePath }, async t => {
  const root = await mkdtemp(join(tmpdir(), "desktop-agent-ui-"));
  const app = await startDesktop({ mode: "development", dataDirectory: root, cloudAuth: fixtureAuth(),
    models: modelPort(), ...await desktopAgentOptions("development"), openBrowser: false });
  assert.equal(app.existing, false);
  t.after(async () => {
    await app.close();
    if (process.platform !== "win32") execFileSync("chmod", ["-R", "u+w", root]);
    await rm(root, { recursive: true, force: true });
  });
  const methods: string[] = [];
  let holdDiscovery: Promise<void> | undefined;
  t.mock.method(globalThis, "fetch", async (target: string, init: RequestInit) => {
    if (String(target) !== "https://www.126token.com/v1/mcp") throw Error("unexpected_test_endpoint");
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer synthetic-only-token");
    const { id, method } = JSON.parse(String(init.body));
    methods.push(method);
    if (method === "tools/list") await holdDiscovery;
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    const result = method === "initialize" ? { protocolVersion:"2025-06-18", capabilities:{tools:{}}, serverInfo:{name:"fixture",version:"1"} }
      : { tools: ["generate_image","get_image"].map(name => ({ name, inputSchema: { type: "object" } })) };
    return Response.json({jsonrpc:"2.0",id,result});
  });
  const browser = await chromium.launch({ executablePath });
  try {
    const page = await browser.newPage({ reducedMotion: "reduce" });
    page.setDefaultTimeout(8000);
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const response = await page.request.post(app.origin + "/api/auth/login", {
      headers: { Origin: app.origin }, data: { email: "test@example.test", password: "fixture-password-only" },
    });
    assert.equal(response.status(), 200);
    await page.goto(app.origin + "/settings");
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const checkSkills = async (list: import("playwright-core").Locator) => {
      await list.waitFor({ state: "visible" });
      assert.deepEqual((await list.locator("strong").allTextContents()).sort(),
        ["canvas-design","design-export","frontend-design","ui-ux-pro-max","vector-illustration"]);
      assert.equal(await list.getByText("助手自带", { exact: true }).count(), 4);
      assert.equal(await list.getByText("内核自带", { exact: true }).count(), 1);
      assert.equal(await list.getByText("可用", { exact: true }).count(), 5);
      assert.ok((await list.locator("p").allTextContents()).every(text => text.trim().length > 0));
      assert.equal(await list.locator("input,button").count(), 0);
    };
    await page.locator('[data-settings-tab="skills"]').click();
    assert.equal(await page.locator('[data-settings-tab="runtimes"]').count(), 0);
    const builtin = page.locator('.builtin-skill');
    await builtin.filter({hasText:"canvas-design"}).first().waitFor();
    const shared = builtin.filter({has:page.getByText("frontend-design",{exact:true})});
    assert.equal(await shared.count(),1);
    assert.match(await shared.innerText(),/视觉设计师/);
    assert.match(await shared.innerText(),/、/);
    assert.equal(await builtin.filter({hasText:"视觉设计师"}).count(),5);
    const sampleFolder = join(root, "local-sample");
    await mkdir(sampleFolder);
    await writeFile(join(sampleFolder, "SKILL.md"),
      "---\nname: local-sample\ndescription: Analyze local records\n---\nRead and analyze a local dataset.\n");
    await page.getByLabel("选择 Skill 目录").setInputFiles(sampleFolder);
    await button("收起").click();
    const extension = page.locator(".skill-package-card").filter({hasText:"local-sample"});
    await extension.getByText(/尚未分配/).waitFor();
    await page.locator('[data-settings-tab="agents"]').click();
    const design = page.locator(".runtime-manager-card").filter({ hasText: "视觉设计师" });
    await design.getByRole("button", { name: "编辑" }).click();
    await button("Skills").click();
    await checkSkills(page.locator(".agent-fields .builtin-skill-list"));
    await button("MCP").click();
    await page.getByText("SeekToken AI 生图 · 待配置").waitFor();
    await button("前往 MCP 配置").click();
    await button("配置 SeekToken AI 生图").click();
    const field = (name: string) => page.locator('[data-mcp-field="'+name+'"]');
    assert.equal(await field("url").inputValue(),"https://www.126token.com/v1/mcp");
    assert.equal(await field("auth.kind").inputValue(),"bearer");
    assert.equal(await field("auth.token").inputValue(),"");
    assert.equal(await field("timeoutMs").inputValue(),"420000");
    assert.equal(await field("toolAllowlist").inputValue(),"generate_image\nget_image");
    assert.equal(await field("operation.toolName").inputValue(),"generate_image");
    assert.equal(await field("capability.id").inputValue(),"design.generate_image");
    await button("保存 MCP").click();
    await page.getByText("请填写 Bearer Token。").waitFor();
    await field("auth.token").fill("synthetic-only-token");
    await button("测试连接").click();
    await page.getByText("连接成功 · 发现 2 个可用工具", { exact:false }).waitFor();
    await button("保存 MCP").click();
    await page.getByText("凭据已保存").waitFor();
    assert.equal(await button("配置 SeekToken AI 生图").count(),0);
    const catalog = await (await page.request.get(app.origin + "/api/mcp")).json();
    assert.equal(catalog.servers.length,1);
    assert.ok(!JSON.stringify(catalog).includes("synthetic-only-token"));
    const profiles = async () => (await (await page.request.get(app.origin+"/api/agent-profiles")).json()).profiles;
    assert.ok((await profiles()).every((p:{mcpServerIds:string[]})=>!p.mcpServerIds.length));
    await page.locator('[data-settings-tab="agents"]').click();
    await design.getByRole("button", { name: "编辑" }).click();
    await button("MCP").click();
    await page.getByRole("checkbox", { name: /SeekToken AI 生图/ }).check();
    const reads: string[] = [];
    page.on('request', r => { if (r.method() === 'GET') reads.push(new URL(r.url()).pathname); });
    let releaseDiscovery!: () => void;
    holdDiscovery = new Promise(resolve => { releaseDiscovery = resolve; });
    await button("保存助手").click();
    try {
      await button("正在保存…").waitFor();
      assert.ok(await button("正在保存…").isDisabled());
    } finally { releaseDiscovery(); }
    await design.getByText(/1 个 MCP/).waitFor();
    await page.getByText('已保存。可在对话侧栏选择此助手。').waitFor();
    assert.equal(reads.filter(path => path === '/api/runtimes').length, 1);
    assert.equal(reads.filter(path => path === '/api/agents').length, 1);
    const afterBinding = methods.length;
    assert.deepEqual((await profiles()).map((p:{mcpServerIds:string[]})=>p.mcpServerIds), [[],[catalog.servers[0].id]]);
    assert.ok(methods.includes("tools/list"));
    assert.ok(!methods.includes("tools/call"));
    await design.getByRole("button", { name: "编辑" }).click();
    await button("Skills").click();
    await checkSkills(page.locator(".agent-fields .builtin-skill-list"));
    const before = await profiles();
    await button("保存助手").click();
    await design.waitFor();
    assert.deepEqual(await profiles(), before);
    assert.equal(methods.length, afterBinding);
    await button("＋ 新建助手").click();
    await page.getByLabel("助手名称").fill("口径专家");
    await button("业务知识").click();
    await page.getByLabel("导入 Markdown 或文本").setInputFiles({
      name: "terms.md", mimeType: "text/markdown", buffer: Buffer.from("# 口径\n按到货时间统计"),
    });
    await page.getByText("已追加到知识正文", { exact: false }).waitFor();
    await button("Skills").click();
    const sample = page.getByRole("checkbox", { name: /local-sample/ });
    await sample.check();
    await button("保存助手").click();
    const card = page.locator(".runtime-manager-card").filter({ hasText: "口径专家" });
    await card.waitFor();
    await page.locator('[data-settings-tab="skills"]').click();
    await extension.getByText(/已选择助手 · 口径专家$/).waitFor();
    const selected = async () => (await profiles()).filter((p:{skillPackageIds:string[]})=>p.skillPackageIds.length);
    assert.deepEqual((await selected()).map((p:{displayName:string})=>p.displayName), ["口径专家"]);
    await page.locator('[data-settings-tab="agents"]').click();
    const generalName = (await profiles()).find((p:{agentId:string}) => p.agentId === 'general-agent').displayName;
    const general = page.locator('.runtime-manager-card').filter({has: page.getByText(generalName, {exact:true})});
    await general.getByRole('button', {name:'编辑'}).click();
    await button("Skills").click();
    await sample.check();
    await button("保存助手").click();
    await card.waitFor();
    await page.locator('[data-settings-tab="skills"]').click();
    await extension.getByText(/口径专家/).waitFor();
    assert.equal(await extension.count(), 1);
    assert.ok((await extension.locator('.skill-owners').innerText()).includes(generalName));
    assert.equal((await selected()).length, 2);
    await page.locator('[data-settings-tab="agents"]').click();
    await page.reload();
    await card.getByRole("button", { name: "编辑" }).click();
    await button("业务知识").click();
    assert.match(await page.getByLabel("业务知识（Markdown）").inputValue(), /按到货时间统计/);
    await button("Skills").click();
    assert.equal(await sample.isChecked(), true);
    await sample.uncheck();
    await button("保存助手").click();
    await card.waitFor();
    assert.deepEqual((await selected()).map((p:{displayName:string})=>p.displayName), [generalName]);
    const {agents} = await (await page.request.get(app.origin + '/api/agents')).json();
    assert.deepEqual(agents.filter((a:{capabilities:{skills:string[]}}) => a.capabilities.skills.includes('local-sample'))
      .map((a:{agentId:string}) => a.agentId), ['general-agent']);
    await general.getByRole('button', {name:'编辑'}).click();
    await button("Skills").click();
    await sample.uncheck();
    await button("保存助手").click();
    await card.waitFor();
    assert.equal((await selected()).length,0);
    await page.locator('[data-settings-tab="skills"]').click();
    await extension.getByText(/尚未分配/).waitFor();
    assert.equal(methods.length, afterBinding, "editing other agents must not reconnect to the design MCP");
    const session = await (await page.request.get(app.origin + "/api/session")).json();
    const stop = await page.request.post(app.origin + "/api/runtimes/desktop-default/stop", {
      headers: { Origin: app.origin, "X-Desktop-CSRF": session.csrfToken }, data: {},
    });
    assert.ok(stop.ok());
    await page.locator('[data-settings-tab="agents"]').click();
    await button("恢复助手").click();
    await card.waitFor();
    await page.locator("#model-settings-close").click();
    for (const name of ["口径专家", "视觉设计师"]) {
      await page.locator("#runtime-menu").click();
      await page.locator("#runtime-options").getByText(name).click();
      await page.locator("#runtime-badge-name").filter({ hasText: name }).waitFor();
    }
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
