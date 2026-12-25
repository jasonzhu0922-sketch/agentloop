import { AppError } from "../shared/errors.ts";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { inflateRawSync } from "node:zlib";
import { acceptedCanonicalDelivery, deliverySurface, type CanonicalRunState } from "./canonical-run-state.ts";
import type { StoredRunEvent } from "./run-service.ts";

const MAX_PROCESS_ARTIFACT_BYTES = 50 * 1024 * 1024;
const MAX_PREVIEW_TEXT_CHARS = 80_000;
const MAX_PREVIEW_ROWS = 80;
const MAX_PREVIEW_COLUMNS = 24;
const MAX_PREVIEW_SLIDES = 60;
const MAX_PREVIEW_IMAGES = 24;
const MAX_PREVIEW_IMAGE_BYTES = 2 * 1024 * 1024;
const DEFAULT_PPTX_WIDTH = 12_192_000;
const DEFAULT_PPTX_HEIGHT = 6_858_000;
const COMMAND_ARTIFACT_EXTENSION_PATTERN = /(?:^|[\s'"(])([^\s'"),:;]+?\.(?:pdf|png|jpe?g|webp|gif|svg|html?|md|txt|csv|json|docx?|pptx|xlsx))(?=$|[\s'"),:;])/giu;
export interface ProcessArtifact {
  readonly runId: string;
  readonly id: string;
  readonly path: string;
  readonly name: string;
  readonly bytes: number;
  readonly mimeType: string;
  readonly role: ProcessArtifactRole;
  readonly sourceTool: ArtifactSourceTool;
  readonly previewable: boolean;
  readonly title?: string;
  /** Preferred immutable snapshot reference, distinct from live observation versions. */
  readonly artifactRef?: string;
  /** File delivery fact only; does not imply business acceptance or task completion. */
  readonly registration?: { readonly status: "registered"; readonly versionId: string; readonly registeredAt: number; readonly sourceRunId: string };
  readonly sha256?: string;
  readonly verification?: {
    readonly file: "verified" | "unverified";
    readonly result: "accepted" | "unverified";
    readonly delivery: "committed" | "uncommitted";
    readonly targetIds: readonly string[];
    readonly limitations: readonly string[];
  };
}

export type ProcessArtifactRole = "final" | "process";
type ArtifactSourceTool = "register_artifacts" | "computer_write_file" | "computer_patch_file" | "computer_run_command" | "convert_artifact" | "verify_artifact_acceptance";

function sourceToolPriority(sourceTool: ArtifactSourceTool): number {
  if (sourceTool === "convert_artifact") return 1;
  if (sourceTool === "computer_patch_file") return 2;
  if (sourceTool === "computer_write_file") return 2;
  if (sourceTool === "computer_run_command") return 3;
  // Acceptance can bind an existing conversation artifact to the current Run.
  // Prefer a producer from the same Run when one exists, but do not hide a
  // verified reused artifact merely because it predates this Run.
  return 4;
}

export type ProcessArtifactPreview =
  | {
    readonly kind: "text";
    readonly name: string;
    readonly mimeType: string;
    readonly text: string;
    readonly truncated: boolean;
  }
  | {
    readonly kind: "docx";
    readonly name: string;
    readonly paragraphs: readonly string[];
    readonly truncated: boolean;
    readonly schema?: "agentloop.docxPreview/v2";
    readonly page?: {
      readonly widthTwips: number;
      readonly heightTwips: number;
      readonly marginsTwips: { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number };
    };
    readonly blocks?: readonly DocxPreviewBlock[];
  }
  | {
    readonly kind: "xlsx";
    readonly name: string;
    readonly sheets: readonly {
      readonly name: string;
      readonly rows: readonly (readonly string[])[];
      readonly truncated: boolean;
    }[];
  }
  | {
    readonly kind: "pptx";
    readonly name: string;
    readonly slideCount: number;
    readonly width: number;
    readonly height: number;
    readonly slides: readonly {
      readonly index: number;
      readonly background?: string;
      readonly title?: string;
      readonly paragraphs: readonly string[];
      readonly elements: readonly PptxPreviewElement[];
    }[];
    readonly truncated: boolean;
  }
  | {
    readonly kind: "binary";
    readonly name: string;
    readonly mimeType: string;
  };

export type DocxPreviewBlock = DocxPreviewParagraph | DocxPreviewTable | DocxPreviewImage;
export interface DocxPreviewParagraph {
  readonly type: "paragraph";
  readonly style?: string;
  readonly alignment?: "left" | "center" | "right" | "justify";
  readonly indentLeftTwips?: number;
  readonly indentRightTwips?: number;
  readonly firstLineTwips?: number;
  readonly spaceBeforeTwips?: number;
  readonly spaceAfterTwips?: number;
  readonly lineTwips?: number;
  readonly numbering?: { readonly level: number; readonly ordered: boolean };
  readonly runs: readonly DocxPreviewRun[];
}
export interface DocxPreviewRun {
  readonly text: string;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
  readonly strike?: boolean;
  readonly color?: string;
  readonly fontSizeHalfPoints?: number;
  readonly fontFamily?: string;
}
export interface DocxPreviewTable {
  readonly type: "table";
  readonly columnWidthsTwips?: readonly number[];
  readonly widthTwips?: number;
  readonly rows: readonly { readonly minHeightTwips?: number; readonly cells: readonly DocxPreviewTableCell[] }[];
}
export interface DocxPreviewTableCell {
  readonly blocks: readonly DocxPreviewBlock[];
  readonly colSpan?: number;
  readonly rowSpan?: number;
  readonly mergeContinuation?: boolean;
  readonly widthTwips?: number;
  readonly verticalAlign?: "top" | "center" | "bottom";
  readonly background?: string;
}
export interface DocxPreviewImage {
  readonly type: "image";
  readonly src: string;
  readonly alt?: string;
  readonly widthEmu?: number;
  readonly heightEmu?: number;
}

export type PptxPreviewElement =
  | {
    readonly kind: "shape";
    readonly preset?: string;
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly fill: string;
    readonly opacity?: number;
    readonly stroke?: string;
    readonly strokeWidth?: number;
  }
  | {
    readonly kind: "text";
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly text: string;
    readonly fontSize?: number;
    readonly color?: string;
    readonly fill?: string;
    readonly lines?: readonly (readonly PptxPreviewTextRun[])[];
  };

export interface PptxPreviewTextRun {
  readonly text: string;
  readonly fontSize?: number;
  readonly color?: string;
}

