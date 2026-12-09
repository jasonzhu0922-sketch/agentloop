import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { Script } from "node:vm";
import { chromium } from "playwright-core";

const builder = resolve(import.meta.dirname, "../skills/build-dashboard/scripts/build_offline.py");
const chrome = process.env.CHROME_EXECUTABLE ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const draft = `<!doctype html><html><head><meta charset="utf-8">
<script data-inline-library="chart.js"></script></head><body>
<button id="filter">Filter</button><div style="width:600px;height:300px"><canvas id="chart"></canvas></div>
<script>
const chart = new Chart(document.getElementById('chart'), { type:'bar',
  data:{labels:['A','B'],datasets:[{label:'Count',data:[2,5]}]},options:{animation:false,responsive:true,maintainAspectRatio:false} });
document.getElementById('filter').onclick=()=>{chart.data.labels=['B'];chart.data.datasets[0].data=[5];chart.update('none');};
</script></body></html>`;

test("offline assembler embeds the pinned library once, preserves valid JS and rejects dependent assets", async t => {
  const root = await mkdtemp(join(tmpdir(), "dashboard-offline-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, "draft.html"), output = join(root, "final.html");
  await writeFile(input, draft);
  execFileSync("python3", [builder, "--input", input, "--output", output]);
  const html = await readFile(output, "utf8");
  assert.ok(html.length > 200000, "the actual library, not a loading stub, must be embedded");
  assert.equal(html.includes("data-inline-library="), false);
  for (const match of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) new Script(match[1]!);
  // Reassembling a completed file must not duplicate its library.
  execFileSync("python3", [builder, "--input", output, "--output", output]);
  assert.equal(await readFile(output, "utf8"), html);
  for (const dependency of [
    '<script src="https://cdn.example/chart.js"></script>',
    '<link rel="stylesheet" href="styles.css">',
    '<img src="plot.png">',
    '<style>body{background:url(https://example.com/bg.png)}</style>',
    '<style>@import "theme.css";</style>',
  ]) {
    await writeFile(input, `<html><head>${dependency}</head><body></body></html>`);
    assert.throws(() => execFileSync("python3", [builder, "--input", input, "--output", output], { stdio: "pipe" }));
    assert.equal(await readFile(output, "utf8"), html, "a rejected dependency must not overwrite the deliverable");
  }
});

test("assembled dashboard renders and filters in a fresh offline browser without requests", { skip: !existsSync(chrome) }, async t => {
  const root = await mkdtemp(join(tmpdir(), "dashboard-browser-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, "draft.html"), output = join(root, "final.html");
  await writeFile(input, draft);
  execFileSync("python3", [builder, "--input", input, "--output", output]);
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ offline: true, viewport: { width: 900, height: 600 } });
  const page = await context.newPage();
  const errors: string[] = [], requests: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => { if (/^https?:/.test(request.url())) requests.push(request.url()); });
  await page.route("**/*", route => /^https?:/.test(route.request().url()) ? route.abort() : route.continue());
  await page.goto(pathToFileURL(output).href);
  assert.deepEqual(await page.evaluate(() => (globalThis as any).Chart.getChart("chart").data.labels), ["A", "B"]);
  assert.ok(await page.evaluate(() => {
    const canvas = document.querySelector("canvas")!;
    return canvas.width > 0 && canvas.height > 0 && canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data.some(value => value !== 0);
  }));
  await page.click("#filter");
  assert.deepEqual(await page.evaluate(() => (globalThis as any).Chart.getChart("chart").data.labels), ["B"]);
  await page.setViewportSize({ width: 700, height: 500 });
  assert.deepEqual(errors, []);
  assert.deepEqual(requests, []);
});
