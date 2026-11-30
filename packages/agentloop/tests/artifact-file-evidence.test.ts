import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ArtifactAcceptanceService, type ArtifactAcceptanceKind } from "../src/acceptance/artifact-acceptance.ts";
import { builtinArtifactVerificationCapabilities } from "../src/acceptance/verification-capabilities.ts";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { planningCapabilitiesFromTools } from "../src/planning/step-execution-binding.ts";
import { compileGoalEvaluationContract } from "../src/planning/evaluation-contract.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";

async function workspace(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "artifact-file-evidence-"));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

const cases: readonly [string, ArtifactAcceptanceKind, string][] = [
  ["deck.html", "html_ppt", '<html><body><canvas id="custom-deck"></canvas></body></html>'],
  ["broken.html", "html", '<html><body><script>const = ;</script></body></html><style>broken'],
  ["report.doc", "word", "Not an OLE document"],
  ["report.docx", "docx", "Not an OpenXML package"],
  ["model.xlsx", "xlsx", "Not an XLSX package"],
  ["deck.pptx", "pptx", "Not a PPTX package"],
  ["report.pdf", "pdf", "Not a PDF; <w:p>uninterpreted content</w:p>"],
  ["data.csv", "csv", 'a,b\n1,2,3\n"unclosed'],
  ["data.json", "json", '{invalid JSON'],
  ["notes.md", "markdown", "Plain content without Markdown conventions"],
  ["code.ts", "code", "const = ;"],
  ["pixel.png", "image", "Not an image"],
  ["sound.wav", "audio", "Not WAV audio"],
  ["opaque.bin", "generic_file", "Opaque bytes"],
];
for (const [path, kind, content] of cases) test(`file receipt records bytes without judging ${kind} structure: ${path}`, () => workspace(async root => {
  await writeFile(join(root, path), content);
  const result = await new ArtifactAcceptanceService().verify(new ComputerExecutor(root), { artifactPath: path, profileId: kind });
  assert.equal(result.schema, "agentloop.artifactAcceptance/v1");
  assert.equal(result.verdict, "accepted", "Accepted file evidence is not a professional quality verdict");
  assert.equal(result.artifact.sha256, createHash("sha256").update(content).digest("hex"));
  assert.equal(result.artifact.bytes, Buffer.byteLength(content));
  assert.deepEqual(result.checks.map(check => check.id).sort(), ["artifact_integrity", "artifact_non_empty", "artifact_path", "artifact_readable"]);
  for (const id of ["format_matches_request", "artifact_openable", "basic_navigation", "rendered_interaction", "slide_structure"]) {
    assert.equal(result.evidenceKinds.satisfied.includes(id), false);
  }
  if (result.contentInspection) assert.match(result.contentInspection.proofScope, /does not validate structure/);
}));

test("explicit unsupported checks remain unverified through the unchanged aggregate entrypoint", () => workspace(async root => {
  await writeFile(join(root, "deck.html"), '<html><body><section class="slide">One</section><button>Next</button></body></html>');
  const requested = ["slide_structure", "static_navigation_signals", "basic_navigation", "rendered_interaction",
    "rendered_open", "format_matches_request", "artifact_openable", "html_document_boundary", "self_contained_resources"];
  const service = new ArtifactAcceptanceService();
  const result = await service.verify(new ComputerExecutor(root), { artifactPath: "deck.html", profileId: "html_ppt", checks: requested });
  assert.equal(result.verdict, "caveated");
  for (const id of requested) {
    assert.equal(result.checks.find(check => check.id === id)?.status, "skipped_unavailable");
    assert.equal(result.evidenceKinds.satisfied.includes(id), false);
  }
  const requiredOnly = await service.verify(new ComputerExecutor(root), { artifactPath: "deck.html" }, { requiredChecks: ["basic_navigation"] });
  assert.equal(requiredOnly.verdict, "caveated");
  assert.equal(requiredOnly.checks.find(check => check.id === "basic_navigation")?.status, "skipped_unavailable");
}));

test("empty files stay rejected even when the requested professional-check set is empty", () => workspace(async root => {
  await writeFile(join(root, "empty.html"), "");
  const result = await new ArtifactAcceptanceService().verify(new ComputerExecutor(root), { artifactPath: "empty.html" }, { requiredChecks: [] });
  assert.equal(result.verdict, "rejected");
  assert.ok(result.evidenceKinds.failed.includes("artifact_non_empty"));
}));

test("kernel capability inventory contains only generic file facts, never ready professional checks", () => {
  const capabilities = builtinArtifactVerificationCapabilities();
  assert.deepEqual(capabilities.map(capability => capability.id), ["kernel.file"]);
  const tools = createComputerTools(new ComputerExecutor(tmpdir()));
  assert.deepEqual(planningCapabilitiesFromTools(tools).find(capability => capability.id === "artifact_acceptance")!.artifactVerification, capabilities);
  const goal = "Generate deck.html, and verify its navigation before delivery.";
  const state = createCanonicalRunState({ runId: "file-facts", userInput: goal, understanding: understandTask({ objective: goal }) });
  const target = { id: "deck", kind: "html_ppt", format: "html_ppt", terminalRequired: true };
  const physical = compileGoalEvaluationContract({ state, targets: [target], capabilities, criteria: [
    { id: "artifact_path", source: "task", description: "Current file", blocking: true },
  ] });
  assert.ok(physical.requirements[0]!.capabilities.some(capability => capability.id === "kernel.file"));
  assert.throws(() => compileGoalEvaluationContract({ state, targets: [target], capabilities, criteria: [
    { id: "navigation", source: "task", description: "Navigation passes before delivery", checks: ["basic_navigation"], blocking: true },
  ] }), /capability unavailable/);
});

test("writes and conversions declare routing metadata without attesting format quality", async () => {
  const { buildArtifactReceipt, buildOpaqueArtifactReceipt } = await import("../src/runtime/artifact-receipt.ts");
  const source = { path: "report.html", bytes: 3, sha256: "1".repeat(64), characters: 3, totalLines: 1,
    inspection: { sha256: "1".repeat(64), characters: 3, totalLines: 1, outline: [], outlineTruncated: false, sampleRanges: [] } };
  for (const receipt of [buildArtifactReceipt("computer_write_file", source, { acceptanceProfile: "html" }),
    buildOpaqueArtifactReceipt("convert_artifact", source, { acceptanceProfile: "html" })]) {
    assert.equal(receipt.artifact.acceptanceProfile, "html");
    assert.equal(receipt.evidenceKinds.satisfied.includes("format_matches_request"), false);
  }
});

test("kernel and Host no longer ship or register artifact-specific structural/browser QA", async () => {
  const src = new URL("../src/", import.meta.url);
  const acceptance = await readFile(new URL("acceptance/artifact-acceptance.ts", src), "utf8");
  assert.doesNotMatch(acceptance, /verifyByProfile|htmlparser2|countHtmlSlides|verifyBasicNavigation|verifyOfficePackageProfile|verifyPdfTextLayer|verifyCsv/);
  await assert.rejects(access(new URL("acceptance/playwright-artifact-acceptance-provider.ts", src)));
  await assert.rejects(access(new URL("acceptance/csv-verification.ts", src)));
  for (const path of ["../agentloop-local-runtime/src/service/local-runtime-factory.ts",
    "../../apps/agentloop-multi-runtime/src/runtime-host/main.ts"]) {
    const source = await readFile(new URL(path, new URL("../", import.meta.url)), "utf8");
    assert.doesNotMatch(source, /createProbedPlaywrightArtifactAcceptanceProvider|acceptanceProviders:/);
  }
});