export async function collectProcessArtifacts(input: {
  readonly runId: string;
  readonly workspaceRoot: string;
  readonly runCreatedAt: number;
  readonly events: readonly StoredRunEvent[];
  readonly canonicalState?: CanonicalRunState;
}): Promise<ProcessArtifact[]> {
  if (input.canonicalState !== undefined && input.canonicalState.runId !== input.runId) {
    throw new Error("Artifact projection requires the same canonical Run");
  }
  const candidates = collectCandidatePaths(input.events);
  const acceptedArtifacts = collectAcceptedArtifactReceipts(input.events);
  const deliverableTargets = new Map<string, NonNullable<ReturnType<typeof acceptedCanonicalDelivery>>>();
  for (const target of Object.values(input.canonicalState?.targets ?? {})) {
    const claim = acceptedCanonicalDelivery(target);
    if (claim === undefined || deliverySurface(target) !== "workspace_artifact") continue;
    const producerStatus = input.canonicalState?.steps[claim.stepId]?.status;
    // A completed Run may retain an independently assessed delivery after its
    // producer is retired by recovery. Retirement cannot erase that identity.
    if (producerStatus !== "satisfied"
      && !(producerStatus === "retired" && input.canonicalState?.terminal?.status === "completed")) continue;
    const bindings = target.artifactBindings ?? (target.artifactBinding ? [target.artifactBinding] : []);
    const current = await Promise.all(bindings.map(async (binding) => {
      const file = await inspectCandidate(input.workspaceRoot, input.runCreatedAt, binding.path, { allowExistingBeforeRun: true });
      return file?.sha256 === binding.sha256 && file?.bytes === binding.bytes;
    }));
    if (current.length > 0 && current.every(Boolean)) deliverableTargets.set(target.targetId, claim);
  }
  const artifacts = new Map<string, ProcessArtifact>();
  for (const candidate of candidates) {
    const acceptance = acceptedArtifacts.find((artifact) => artifact.path === candidate.path);
    const file = await inspectCandidate(input.workspaceRoot, input.runCreatedAt, candidate.path, {
      allowExistingBeforeRun: candidate.sourceTool === "verify_artifact_acceptance",
    });
    if (file === undefined) continue;
    const path = file.path;
    const fileVerified = acceptance?.sha256 === file.sha256
      && (acceptance.bytes === undefined || acceptance.bytes === file.bytes);
    const targets = Object.values(input.canonicalState?.targets ?? {}).filter((target) =>
      (target.artifactBindings ?? (target.artifactBinding ? [target.artifactBinding] : [])).some((binding) => binding.path === path));
    const acceptedTargets = targets.filter((target) => deliverableTargets.has(target.targetId)
      && (deliverableTargets.get(target.targetId)!.artifacts ?? [deliverableTargets.get(target.targetId)!.artifact!])
        .some((artifact) => artifact.path === path && artifact.sha256 === file.sha256 && artifact.bytes === file.bytes));
    const committed = input.canonicalState?.terminal?.status === "completed" && acceptedTargets.length > 0;
    const targetIds = targets.map((target) => target.targetId);
    const ownerIds = new Set(targets.flatMap((target) => target.ownerStepIds));
    const limitations = [...new Set([...(fileVerified ? acceptance?.limitations ?? [] : []),
      ...(input.canonicalState?.gaps ?? []).filter((gap) => gap.status === "open"
      && (gap.targetId !== undefined ? targetIds.includes(gap.targetId) : gap.stepId !== undefined && ownerIds.has(gap.stepId)))
      .flatMap((gap) => (gap.unmetCriteria ?? []).map((criterion) => criterion.rationale))])];
    const role: ProcessArtifactRole = committed ? "final" : "process";
    const artifact = {
      runId: input.runId,
      id: artifactId(input.runId, path),
      path,
      name: basename(path),
      bytes: file.bytes,
      sha256: file.sha256,
      verification: {
        file: fileVerified ? "verified" as const : "unverified" as const,
        result: acceptedTargets.length > 0 ? "accepted" as const : "unverified" as const,
        delivery: committed ? "committed" as const : "uncommitted" as const,
        targetIds, limitations,
      },
      mimeType: artifactMimeType(path),
      role,
      sourceTool: candidate.sourceTool,
      previewable: artifactPreviewable(path),
    };
    const existing = artifacts.get(path);
    if (existing === undefined || sourceToolPriority(artifact.sourceTool) < sourceToolPriority(existing.sourceTool)) {
      artifacts.set(path, artifact);
    }
  }
  return [...artifacts.values()].sort((left, right) => left.path.localeCompare(right.path, "en"));
}

export async function readProcessArtifact(input: {
  readonly artifact: ProcessArtifact;
  readonly workspaceRoot: string;
}): Promise<Buffer> {
  const target = await resolveWorkspaceFile(input.workspaceRoot, input.artifact.path);
  const stat = await fs.stat(target);
  if (!stat.isFile() || stat.size > MAX_PROCESS_ARTIFACT_BYTES) {
    throw new Error("Process artifact is unavailable");
  }
  const content = await fs.readFile(target);
  if (input.artifact.sha256 !== undefined && createHash("sha256").update(content).digest("hex") !== input.artifact.sha256) {
    throw new Error("Process artifact version changed");
  }
  return content;
}

export async function previewProcessArtifact(input: {
  readonly artifact: ProcessArtifact;
  readonly workspaceRoot: string;
}): Promise<ProcessArtifactPreview> {
  const content = await readProcessArtifact(input);
  return previewProcessArtifactContent(input.artifact, content);
}

/** Preview immutable history content with the same renderer used by live workspace artifacts. */
export function previewProcessArtifactContent(artifact: Pick<ProcessArtifact, "name" | "path" | "mimeType">, content: Buffer): ProcessArtifactPreview {
  return artifactContentReader(artifact, content).preview();
}

/** The existing readers own format decoding. Each advertises only the
 * selections it can reproduce independently of display truncation. */
function artifactContentReader(artifact: Pick<ProcessArtifact, "name" | "path" | "mimeType">, content: Buffer): {
  preview(): ProcessArtifactPreview;
  text?(): { selection: string; text: string } | undefined;
} {
  const { name, mimeType } = artifact;
  const extension = extensionFor(artifact.path);
  if (extension === "docx") return {
    preview: () => ({ kind: "docx", name, ...previewDocx(content) }),
    text: () => {
      const document = readZipEntries(content, "word/document.xml").get("word/document.xml");
      if (!document) throw new AppError("CONFLICT", "Document body is missing or unavailable", 409);
      return { selection: "body_paragraphs", text: wordParagraphs(document).join("\n") };
    },
  };
  if (extension === "xlsx") return { preview: () => ({ kind: "xlsx", name, sheets: previewXlsx(content) }) };
  if (extension === "pptx") return { preview: () => ({ kind: "pptx", name, ...previewPptx(content) }) };
  if (isTextPreview(mimeType, extension)) {
    const text = content.toString("utf8");
    return {
      preview: () => ({ kind: "text", name, mimeType, text: text.slice(0, MAX_PREVIEW_TEXT_CHARS),
        truncated: text.length > MAX_PREVIEW_TEXT_CHARS }),
      text: () => Buffer.from(text).equals(content) ? { selection: "utf8", text } : undefined,
    };
  }
  return { preview: () => ({ kind: "binary", name, mimeType }) };
}

export function selectedTextWindow(file: Pick<ProcessArtifact, "path" | "name" | "mimeType">, bytes: Buffer, offset: number, limit: number) {
  const reader = artifactContentReader(file, bytes);
  const source = reader.text?.();
  if (!source) {
    const preview = reader.preview();
    return { ...artifactTextWindow(preview, limit), selection: "preview", truncated: true, nextRead: null };
  }
  if (offset > 0 && /[\uDC00-\uDFFF]/u.test(source.text.charAt(offset)))
    throw new AppError("BAD_REQUEST", "Original text offset splits a character", 400);
  if (offset > source.text.length) throw new AppError("BAD_REQUEST", "Original text offset exceeds selection", 400);
  let end = Math.min(source.text.length, offset + limit);
  if (end < source.text.length && /[\uD800-\uDBFF]/u.test(source.text.charAt(end - 1))) end--;
  if (end <= offset && offset < source.text.length) throw new AppError("BAD_REQUEST", "Increase the window to fit a character", 400);
  const nextRead = end < source.text.length ? { name: "computer_read_file", arguments: { originalTextOffset: end } } : null;
  return { selection: source.selection, characterOffset: offset, totalCharacters: source.text.length,
    content: source.text.slice(offset, end), truncated: offset > 0 || end < source.text.length, nextRead };
}

export function artifactTextWindow(preview: ProcessArtifactPreview, remaining: number) {
  const text = preview.kind === "text" ? preview.text : preview.kind === "docx" ? preview.paragraphs.join("\n")
    : preview.kind === "xlsx" ? JSON.stringify(preview.sheets)
    : preview.kind === "pptx" ? JSON.stringify(preview.slides.map(slide => ({ index: slide.index, title: slide.title, paragraphs: slide.paragraphs }))) : "";
  const take = Math.max(0, Math.min(remaining, text.length));
  return { content: text.slice(0, take),
    truncated: preview.kind === "binary" || take < text.length || ("truncated" in preview && preview.truncated === true)
      || preview.kind === "xlsx" && preview.sheets.some(sheet => sheet.truncated) };
}

export function artifactId(runId: string, path: string): string {
  return createHash("sha256").update(`${runId}\0${path}`).digest("hex");
}

/** Command stream captures are execution evidence, not workspace artifacts. */
export function isExecutionLogPath(path: string): boolean {
  const basename = path.trim().replaceAll("\\", "/").split("/").at(-1)?.toLowerCase() || "";
  return basename.endsWith("stdout.txt") || basename.endsWith("stderr.txt");
}

function collectCandidatePaths(events: readonly StoredRunEvent[]): Array<{
  path: string;
  sourceTool: ArtifactSourceTool;
}> {
  const candidates = new Map<string, ArtifactSourceTool>();
  for (const event of events) {
    if (event.type !== "tool.completed") continue;
    const toolName = typeof event.data.toolName === "string" ? event.data.toolName : "";
    const result = parseResult(event.data.result);
    if (toolName === "computer_write_file" || toolName === "computer_patch_file") {
      const path = result !== undefined && typeof result.path === "string" ? result.path : undefined;
      if (path !== undefined && isSafeRelativePath(path)) candidates.set(path, toolName);
      continue;
    }
    if (toolName === "convert_artifact") {
      const output = recordValue(result?.output);
      const path = stringValue(output?.path) ?? stringValue(result?.path);
      if (path !== undefined && isSafeRelativePath(path)) candidates.set(path, toolName);
      continue;
    }
    if (toolName === "verify_artifact_acceptance" && event.data.isError !== true) {
      if (result !== undefined && isAcceptedArtifactAcceptanceResult(result)) {
        const artifact = recordValue(result.artifact);
        const path = stringValue(artifact?.path) ?? stringValue(artifact?.requestedPath) ?? stringValue(result.path);
        if (path !== undefined && !path.includes("\0") && !isExecutionLogPath(path) && !candidates.has(path)) {
          candidates.set(path, toolName);
        }
      }
      continue;
    }
    if (toolName !== "computer_run_command" || result?.exitCode !== 0) continue;
    for (const path of artifactPathsFromCommandFileChanges(result)) {
      if (!candidates.has(path)) candidates.set(path, toolName);
    }
    for (const path of artifactPathsMentionedInCommandOutput(typeof result.stdout === "string" ? result.stdout : "")) {
      if (!candidates.has(path)) candidates.set(path, toolName);
    }
  }
  return [...candidates.entries()]
    .filter(([path]) => !isExecutionLogPath(path))
    .map(([path, sourceTool]) => ({ path, sourceTool }));
}

interface AcceptedArtifactReceipt {
  readonly path: string;
  readonly bytes?: number;
  readonly sha256?: string;
  readonly limitations: readonly string[];
}

function collectAcceptedArtifactReceipts(events: readonly StoredRunEvent[]): AcceptedArtifactReceipt[] {
  const receipts = new Map<string, AcceptedArtifactReceipt>();
  for (const event of events) {
    const observed = parseResult(event.data.result);
    // A later incarnation revokes file verification even with identical bytes.
    if (["tool.completed", "tool.failed"].includes(event.type)) {
      if (event.data.toolName === "computer_run_command" && Array.isArray(observed?.fileChanges)) {
        for (const change of observed.fileChanges) {
          const item = recordValue(change);
          if (typeof item?.path === "string" && ["created", "modified", "deleted"].includes(String(item.changeType))) receipts.delete(item.path);
        }
      } else if (["computer_write_file", "computer_patch_file", "convert_artifact"].includes(String(event.data.toolName)) && event.data.isError !== true) {
        const path = stringValue(observed?.path) ?? stringValue(recordValue(observed?.output)?.path);
        if (path !== undefined) receipts.delete(path);
      }
    }
    if (event.type !== "tool.completed") continue;
    if (event.data.toolName !== "verify_artifact_acceptance" || event.data.isError === true) continue;
    const result = parseResult(event.data.result);
    if (result === undefined || !isAcceptedArtifactAcceptanceResult(result)) continue;
    const artifact = recordValue(result.artifact);
    const path = stringValue(artifact?.path) ?? stringValue(artifact?.requestedPath) ?? stringValue(result.path);
    if (path === undefined || path.includes("\0") || isExecutionLogPath(path)) continue;
    const bytes = typeof artifact?.bytes === "number" && Number.isSafeInteger(artifact.bytes) && artifact.bytes >= 0
      ? artifact.bytes
      : undefined;
    const sha256 = typeof artifact?.sha256 === "string" && /^[a-f0-9]{64}$/iu.test(artifact.sha256)
      ? artifact.sha256.toLowerCase()
      : undefined;
    receipts.set(path, { path, limitations: stringArrayValue(result.caveats),
      ...(bytes === undefined ? {} : { bytes }), ...(sha256 === undefined ? {} : { sha256 }) });
  }
  return [...receipts.values()];
}

function isAcceptedArtifactAcceptanceResult(result: Readonly<Record<string, unknown>>): boolean {
  if (result.schema !== "agentloop.artifactAcceptance/v1") return false;
  const evidenceKinds = recordValue(result.evidenceKinds);
  const satisfied = stringArrayValue(evidenceKinds?.satisfied);
  const failed = stringArrayValue(evidenceKinds?.failed);
  if (failed.includes("artifact_acceptance")) return false;
  const verdict = stringValue(result.verdict);
  return satisfied.includes("artifact_acceptance") || verdict === "accepted" || verdict === "caveated";
}

function parseResult(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function recordValue(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function stringArrayValue(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export function artifactPathsMentionedInCommandOutput(stdout: string): string[] {
  const paths = new Set<string>();
  for (const match of stdout.matchAll(COMMAND_ARTIFACT_EXTENSION_PATTERN)) {
    const path = match[1];
    if (path !== undefined && path.length > 0 && !path.includes("\0")) paths.add(path);
  }
  return [...paths];
}

export function artifactPathsFromCommandFileChanges(result: Readonly<Record<string, unknown>>): string[] {
  const paths = new Set<string>();
  const changes = Array.isArray(result.fileChanges) ? result.fileChanges : [];
  for (const change of changes) {
    if (change === null || typeof change !== "object" || Array.isArray(change)) continue;
    const record = change as Record<string, unknown>;
    const path = typeof record.path === "string" ? record.path : undefined;
    const changeType = typeof record.changeType === "string" ? record.changeType : undefined;
    if (path === undefined || path.length === 0 || path.includes("\0") || changeType === "deleted") continue;
    paths.add(path);
  }
  return [...paths];
}

async function inspectCandidate(
  workspaceRoot: string,
  runCreatedAt: number,
  path: string,
  options: {
    readonly allowExistingBeforeRun?: boolean;
    readonly expectedBytes?: number;
    readonly expectedSha256?: string;
  } = {},
): Promise<{ path: string; bytes: number; sha256: string } | undefined> {
  try {
    const resolved = await resolveWorkspacePath(workspaceRoot, path);
    const target = resolved.absolutePath;
    const stat = await fs.stat(target);
    if (
      !stat.isFile()
      || stat.size > MAX_PROCESS_ARTIFACT_BYTES
      || (options.allowExistingBeforeRun !== true && stat.mtimeMs + 1_000 < runCreatedAt)
    ) return undefined;
    if (options.expectedBytes !== undefined && stat.size !== options.expectedBytes) return undefined;
    const content = await fs.readFile(target);
    const sha256 = createHash("sha256").update(content).digest("hex");
    if (options.expectedSha256 !== undefined && sha256 !== options.expectedSha256) return undefined;
    return { path: resolved.relativePath, bytes: content.length, sha256 };
  } catch {
    return undefined;
  }
}

async function resolveWorkspaceFile(workspaceRoot: string, path: string): Promise<string> {
  return (await resolveWorkspacePath(workspaceRoot, path)).absolutePath;
}

async function resolveWorkspacePath(workspaceRoot: string, path: string): Promise<{
  absolutePath: string;
  relativePath: string;
}> {
  if (path.length === 0 || path.includes("\0")) throw new Error("Invalid artifact path");
  if (!isAbsolute(path) && !isSafeRelativePath(path)) throw new Error("Invalid artifact path");
  const root = await fs.realpath(workspaceRoot);
  const target = await fs.realpath(isAbsolute(path) ? path : resolve(root, path));
  const fromRoot = relative(root, target);
  if (fromRoot === "" || fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error("Artifact escapes workspace");
  }
  const normalized = fromRoot.split(sep).join("/");
  if (!isSafeRelativePath(normalized)) throw new Error("Invalid artifact path");
  return { absolutePath: target, relativePath: normalized };
}

function isSafeRelativePath(path: string): boolean {
  if (path.length === 0 || path.includes("\0")) return false;
  const normalized = path.replaceAll("\\", "/");
  return !normalized.split("/").some((part) => part === "" || part === "." || part === "..");
}

export function artifactMimeType(path: string): string {
  const extension = extensionFor(path);
  const types: Record<string, string> = {
    zip: "application/zip",
    pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", svg: "image/svg+xml",
    aac: "audio/aac", flac: "audio/flac", m4a: "audio/mp4", mp3: "audio/mpeg", oga: "audio/ogg", ogg: "audio/ogg", opus: "audio/ogg", wav: "audio/wav", weba: "audio/webm",
    html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", md: "text/markdown; charset=utf-8", txt: "text/plain; charset=utf-8",
    csv: "text/csv; charset=utf-8", json: "application/json; charset=utf-8",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  };
  return types[extension] ?? "application/octet-stream";
}

export function artifactPreviewable(path: string): boolean {
  return /\.(?:pdf|png|jpe?g|webp|gif|svg|html?|md|txt|csv|json|docx?|pptx|xlsx|aac|flac|m4a|mp3|oga|ogg|opus|wav|weba)$/i.test(path);
}

function extensionFor(path: string): string {
  const dot = path.lastIndexOf(".");
  return dot < 0 ? "" : path.slice(dot + 1).toLowerCase();
}

function isTextPreview(mimeType: string, extension: string): boolean {
  if (/text\/(?:markdown|plain|csv|html)/.test(mimeType) || /application\/json/.test(mimeType)) return true;
  return extension === "md" || extension === "txt" || extension === "csv" || extension === "json" || extension === "html" || extension === "htm";
}

function wordParagraphs(documentXml: string) {
  return [...documentXml.matchAll(/<w:p\b[\s\S]*?<\/w:p>/g)]
    .map(match => xmlTextFromWordParagraph(match[0])).filter(text => text.length > 0);
}

function previewDocx(content: Buffer): { paragraphs: readonly string[]; truncated: boolean; schema: "agentloop.docxPreview/v2"; page: DocxPreviewPage; blocks: readonly DocxPreviewBlock[] } {
  const files = readZipEntries(content);
  const binaryFiles = readZipBinaryEntries(content);
  const documentXml = files.get("word/document.xml");
  if (documentXml === undefined) return { paragraphs: [], truncated: false, schema: "agentloop.docxPreview/v2", page: defaultDocxPage(), blocks: [] };
  const paragraphs = wordParagraphs(documentXml);
  const truncated = paragraphs.join("\n").length > MAX_PREVIEW_TEXT_CHARS;
  const selected: string[] = [];
  let chars = 0;
  for (const paragraph of paragraphs) {
    if (chars + paragraph.length > MAX_PREVIEW_TEXT_CHARS) break;
    selected.push(paragraph);
    chars += paragraph.length + 1;
  }
  const orderedByNumId = parseDocxNumbering(files.get("word/numbering.xml") ?? "");
  const relationships = parseDocxRelationships(files.get("word/_rels/document.xml.rels") ?? "");
  return { paragraphs: selected, truncated, schema: "agentloop.docxPreview/v2", page: parseDocxPage(documentXml), blocks: parseDocxBlocks(documentXml, orderedByNumId, relationships, binaryFiles) };
}

interface DocxPreviewPage {
  readonly widthTwips: number;
  readonly heightTwips: number;
  readonly marginsTwips: { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number };
}

function defaultDocxPage(): DocxPreviewPage {
  return { widthTwips: 11906, heightTwips: 16838, marginsTwips: { top: 1440, right: 1440, bottom: 1440, left: 1440 } };
}

function parseDocxPage(xml: string): DocxPreviewPage {
  const section = [...xml.matchAll(/<w:sectPr\b[\s\S]*?<\/w:sectPr>/g)].at(-1)?.[0] ?? "";
  const size = /<w:pgSz\b([^>]*)\/>/.exec(section)?.[1] ?? "";
  const margin = /<w:pgMar\b([^>]*)\/>/.exec(section)?.[1] ?? "";
  return {
    widthTwips: Number(xmlAttribute(size, "w:w")) || 11906,
    heightTwips: Number(xmlAttribute(size, "w:h")) || 16838,
    marginsTwips: { top: Number(xmlAttribute(margin, "w:top")) || 1440, right: Number(xmlAttribute(margin, "w:right")) || 1440, bottom: Number(xmlAttribute(margin, "w:bottom")) || 1440, left: Number(xmlAttribute(margin, "w:left")) || 1440 },
  };
}

function xmlAttribute(attrs: string, name: string): string | undefined {
  return new RegExp(`(?:^|\\s)${name.replace(":", "\\:")}="([^"]*)"`).exec(attrs)?.[1];
}

function parseDocxBlocks(xml: string, orderedByNumId: ReadonlyMap<number, boolean> = new Map(), relationships: ReadonlyMap<string, string> = new Map(), binaryFiles: ReadonlyMap<string, Buffer> = new Map(), preserveEmptyParagraphs = false): DocxPreviewBlock[] {
  const body = /<w:body\b[\s\S]*?<\/w:body>/.exec(xml)?.[0] ?? xml;
  const blocks: DocxPreviewBlock[] = [];
  for (const match of body.matchAll(/<w:tbl\b[\s\S]*?<\/w:tbl>|<w:p\b[\s\S]*?<\/w:p>/g)) {
    const block = match[0] ?? "";
    if (block.startsWith("<w:tbl")) blocks.push(parseDocxTable(block, orderedByNumId, relationships, binaryFiles));
    else {
      const paragraph = parseDocxParagraph(block, orderedByNumId);
      if (paragraph.runs.length > 0 || preserveEmptyParagraphs) blocks.push(paragraph);
      blocks.push(...parseDocxImages(block, relationships, binaryFiles));
    }
  }
  return blocks;
}

function parseDocxTable(xml: string, orderedByNumId: ReadonlyMap<number, boolean>, relationships: ReadonlyMap<string, string>, binaryFiles: ReadonlyMap<string, Buffer>): DocxPreviewTable {
  const positive = (value: string | undefined): number | undefined => {
    const n = Number(value); return Number.isSafeInteger(n) && n > 0 && n <= 100_000 ? n : undefined;
  };
  const grid = /<w:tblGrid\b[\s\S]*?<\/w:tblGrid>/.exec(xml)?.[0] ?? "";
  const columnWidthsTwips = [...grid.matchAll(/<w:gridCol\b([^>]*)\/?>/g)].map(m => positive(xmlAttribute(m[1] ?? "", "w:w")) ?? 0);
  const tableProps = /<w:tblPr\b[\s\S]*?<\/w:tblPr>/.exec(xml)?.[0] ?? "";
  const widthAttrs = /<w:tblW\b([^>]*)\/?>/.exec(tableProps)?.[1] ?? "";
  const widthTwips = xmlAttribute(widthAttrs, "w:type") === "dxa" ? positive(xmlAttribute(widthAttrs, "w:w")) : undefined;
  type MutableCell = { -readonly [K in keyof DocxPreviewTableCell]: DocxPreviewTableCell[K] };
  let active = new Map<number, { cell: MutableCell; span: number }>();
  const rows = [...xml.matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/g)].map(rowMatch => {
    const rowXml = rowMatch[0], cells: MutableCell[] = [];
    const rowProps = /<w:trPr\b[\s\S]*?<\/w:trPr>/.exec(rowXml)?.[0] ?? "";
    const heightAttrs = /<w:trHeight\b([^>]*)\/?>/.exec(rowProps)?.[1] ?? "";
    const minHeightTwips = positive(xmlAttribute(heightAttrs, "w:val"));
    const next = new Map<number, { cell: MutableCell; span: number }>();
    let column = positive(/<w:gridBefore\b[^>]*\bw:val="(\d+)"/.exec(rowProps)?.[1]) ?? 0;
    if (column > 0) cells.push({ blocks: [], colSpan: column });
    for (const match of rowXml.matchAll(/<w:tc\b[\s\S]*?<\/w:tc>/g)) {
      const cellXml = match[0], props = /<w:tcPr\b[\s\S]*?<\/w:tcPr>/.exec(cellXml)?.[0] ?? "";
      const colSpan = Math.min(512, positive(/<w:gridSpan\b[^>]*\bw:val="(\d+)"/.exec(props)?.[1]) ?? 1);
      const mergeTag = /<w:vMerge\b([^>]*)\/?>/.exec(props);
      const merge = mergeTag ? xmlAttribute(mergeTag[1] ?? "", "w:val") ?? "continue" : undefined;
      const v = /<w:vAlign\b[^>]*\bw:val="(\w+)"/.exec(props)?.[1];
      const background = /<w:shd\b[^>]*\bw:fill="([a-fA-F0-9]{6})"/.exec(props)?.[1];
      const cw = /<w:tcW\b([^>]*)\/?>/.exec(props)?.[1] ?? "";
      const cellWidth = xmlAttribute(cw, "w:type") === "dxa" ? positive(xmlAttribute(cw, "w:w")) : undefined;
      const cell: MutableCell = { blocks: parseDocxBlocks(cellXml, orderedByNumId, relationships, binaryFiles, true),
        ...(colSpan === 1 ? {} : { colSpan }), ...(cellWidth ? { widthTwips: cellWidth } : {}),
        ...(["top", "center", "bottom"].includes(v ?? "") ? { verticalAlign: v as "top" | "center" | "bottom" } : {}),
        ...(background ? { background } : {}) };
      const previous = active.get(column);
      if (merge === "continue" && previous?.span === colSpan && cell.blocks.every(block => block.type === "paragraph" && block.runs.every(run => !run.text.trim()))) {
        cell.mergeContinuation = true;
        previous.cell.rowSpan = (previous.cell.rowSpan ?? 1) + 1;
        next.set(column, previous);
      } else if (merge === "restart") next.set(column, { cell, span: colSpan });
      // A malformed continuation with content or mismatched span stays visible.
      cells.push(cell); column += colSpan;
    }
    active = next;
    return { cells, ...(minHeightTwips ? { minHeightTwips } : {}) };
  });
  return { type: "table", rows, ...(columnWidthsTwips.length && columnWidthsTwips.every(n => n > 0) ? { columnWidthsTwips } : {}), ...(widthTwips ? { widthTwips } : {}) };
}

function parseDocxImages(xml: string, relationships: ReadonlyMap<string, string>, binaryFiles: ReadonlyMap<string, Buffer>): DocxPreviewImage[] {
  const images: DocxPreviewImage[] = [];
  for (const match of xml.matchAll(/<w:drawing\b[\s\S]*?<\/w:drawing>/g)) {
    if (images.length >= MAX_PREVIEW_IMAGES) break;
    const drawing = match[0] ?? "";
    const relationshipId = /<(?:a:|pic:)?blip\b[^>]*\br:embed="([^"]+)"/.exec(drawing)?.[1];
    const target = relationshipId === undefined ? undefined : relationships.get(relationshipId);
    const data = target === undefined ? undefined : binaryFiles.get(target);
    if (data === undefined || data.length === 0 || data.length > MAX_PREVIEW_IMAGE_BYTES) continue;
    const extension = target?.split(".").pop()?.toLowerCase() ?? "png";
    const mime = extension === "jpg" || extension === "jpeg" ? "image/jpeg" : extension === "gif" ? "image/gif" : extension === "svg" ? "image/svg+xml" : "image/png";
    const extent = /<wp:extent\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/.exec(drawing);
    images.push({ type: "image", src: `data:${mime};base64,${data.toString("base64")}`, ...(extent?.[1] === undefined ? {} : { widthEmu: Number(extent[1]) }), ...(extent?.[2] === undefined ? {} : { heightEmu: Number(extent[2]) }) });
  }
  return images;
}

function parseDocxRelationships(xml: string): Map<string, string> {
  const relationships = new Map<string, string>();
  for (const match of xml.matchAll(/<Relationship\b([^>]*)\/>/g)) {
    const attrs = match[1] ?? "";
    const id = /\bId="([^"]+)"/.exec(attrs)?.[1];
    const target = /\bTarget="([^"]+)"/.exec(attrs)?.[1];
    if (id === undefined || target === undefined || !/^(?:media\/|\.\.\/media\/)/.test(target)) continue;
    relationships.set(id, target.startsWith("../") ? `word/${target.slice(3)}` : `word/${target}`);
  }
  return relationships;
}

function parseDocxParagraph(xml: string, orderedByNumId: ReadonlyMap<number, boolean>): DocxPreviewParagraph {
  const props = /<w:pPr\b[\s\S]*?<\/w:pPr>/.exec(xml)?.[0] ?? "";
  const alignmentValue = /<w:jc\b[^>]*\bw:val="(\w+)"/.exec(props)?.[1];
  const alignment = alignmentValue === "center" || alignmentValue === "right" || alignmentValue === "both" || alignmentValue === "justify" ? (alignmentValue === "both" ? "justify" : alignmentValue) : undefined;
  const indent = /<w:ind\b([^>]*)\/>/.exec(props)?.[1] ?? "";
  const spacing = /<w:spacing\b([^>]*)\/>/.exec(props)?.[1] ?? "";
  const numbering = /<w:numPr\b[\s\S]*?<w:ilvl\b[^>]*\bw:val="(\d+)"[\s\S]*?<w:numId\b[^>]*\bw:val="(\d+)"/.exec(props);
  const style = /<w:pStyle\b[^>]*\bw:val="([^"]+)"/.exec(props)?.[1];
  const runs = [...xml.matchAll(/<w:r\b[\s\S]*?<\/w:r>/g)].map((match) => parseDocxRun(match[0] ?? "")).filter((run) => run.text.length > 0);
  return {
    type: "paragraph",
    ...(style === undefined ? {} : { style }),
    ...(alignment === undefined ? {} : { alignment }),
    ...optionalNumber(indent, "w:left", "indentLeftTwips"),
    ...optionalNumber(indent, "w:right", "indentRightTwips"),
    ...optionalNumber(indent, "w:firstLine", "firstLineTwips"),
    ...optionalNumber(spacing, "w:before", "spaceBeforeTwips"),
    ...optionalNumber(spacing, "w:after", "spaceAfterTwips"),
    ...optionalNumber(spacing, "w:line", "lineTwips"),
    ...(numbering === null ? {} : { numbering: { level: Number(numbering[1]) || 0, ordered: orderedByNumId.get(Number(numbering[2])) ?? false } }),
    runs,
  };
}

function parseDocxNumbering(xml: string): Map<number, boolean> {
  const abstractFormats = new Map<number, boolean>();
  for (const match of xml.matchAll(/<w:abstractNum\b[^>]*\bw:abstractNumId="(\d+)"[\s\S]*?<\/w:abstractNum>/g)) {
    abstractFormats.set(Number(match[1]), !/<w:numFmt\b[^>]*\bw:val="(?:bullet|picture)"/.test(match[0] ?? ""));
  }
  const formats = new Map<number, boolean>();
  for (const match of xml.matchAll(/<w:num\b[^>]*\bw:numId="(\d+)"[\s\S]*?<\/w:num>/g)) {
    const abstractId = Number(/<w:abstractNumId\b[^>]*\bw:val="(\d+)"/.exec(match[0] ?? "")?.[1]);
    const ordered = abstractFormats.get(abstractId);
    if (ordered !== undefined) formats.set(Number(match[1]), ordered);
  }
  return formats;
}

function parseDocxRun(xml: string): DocxPreviewRun {
  const props = /<w:rPr\b[\s\S]*?<\/w:rPr>/.exec(xml)?.[0] ?? "";
  const text = [...xml.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>/g)].map((match) => match[0].startsWith("<w:tab") ? "\t" : match[0].startsWith("<w:br") ? "\n" : decodeXml(match[1] ?? "")).join("");
  const color = /<w:color\b[^>]*\bw:val="([0-9A-Fa-f]{6})"/.exec(props)?.[1];
  const fontFamily = /<w:rFonts\b[^>]*\bw:eastAsia="([^"]+)"/.exec(props)?.[1] ?? /<w:rFonts\b[^>]*\bw:ascii="([^"]+)"/.exec(props)?.[1];
  const size = Number(/<w:sz\b[^>]*\bw:val="(\d+)"/.exec(props)?.[1]);
  return { text, ...(props.includes("<w:b") ? { bold: true } : {}), ...(props.includes("<w:i") ? { italic: true } : {}), ...(props.includes("<w:u") ? { underline: true } : {}), ...(props.includes("<w:strike") ? { strike: true } : {}), ...(color === undefined ? {} : { color }), ...(Number.isFinite(size) && size > 0 ? { fontSizeHalfPoints: size } : {}), ...(fontFamily === undefined ? {} : { fontFamily }) };
}

function optionalNumber(attrs: string, name: string, key: string): Record<string, number> {
  const value = Number(new RegExp(`\\b${name}="(-?\\d+)"`).exec(attrs)?.[1]);
  return Number.isFinite(value) ? { [key]: value } : {};
}

function previewXlsx(content: Buffer): readonly {
  readonly name: string;
  readonly rows: readonly (readonly string[])[];
  readonly truncated: boolean;
}[] {
  const files = readZipEntries(content);
  const sharedStrings = parseSharedStrings(files.get("xl/sharedStrings.xml") ?? "");
  const sheetNames = parseWorkbookSheetNames(files.get("xl/workbook.xml") ?? "");
  const sheets: Array<{ name: string; rows: readonly (readonly string[])[]; truncated: boolean }> = [];
  const worksheetEntries = [...files.entries()]
    .filter(([name]) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
    .sort(([left], [right]) => left.localeCompare(right, "en", { numeric: true }));
  for (let index = 0; index < worksheetEntries.length && sheets.length < 5; index++) {
    const [, xml] = worksheetEntries[index]!;
    const rows = parseWorksheetRows(xml, sharedStrings);
    sheets.push({
      name: sheetNames[index] ?? `Sheet ${index + 1}`,
      rows: rows.slice(0, MAX_PREVIEW_ROWS),
      truncated: rows.length > MAX_PREVIEW_ROWS,
    });
  }
  return sheets;
}

function previewPptx(content: Buffer): {
  readonly slideCount: number;
  readonly width: number;
  readonly height: number;
  readonly slides: readonly {
    readonly index: number;
    readonly background?: string;
    readonly title?: string;
    readonly paragraphs: readonly string[];
    readonly elements: readonly PptxPreviewElement[];
  }[];
  readonly truncated: boolean;
} {
  const files = readZipEntries(content);
  const size = presentationSlideSize(files.get("ppt/presentation.xml") ?? "");
  const slidePaths = presentationSlidePaths(files);
  const slides: Array<{
    index: number;
    background?: string;
    title?: string;
    paragraphs: readonly string[];
    elements: readonly PptxPreviewElement[];
  }> = [];
  let chars = 0;
  let truncated = slidePaths.length > MAX_PREVIEW_SLIDES;
  for (let index = 0; index < slidePaths.length && slides.length < MAX_PREVIEW_SLIDES; index++) {
    const xml = files.get(slidePaths[index]!);
    if (xml === undefined) continue;
    const paragraphs = pptxSlideParagraphs(xml);
    const elements = pptxSlideElements(xml);
    const background = pptxBackgroundColor(xml);
    const slideChars = paragraphs.join("\n").length;
    if (chars + slideChars > MAX_PREVIEW_TEXT_CHARS) {
      truncated = true;
      break;
    }
    slides.push({
      index: index + 1,
      ...(background === undefined ? {} : { background }),
      ...(paragraphs[0] === undefined ? {} : { title: paragraphs[0] }),
      paragraphs,
      elements,
    });
    chars += slideChars + 1;
  }
  return { slideCount: slidePaths.length, width: size.width, height: size.height, slides, truncated };
}

function presentationSlideSize(xml: string): { width: number; height: number } {
  const match = /<p:sldSz\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/.exec(xml);
  const width = Number(match?.[1]);
  const height = Number(match?.[2]);
  return {
    width: Number.isFinite(width) && width > 0 ? width : DEFAULT_PPTX_WIDTH,
    height: Number.isFinite(height) && height > 0 ? height : DEFAULT_PPTX_HEIGHT,
  };
}

function presentationSlidePaths(files: ReadonlyMap<string, string>): string[] {
  const presentationXml = files.get("ppt/presentation.xml") ?? "";
  const relsXml = files.get("ppt/_rels/presentation.xml.rels") ?? "";
  const rels = new Map(
    [...relsXml.matchAll(/<Relationship\b[^>]*\bId="([^"]+)"[^>]*\bTarget="([^"]+)"/g)]
      .map((match) => [match[1] ?? "", normalizePresentationTarget(match[2] ?? "")] as const)
      .filter(([id, target]) => id.length > 0 && target.length > 0),
  );
  const ordered = [...presentationXml.matchAll(/<p:sldId\b[^>]*\br:id="([^"]+)"/g)]
    .map((match) => rels.get(match[1] ?? ""))
    .filter((path): path is string => path !== undefined && files.has(path));
  if (ordered.length > 0) return ordered;
  return [...files.keys()]
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((left, right) => left.localeCompare(right, "en", { numeric: true }));
}

function normalizePresentationTarget(target: string): string {
  const normalized = target.replaceAll("\\", "/").replace(/^\/+/, "");
  if (normalized.startsWith("ppt/")) return normalized;
  if (normalized.startsWith("slides/")) return `ppt/${normalized}`;
  return "";
}

function readZipEntries(content: Buffer, selectedName?: string): Map<string, string> {
  const entries = new Map<string, string>();
  const eocd = findEndOfCentralDirectory(content);
  if (eocd < 0) return entries;
  const centralDirectorySize = content.readUInt32LE(eocd + 12);
  const centralDirectoryOffset = content.readUInt32LE(eocd + 16);
  let offset = centralDirectoryOffset;
  const end = centralDirectoryOffset + centralDirectorySize;
  while (offset + 46 <= end && content.readUInt32LE(offset) === 0x02014b50) {
    const compression = content.readUInt16LE(offset + 10);
    const compressedSize = content.readUInt32LE(offset + 20);
    const uncompressedSize = content.readUInt32LE(offset + 24);
    const fileNameLength = content.readUInt16LE(offset + 28);
    const extraLength = content.readUInt16LE(offset + 30);
    const commentLength = content.readUInt16LE(offset + 32);
    const localHeaderOffset = content.readUInt32LE(offset + 42);
    const name = content.subarray(offset + 46, offset + 46 + fileNameLength).toString("utf8");
    if (selectedName && selectedName !== name) {
      offset += 46 + fileNameLength + extraLength + commentLength;
      continue;
    }
    const data = readZipFileData(content, localHeaderOffset, compression, compressedSize, uncompressedSize);
    if (data !== undefined) entries.set(name, data.toString("utf8"));
    offset += 46 + fileNameLength + extraLength + commentLength;
  }
  return entries;
}

function readZipBinaryEntries(content: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  const eocd = findEndOfCentralDirectory(content);
  if (eocd < 0) return entries;
  const centralDirectorySize = content.readUInt32LE(eocd + 12);
  const centralDirectoryOffset = content.readUInt32LE(eocd + 16);
  let offset = centralDirectoryOffset;
  const end = centralDirectoryOffset + centralDirectorySize;
  while (offset + 46 <= end && content.readUInt32LE(offset) === 0x02014b50) {
    const compression = content.readUInt16LE(offset + 10);
    const compressedSize = content.readUInt32LE(offset + 20);
    const uncompressedSize = content.readUInt32LE(offset + 24);
    const fileNameLength = content.readUInt16LE(offset + 28);
    const extraLength = content.readUInt16LE(offset + 30);
    const commentLength = content.readUInt16LE(offset + 32);
    const localHeaderOffset = content.readUInt32LE(offset + 42);
    const name = content.subarray(offset + 46, offset + 46 + fileNameLength).toString("utf8");
    const data = readZipFileData(content, localHeaderOffset, compression, compressedSize, uncompressedSize);
    if (data !== undefined) entries.set(name, data);
    offset += 46 + fileNameLength + extraLength + commentLength;
  }
  return entries;
}

function findEndOfCentralDirectory(content: Buffer): number {
  const minimum = Math.max(0, content.length - 65_557);
  for (let offset = content.length - 22; offset >= minimum; offset--) {
    if (content.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  return -1;
}

function readZipFileData(
  content: Buffer,
  localHeaderOffset: number,
  compression: number,
  compressedSize: number,
  uncompressedSize: number,
): Buffer | undefined {
  if (localHeaderOffset + 30 > content.length || content.readUInt32LE(localHeaderOffset) !== 0x04034b50) return undefined;
  const fileNameLength = content.readUInt16LE(localHeaderOffset + 26);
  const extraLength = content.readUInt16LE(localHeaderOffset + 28);
  const dataStart = localHeaderOffset + 30 + fileNameLength + extraLength;
  const compressed = content.subarray(dataStart, dataStart + compressedSize);
  if (compression === 0) return compressed.subarray(0, uncompressedSize);
  if (compression === 8) return inflateRawSync(compressed);
  return undefined;
}

function xmlTextFromWordParagraph(xml: string): string {
  return [...xml.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>/g)]
    .map((match) => {
      if (match[0].startsWith("<w:tab")) return "\t";
      if (match[0].startsWith("<w:br")) return "\n";
      return decodeXml(match[1] ?? "");
    })
    .join("")
    .replace(/\s+\n/g, "\n")
    .trim();
}

function pptxSlideParagraphs(xml: string): string[] {
  return [...xml.matchAll(/<a:p\b[\s\S]*?<\/a:p>/g)]
    .map((match) => xmlText(match[0]).trim())
    .filter((text) => text.length > 0);
}

function pptxSlideElements(xml: string): PptxPreviewElement[] {
  const elements: PptxPreviewElement[] = [];
  for (const match of xml.matchAll(/<p:sp\b[\s\S]*?<\/p:sp>/g)) {
    const shapeXml = match[0];
    const lines = pptxSlideTextLines(shapeXml);
    const text = lines.map((line) => line.map((run) => run.text).join("")).join("\n").trim();
    const geometry = pptxShapeGeometry(shapeXml);
    const fill = pptxFillColor(shapeXml);
    const preset = pptxShapePreset(shapeXml);
    const opacity = pptxFillOpacity(shapeXml);
    const stroke = pptxStrokeColor(shapeXml);
    const strokeWidth = pptxStrokeWidth(shapeXml);
    if (fill !== undefined) {
      elements.push({
        kind: "shape",
        ...geometry,
        ...(preset === undefined ? {} : { preset }),
        fill,
        ...(opacity === undefined ? {} : { opacity }),
        ...(stroke === undefined ? {} : { stroke }),
        ...(strokeWidth === undefined ? {} : { strokeWidth }),
      });
    }
    if (text.length === 0) continue;
    const firstRun = lines.flat().find((run) => run.text.trim().length > 0);
    const fontSize = firstRun?.fontSize ?? pptxFontSize(shapeXml);
    const color = firstRun?.color ?? pptxTextColor(shapeXml);
    elements.push({
      kind: "text",
      ...geometry,
      text,
      ...(fontSize === undefined ? {} : { fontSize }),
      ...(color === undefined ? {} : { color }),
      ...(fill === undefined ? {} : { fill }),
      ...(lines.length === 0 ? {} : { lines }),
    });
  }
  return elements;
}

function pptxBackgroundColor(xml: string): string | undefined {
  const background = /<p:bg\b[\s\S]*?<\/p:bg>/.exec(xml)?.[0] ?? "";
  return pptxColor(background);
}

function pptxShapeGeometry(xml: string): { x: number; y: number; width: number; height: number } {
  const xfrm = /<a:xfrm\b[\s\S]*?<\/a:xfrm>/.exec(xml)?.[0] ?? "";
  return {
    x: finiteNumber(/<a:off\b[^>]*\bx="(-?\d+)"/.exec(xfrm)?.[1], 0),
    y: finiteNumber(/<a:off\b[^>]*\by="(-?\d+)"/.exec(xfrm)?.[1], 0),
    width: positiveNumber(/<a:ext\b[^>]*\bcx="(\d+)"/.exec(xfrm)?.[1], DEFAULT_PPTX_WIDTH * 0.35),
    height: positiveNumber(/<a:ext\b[^>]*\bcy="(\d+)"/.exec(xfrm)?.[1], DEFAULT_PPTX_HEIGHT * 0.12),
  };
}

function pptxSlideTextLines(xml: string): PptxPreviewTextRun[][] {
  return [...xml.matchAll(/<a:p\b[\s\S]*?<\/a:p>/g)]
    .map((paragraph) => [...paragraph[0].matchAll(/<a:r\b[\s\S]*?<\/a:r>/g)]
      .map((run) => {
        const runXml = run[0];
        const text = xmlText(runXml);
        const fontSize = pptxFontSize(runXml);
        const color = pptxTextColor(runXml);
        return {
          text,
          ...(fontSize === undefined ? {} : { fontSize }),
          ...(color === undefined ? {} : { color }),
        };
      })
      .filter((run) => run.text.length > 0))
    .filter((line) => line.length > 0);
}

function pptxShapePreset(xml: string): string | undefined {
  return /<a:prstGeom\b[^>]*\bprst="([^"]+)"/.exec(xml)?.[1];
}

function pptxFontSize(xml: string): number | undefined {
  const value = Number(/<a:rPr\b[^>]*\bsz="(\d+)"/.exec(xml)?.[1]);
  return Number.isFinite(value) && value > 0 ? value / 100 : undefined;
}

function pptxTextColor(xml: string): string | undefined {
  const textProperties = /<a:rPr\b[\s\S]*?<\/a:rPr>/.exec(xml)?.[0] ?? "";
  return pptxColor(textProperties);
}

function pptxFillColor(xml: string): string | undefined {
  const shapeProperties = /<p:spPr\b[\s\S]*?<\/p:spPr>/.exec(xml)?.[0] ?? "";
  const solidFill = /<a:solidFill\b[\s\S]*?<\/a:solidFill>/.exec(shapeProperties)?.[0] ?? "";
  return pptxColor(solidFill);
}

function pptxColor(xml: string): string | undefined {
  const color = /<a:srgbClr\b[^>]*\bval="([0-9A-Fa-f]{6})"/.exec(xml)?.[1];
  return color === undefined ? undefined : `#${color}`;
}

function pptxFillOpacity(xml: string): number | undefined {
  const shapeProperties = /<p:spPr\b[\s\S]*?<\/p:spPr>/.exec(xml)?.[0] ?? "";
  const solidFill = /<a:solidFill\b[\s\S]*?<\/a:solidFill>/.exec(shapeProperties)?.[0] ?? "";
  const alpha = Number(/<a:alpha\b[^>]*\bval="(\d+)"/.exec(solidFill)?.[1]);
  return Number.isFinite(alpha) && alpha >= 0 && alpha < 100_000 ? alpha / 100_000 : undefined;
}

function pptxStrokeColor(xml: string): string | undefined {
  const shapeProperties = /<p:spPr\b[\s\S]*?<\/p:spPr>/.exec(xml)?.[0] ?? "";
  const line = /<a:ln\b[\s\S]*?<\/a:ln>/.exec(shapeProperties)?.[0] ?? "";
  return pptxColor(line);
}

function pptxStrokeWidth(xml: string): number | undefined {
  const shapeProperties = /<p:spPr\b[\s\S]*?<\/p:spPr>/.exec(xml)?.[0] ?? "";
  const raw = Number(/<a:ln\b[^>]*\bw="(\d+)"/.exec(shapeProperties)?.[1]);
  return Number.isFinite(raw) && raw > 0 ? raw : undefined;
}

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function finiteNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseSharedStrings(xml: string): string[] {
  if (xml === "") return [];
  return [...xml.matchAll(/<si\b[\s\S]*?<\/si>/g)].map((match) => xmlText(match[0]));
}

function parseWorkbookSheetNames(xml: string): string[] {
  if (xml === "") return [];
  return [...xml.matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g)].map((match) => decodeXml(match[1] ?? ""));
}

function parseWorksheetRows(xml: string, sharedStrings: readonly string[]): string[][] {
  const rows: string[][] = [];
  for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row: string[] = [];
    for (const cellMatch of rowMatch[1]!.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
      const attrs = cellMatch[1] ?? "";
      const cellXml = cellMatch[2] ?? "";
      const ref = /\br="([A-Z]+)\d+"/.exec(attrs)?.[1];
      const index = ref === undefined ? row.length : columnIndex(ref);
      row[index] = cellValue(attrs, cellXml, sharedStrings);
    }
    while (row.length > 0 && (row[row.length - 1] ?? "") === "") row.pop();
    rows.push(row.slice(0, MAX_PREVIEW_COLUMNS).map((value) => value ?? ""));
  }
  return rows;
}

function cellValue(attrs: string, cellXml: string, sharedStrings: readonly string[]): string {
  if (/\bt="s"/.test(attrs)) {
    const raw = /<v>([\s\S]*?)<\/v>/.exec(cellXml)?.[1] ?? "";
    const index = Number(raw);
    return Number.isInteger(index) ? (sharedStrings[index] ?? "") : "";
  }
  if (/\bt="inlineStr"/.test(attrs)) return xmlText(cellXml);
  return decodeXml(/<v>([\s\S]*?)<\/v>/.exec(cellXml)?.[1] ?? "");
}

function columnIndex(value: string): number {
  let index = 0;
  for (const char of value) index = index * 26 + char.charCodeAt(0) - 64;
  return Math.max(0, index - 1);
}

function xmlText(xml: string): string {
  return [...xml.matchAll(/<(?:[A-Za-z0-9_]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?t>/g)]
    .map((match) => decodeXml(match[1] ?? ""))
    .join("");
}

function decodeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/giu, (_, hex: string) => {
      const codePoint = Number.parseInt(hex, 16);
      return isValidCodePoint(codePoint) ? String.fromCodePoint(codePoint) : "";
    })
    .replace(/&#([0-9]+);/gu, (_, decimal: string) => {
      const codePoint = Number.parseInt(decimal, 10);
      return isValidCodePoint(codePoint) ? String.fromCodePoint(codePoint) : "";
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function isValidCodePoint(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 0x10ffff;
}
