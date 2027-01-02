import { markActionFailedBeforeEffect } from "../runtime/action-effect.ts";
import { invocationDenied } from "../tools/tool-invocation-diagnostic.ts";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { sandboxCommand, type CommandSandboxPolicy } from "./command-sandbox.ts";
import { createReadStream, promises as fs, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { tokenizer } from "acorn";
import { AppError, badRequest, conflict, forbidden } from "../shared/errors.ts";
import {
  createHumanLoopControlSignal,
  type HumanLoopControlSignal,
} from "../runtime/runtime-control-signal.ts";
import {
  extractSpreadsheetTables,
  profileSpreadsheets,
  type SpreadsheetDirectoryProfile,
  type SpreadsheetExtractionPayload,
} from "./spreadsheet-inspector.ts";
import { mapWithConcurrencyLimit } from "../shared/concurrency.ts";
import { CONTENT_REFERENCE_WINDOW_CHARACTERS, type ContentReference } from "../runtime/content-reference.ts";
import { runtimeEvidenceKindArrays } from "../runtime/tool-result-evidence.ts";

const COMMAND_OUTPUT_REFERENCE_PREVIEW = 2_000;
const EXECUTABLE_NAME_PATTERN = /^[A-Za-z0-9._+-]+$/;
const ENVIRONMENT_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
const SENSITIVE_ENVIRONMENT_NAME_PATTERN = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|COOKIE|AUTH|CREDENTIAL)/;
const SEARCH_BINARY_TIMEOUT_MS = 30_000;
const SEARCH_FILE_CONCURRENCY = 8;
const SEARCH_MAX_FILE_BYTES = 1_000_000;
const FIND_FILE_CONCURRENCY = 8;
const FIND_DEFAULT_LIMIT = 1_000;
const FIND_MAX_LIMIT = 10_000;
const DIRECTORY_PROFILE_SAMPLE_LIMIT = 50;
const DIRECTORY_PROFILE_GROUP_LIMIT = 120;
const DIRECTORY_PROFILE_SCAN_LIMIT = 50_000;
const DIRECTORY_PROFILE_FIELD_FILE_LIMIT = 5_000;
const DIRECTORY_PROFILE_FIELD_PREFIX_BYTES = 4_096;
const DIRECTORY_PROFILE_FIELD_LINE_LIMIT = 40;
const DIRECTORY_PROFILE_FIELD_LIMIT = 6;
const DIRECTORY_PROFILE_FIELD_VALUE_LIMIT = 50;
const DIRECTORY_PROFILE_FIELD_HIERARCHY_LIMIT = 80;
const DIRECTORY_PROFILE_FIELD_SAMPLE_LIMIT = 2;
const READ_FILES_MAX_FILES = 50;
const READ_FILES_MAX_CHARACTERS = 200_000;
const READ_FILES_CONCURRENCY = 4;
const READ_RANGE_DEFAULT_LIMIT = 200;
const READ_RANGE_MAX_LIMIT = 2_000;
const READ_RANGE_MAX_RANGES = 20;
const SEARCH_CONTEXT_MAX_LINES = 20;
const COMMAND_FILE_CHANGE_SCAN_LIMIT = 5_000;
const PATCH_MAX_HUNKS = 64;
const PATCH_MAX_LINES = 2_000;
const PATCH_REPLACEMENT_MAX_CHARACTERS = 50_000;
const FILE_REVISION_ID_PATTERN = /^rev_[a-f0-9]{32}$/;
const COMMAND_FILE_CHANGE_RESULT_LIMIT = 200;
const COMMAND_FILE_CHANGE_IGNORED_DIRECTORIES = new Set([".git", "node_modules", ".agentloop", ".agentloop-sandbox"]);
const MISSING_BASENAME_LOOKUP_SCAN_LIMIT = 5_000;
const MISSING_BASENAME_LOOKUP_CANDIDATE_LIMIT = 25;
const WRITTEN_FILE_OUTLINE_LIMIT = 120;
const WRITTEN_FILE_SAMPLE_EDGE_LINES = 40;
const WRITTEN_FILE_SAMPLE_RANGE_CHAR_LIMIT = 6_000;
const BASENAME_LOOKUP_DIRECTORY_PRIORITY = [
  "evidence",
  "artifacts",
  "artifact",
  "reports",
  "report",
  "outputs",
  "output",
  "data",
] as const;
const COMMAND_ROOT_ID_PATTERN = /^@(?:skills\/[a-z0-9]+(?:-[a-z0-9]+)*|visible\/[A-Za-z0-9._-]+)$/;
const WORKSPACE_ARGUMENT_ALIAS = "@workspace";

interface SearchMatch {
  readonly path: string;
  readonly line: number;
  readonly text: string;
  readonly context?: SearchMatchContext;
  readonly readRange?: ReadLineRange;
}

function boundedSearchInteger(value: number, field: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw badRequest(`${field} must be an integer between ${minimum} and ${maximum}`, {
      code: "invalid_tool_argument",
      path: `/${field}`,
      received: value,
      expected: {
        type: "integer",
        minimum,
        maximum,
        ...(field === "contextBefore" || field === "contextAfter" ? { unit: "lines" } : {}),
      },
    });
  }
  return value;
}

interface DirectoryFileEntry {
  readonly path: string;
  readonly bytes: number;
}

/**
 * A calculation input is captured before a command starts. Runtime owns the
 * content hash; callers only identify the source path.
 */
interface CommandComputationInput {
  readonly path: string;
}

interface CommandComputationFailure {
  readonly kind: "missing_inputs" | "input_changed" | "command_failed" | "truncated_output" | "binding_mismatch" | "invalid_output";
  readonly remedy: "repair_command_contract" | "repair_computation_binding" | "repair_computation";
}

interface CapturedCommandComputationInput {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

interface CommandComputationArtifact {
  readonly facts: Record<string, unknown>;
  readonly caveats: readonly string[];
}

interface CommandComputationObservation extends CommandComputationArtifact {
  readonly inputRefs: readonly string[];
}

/** Runtime-supplied identity for a declared package workflow action. */
interface SkillWorkflowEvidenceBinding {
  readonly skillId: string;
  readonly skillName: string;
  readonly executorId: string;
  readonly actionId: string;
  readonly producesEvidenceKinds: readonly string[];
}

interface WorkflowEvidenceFailure {
  readonly kind: "input_changed";
  readonly remedy: "repair_workflow_evidence";
  readonly sourcePaths: readonly string[];
}

interface DirectoryFieldProfile {
  readonly field: string;
  readonly observed: number;
  readonly uniqueValues: number;
  readonly topValues: Array<{ value: string; count: number; samplePaths: string[] }>;
  readonly hierarchy?: {
    readonly delimiter: ">";
    readonly nodes: Array<{ path: string[]; count: number }>;
  };
}

interface TextEvidenceFact {
  readonly path: string;
  readonly title?: string;
  readonly outline: Array<{ readonly line: number; readonly text: string }>;
  readonly fields: Array<{ readonly name: string; readonly value: string }>;
  readonly sections: Array<{ readonly name: string; readonly value: string }>;
  readonly excerpt: string;
  readonly truncated: boolean;
}

interface SearchMatchContext {
  readonly startLine: number;
  readonly endLine: number;
  readonly content: string;
}

export interface ReadLineRange {
  readonly offset: number;
  readonly limit?: number;
}

interface NormalizedReadLineRange {
  readonly offset: number;
  readonly limit: number;
}

interface ReadFileRangeResult {
  readonly offset: number;
  readonly limit: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly content: string;
  readonly truncated: boolean;
  readonly nextOffset?: number;
}

interface CommandOutputReference {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly characters: number;
  readonly previewCharacters: number;
}

interface CommandFileSnapshotEntry {
  readonly size: number;
  readonly mtimeMs: number;
}

interface CommandFileChange {
  readonly path: string;
  readonly changeType: "created" | "modified" | "deleted";
  readonly bytes?: number;
  /** Content identity of the post-command workspace version, when present. */
  readonly sha256?: string;
}

interface CommandRootResolution {
  readonly path: string;
  readonly authorizationRoot: string;
  readonly readOnlyRoot?: CommandRootMount;
}

interface WrittenFileInspection {
  readonly sha256: string;
  readonly characters: number;
  readonly totalLines: number;
  readonly outline: readonly WrittenFileOutlineEntry[];
  readonly outlineTruncated: boolean;
  readonly sampleRanges: readonly WrittenFileSampleRange[];
  readonly tail: { readonly characterOffset: number; readonly content: string };
}

interface WrittenFileOutlineEntry {
  readonly line: number;
  readonly text: string;
}

interface WrittenFileSampleRange {
  readonly startLine: number;
  readonly endLine: number;
  readonly content: string;
  readonly truncated: boolean;
}

export type WriteFileMode = "create" | "overwrite" | "append";

export interface PatchFileInput {
  readonly path: string;
  /** Non-overlapping edits against the exact lines observed in the read revision. */
  readonly hunks: readonly PatchFileHunkInput[];
  /** Opaque, Run-scoped server handle returned by a workspace file read or write. */
  readonly baseRevisionId: string;
}

export interface PatchFileHunkInput {
  /** One-indexed first line. A file-end insertion uses totalLines + 1. */
  readonly startLine?: number;
  /** Resolve the exact expectedLines at its unique occurrence instead of relying on a model-computed line number. */
  readonly match?: "unique";
  /** Exact current lines to replace. An empty array means insert before startLine. */
  readonly expectedLines: readonly string[];
  /** Exact new lines, preserving leading/trailing whitespace. An empty array means delete. */
  readonly replacementLines: readonly string[];
}

interface FileRevisionRecord {
  readonly schema: "agentloop.fileRevision/v1";
  readonly path: string;
  readonly sha256: string;
}

interface ResolvedReadableFile {
  readonly absolutePath: string;
  readonly workspacePath: string;
  readonly requestedPath?: string;
}

interface ResolvedReadablePath extends ResolvedReadableFile {
  readonly rootPath: string;
  readonly rootWorkspacePath: string;
}

interface LocatedReadableFile extends ResolvedReadableFile {
  readonly directoryPriority: number;
  readonly depth: number;
}

interface SearchPathProjection {
  readonly root: string;
  readonly displayRoot: string;
}

export interface CommandRootMount {
  readonly id: string;
  readonly path: string;
  readonly executionAccess?: "references-only";
  readonly skillId?: string;
  readonly packageHash?: string;
}

export interface HostCommandRequest {
  readonly command: string;
  readonly executable: string;
  /** Optional launch path retaining a trusted virtualenv; executable remains the legacy canonical target. */
  readonly entrypoint?: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  /** Trusted Runtime restriction; supporting transports must enforce it for descendants too. */
  readonly deniedReadRoots?: readonly string[];
}
export interface HostCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut?: boolean;
}
/** Undefined selects native spawn. Accepted requests must honor cancellation/deadline and must never be replayed. */
export type HostCommandRunner = ((request: HostCommandRequest) => Promise<HostCommandResult> | undefined) & {
  /** Explicit host attestation. Old transports remain supported without protected sibling roots. */
  readonly supportsInvocationIsolation?: true;
};

export interface ComputerExecutorOptions {
  readonly commandSandbox?: CommandSandboxPolicy;
  readonly commandRunner?: HostCommandRunner;
  /**
   * Server-owned executable aliases. The model receives only the alias while
   * the executor resolves it to a canonical absolute binary path.
   */
  readonly executableAliases?: Readonly<Record<string, string>>;
  /** Canonical targets captured by a standard host binding before readiness checks. */
  readonly executableTargets?: Readonly<Record<string, string>>;
  /** Non-secret, server-owned variables made available to spawned tools. */
  readonly commandEnvironment?: Readonly<Record<string, string>>;
  /** Server-managed trees that Computer write operations must never modify. */
  readonly readOnlyRoots?: readonly string[];
  /** Block writes without granting command read access to unrelated installed packages. */
  readonly writeProtectedRoots?: readonly string[];
  /** Server-managed, read-only roots that may be used as command cwd aliases. */
  readonly commandRoots?: readonly CommandRootMount[];
  /** Run-owned namespace for opaque workspace file revisions. Never model supplied. */
  readonly fileRevisionScope?: string;
}

export class ComputerExecutor {
  readonly workspaceRoot: string;
  private readonly executableAliases: ReadonlyMap<string, string>;
  private readonly executableAliasTargets = new Map<string, string>();
  private readonly commandEnvironment: Readonly<Record<string, string>>;
  private readonly readOnlyRoots: readonly string[];
  private readonly writeProtectedRoots: readonly string[];
  private readonly commandRoots: readonly CommandRootMount[];
  private readonly fileRevisionScope?: string;
  private readonly commandSandbox?: CommandSandboxPolicy;
  private readonly commandRunner?: HostCommandRunner;

  constructor(workspaceRoot: string, options: ComputerExecutorOptions = {}) {
    this.workspaceRoot = realpathSync(resolve(workspaceRoot));
    this.commandSandbox = options.commandSandbox;
    this.commandRunner = options.commandRunner;
    this.executableAliases = new Map(
      Object.entries(options.executableAliases ?? {}).map(([name, target]) => {
        if (!EXECUTABLE_NAME_PATTERN.test(name)) {
          throw new TypeError(`Trusted executable alias has an invalid name: ${name}`);
        }
        if (!isAbsolute(target)) {
          throw new TypeError(`Trusted executable alias ${name} must resolve from an absolute path`);
        }
        const canonical = realpathSync(target);
        if (options.executableTargets?.[name] !== undefined && options.executableTargets[name] !== canonical) {
          throw new TypeError(`Trusted executable alias ${name} changed since Runtime binding`);
        }
        if (!statSync(canonical).isFile()) {
          throw new TypeError(`Trusted executable alias ${name} must identify a regular file`);
        }
        this.executableAliasTargets.set(name, canonical);
        // Python determines virtualenv membership from its launch path.
        // Pin the real target without discarding the trusted environment entrypoint.
        return [name, resolve(target)] as const;
      }),
    );
    this.commandEnvironment = validateCommandEnvironment(options.commandEnvironment ?? {});
    this.readOnlyRoots = Object.freeze((options.readOnlyRoots ?? []).map((root) => realpathSync(resolve(root))));
    this.writeProtectedRoots = Object.freeze((options.writeProtectedRoots ?? []).map(root => {
      try { return realpathSync(resolve(root)); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return resolve(root);
        throw error;
      }
    }));
    this.commandRoots = Object.freeze((options.commandRoots ?? []).map((root) => {
      if (!COMMAND_ROOT_ID_PATTERN.test(root.id)) {
        throw new TypeError(`Command root id must use the @skills/<skill-name> or @visible/<root-id> form: ${root.id}`);
      }
      const canonical = realpathSync(resolve(root.path));
      if (!statSync(canonical).isDirectory()) {
        throw new TypeError(`Command root ${root.id} must identify a directory`);
      }
      return { ...root, id: root.id, path: canonical };
    }));
    if (options.fileRevisionScope !== undefined && (options.fileRevisionScope.length === 0 || options.fileRevisionScope.length > 4_000)) {
      throw new TypeError("File revision scope must be a non-empty string of at most 4000 characters");
    }
    this.fileRevisionScope = options.fileRevisionScope;
  }

  withWorkspaceRoot(
    workspaceRoot: string,
    options: { commandRoots?: readonly CommandRootMount[]; fileRevisionScope?: string } = {},
  ): ComputerExecutor {
    return new ComputerExecutor(workspaceRoot, {
      executableAliases: Object.fromEntries([...this.executableAliases].map(([name]) => [name, this.commandExecutable(name)])),
      executableTargets: Object.fromEntries(this.executableAliasTargets),
      commandEnvironment: this.commandEnvironment,
      readOnlyRoots: this.readOnlyRoots,
      writeProtectedRoots: this.writeProtectedRoots,
      commandRoots: options.commandRoots ?? this.commandRoots,
      fileRevisionScope: options.fileRevisionScope ?? this.fileRevisionScope,
      commandSandbox: this.commandSandbox,
      commandRunner: this.commandRunner,
    });
  }

  async listDirectory(path: string): Promise<Array<{ name: string; type: string }>> {
    return (await this.directoryPage(path, undefined, 2_000)).entries;
  }

  /** Sort before slicing. A continuation is meaningful only under the original
   * scoped executor and unchanged directory membership. */
  async directoryPage(path: string, cursor?: string, limit = 200,
    workspaceFilter?: (name: string) => boolean) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 2_000) throw badRequest("Invalid directory page size");
    const target = (await this.resolveReadablePath(path)).absolutePath;
    if (workspaceFilter && target !== this.lexicalPath(path)) throw forbidden("Cannot browse a linked workspace directory");
    const before = await fs.stat(target, { bigint: true });
    const children = await fs.readdir(target, { withFileTypes: true });
    const after = await fs.stat(target, { bigint: true });
    if (before.ino !== after.ino || before.ctimeNs !== after.ctimeNs) throw conflict("Directory changed while listing");
    const ordered = children.filter(entry => !workspaceFilter ||
      ((entry.isDirectory() || entry.isFile()) && workspaceFilter(entry.name))).map(entry => ({ name: entry.name,
      type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : entry.isSymbolicLink() ? "symlink" : "other",
    })).sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
    const version = createHash("sha256").update(JSON.stringify([this.fileRevisionScope, target, String(after.dev),
      String(after.ino), String(after.ctimeNs), ordered])).digest("hex");
    const token = (start: number) => Buffer.from(version + ":" + start).toString("base64url");
    const offset = cursor === undefined ? 0 : Number(Buffer.from(cursor, "base64url").toString().split(":")[1]);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > ordered.length || cursor !== undefined && cursor !== token(offset))
      throw conflict("Directory page expired or belongs to another scope. Restart this directory.");
    const entries = ordered.slice(offset, offset + limit);
    const end = offset + entries.length;
    return { entries, offset, total: ordered.length, version, complete: offset === 0 && end === ordered.length,
      nextCursor: end < ordered.length ? token(end) : null };
  }

  async readFile(
    path: string,
    maximumBytes = 200_000,
    options: { offset?: number; limit?: number; ranges?: readonly ReadLineRange[] } = {},
  ): Promise<{
    content: string;
    contentEncoding?: "utf8" | "binary";
    diagnostic?: string;
    bytes: number;
    truncated: boolean;
    resolvedPath?: string;
    requestedPath?: string;
    offset?: number;
    limit?: number;
    totalLines?: number;
    nextOffset?: number;
    ranges?: ReadFileRangeResult[];
    revisionId?: string;
    sha256: string;
  }> {
    const resolvedFile = await this.resolveReadableFile(path);
    const target = resolvedFile.absolutePath;
    const bindWorkspaceRevision = this.fileRevisionScope !== undefined && isInsideRoot(target, this.workspaceRoot);
    const readStable = async <T>(read: () => Promise<T>): Promise<{ value: T; sha256: string; revisionId?: string }> => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const identity = await physicalFileIdentity(target);
        const beforeSha256 = identity.sha256;
        const value = identity.textReadable ? await read() : {
          content: "", contentEncoding: "binary", bytes: identity.bytes, truncated: false,
          diagnostic: "File is not UTF-8 text; no character or line window was decoded. This response observes its physical bytes/sha256. Use select.kind=metadata for file observation and verify_artifact_acceptance for supported binary inspection.",
        } as T;
        const afterSha256 = await sha256File(target);
        const readDigest = (value as { readSha256?: string }).readSha256;
        if (beforeSha256 === afterSha256 && (readDigest === undefined || readDigest === afterSha256)) {
          delete (value as { readSha256?: string }).readSha256;
          const revision = bindWorkspaceRevision ? await this.issueFileRevision(resolvedFile, afterSha256) : {};
          return { value, sha256: afterSha256, ...revision };
        }
      }
      throw conflict("File changed while it was being read; reread the file before patching");
    };
    if (options.ranges !== undefined || options.offset !== undefined || options.limit !== undefined) {
      const requestedRanges = normalizeReadLineRanges(
        options.ranges ?? [{ offset: options.offset ?? 1, limit: options.limit }],
      );
      const { value, revisionId, sha256 } = await readStable(async () => {
        const stat = await fs.stat(target);
        if (!stat.isFile()) throw badRequest("path must identify a regular file");
        const { ranges, totalLines, readSha256, bytes } = await readLineRanges(target, requestedRanges);
        const nextOffset = ranges.length === 1 ? ranges[0].nextOffset : undefined;
        return {
          content: formatReadRangeContent(resolvedFile.workspacePath, ranges),
          bytes,
          truncated: bytes > maximumBytes || ranges.some((range) => range.truncated),
          totalLines, readSha256,
          nextOffset,
          ranges,
        };
      });
      return {
        ...value, sha256,
        ...readFileResolutionMetadata(resolvedFile),
        ...(options.ranges === undefined ? { offset: requestedRanges[0].offset, limit: requestedRanges[0].limit } : {}),
        ...(revisionId === undefined ? {} : { revisionId }),
      };
    }
    const { value, revisionId, sha256 } = await readStable(async () => {
      const stat = await fs.stat(target);
      if (!stat.isFile()) throw badRequest("path must identify a regular file");
      const hash = createHash("sha256");
      const chunks: Buffer[] = [];
      let totalBytes = 0, collected = 0;
      for await (const chunk of createReadStream(target)) {
        hash.update(chunk); totalBytes += chunk.length;
        if (collected < maximumBytes) {
          const part = chunk.subarray(0, maximumBytes - collected);
          chunks.push(part); collected += part.length;
        }
      }
      return { content: Buffer.concat(chunks).toString("utf8"), bytes: totalBytes,
        truncated: totalBytes > maximumBytes, readSha256: hash.digest("hex") };
    });
    return {
      ...value, sha256,
      ...readFileResolutionMetadata(resolvedFile),
      ...(revisionId === undefined ? {} : { revisionId }),
    };
  }

  async storeContentReference(content: string): Promise<ContentReference> {
    const sha256 = createHash("sha256").update(content).digest("hex");
    let format: "json" | "text" = "text";
    try { JSON.parse(content); format = "json"; } catch { /* Plain text snapshot. */ }
    const path = `.agentloop/content-refs/${sha256.slice(0, 2)}/${sha256}.${format === "json" ? "json" : "txt"}`;
    const target = await this.resolveWritable(path);
    await fs.writeFile(target, content, { encoding: "utf8", flag: "wx", mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    if (await sha256File(target) !== sha256) throw badRequest("Content reference hash mismatch");
    return { kind: "content_addressed", path, sha256, bytes: Buffer.byteLength(content), characters: content.length, format };
  }

  async readContentReference(path: string, characterOffset: number, characterLimit: number) {
    if (!Number.isSafeInteger(characterOffset) || characterOffset < 0
      || !Number.isSafeInteger(characterLimit) || characterLimit < 1 || characterLimit > CONTENT_REFERENCE_WINDOW_CHARACTERS) {
      throw badRequest("Invalid content reference character window");
    }
    const file = await this.readFile(path, 8_000_000);
    if (file.truncated) throw badRequest("Content reference exceeds the 8000000 byte read limit");
    const sha256 = file.sha256;
    if (file.contentEncoding === "binary") return { ...file, path: file.resolvedPath ?? path,
      schema: "agentloop.fileObservation/v1" as const, nextCharacterOffset: null };
    if (characterOffset > file.content.length) throw badRequest("characterOffset exceeds content length");
    const content = file.content.slice(characterOffset, characterOffset + characterLimit);
    const end = characterOffset + content.length;
    return {
      schema: "agentloop.contentReferenceRead/v1" as const,
      path: file.resolvedPath ?? path, bytes: file.bytes, sha256,
      ...(file.revisionId === undefined ? {} : { revisionId: file.revisionId }),
      ...(file.requestedPath === undefined ? {} : { requestedPath: file.requestedPath }),
      windowSha256: createHash("sha256").update(content).digest("hex"),
      contentLocation: { kind: "content_addressed", path: file.resolvedPath ?? path, sha256, bytes: file.bytes, characters: file.content.length },
      characterOffset,
      returnedCharacters: content.length,
      nextCharacterOffset: end < file.content.length ? end : null,
      complete: characterOffset === 0 && end === file.content.length,
      content,
    };
  }

  async inspectFile(path: string): Promise<{
    path: string;
    bytes: number;
    sha256: string;
    resolvedPath?: string;
    requestedPath?: string;
  }> {
    const resolvedFile = await this.resolveReadableFile(path);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const identity = await physicalFileIdentity(resolvedFile.absolutePath);
      if (identity.sha256 !== await sha256File(resolvedFile.absolutePath)) continue;
      return { path: resolvedFile.workspacePath, bytes: identity.bytes, sha256: identity.sha256,
        ...readFileResolutionMetadata(resolvedFile) };
    }
    throw conflict("File changed while it was being observed; reread the file");
  }

  /**
   * Revision records remain server-only. Callers use an opaque handle bound
   * to this Run namespace and path; a reported hash cannot replace the handle.
   */
  private async issueFileRevision(
    file: ResolvedReadableFile,
    knownSha256?: string,
  ): Promise<{ revisionId?: string }> {
    if (this.fileRevisionScope === undefined || !isInsideRoot(file.absolutePath, this.workspaceRoot)) return {};
    const revisionId = `rev_${randomUUID().replace(/-/g, "")}`;
    const directory = this.fileRevisionDirectory();
    this.assertContained(directory);
    this.assertNotReadOnly(directory);
    await this.ensureWritableDirectory(directory);
    const record: FileRevisionRecord = {
      schema: "agentloop.fileRevision/v1",
      path: file.workspacePath,
      sha256: knownSha256 ?? await sha256File(file.absolutePath),
    };
    const target = resolve(directory, `${revisionId}.json`);
    this.assertContained(target);
    this.assertNotReadOnly(target);
    await fs.writeFile(target, JSON.stringify(record), { encoding: "utf8", flag: "wx", mode: 0o600 });
    return { revisionId };
  }

  private async assertCurrentFileRevision(revisionId: string, path: string, currentSha256: string): Promise<void> {
    if (this.fileRevisionScope === undefined) {
      throw conflict("Patch requires a Run-scoped file revision; reread the file before patching", {
        failureKind: "patch_revision_scope_unavailable",
      });
    }
    if (!FILE_REVISION_ID_PATTERN.test(revisionId)) {
      throw badRequest("baseRevisionId must be an opaque revision handle returned by computer_read_file, computer_write_file, or computer_patch_file");
    }
    const target = resolve(this.fileRevisionDirectory(), `${revisionId}.json`);
    this.assertContained(target);
    let raw: string;
    try {
      raw = await fs.readFile(target, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw conflict("Patch precondition failed: baseRevisionId is unknown for this Run; reread the file before patching", {
          failureKind: "patch_revision_unknown",
        });
      }
      throw error;
    }
    let record: FileRevisionRecord | undefined;
    try {
      const value: unknown = JSON.parse(raw);
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        const candidate = value as Record<string, unknown>;
        if (candidate.schema === "agentloop.fileRevision/v1" && typeof candidate.path === "string" && typeof candidate.sha256 === "string") {
          record = { schema: "agentloop.fileRevision/v1", path: candidate.path, sha256: candidate.sha256 };
        }
      }
    } catch { /* Invalid server record is not a model-repairable input. */ }
    if (record === undefined || record.path !== path) {
      throw conflict("Patch precondition failed: baseRevisionId does not belong to this file; reread the target before patching", {
        failureKind: "patch_revision_wrong_file",
      });
    }
    if (record.sha256 !== currentSha256) {
      throw conflict("Patch precondition failed: file revision is stale; reread the file before patching", {
        failureKind: "patch_revision_stale",
      });
    }
  }

  private fileRevisionDirectory(): string {
    const scope = createHash("sha256").update(this.fileRevisionScope!).digest("hex");
    return resolve(this.workspaceRoot, ".agentloop", "file-revisions", scope.slice(0, 32));
  }

  async prepareWritableFile(path: string, mode: "create" | "overwrite"): Promise<{
    path: string;
    mode: "create" | "overwrite";
  }> {
    const target = await this.resolveWritable(path);
    const targetStat = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (targetStat !== undefined) {
      if (!targetStat.isFile()) throw badRequest("Write target must be a regular file");
      if (mode === "create") {
        throw conflict("File already exists; set mode=\"overwrite\" to replace it");
      }
    }
    return {
      path: relative(this.workspaceRoot, target).split(sep).join("/"),
      mode,
    };
  }

  async readFileBytes(
    path: string,
    maximumBytes = 5_000_000,
  ): Promise<{
    content: Buffer;
    bytes: number;
    truncated: boolean;
    resolvedPath?: string;
    requestedPath?: string;
  }> {
    const resolvedFile = await this.resolveReadableFile(path);
    const stat = await fs.stat(resolvedFile.absolutePath);
    if (!stat.isFile()) throw badRequest("path must identify a regular file");
    const handle = await fs.open(resolvedFile.absolutePath, "r");
    try {
      const length = Math.min(stat.size, maximumBytes);
      const content = Buffer.alloc(length);
      await handle.read(content, 0, length, 0);
      return {
        content,
        bytes: stat.size,
        truncated: stat.size > maximumBytes,
        ...readFileResolutionMetadata(resolvedFile),
      };
    } finally {
      await handle.close();
    }
  }

  async findFiles(
    path: string,
    pattern: string,
    options: { limit?: number } = {},
  ): Promise<{
    matches: string[];
    limit: number;
    returned: number;
    totalMatches: number;
    truncated: boolean;
  }> {
    if (pattern.trim().length === 0) throw badRequest("pattern must be non-empty");
    const resolvedRoot = await this.resolveReadablePath(path);
    const root = resolvedRoot.absolutePath;
    const rootStat = await fs.stat(root);
    const limit = Math.min(Math.max(1, options.limit ?? FIND_DEFAULT_LIMIT), FIND_MAX_LIMIT);
    const matcher = globMatcher(pattern);
    const matches: string[] = [];
    let totalMatches = 0;
    const addMatch = (absolutePath: string): void => {
      const rel = relative(root, absolutePath).split(sep).join("/") || ".";
      const readablePath = displayPathWithinRoot(absolutePath, resolvedRoot.rootPath, resolvedRoot.rootWorkspacePath);
      if (matcher(rel) || matcher(readablePath)) {
        totalMatches += 1;
        if (matches.length < limit) matches.push(readablePath);
      }
    };
    if (rootStat.isFile()) {
      addMatch(root);
      return {
        matches: matches.sort(),
        limit,
        returned: matches.length,
        totalMatches,
        truncated: totalMatches > matches.length,
      };
    }
    if (!rootStat.isDirectory()) throw badRequest("path must identify a file or directory");
    const queue: string[] = [root];
    while (queue.length > 0) {
      const batch = queue.splice(0, FIND_FILE_CONCURRENCY);
      const scanned = await Promise.all(batch.map(async (directory) => {
        const entries = await fs.readdir(directory, { withFileTypes: true });
        const directories: string[] = [];
        const files: string[] = [];
        for (const entry of entries) {
          if (entry.isSymbolicLink() || entry.name === ".git" || entry.name === "node_modules") continue;
          const child = resolve(directory, entry.name);
          if (entry.isDirectory()) directories.push(child);
          else if (entry.isFile()) files.push(child);
        }
        return { directories, files };
      }));
      for (const { directories, files } of scanned) {
        for (const file of files) {
          addMatch(file);
        }
        for (const directory of directories) queue.push(directory);
      }
    }
    return {
      matches: matches.sort(),
      limit,
      returned: matches.length,
      totalMatches,
      truncated: totalMatches > matches.length,
    };
  }

  async profileDirectory(
    path: string,
    options: { sampleLimit?: number; groupPrefixLength?: number; maxFiles?: number; fieldProfile?: boolean; spreadsheetProfile?: boolean } = {},
  ): Promise<{
    schema: "agentloop.sourceSummary/v1";
    sourceType: "visible_directory";
    path: string;
    totalFiles: number;
    scannedFiles: number;
    totalBytes: number;
    truncated: boolean;
    extensions: Record<string, number>;
    samplePaths: string[];
    groups: Array<{ key: string; count: number }>;
    fieldProfiles: DirectoryFieldProfile[];
    spreadsheetProfile?: SpreadsheetDirectoryProfile;
    indexRef: string;
    sha256: string;
    caveats: string[];
    evidenceKinds: {
      satisfied: string[];
      caveated: string[];
      failed: string[];
    };
  }> {
    const root = await this.resolveExisting(path);
    const rootStat = await fs.stat(root);
    const maxFiles = Math.min(Math.max(1, options.maxFiles ?? DIRECTORY_PROFILE_SCAN_LIMIT), DIRECTORY_PROFILE_SCAN_LIMIT);
    const sampleLimit = Math.min(Math.max(1, options.sampleLimit ?? DIRECTORY_PROFILE_SAMPLE_LIMIT), 500);
    const groupPrefixLength = Math.min(Math.max(1, options.groupPrefixLength ?? 7), 80);
    const collectedFiles = rootStat.isFile()
      ? [await this.fileEntry(root)]
      : await this.collectFileEntries(root, maxFiles + 1);
    const truncated = !rootStat.isFile() && collectedFiles.length > maxFiles;
    const files = truncated ? collectedFiles.slice(0, maxFiles) : collectedFiles;
    const sorted = files.sort((a, b) => a.path.localeCompare(b.path));
    const extensions: Record<string, number> = {};
    const groups = new Map<string, number>();
    let totalBytes = 0;
    for (const file of sorted) {
      totalBytes += file.bytes;
      const extension = extname(file.path).toLowerCase() || "[none]";
      extensions[extension] = (extensions[extension] ?? 0) + 1;
      const base = basename(file.path);
      const key = base.length <= groupPrefixLength ? base : base.slice(0, groupPrefixLength);
      groups.set(key, (groups.get(key) ?? 0) + 1);
    }
    const indexMaterial = sorted.map((file) => `${file.path}\0${file.bytes}`).join("\n");
    const sha256 = createHash("sha256").update(indexMaterial).digest("hex");
    const [fieldProfiles, spreadsheetProfile] = await Promise.all([
      options.fieldProfile === false ? Promise.resolve([] as DirectoryFieldProfile[]) : this.profileDirectoryFields(sorted),
      options.spreadsheetProfile === false ? Promise.resolve(undefined) : profileSpreadsheets(this.workspaceRoot, sorted),
    ]);
    const caveats = [
      "Directory profile records file metadata and representative paths; it does not read every file body.",
      ...(options.fieldProfile === false
        ? []
        : [`Directory field profile scans only the first ${DIRECTORY_PROFILE_FIELD_PREFIX_BYTES} bytes / ${DIRECTORY_PROFILE_FIELD_LINE_LIMIT} lines of up to ${DIRECTORY_PROFILE_FIELD_FILE_LIMIT} text-like files.`]),
      ...(truncated ? [`Directory scan stopped at ${maxFiles} files; additional files may exist.`] : []),
      ...(fieldProfiles.length > 0 && sorted.length > DIRECTORY_PROFILE_FIELD_FILE_LIMIT
        ? [`Directory field profile stopped at ${DIRECTORY_PROFILE_FIELD_FILE_LIMIT} files; additional field values may exist.`]
        : []),
      ...(spreadsheetProfile?.caveats ?? []),
    ];
    return {
      schema: "agentloop.sourceSummary/v1",
      sourceType: "visible_directory",
      path: relative(this.workspaceRoot, root).split(sep).join("/") || ".",
      totalFiles: sorted.length,
      scannedFiles: sorted.length,
      totalBytes,
      truncated,
      extensions: Object.fromEntries(Object.entries(extensions).sort(([a], [b]) => a.localeCompare(b))),
      samplePaths: sorted.slice(0, sampleLimit).map((file) => file.path),
      groups: [...groups.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, DIRECTORY_PROFILE_GROUP_LIMIT)
        .map(([key, count]) => ({ key, count })),
      fieldProfiles,
      ...(spreadsheetProfile === undefined ? {} : { spreadsheetProfile }),
      indexRef: `visible-directory-index:${sha256}`,
      sha256,
      caveats,
      evidenceKinds: {
        satisfied: [
          "source_summary",
          // A complete directory inventory has an authoritative file count.
          // Do not advertise it when the scan hit its bound: totalFiles then
          // represents only the observed prefix rather than the directory.
          // Spreadsheet profiling retains its existing structured-count
          // contract independently of the directory inventory count.
          ...(spreadsheetProfile !== undefined && spreadsheetProfile.workbookCount > 0 ? ["schema_summary"] : []),
          ...(!truncated || (spreadsheetProfile !== undefined && spreadsheetProfile.workbookCount > 0) ? ["record_counts"] : []),
        ],
        caveated: caveats.length === 0 ? [] : ["explicit_caveats"],
        failed: [],
      },
    };
  }

  async extractVisibleTables(
    files: ReadonlyArray<{ path: string }>,
    options: { maxRowsPerSheet?: number; maxTotalCells?: number } = {},
  ): Promise<SpreadsheetExtractionPayload> {
    if (files.length === 0) throw badRequest("files must contain at least one entry");
    if (files.length > READ_FILES_MAX_FILES) throw badRequest(`files must contain at most ${READ_FILES_MAX_FILES} entries`);
    const resolved = await Promise.all(files.map(async (file) => {
      const resolvedFile = await this.resolveReadableFile(file.path);
      const stat = await fs.stat(resolvedFile.absolutePath);
      if (!stat.isFile()) throw badRequest(`Path is not a regular file: ${file.path}`);
      return {
        path: resolvedFile.workspacePath,
        bytes: stat.size,
      };
    }));
    return await extractSpreadsheetTables(this.workspaceRoot, resolved, options);
  }

  private async profileDirectoryFields(files: readonly DirectoryFileEntry[]): Promise<DirectoryFieldProfile[]> {
    const fields = new Map<string, Map<string, { count: number; samples: string[] }>>();
    const candidates = files
      .filter((file) => isTextLikePath(file.path) && file.bytes <= SEARCH_MAX_FILE_BYTES)
      .slice(0, DIRECTORY_PROFILE_FIELD_FILE_LIMIT);
    const mergeFile = async (file: DirectoryFileEntry): Promise<void> => {
      const content = await this.readFilePrefix(file.path, DIRECTORY_PROFILE_FIELD_PREFIX_BYTES);
      if (content === undefined || content.includes("\0")) return;
      const lines = content.split(/\r?\n/).slice(0, DIRECTORY_PROFILE_FIELD_LINE_LIMIT);
      for (const line of lines) {
        const parsed = parseProfileFieldLine(line);
        if (parsed === undefined) continue;
        let values = fields.get(parsed.field);
        if (values === undefined) {
          values = new Map();
          fields.set(parsed.field, values);
        }
        const current = values.get(parsed.value) ?? { count: 0, samples: [] };
        current.count += 1;
        if (current.samples.length < DIRECTORY_PROFILE_FIELD_SAMPLE_LIMIT && !current.samples.includes(file.path)) {
          current.samples.push(file.path);
        }
        values.set(parsed.value, current);
      }
    };
    let nextIndex = 0;
    const workers = Array.from({ length: Math.min(SEARCH_FILE_CONCURRENCY, candidates.length) }, async () => {
      for (;;) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= candidates.length) return;
        await mergeFile(candidates[index]);
      }
    });
    await Promise.all(workers);
    return [...fields.entries()]
      .map(([field, values]) => {
        const topValues = [...values.entries()]
          .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
          .slice(0, DIRECTORY_PROFILE_FIELD_VALUE_LIMIT)
          .map(([value, data]) => ({ value, count: data.count, samplePaths: data.samples }));
        const profile: DirectoryFieldProfile = {
          field,
          observed: [...values.values()].reduce((sum, data) => sum + data.count, 0),
          uniqueValues: values.size,
          topValues,
          ...(buildFieldHierarchy(values) ?? {}),
        };
        return profile;
      })
      .sort((a, b) => b.observed - a.observed || a.field.localeCompare(b.field))
      .slice(0, DIRECTORY_PROFILE_FIELD_LIMIT);
  }

  private async readFilePrefix(path: string, bytes: number): Promise<string | undefined> {
    const absolute = resolve(this.workspaceRoot, path);
    const handle = await fs.open(absolute, "r").catch(() => undefined);
    if (handle === undefined) return undefined;
    try {
      const buffer = Buffer.alloc(bytes);
      const result = await handle.read(buffer, 0, bytes, 0);
      return buffer.subarray(0, result.bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  }

  async readFiles(
    files: ReadonlyArray<{ path: string; offset?: number; limit?: number; ranges?: readonly ReadLineRange[] }>,
    options: { maxTotalCharacters?: number } = {},
  ): Promise<{
    schema: "agentloop.visibleReadFiles/v1";
    files: Array<{
      path: string;
      content: string;
      sha256: string;
      bytes: number;
      characters: number;
      truncated: boolean;
      resolvedPath?: string;
      requestedPath?: string;
      offset?: number;
      limit?: number;
      totalLines?: number;
      nextOffset?: number;
      ranges?: ReadFileRangeResult[];
    }>;
    requested: number;
    returned: number;
    truncated: boolean;
    maxTotalCharacters: number;
    evidenceReceipt: {
      schema: "agentloop.toolEvidenceReceipt/v1";
      sourceType: "visible_files";
      receiptId: string;
      sourceRefs: Array<{
        path: string;
        sha256: string;
        bytes: number;
        characters: number;
        truncated: boolean;
        resolvedPath?: string;
        requestedPath?: string;
        offset?: number;
        limit?: number;
        totalLines?: number;
        nextOffset?: number;
      }>;
      facts: TextEvidenceFact[];
      caveats: string[];
      evidenceKinds: {
        satisfied: string[];
        caveated: string[];
        failed: string[];
      };
    };
  }> {
    if (files.length === 0) throw badRequest("files must contain at least one entry");
    if (files.length > READ_FILES_MAX_FILES) throw badRequest(`files must contain at most ${READ_FILES_MAX_FILES} entries`);
    const maxTotalCharacters = Math.min(
      Math.max(1, options.maxTotalCharacters ?? READ_FILES_MAX_CHARACTERS),
      READ_FILES_MAX_CHARACTERS,
    );
    const rawResults = await mapWithConcurrencyLimit(files, READ_FILES_CONCURRENCY, async (entry) => {
      const result = await this.readFile(entry.path, READ_FILES_MAX_CHARACTERS, {
        offset: entry.offset,
        limit: entry.limit,
        ranges: entry.ranges,
      });
      return {
        path: result.resolvedPath ?? entry.path,
        content: result.content,
        sha256: result.sha256,
        contentSha256: createHash("sha256").update(result.content).digest("hex"),
        ...(result.contentEncoding === undefined ? {} : { contentEncoding: result.contentEncoding, diagnostic: result.diagnostic }),
        bytes: result.bytes,
        characters: result.content.length,
        truncated: result.truncated,
        ...(result.resolvedPath === undefined ? {} : { resolvedPath: result.resolvedPath }),
        ...(result.requestedPath === undefined ? {} : { requestedPath: result.requestedPath }),
        ...(result.offset === undefined ? {} : { offset: result.offset }),
        ...(result.limit === undefined ? {} : { limit: result.limit }),
        ...(result.totalLines === undefined ? {} : { totalLines: result.totalLines }),
        ...(result.nextOffset === undefined ? {} : { nextOffset: result.nextOffset }),
        ...(result.ranges === undefined ? {} : { ranges: result.ranges }),
      };
    });
    const results: typeof rawResults = [];
    let usedCharacters = 0;
    let truncated = false;
    for (const result of rawResults) {
      if (usedCharacters >= maxTotalCharacters) {
        truncated = true;
        break;
      }
      const remaining = maxTotalCharacters - usedCharacters;
      let content = result.content;
      let entryTruncated = result.truncated;
      if (content.length > remaining) {
        content = content.slice(0, remaining);
        entryTruncated = true;
        truncated = true;
      }
      usedCharacters += content.length;
      truncated = truncated || entryTruncated;
      results.push({
        ...result,
        content,
        contentSha256: createHash("sha256").update(content).digest("hex"),
        characters: content.length,
        truncated: entryTruncated,
      });
    }
    const sourceRefs = results.map((result) => ({
      path: result.path,
      sha256: result.sha256,
      bytes: result.bytes,
      characters: result.characters,
      truncated: result.truncated,
      ...(result.resolvedPath === undefined ? {} : { resolvedPath: result.resolvedPath }),
      ...(result.requestedPath === undefined ? {} : { requestedPath: result.requestedPath }),
      ...(result.offset === undefined ? {} : { offset: result.offset }),
      ...(result.limit === undefined ? {} : { limit: result.limit }),
      ...(result.totalLines === undefined ? {} : { totalLines: result.totalLines }),
      ...(result.nextOffset === undefined ? {} : { nextOffset: result.nextOffset }),
    }));
    const facts = results.map((result) => extractTextEvidenceFact(result.path, result.content, result.truncated));
    const caveats = [
      "Full Tool result remains in canonical events; model context may receive only this structured receipt.",
      ...(truncated ? ["One or more file reads were truncated; reread explicit ranges before citing omitted text."] : []),
    ];
    const receiptMaterial = JSON.stringify({ sourceRefs, facts, caveats });
    return {
      schema: "agentloop.visibleReadFiles/v1",
      files: results,
      requested: files.length,
      returned: results.length,
      truncated,
      maxTotalCharacters,
      evidenceReceipt: {
        schema: "agentloop.toolEvidenceReceipt/v1",
        sourceType: "visible_files",
        receiptId: createHash("sha256").update(receiptMaterial).digest("hex"),
        sourceRefs,
        facts,
        caveats,
        evidenceKinds: {
          satisfied: ["source_read", "source_refs"],
          caveated: caveats.length === 0 ? [] : ["explicit_caveats"],
          failed: [],
        },
      },
    };
  }

  async searchText(
    path: string,
    query: string,
    options: { maxFiles?: number; maxMatches?: number; contextBefore?: number; contextAfter?: number } = {},
  ): Promise<SearchMatch[]> {
    const resolvedRoot = await this.resolveReadablePath(path);
    const root = resolvedRoot.absolutePath;
    const maxFiles = options.maxFiles ?? 5_000;
    const maxMatches = boundedSearchInteger(options.maxMatches ?? 200, "maxMatches", 1, 200);
    const contextBefore = boundedSearchInteger(options.contextBefore ?? 0, "contextBefore", 0, SEARCH_CONTEXT_MAX_LINES);
    const contextAfter = boundedSearchInteger(options.contextAfter ?? 0, "contextAfter", 0, SEARCH_CONTEXT_MAX_LINES);
    const rg = this.executableAliases.get("rg");
    const grep = this.executableAliases.get("grep");
    const binary = rg ?? grep;
    let matches: SearchMatch[];
    if (binary !== undefined) {
      try {
        matches = sortSearchMatches(await this.searchWithBinary(binary, rg !== undefined, resolvedRoot, query, maxMatches));
        return await this.attachSearchContext(matches, contextBefore, contextAfter);
      } catch {
        // The trusted search binary could not run (e.g. it vanished after startup);
        // fall through to the portable pure-JS walk below.
      }
    }
    matches = sortSearchMatches(await this.searchWithWalk(resolvedRoot, query, maxFiles, maxMatches));
    return await this.attachSearchContext(matches, contextBefore, contextAfter);
  }

  /**
   * Fast path: delegate the scan to a server-trusted `rg`/`grep` binary. The
   * query is passed in fixed-string mode (`-F`) through `-e` so it is never
   * interpreted as a regular expression or as an option.
   */
  private async searchWithBinary(
    binary: string,
    ripgrep: boolean,
    root: ResolvedReadablePath,
    query: string,
    maxMatches: number,
  ): Promise<SearchMatch[]> {
    // ripgrep is parsed through --json so Windows drive letters and ':' in
    // paths/text never collide with field separators; grep strips the known
    // search root prefix for the same reason.
    const args = ripgrep
      ? [
        "--json", "-F", "-e", query, "-m", String(maxMatches),
        "--max-filesize", "1M", "-g", "!node_modules", "-g", "!.git", root.absolutePath,
      ]
      : [
        "-RHIn", "-F", "-e", query, "-m", String(maxMatches),
        "--exclude-dir=node_modules", "--exclude-dir=.git", root.absolutePath,
      ];
    const parseLine = ripgrep
      ? (line: string): SearchMatch | undefined =>
        parseRgJsonLine(line, this.workspaceRoot, { root: root.rootPath, displayRoot: root.rootWorkspacePath })
      : (line: string): SearchMatch | undefined =>
        parseGrepLine(line, root.absolutePath, this.workspaceRoot, root.rootPath, root.rootWorkspacePath);
    const launch = this.commandSandbox === undefined ? undefined : await sandboxCommand({
      command: binary, args, workspaceRoot: this.workspaceRoot,
      readOnlyRoots: [...this.readOnlyRoots, ...this.commandRoots.map(root => root.path)],
      policy: this.commandSandbox,
    });
    return new Promise<SearchMatch[]>((resolve, reject) => {
      let settled = false;
      let stdoutBuffer = "";
      const results: SearchMatch[] = [];
      const child = spawn(launch?.command ?? binary, launch?.args ?? args, {
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        env: buildCommandEnvironment({ ...this.commandEnvironment, ...launch?.environment }),
      });
      const timer = setTimeout(() => child.kill("SIGTERM"), SEARCH_BINARY_TIMEOUT_MS);
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(results);
      };
      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBuffer += chunk.toString("utf8");
        let newline: number;
        while ((newline = stdoutBuffer.indexOf("\n")) !== -1) {
          const line = stdoutBuffer.slice(0, newline).replace(/\r$/, "");
          stdoutBuffer = stdoutBuffer.slice(newline + 1);
          const parsed = parseLine(line);
          if (parsed === undefined) continue;
          results.push(parsed);
          if (results.length >= maxMatches) {
            child.kill("SIGTERM");
            finish();
            return;
          }
        }
      });
      child.stderr.on("data", () => {});
      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new AppError("TOOL_EXECUTION_ERROR", `Failed to start search binary: ${error.message}`, 500));
      });
      child.once("close", () => finish());
    });
  }

  /** Portable fallback: bounded-parallel traversal + streaming line match. */
  private async searchWithWalk(
    root: ResolvedReadablePath,
    query: string,
    maxFiles: number,
    maxMatches: number,
  ): Promise<SearchMatch[]> {
    const files: string[] = [];
    const rootStat = await fs.stat(root.absolutePath);
    if (rootStat.isFile()) {
      files.push(root.absolutePath);
    } else {
      const dirQueue: string[] = [root.absolutePath];
      while (dirQueue.length > 0 && files.length < maxFiles) {
        const batch = dirQueue.splice(0, SEARCH_FILE_CONCURRENCY);
        const scanned = await Promise.all(batch.map(async (directory) => {
          const entries = await fs.readdir(directory, { withFileTypes: true });
          const subdirs: string[] = [];
          const subfiles: string[] = [];
          for (const entry of entries) {
            if (entry.isSymbolicLink() || entry.name === ".git" || entry.name === "node_modules") continue;
            const child = resolve(directory, entry.name);
            if (entry.isDirectory()) subdirs.push(child);
            else if (entry.isFile()) subfiles.push(child);
          }
          return { subdirs, subfiles };
        }));
        for (const { subdirs, subfiles } of scanned) {
          for (const file of subfiles) {
            if (files.length >= maxFiles) break;
            files.push(file);
          }
          for (const directory of subdirs) dirQueue.push(directory);
        }
      }
    }

    const results: SearchMatch[] = [];
    let stopped = false;
    let nextIndex = 0;
    const workers = Array.from({ length: SEARCH_FILE_CONCURRENCY }, async () => {
      for (;;) {
        if (stopped) return;
        const index = nextIndex;
        nextIndex += 1;
        if (index >= files.length) return;
        const file = files[index];
        const stat = await fs.stat(file).catch(() => undefined);
        if (stat === undefined || stat.size > SEARCH_MAX_FILE_BYTES) continue;
        const content = await fs.readFile(file, "utf8").catch(() => undefined);
        if (content === undefined || content.includes("\0")) continue;
        let offset = 0;
        let lineNumber = 0;
        for (;;) {
          if (stopped) return;
          const newline = content.indexOf("\n", offset);
          let lineText = newline === -1 ? content.slice(offset) : content.slice(offset, newline);
          lineNumber += 1;
          if (lineText.endsWith("\r")) lineText = lineText.slice(0, -1);
          if (lineText.includes(query)) {
            results.push({
              path: displayPathWithinRoot(file, root.rootPath, root.rootWorkspacePath),
              line: lineNumber,
              text: lineText.slice(0, 2_000),
            });
            if (results.length >= maxMatches) {
              stopped = true;
              return;
            }
          }
          if (newline === -1) break;
          offset = newline + 1;
        }
      }
    });
    await Promise.all(workers);
    return results;
  }

  private async attachSearchContext(
    matches: readonly SearchMatch[],
    contextBefore: number,
    contextAfter: number,
  ): Promise<SearchMatch[]> {
    if (contextBefore === 0 && contextAfter === 0) return [...matches];
    const output: SearchMatch[] = [...matches];
    const byPath = new Map<string, Array<{ index: number; range: NormalizedReadLineRange }>>();
    matches.forEach((match, index) => {
      const startLine = Math.max(1, match.line - contextBefore);
      const limit = contextBefore + 1 + contextAfter;
      const entries = byPath.get(match.path) ?? [];
      entries.push({ index, range: { offset: startLine, limit } });
      byPath.set(match.path, entries);
    });
    await Promise.all([...byPath.entries()].map(async ([path, entries]) => {
      try {
        const file = await this.resolveReadableFile(path);
        const { ranges } = await readLineRanges(file.absolutePath, entries.map((entry) => entry.range));
        ranges.forEach((range, rangeIndex) => {
          const match = matches[entries[rangeIndex].index];
          output[entries[rangeIndex].index] = {
            ...match,
            context: {
              startLine: range.startLine,
              endLine: range.endLine,
              content: range.content,
            },
            readRange: { offset: range.startLine, limit: range.limit },
          };
        });
      } catch {
        for (const entry of entries) {
          const match = matches[entry.index];
          output[entry.index] = { ...match, readRange: entry.range };
        }
      }
    }));
    return output;
  }

  /** Trusted-host binary import. Uses the same workspace and revision owner as text writes. */
  async writeBinaryFile(path: string, content: Uint8Array): Promise<{
    path: string; mode: "create"; writtenBytes: number; bytes: number; sha256: string; revisionId?: string;
  }> {
    if (!(content instanceof Uint8Array) || content.byteLength === 0 || content.byteLength > 32 * 1024 * 1024) {
      throw badRequest("Binary content must contain 1 to 33554432 bytes");
    }
    if (isAbsolute(path) || path.replace(/\\/g, "/").split("/").includes("..")) throw forbidden("Binary path must be workspace relative");
    const target = await this.resolveWritable(path);
    const bytes = Buffer.from(content);
    try { await fs.writeFile(target, bytes, { flag: "wx", mode: 0o600 }); }
    catch (error) {
      if (isFileAlreadyExistsError(error)) throw conflict("File already exists; binary import only creates new files");
      throw error;
    }
    const workspacePath = relative(this.workspaceRoot, target).split(sep).join("/");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return { path: workspacePath, mode: "create", writtenBytes: bytes.length, bytes: bytes.length, sha256,
      ...(await this.issueFileRevision({ absolutePath: target, workspacePath }, sha256)) };
  }

  async writeFile(path: string, content: string, mode: WriteFileMode | boolean): Promise<{
    path: string;
    mode: WriteFileMode;
    writtenBytes: number;
    bytes: number;
    sha256: string;
    characters: number;
    totalLines: number;
    inspection: WrittenFileInspection;
    revisionId?: string;
  }> {
    const target = await this.resolveWritable(path);
    const writeMode = typeof mode === "boolean" ? (mode ? "overwrite" : "create") : mode;
    if (writeMode === "append") {
      const targetStat = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (targetStat === undefined) throw new AppError("NOT_FOUND", "File not found; use mode=\"create\" before appending", 404);
      if (!targetStat.isFile()) throw badRequest("Append target must be a regular file");
    }
    const flag = writeMode === "append" ? "a" : writeMode === "overwrite" ? "w" : "wx";
    try {
      await fs.writeFile(target, content, { encoding: "utf8", flag, mode: 0o600 });
    } catch (error) {
      if (writeMode === "create" && isFileAlreadyExistsError(error)) {
        throw conflict("File already exists; set mode=\"overwrite\" to replace it");
      }
      throw error;
    }
    const finalContent = await fs.readFile(target, "utf8");
    const inspection = inspectWrittenText(finalContent);
    const workspacePath = relative(this.workspaceRoot, target).split(sep).join("/");
    return {
      path: workspacePath,
      mode: writeMode,
      writtenBytes: Buffer.byteLength(content),
      bytes: Buffer.byteLength(finalContent),
      sha256: inspection.sha256,
      characters: inspection.characters,
      totalLines: inspection.totalLines,
      inspection,
      ...(await this.issueFileRevision({ absolutePath: target, workspacePath })),
    };
  }

  async patchFile(input: PatchFileInput): Promise<{
    schema: "agentloop.filePatch/v2";
    path: string;
    operation: "apply_hunks";
    replacements: number;
    hunks: Array<{
      startLine: number;
      deletedLineCount: number;
      insertedLineCount: number;
    }>;
    before: {
      bytes: number;
      sha256: string;
      characters: number;
      totalLines: number;
    };
    after: {
      bytes: number;
      sha256: string;
      characters: number;
      totalLines: number;
    };
    delta: {
      bytes: number;
      characters: number;
      totalLines: number;
    };
    inspection: WrittenFileInspection;
    revisionId?: string;
  }> {
    if (input.hunks.length < 1 || input.hunks.length > PATCH_MAX_HUNKS) {
      throw badRequest(`hunks must contain between 1 and ${PATCH_MAX_HUNKS} entries`);
    }
    let expectedCharacters = 0;
    let replacementCharacters = 0;
    for (const [index, hunk] of input.hunks.entries()) {
      if (hunk.startLine === undefined && hunk.match !== "unique") {
        throw badRequest(`hunks[${index}] must provide startLine or match="unique"`);
      }
      if (hunk.startLine !== undefined && (!Number.isSafeInteger(hunk.startLine) || hunk.startLine < 1)) {
        throw badRequest(`hunks[${index}].startLine must be a positive safe integer`);
      }
      if (hunk.startLine !== undefined && hunk.match !== undefined) {
        throw badRequest(`hunks[${index}] cannot provide both startLine and match`);
      }
      if (hunk.expectedLines.length > PATCH_MAX_LINES || hunk.replacementLines.length > PATCH_MAX_LINES) {
        throw badRequest(`hunks[${index}] line arrays must contain at most ${PATCH_MAX_LINES} lines`);
      }
      if (hunk.expectedLines.length === 0 && hunk.replacementLines.length === 0) {
        throw badRequest(`hunks[${index}] must insert, replace, or delete at least one line`);
      }
      if ([...hunk.expectedLines, ...hunk.replacementLines].some((line) => /[\r\n]/u.test(line))) {
        throw badRequest(`hunks[${index}] lines must not contain line terminators`);
      }
      expectedCharacters += hunk.expectedLines.reduce((total, line) => total + line.length, 0);
      replacementCharacters += hunk.replacementLines.reduce((total, line) => total + line.length, 0);
    }
    if (expectedCharacters > PATCH_REPLACEMENT_MAX_CHARACTERS) {
      throw badRequest(`expectedLines must contain at most ${PATCH_REPLACEMENT_MAX_CHARACTERS} characters in total`);
    }
    if (replacementCharacters > PATCH_REPLACEMENT_MAX_CHARACTERS) {
      throw badRequest(`replacementLines must contain at most ${PATCH_REPLACEMENT_MAX_CHARACTERS} characters in total`);
    }
    const target = await this.resolveExistingWritableFile(input.path);
    const canonicalTarget = await fs.realpath(target);
    this.assertContained(canonicalTarget);
    this.assertNotReadOnly(canonicalTarget);
    const workspacePath = relative(this.workspaceRoot, canonicalTarget).split(sep).join("/");
    const stat = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (stat === undefined) throw new AppError("NOT_FOUND", "Patch target file not found", 404);
    if (!stat.isFile()) throw badRequest("Patch target must be a regular file");

    const beforeContent = await fs.readFile(target, "utf8");
    if (beforeContent.includes("\0")) throw badRequest("Patch target must be a UTF-8 text file");
    const beforeInspection = inspectWrittenText(beforeContent);
    const beforeLines = splitTextLines(beforeContent);
    const patchFailure = async (error: AppError): Promise<AppError> => {
      // Bind the recovery read to the same bytes as its revision. Never turn a
      // failed precondition into an automatic write or silently rebase a hunk.
      if (await sha256File(target) !== beforeInspection.sha256) return error;
      const revision = await this.issueFileRevision({ absolutePath: canonicalTarget, workspacePath }, beforeInspection.sha256);
      let remainingCharacters = 12_000;
      const failedHunkIndex = error.details?.hunkIndex;
      const hunkIndices = [...new Set([
        ...(typeof failedHunkIndex === "number" && input.hunks[failedHunkIndex] !== undefined ? [failedHunkIndex] : []),
        ...input.hunks.map((_, index) => index),
      ])].slice(0, 4);
      const hunks = hunkIndices.map(hunkIndex => {
        const hunk = input.hunks[hunkIndex]!;
        const candidateStartLines: number[] = [];
        if (hunk.expectedLines.length > 0) {
          for (let index = 0; index <= beforeLines.length - hunk.expectedLines.length; index += 1) {
            if (linesEqual(beforeLines.slice(index, index + hunk.expectedLines.length), hunk.expectedLines)) candidateStartLines.push(index + 1);
            if (candidateStartLines.length === 21) break;
          }
        }
        const locations = [...new Set([...(hunk.startLine === undefined ? [] : [hunk.startLine]), ...candidateStartLines.slice(0, 3)])];
        const ranges = locations.map(line => {
          const startLine = Math.max(1, Math.min(line - 2, beforeLines.length));
          const endLine = Math.min(beforeLines.length, startLine + Math.min(hunk.expectedLines.length + 4, 20) - 1);
          const text = beforeLines.slice(startLine - 1, endLine).join("\n");
          const content = text.slice(0, Math.max(0, remainingCharacters));
          remainingCharacters -= content.length;
          return { startLine, endLine, content, truncated: content.length < text.length };
        });
        return { hunkIndex, candidateStartLines, matchCount: candidateStartLines.length,
          matchesTruncated: candidateStartLines.length === 21, ranges };
      });
      return new AppError(error.code, error.message, error.status, { ...error.details,
        patchRecovery: { schema: "agentloop.patchRecovery/v1", path: workspacePath,
          current: { ...revision, sha256: beforeInspection.sha256, totalLines: beforeLines.length },
          hunks, hunksTruncated: input.hunks.length > hunks.length,
          instruction: "Review the current content and form new hunks using current.revisionId. Never replay old hunks just by replacing their revision. Use match=unique only for an exact block with one match; read the target when the supplied ranges are insufficient." },
      });
    };
    try {
      await this.assertCurrentFileRevision(input.baseRevisionId, workspacePath, beforeInspection.sha256);
    } catch (error) {
      if (error instanceof AppError && error.code === "CONFLICT" && this.fileRevisionScope !== undefined) throw await patchFailure(error);
      throw error;
    }
    const resolvedHunks = [] as Array<PatchFileHunkInput & { startLine: number }>;
    for (const [index, hunk] of input.hunks.entries()) {
      if (hunk.startLine !== undefined) { resolvedHunks.push(hunk as PatchFileHunkInput & { startLine: number }); continue; }
      if (hunk.match !== "unique" || hunk.expectedLines.length === 0) {
        throw badRequest(`hunks[${index}] must provide startLine, or match="unique" with non-empty expectedLines`);
      }
      const candidateStartLines: number[] = [];
      for (let lineIndex = 0; lineIndex <= beforeLines.length - hunk.expectedLines.length; lineIndex += 1) {
        if (linesEqual(beforeLines.slice(lineIndex, lineIndex + hunk.expectedLines.length), hunk.expectedLines)) {
          candidateStartLines.push(lineIndex + 1);
          if (candidateStartLines.length > 20) break;
        }
      }
      if (candidateStartLines.length !== 1) {
        const count = candidateStartLines.length > 20 ? ">20" : String(candidateStartLines.length);
        throw await patchFailure(conflict(
          `Patch precondition failed: unique expectedLines match ${count} locations at hunks[${index}]; reread the target and provide a unique anchor`,
          {
            failureKind: "patch_anchor_not_unique",
            hunkIndex: index,
            matchCount: candidateStartLines.length > 20 ? 21 : candidateStartLines.length,
            candidateStartLines,
          },
        ));
      }
      resolvedHunks.push({ ...hunk, startLine: candidateStartLines[0] });
    }
    let previousStartLine = 0;
    let previousEndLineExclusive = 0;
    for (const [index, hunk] of resolvedHunks.entries()) {
      const endLineExclusive = hunk.startLine + hunk.expectedLines.length;
      if (hunk.startLine > beforeLines.length + 1 || endLineExclusive > beforeLines.length + 1) {
        throw badRequest(`hunks[${index}] is outside the ${beforeLines.length}-line file`);
      }
      if (index > 0 && (hunk.startLine <= previousStartLine || hunk.startLine < previousEndLineExclusive)) {
        throw badRequest("hunks must be ordered by strictly increasing startLine and must not overlap");
      }
      const firstLineIndex = hunk.startLine - 1;
      const actualLines = beforeLines.slice(firstLineIndex, firstLineIndex + hunk.expectedLines.length);
      if (!linesEqual(actualLines, hunk.expectedLines)) {
        throw await patchFailure(conflict(`Patch precondition failed: expectedLines do not match the current file at hunks[${index}]; reread the target before patching`, {
          failureKind: "patch_expected_lines_mismatch",
          hunkIndex: index,
          startLine: hunk.startLine,
          expectedLineCount: hunk.expectedLines.length,
        }));
      }
      previousStartLine = hunk.startLine;
      previousEndLineExclusive = endLineExclusive;
    }
    const afterLines = [...beforeLines];
    for (const hunk of [...resolvedHunks].reverse()) {
      afterLines.splice(hunk.startLine - 1, hunk.expectedLines.length, ...hunk.replacementLines);
    }
    const lineEnding = beforeContent.includes("\r\n") ? "\r\n" : "\n";
    const hasTrailingLineEnding = /\r?\n$/u.test(beforeContent);
    const afterContent = afterLines.join(lineEnding) + (hasTrailingLineEnding && afterLines.length > 0 ? lineEnding : "");
    if (afterContent === beforeContent) throw badRequest("Patch would not change the file");
    await fs.writeFile(target, afterContent, { encoding: "utf8", flag: "w", mode: 0o600 });
    const afterInspection = inspectWrittenText(afterContent);
    const beforeBytes = Buffer.byteLength(beforeContent);
    const afterBytes = Buffer.byteLength(afterContent);
    return {
      schema: "agentloop.filePatch/v2",
      path: workspacePath,
      operation: "apply_hunks",
      replacements: input.hunks.length,
      hunks: resolvedHunks.map((hunk) => ({
        startLine: hunk.startLine,
        deletedLineCount: hunk.expectedLines.length,
        insertedLineCount: hunk.replacementLines.length,
      })),
      before: {
        bytes: beforeBytes,
        sha256: beforeInspection.sha256,
        characters: beforeInspection.characters,
        totalLines: beforeInspection.totalLines,
      },
      after: {
        bytes: afterBytes,
        sha256: afterInspection.sha256,
        characters: afterInspection.characters,
        totalLines: afterInspection.totalLines,
      },
      delta: {
        bytes: afterBytes - beforeBytes,
        characters: afterInspection.characters - beforeInspection.characters,
        totalLines: afterInspection.totalLines - beforeInspection.totalLines,
      },
      inspection: afterInspection,
      ...(await this.issueFileRevision({ absolutePath: canonicalTarget, workspacePath }, afterInspection.sha256)),
    };
  }

  private commandExecutable(name: string): string {
    const entrypoint = this.executableAliases.get(name);
    if (entrypoint === undefined) return name;
    try {
      if (realpathSync(entrypoint) === this.executableAliasTargets.get(name)) return entrypoint;
    } catch { /* Missing or replaced installation needs a new host binding. */ }
    throw invocationDenied("The trusted executable installation changed; rebind the Runtime executor before executing.", {
      code: "runtime_executor_binding_changed", phase: "preflight", toolName: "computer_run_command", operationToolName: "computer_run_command",
    });
  }

  private commandTarget(name: string): string {
    this.commandExecutable(name);
    return this.executableAliasTargets.get(name) ?? name;
  }

  /** Classify only unambiguous direct interpreter entries. Never inspect program text. */
  commandEntry(command: string, args: readonly string[]) {
    const target = basename(this.executableAliasTargets.get(command) ?? command).replace(/\.exe$/iu, "");
    const interpreter = isSourceFileInterpreter(target) ? target : command;
    const first = args[0];
    if (!first || !isSourceFileInterpreter(interpreter) || interpreter === "deno") return undefined;
    if (!first.startsWith("-")) return { kind: "script" as const, path: first };
    const inline = /^(?:python|pypy)/u.test(interpreter) ? ["-c"]
      : ["node", "nodejs"].includes(interpreter) ? ["-e", "--eval", "-p", "--print"]
      : ["ruby", "perl"].includes(interpreter) ? ["-e"]
      : ["sh", "bash", "zsh", "ksh", "fish"].includes(interpreter) ? ["-c"] : [];
    return inline.includes(first) ? { kind: "inline" as const } : undefined;
  }

  async runCommand(input: {
    command: string;
    args: readonly string[];
    cwd: string;
    timeoutMs: number;
    computationInputs?: readonly CommandComputationInput[];
    workflowEvidenceInputs?: readonly CommandComputationInput[];
    outputBindings?: readonly { readonly targetId: string; readonly path: string }[];
    workflowEvidenceBinding?: SkillWorkflowEvidenceBinding;
    signal?: AbortSignal;
    /** Trusted executor callback; never a model argument. */
    beforeLaunch?: () => Promise<void>;
  }): Promise<{
    exitCode: number | null;
    signal: string | null;
    stdout: string;
    stderr: string;
    stdoutRef?: CommandOutputReference;
    controlSignals?: readonly HumanLoopControlSignal[];
    stderrRef?: CommandOutputReference;
    fileChanges: CommandFileChange[];
    outputBindings?: readonly { readonly targetId: string; readonly path: string }[];
    outputArtifacts?: readonly { readonly targetId: string; readonly path: string; readonly bytes: number; readonly sha256: string }[];
    fileChangesTruncated: boolean;
    truncated: boolean;
    timedOut: boolean;
    cancelled?: boolean;
    evidenceReceipt?: Record<string, unknown>;
    computationReceipt?: Record<string, unknown>;
    workflowEvidenceReceipt?: Record<string, unknown>;
    workflowEvidenceError?: string;
    workflowEvidenceFailure?: WorkflowEvidenceFailure;
    computationEvidenceError?: string;
    computationEvidenceFailure?: CommandComputationFailure;
    /** Facts parsed from a computation envelope whose source binding was not accepted. */
    computationObservation?: Record<string, unknown>;
    executionReceipt: {
      schema: "agentloop.commandExecutionReceipt/v1";
      startState: "started";
      completionState: "exited" | "signaled";
      /** Workspace observation cannot prove that an arbitrary command had no outside effect. */
      effectScope: "unbounded" | "workspace";
      workspaceFileChanges: { coverage: "complete" | "truncated"; count: number };
    };
    }> {
    await this.preflightRunCommand(input);
    assertCommandNotAborted(input.signal);
    return await this.runCommandAfterPreflight(input);
  }

  async preflightRunCommand(input: {
    /** Exact relative collision from a current write receipt, never a fallback. */
    workspaceCandidate?: string;
    command: string;
    args: readonly string[];
    cwd: string;
    timeoutMs: number;
    computationInputs?: readonly CommandComputationInput[];
    workflowEvidenceInputs?: readonly CommandComputationInput[];
    workflowEvidenceBinding?: SkillWorkflowEvidenceBinding;
  }): Promise<void> {
    const args = this.resolveCommandArgumentAliases(input.args);
    if (!EXECUTABLE_NAME_PATTERN.test(input.command)) {
      throw badRequest("command must be an executable name without shell syntax or path separators");
    }
    const commandMismatch = interpreterEntryPointMismatch(input.command, args);
    if (commandMismatch !== undefined) {
      throw badRequest(commandMismatch);
    }
    const cwdResolution = await this.resolveCommandCwd(input.cwd);
    const entrypoint = this.commandExecutable(input.command);
    const executable = basename(this.executableAliasTargets.get(input.command) ?? entrypoint).replace(/\.exe$/iu, "");
    const pathInputs = commandArgumentPathInputs(executable, args);
    await this.assertCommandInvocationRoots(pathInputs, cwdResolution);
    await this.assertCommandArgumentsDoNotEscape(pathInputs, cwdResolution);
    const cwd = cwdResolution.path;
    if (!(await fs.stat(cwd)).isDirectory()) throw badRequest("cwd must be a directory");
    // A relative script plus an explicit package cwd selects the package.
    // Distinguish a missing entry from a real collision before local spawn.
    if (!this.commandRunner && input.workspaceCandidate && cwdResolution.readOnlyRoot?.id.startsWith("@skills/")) {
      const entry = resolve(cwd, args[0]!);
      assertInsideRoot(entry, cwdResolution.authorizationRoot, "Skill entrypoint");
      const canonical = await fs.realpath(entry).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        throw badRequest("The selected Skill has no such script. For the written workspace entry omit cwd and use its @workspace/ path in args[0].", {
          code: "invalid_tool_argument", phase: "preflight", path: "/cwd", keyword: "entrypoint_root_conflict",
          requestedPaths: { cwd: input.cwd.slice(0, 256), workspaceCwd: ".", writtenWorkspaceScript: input.workspaceCandidate?.slice(0, 256) },
        });
      });
      assertInsideRoot(canonical, cwdResolution.authorizationRoot, "Skill entrypoint");
    }
    // An explicit workspace script in argv[0] must already exist before a
    // local interpreter starts. Later path arguments can be outputs. Custom
    // transports own their entrypoint resolution and may stage files remotely.
    if (!this.commandRunner && input.args[0]?.startsWith(`${WORKSPACE_ARGUMENT_ALIAS}/`)
        && (isSourceFileInterpreter(executable) || isSourceFileInterpreter(input.command))) {
      try { await fs.stat(args[0]!); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        throw badRequest("The workspace script in args[0] does not exist. Write it first or use an existing script path.");
      }
    }
    if (isSourceFileInterpreter(executable) && !args.some(arg => ["-e", "--eval", "-c", "-m", "-"].includes(arg))) {
      const entrypoint = args.find(arg => !arg.startsWith("-") && isPotentialEntrypointPath(arg));
      if (entrypoint !== undefined) {
        const entrypointPath = await fs.realpath(resolve(cwd, entrypoint)).catch(() => undefined);
        for (const source of input.computationInputs ?? []) {
          const sourcePath = await this.resolveReadablePath(commandEvidencePath(source.path));
          if (sourcePath.absolutePath === entrypointPath) {
            throw badRequest("The executable entrypoint is not a computation data input; omit it from computationInputs. Generation and in-place transformation use execution/file-change receipts.");
          }
        }
      }
    }
    await this.captureCommandInputs(input.computationInputs ?? []);
    await this.captureCommandInputs(input.workflowEvidenceInputs ?? []);
  }

  private async runCommandAfterPreflight(input: {
    command: string;
    args: readonly string[];
    cwd: string;
    timeoutMs: number;
    computationInputs?: readonly CommandComputationInput[];
    workflowEvidenceInputs?: readonly CommandComputationInput[];
    outputBindings?: readonly { readonly targetId: string; readonly path: string }[];
    workflowEvidenceBinding?: SkillWorkflowEvidenceBinding;
    signal?: AbortSignal;
    /** Trusted executor callback; never a model argument. */
    beforeLaunch?: () => Promise<void>;
  }): Promise<{
    exitCode: number | null;
    signal: string | null;
    stdout: string;
    stderr: string;
    stdoutRef?: CommandOutputReference;
    controlSignals?: readonly HumanLoopControlSignal[];
    stderrRef?: CommandOutputReference;
    fileChanges: CommandFileChange[];
    fileChangesTruncated: boolean;
    truncated: boolean;
    timedOut: boolean;
    cancelled?: boolean;
    evidenceReceipt?: Record<string, unknown>;
    computationReceipt?: Record<string, unknown>;
    workflowEvidenceReceipt?: Record<string, unknown>;
    workflowEvidenceError?: string;
    workflowEvidenceFailure?: WorkflowEvidenceFailure;
    computationEvidenceError?: string;
    computationEvidenceFailure?: CommandComputationFailure;
    computationObservation?: Record<string, unknown>;
    executionReceipt: {
      schema: "agentloop.commandExecutionReceipt/v1";
      startState: "started";
      completionState: "exited" | "signaled";
      effectScope: "unbounded" | "workspace";
      workspaceFileChanges: { coverage: "complete" | "truncated"; count: number };
    };
  }> {
    const cwdResolution = await this.resolveCommandCwd(input.cwd);
    const args = this.resolveCommandArgumentAliases(input.args);
    const computationInputs = await this.captureCommandInputs(input.computationInputs ?? []);
    const workflowEvidenceInputs = await this.captureCommandInputs(input.workflowEvidenceInputs ?? []);
    const cwd = cwdResolution.path;
    const deniedReadRoots = this.commandRoots.filter(root => root.executionAccess === "references-only").map(root => root.path);
    if (deniedReadRoots.length && this.commandRunner && this.commandRunner.supportsInvocationIsolation !== true && this.commandSandbox === undefined) {
      // The host transport may own credential isolation or effect controls.
      // An automatic local spawn must never bypass it to enforce a new policy.
      throw invocationDenied("The configured Host command transport cannot enforce this package invocation boundary. Use a named action or configure a compatible isolated command transport.", {
        code: "host_command_isolation_required", phase: "preflight", toolName: "computer_run_command", operationToolName: "computer_run_command",
      });
    }
    // Interpreters can import or spawn a protected script indirectly. Enforce
    // this in the inherited OS sandbox without inspecting generated code.
    const sandboxPolicy = this.commandSandbox ?? (deniedReadRoots.length && !this.commandRunner ? { mode: "required" as const } : undefined);
    const launch = sandboxPolicy === undefined ? undefined : await sandboxCommand({
      command: this.commandExecutable(input.command), args,
      workspaceRoot: this.workspaceRoot,
      readOnlyRoots: [...this.readOnlyRoots, ...this.commandRoots.map(root => root.path)],
      policy: sandboxPolicy, deniedReadRoots,
    }).catch(error => { throw markActionFailedBeforeEffect(error); });
    const beforeFiles = await this.snapshotWorkspaceFiles();
    const complete = async ({ stdout, stderr, exitCode, signal, timedOut = false }: HostCommandResult & { timedOut?: boolean }) => {
      const cancelled = input.signal?.aborted === true;
      const afterFiles = await this.snapshotWorkspaceFiles();
      const fileChangeSummary = await summarizeFileChanges(this.workspaceRoot, beforeFiles, afterFiles);
      // Observe every explicitly selected member, including unchanged attachments.
      // These are Runtime file identities, never paths or hashes parsed from stdout.
      const outputArtifacts = await Promise.all((input.outputBindings ?? []).map(async (binding) => {
        try {
          const file = await this.inspectFile(binding.path);
          if (file.path !== binding.path || file.path.startsWith("@")
            || !isInsideRoot(resolve(this.workspaceRoot, file.path), this.workspaceRoot)) return undefined;
          return { targetId: binding.targetId, path: binding.path, bytes: file.bytes, sha256: file.sha256 };
        } catch { return undefined; } // Selection completeness is checked by the reducer.
      }));
      // Only an immutable, Runtime-registered Skill package may publish
      // a control signal through command stdout. Workspace commands and
      // later file reads remain ordinary content, never control-plane
      // input.
      const allowControlSignals = cwdResolution.readOnlyRoot?.id.startsWith("@skills/") === true;
      const stdoutReference = await this.storeCommandOutput("stdout", stdout);
      const stderrReference = await this.storeCommandOutput("stderr", stderr);
      const controlSignals = commandControlSignals(stdout, allowControlSignals);
      const evidenceReceipt = extractStdoutEvidenceReceipt(stdout);
      const computationEvidence = await this.bindCommandComputationEvidence({
        inputs: computationInputs,
        command: input.command,
        args: input.args,
        exitCode: timedOut || cancelled ? null : exitCode,
        signal,
        truncated: false,
        stdout,
        stdoutRef: stdoutReference,
        hasVersionedOutputs: fileChangeSummary.changes.some(change => change.changeType !== "deleted" && change.sha256 !== undefined),
      });
      const workflowEvidence = await this.bindSkillWorkflowEvidence({
        binding: input.workflowEvidenceBinding,
        inputs: workflowEvidenceInputs,
        command: input.command,
        args: input.args,
        exitCode: timedOut || cancelled ? null : exitCode,
        signal,
        truncated: false,
        stdout,
        stdoutRef: stdoutReference,
      });
      return {
        exitCode,
        signal,
        stdout,
        stderr,
        ...(stdoutReference === undefined ? {} : { stdoutRef: stdoutReference }),
        ...(stderrReference === undefined ? {} : { stderrRef: stderrReference }),
        ...(controlSignals === undefined ? {} : { controlSignals }),
        fileChanges: fileChangeSummary.changes,
        ...(input.outputBindings === undefined ? {} : { outputBindings: input.outputBindings,
          outputArtifacts: outputArtifacts.filter((artifact) => artifact !== undefined) }),
        fileChangesTruncated: fileChangeSummary.truncated,
        executionReceipt: {
          schema: "agentloop.commandExecutionReceipt/v1",
          startState: "started",
          completionState: exitCode === null ? "signaled" : "exited",
          // Network-capable commands can have effects outside the workspace.
          effectScope: "unbounded",
          workspaceFileChanges: {
            coverage: fileChangeSummary.truncated ? "truncated" : "complete",
            count: fileChangeSummary.changes.length,
          },
        },
        truncated: false,
        timedOut,
        ...(cancelled ? { cancelled: true } : {}),
        ...(evidenceReceipt === undefined ? {} : { evidenceReceipt }),
        ...(computationEvidence.receipt === undefined ? {} : { computationReceipt: computationEvidence.receipt }),
        ...(computationEvidence.error === undefined ? {} : { computationEvidenceError: computationEvidence.error }),
        ...(computationEvidence.failure === undefined ? {} : { computationEvidenceFailure: computationEvidence.failure }),
        ...(computationEvidence.observation === undefined ? {} : { computationObservation: computationEvidence.observation }),
        ...(workflowEvidence.receipt === undefined ? {} : { workflowEvidenceReceipt: workflowEvidence.receipt }),
        ...(workflowEvidence.error === undefined ? {} : { workflowEvidenceError: workflowEvidence.error }),
        ...(workflowEvidence.failure === undefined ? {} : { workflowEvidenceFailure: workflowEvidence.failure }),
      } as const;
    };
    // A host transport cannot bypass an explicitly configured OS sandbox.
    // Preflight, snapshots and evidence normalization remain executor-owned.
    await input.beforeLaunch?.();
    assertCommandNotAborted(input.signal);
    const hosted = launch === undefined ? this.commandRunner?.({
      command: input.command, executable: this.commandTarget(input.command),
      args, cwd, environment: Object.fromEntries(Object.entries(buildCommandEnvironment({
        ...commandRootEnvironment(this.commandRoots), ...this.commandEnvironment,
        AGENTLOOP_WORKSPACE_ROOT: this.workspaceRoot,
        ...(this.fileRevisionScope === undefined ? {} : { AGENTLOOP_RUN_ID: this.fileRevisionScope }),
      })).filter((entry): entry is [string, string] => typeof entry[1] === "string")), timeoutMs: input.timeoutMs, signal: input.signal,
      ...(deniedReadRoots.length ? { deniedReadRoots: Object.freeze([...deniedReadRoots]) } : {}),
    }) : undefined;
    if (hosted !== undefined) return complete(await hosted);
    if (deniedReadRoots.length && launch === undefined) throw invocationDenied("The Host transport did not accept this isolated command; execution was not started.", {
      code: "host_command_isolation_required", phase: "preflight", toolName: "computer_run_command", operationToolName: "computer_run_command",
    });
    return new Promise((resolvePromise, rejectPromise) => {
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let timedOut = false;
      let settled = false;
      let forceTimer: ReturnType<typeof setTimeout> | undefined;
      const child = spawn(launch?.command ?? this.commandExecutable(input.command), launch?.args ?? args, {
        cwd,
        shell: false,
        env: buildCommandEnvironment({
          ...commandRootEnvironment(this.commandRoots),
          ...this.commandEnvironment,
          // This root is derived from the Run-scoped executor, not from model
          // input or a process-global workspace. Generated scripts use it to
          // compose their own task paths while a package Skill is their CWD.
          AGENTLOOP_WORKSPACE_ROOT: this.workspaceRoot,
          // Trusted Run identity for Run-local Skill caches. This value comes
          // from the Runtime grant, never from model-provided command args.
          ...(this.fileRevisionScope === undefined ? {} : { AGENTLOOP_RUN_ID: this.fileRevisionScope }),
          ...launch?.environment,
        }),
        stdio: ["ignore", "pipe", "pipe"],
      });
      const collect = (chunks: Buffer[], chunk: Buffer): void => {
        chunks.push(chunk);
      };
      // Semantic command output must be captured in full before it is parsed
      // into the bounded Runtime projection. Truncating here can split valid
      // JSON and discard its evidence receipt before content-addressed storage
      // and result normalization have a chance to preserve it.
      child.stdout.on("data", (chunk: Buffer) => { collect(stdoutChunks, chunk); });
      child.stderr.on("data", (chunk: Buffer) => { collect(stderrChunks, chunk); });
      const terminate = (): void => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.kill("SIGTERM");
        forceTimer ??= setTimeout(() => child.kill("SIGKILL"), 1_000);
      };
      const timeout = setTimeout(() => { timedOut = true; terminate(); }, input.timeoutMs);
      input.signal?.addEventListener("abort", terminate, { once: true });
      const cleanup = (): void => {
        clearTimeout(timeout);
        if (forceTimer !== undefined) clearTimeout(forceTimer);
        input.signal?.removeEventListener("abort", terminate);
      };
      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        // `spawn` reports this before a child process exists. Preserve that
        // boundary fact so the Runtime does not invent an unknown side effect.
        rejectPromise(new AppError(
          "TOOL_EXECUTION_ERROR",
          `Failed to start command: ${error.message}`,
          500,
          {
            executionReceipt: {
              schema: "agentloop.commandExecutionReceipt/v1",
              startState: "not_started",
              completionState: "not_started",
              effectScope: "none",
            },
          },
        ));
      });
      child.once("close", (exitCode, signal) => {
        if (settled) return;
        settled = true;
        cleanup();
        void (async () => {
          try {
            const stdout = Buffer.concat(stdoutChunks).toString("utf8");
            const stderr = Buffer.concat(stderrChunks).toString("utf8");
            resolvePromise(await complete({ stdout, stderr, exitCode, signal, timedOut }));
          } catch (error) {
            rejectPromise(error);
          }
        })();
      });
    });
  }

  /** Captures only explicit authorized files; independent of computation envelopes. */
  async captureInputDependencies(paths: readonly (string | ObservationInputReference)[]): Promise<readonly { path: string; sha256: string; bytes: number; captureFence: string; selection?: ObservationInputReference["selection"] }[]> {
    return Promise.all(paths.map(async reference => {
      const { path, selection } = typeof reference === "string" ? { path: reference, selection: undefined } : reference;
      const resolved = await this.resolveReadablePath(commandEvidencePath(path));
      const before = await fs.stat(resolved.absolutePath, { bigint: true });
      if (!before.isFile()) throw badRequest(`immutable observation input must be a file: ${path}`);
      const fence = (stat: typeof before) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
      const selected = selection === undefined ? undefined : selectObservationText(await fs.readFile(resolved.absolutePath, "utf8"), selection);
      if (selection !== undefined && selected === undefined) throw badRequest(`Observation dependency selection is absent: ${path}`);
      const sha256 = selected === undefined ? await sha256File(resolved.absolutePath) : createHash("sha256").update(selected).digest("hex");
      const after = await fs.stat(resolved.absolutePath, { bigint: true });
      if (fence(before) !== fence(after)) throw badRequest(`Observation input changed while being captured: ${path}`);
      return { path: resolved.workspacePath, sha256, bytes: selected === undefined ? Number(after.size) : Buffer.byteLength(selected),
        captureFence: fence(after), ...(selection === undefined ? {} : { selection }) };
    }));
  }

  private async captureCommandInputs(
    inputs: readonly CommandComputationInput[],
  ): Promise<readonly CapturedCommandComputationInput[]> {
    const captured: CapturedCommandComputationInput[] = [];
    for (const input of inputs) {
      const resolved = await this.resolveReadablePath(commandEvidencePath(input.path));
      const stat = await fs.stat(resolved.absolutePath);
      if (!stat.isFile()) throw badRequest(`immutable command input must be a file: ${input.path}`);
      const sha256 = await sha256File(resolved.absolutePath);
      captured.push({ path: resolved.workspacePath, sha256, bytes: stat.size });
    }
    return captured;
  }

  private async bindCommandComputationEvidence(input: {
    readonly inputs: readonly CapturedCommandComputationInput[];
    readonly command: string;
    readonly args: readonly string[];
    readonly exitCode: number | null;
    readonly signal: string | null;
    readonly truncated: boolean;
    readonly stdout: string;
    readonly stdoutRef?: CommandOutputReference;
    readonly hasVersionedOutputs: boolean;
  }): Promise<{
    readonly receipt?: Record<string, unknown>;
    readonly error?: string;
    readonly failure?: CommandComputationFailure;
    readonly observation?: Record<string, unknown>;
  }> {
    const observed = parseCommandComputationObservation(input.stdout);
    const declaredInputPaths = input.inputs.map((item) => item.path);
    const observation = observed === undefined
      ? undefined
      : {
        schema: "agentloop.commandComputationObservation/v1",
        inputRefs: observed.inputRefs,
        facts: observed.facts,
        caveats: observed.caveats,
        binding: {
          status: "unverified",
          declaredInputPaths,
          observedInputRefs: observed.inputRefs,
        },
      };
    if (input.inputs.length === 0) {
      // A command-computation envelope is an explicit request for Runtime to
      // authenticate computation provenance. Without captured inputs there is no
      // source identity to bind, so silently returning nothing leaves the
      // current step unable to converge and gives the caller no repair path.
      // Do not infer inputs from stdout: only the tool-call arguments are an
      // authorized, hashable source declaration.
      if (parseJsonRecord(input.stdout)?.schema === "agentloop.commandComputation/v1") {
        return {
          failure: { kind: "missing_inputs", remedy: "repair_command_contract" },
          error: "Command declared agentloop.commandComputation/v1 but did not pass computationInputs. Inspect exitCode and fileChanges before deciding whether another execution is needed. Generation and in-place transformation use operation receipts; only immutable-input computation should declare exact data files in computationInputs and emit inputRefs (not inputs) with those same paths in stdout. Runtime cannot authenticate derived facts without source identity.",
          ...(observation === undefined ? {} : { observation }),
        };
      }
      return {};
    }
    if (input.exitCode !== 0 || input.signal !== null) {
      return { error: "Command did not succeed, so computation provenance cannot be verified.", failure: { kind: "command_failed", remedy: "repair_computation" } };
    }
    if (input.truncated) {
      return { error: "Command stdout was truncated, so its computation artifact cannot be bound.", failure: { kind: "truncated_output", remedy: "repair_computation" } };
    }
    for (const source of input.inputs) {
      const currentSha256 = await this.resolveReadablePath(source.path).then(resolved => sha256File(resolved.absolutePath)).catch(() => undefined);
      if (currentSha256 !== source.sha256) {
        return { error: `Computation input changed during command execution: ${source.path}. The operation may have succeeded, but this is not an immutable-input computation. Inspect fileChanges; use a transformation receipt for in-place edits, or repair the computation to preserve its declared source.`,
          failure: { kind: "input_changed", remedy: "repair_command_contract" } };
      }
    }
    const artifact = parseCommandComputationArtifact(input.stdout, input.inputs);
    if (artifact === undefined) {
      const mismatch = observed !== undefined && !samePaths(observed.inputRefs, declaredInputPaths);
      if (!mismatch && input.hasVersionedOutputs) {
        return {
          failure: { kind: "invalid_output", remedy: "repair_command_contract" },
          error: "The command succeeded and saved versioned files, but stdout did not establish authenticated computation. Inspect the saved results with computer_read_file using path and expectedSha256 from fileChanges. Reuse those results where applicable. If a claim needs additional proof, verify that claim against the authorized inputs.",
        };
      }
      return {
        failure: { kind: mismatch ? "binding_mismatch" : "invalid_output", remedy: mismatch ? "repair_computation_binding" : "repair_computation" },
        error: mismatch
          ? `Command computation facts were observed but source binding mismatched. declared computationInputs=${JSON.stringify(declaredInputPaths)}; stdout inputRefs=${JSON.stringify(observed?.inputRefs ?? [])}. Rerun with computationInputs set to the exact stdout inputRefs and emit those same paths in inputRefs; Runtime cannot verify computation input/output provenance until they match.`
          : "No valid agentloop.commandComputation/v1 artifact was found in stdout. Output one JSON document with matching input paths and a non-empty facts object.",
        ...(observation === undefined ? {} : { observation }),
      };
    }
    const output = {
      stream: "stdout",
      sha256: createHash("sha256").update(input.stdout).digest("hex"),
      bytes: Buffer.byteLength(input.stdout),
      ...(input.stdoutRef === undefined ? {} : { path: input.stdoutRef.path }),
    };
    const receiptMaterial = JSON.stringify({
      inputs: input.inputs,
      output,
      command: input.command,
      argsSha256: createHash("sha256").update(JSON.stringify(input.args)).digest("hex"),
      facts: artifact.facts,
      caveats: artifact.caveats,
    });
    return {
      receipt: {
        schema: "agentloop.commandComputationReceipt/v1",
        receiptId: createHash("sha256").update(receiptMaterial).digest("hex"),
        sourceType: "command_computation",
        sourceRefs: input.inputs,
        output,
        facts: artifact.facts,
        caveats: artifact.caveats,
        evidenceKinds: {
          satisfied: [],
          caveated: artifact.caveats.length > 0 ? ["explicit_caveats"] : [],
          failed: [],
        },
      },
    };
  }

  /**
   * Bind a package-produced receipt to the exact Run-authorized action that
   * emitted it.  Runtime verifies identity, invocation and byte lineage only;
   * it intentionally does not interpret the package's domain facts.
   */
  private async bindSkillWorkflowEvidence(input: {
    readonly binding?: SkillWorkflowEvidenceBinding;
    readonly inputs: readonly CapturedCommandComputationInput[];
    readonly command: string;
    readonly args: readonly string[];
    readonly exitCode: number | null;
    readonly signal: string | null;
    readonly truncated: boolean;
    readonly stdout: string;
    readonly stdoutRef?: CommandOutputReference;
  }): Promise<{ readonly receipt?: Record<string, unknown>; readonly error?: string; readonly failure?: WorkflowEvidenceFailure }> {
    if (input.binding === undefined || input.exitCode !== 0 || input.signal !== null || input.truncated) return {};
    const changedPaths: string[] = [];
    for (const source of input.inputs) {
      const currentSha256 = await this.resolveReadablePath(source.path)
        .then(resolved => sha256File(resolved.absolutePath))
        .catch(() => undefined);
      if (currentSha256 !== source.sha256) changedPaths.push(source.path);
    }
    if (changedPaths.length > 0) return {
      error: `Workflow evidence input changed during command execution: ${changedPaths.join(", ")}. The operation may have succeeded, but Runtime cannot publish trusted workflow provenance for the captured source bytes.`,
      failure: { kind: "input_changed", remedy: "repair_workflow_evidence", sourcePaths: changedPaths },
    };
    const reported = extractStdoutEvidenceReceipt(input.stdout);
    if (reported === undefined) return {};
    const reportedKinds = runtimeEvidenceKindArrays(reported);
    const declared = new Set(input.binding.producesEvidenceKinds);
    const evidenceKinds = {
      satisfied: reportedKinds.satisfied.filter(kind => declared.has(kind)),
      caveated: reportedKinds.caveated.filter(kind => declared.has(kind)),
      failed: reportedKinds.failed.filter(kind => declared.has(kind)),
    };
    if (Object.values(evidenceKinds).every(kinds => kinds.length === 0)) return {};
    const output = {
      stream: "stdout",
      sha256: createHash("sha256").update(input.stdout).digest("hex"),
      bytes: Buffer.byteLength(input.stdout),
      ...(input.stdoutRef === undefined ? {} : { path: input.stdoutRef.path }),
    };
    const material = JSON.stringify({ binding: input.binding, inputs: input.inputs, output, command: input.command, args: input.args });
    return { receipt: {
      schema: "agentloop.skillWorkflowEvidenceReceipt/v1",
      receiptId: createHash("sha256").update(material).digest("hex"),
      sourceType: "skill_workflow_action",
      skill: {
        skillId: input.binding.skillId,
        skillName: input.binding.skillName,
        executorId: input.binding.executorId,
        actionId: input.binding.actionId,
      },
      sourceRefs: input.inputs,
      output,
      evidenceKinds,
      ...(Array.isArray(reported.caveats) ? { caveats: reported.caveats } : {}),
    } };
  }

  /** Store an audit copy without changing the canonical Tool Result's streams. */
  private async storeCommandOutput(
    kind: "stdout" | "stderr",
    content: string,
  ): Promise<CommandOutputReference | undefined> {
    if (content.length === 0) return undefined;
    const sha256 = createHash("sha256").update(content).digest("hex");
    const directory = resolve(this.workspaceRoot, ".agentloop", "tool-results", sha256.slice(0, 2));
    this.assertContained(directory);
    this.assertNotReadOnly(directory);
    await this.ensureWritableDirectory(directory);
    const target = resolve(directory, `${sha256}.${kind}.txt`);
    this.assertContained(target);
    this.assertNotReadOnly(target);
    await fs.writeFile(target, content, { encoding: "utf8", flag: "wx", mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    const path = relative(this.workspaceRoot, target);
    const bytes = Buffer.byteLength(content);
    return { path, sha256, bytes, characters: content.length, previewCharacters: COMMAND_OUTPUT_REFERENCE_PREVIEW };
  }

  private async snapshotWorkspaceFiles(): Promise<{
    readonly files: ReadonlyMap<string, CommandFileSnapshotEntry>;
    readonly truncated: boolean;
  }> {
    const files = new Map<string, CommandFileSnapshotEntry>();
    let truncated = false;
    const queue: string[] = [this.workspaceRoot];
    while (queue.length > 0 && !truncated) {
      const directory = queue.shift()!;
      const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (COMMAND_FILE_CHANGE_IGNORED_DIRECTORIES.has(entry.name)) continue;
          queue.push(resolve(directory, entry.name));
          continue;
        }
        if (!entry.isFile()) continue;
        const target = resolve(directory, entry.name);
        const stat = await fs.stat(target).catch(() => undefined);
        if (stat === undefined || !stat.isFile()) continue;
        files.set(relative(this.workspaceRoot, target).split(sep).join("/"), {
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
        if (files.size >= COMMAND_FILE_CHANGE_SCAN_LIMIT) {
          truncated = true;
          break;
        }
      }
    }
    return { files, truncated };
  }

  private async collectFileEntries(root: string, maxFiles: number): Promise<DirectoryFileEntry[]> {
    const files: DirectoryFileEntry[] = [];
    const queue: string[] = [root];
    while (queue.length > 0 && files.length < maxFiles) {
      const batch = queue.splice(0, FIND_FILE_CONCURRENCY);
      const scanned = await Promise.all(batch.map(async (directory) => {
        const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
        const directories: string[] = [];
        const filePaths: string[] = [];
        for (const entry of entries) {
          if (entry.isSymbolicLink() || entry.name === ".git" || entry.name === "node_modules") continue;
          const child = resolve(directory, entry.name);
          if (entry.isDirectory()) directories.push(child);
          else if (entry.isFile()) filePaths.push(child);
        }
        return { directories, filePaths };
      }));
      for (const { directories, filePaths } of scanned) {
        for (const file of filePaths) {
          if (files.length >= maxFiles) break;
          files.push(await this.fileEntry(file));
        }
        for (const directory of directories) queue.push(directory);
      }
    }
    return files;
  }

  private async fileEntry(file: string): Promise<DirectoryFileEntry> {
    const stat = await fs.stat(file);
    return {
      path: relative(this.workspaceRoot, file).split(sep).join("/") || ".",
      bytes: stat.size,
    };
  }

  private lexicalPath(path: string): string {
    if (isAbsolute(path)) throw forbidden("Computer paths must be relative to the configured workspace root");
    const normalized = path.replace(/\\/g, "/");
    // Tool receipts use the explicit Runtime alias. Resolve it at the same
    // filesystem boundary as command arguments rather than as a literal name.
    const relativePath = normalized === WORKSPACE_ARGUMENT_ALIAS
      ? "."
      : normalized.startsWith(`${WORKSPACE_ARGUMENT_ALIAS}/`)
        ? normalized.slice(WORKSPACE_ARGUMENT_ALIAS.length + 1)
        : normalized;
    const target = resolve(this.workspaceRoot, relativePath || ".");
    this.assertContained(target);
    return target;
  }

  private async resolveReadableFile(path: string): Promise<ResolvedReadableFile> {
    try {
      return await this.resolveReadablePath(path);
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== "NOT_FOUND" || !isBareFilename(path)) throw error;
      const candidates = await this.locateReadableFilesByBasename(path);
      if (candidates.length === 0) throw error;
      const best = candidates[0];
      const competingBest = candidates.filter((candidate) =>
        candidate.directoryPriority === best.directoryPriority && candidate.depth === best.depth
      );
      if (competingBest.length > 1) {
        throw new AppError(
          "CONFLICT",
          `Multiple files named ${path}; read_file needs a more specific relative path`,
          409,
          {
            requestedPath: path,
            candidates: candidates.map((candidate) => candidate.workspacePath),
          },
        );
      }
      return { absolutePath: best.absolutePath, workspacePath: best.workspacePath, requestedPath: path };
    }
  }

  private async resolveReadablePath(path: string): Promise<ResolvedReadablePath> {
    const mounted = await this.resolveReadableSkillRootPath(path);
    if (mounted !== undefined) return mounted;
    const absolutePath = await this.resolveExisting(path);
    return {
      absolutePath,
      workspacePath: relative(this.workspaceRoot, absolutePath).split(sep).join("/") || ".",
      rootPath: this.workspaceRoot,
      rootWorkspacePath: ".",
    };
  }

  private async resolveReadableSkillRootPath(path: string): Promise<ResolvedReadablePath | undefined> {
    const normalized = path.replace(/\\/g, "/").replace(/\/+$/u, "") || ".";
    if (!normalized.startsWith("@skills/")) return undefined;
    const matchingRoot = this.commandRoots.find((root) =>
      root.id.startsWith("@skills/")
      && (normalized === root.id || normalized.startsWith(`${root.id}/`))
    );
    if (matchingRoot === undefined) {
      throw forbidden(`Skill root is not authorized for this run: ${normalized.split("/").slice(0, 2).join("/")}`);
    }
    const suffix = normalized === matchingRoot.id ? "." : normalized.slice(matchingRoot.id.length + 1);
    const target = resolve(matchingRoot.path, suffix);
    const canonical = await fs.realpath(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        throw new AppError("NOT_FOUND", `Path not found: ${path}`, 404);
      }
      throw error;
    });
    assertInsideRoot(canonical, matchingRoot.path, `Skill root ${matchingRoot.id}`);
    return {
      absolutePath: canonical,
      workspacePath: displayPathWithinRoot(canonical, matchingRoot.path, matchingRoot.id),
      rootPath: matchingRoot.path,
      rootWorkspacePath: matchingRoot.id,
    };
  }

  private async locateReadableFilesByBasename(name: string): Promise<LocatedReadableFile[]> {
    const matches: LocatedReadableFile[] = [];
    const queue: string[] = [this.workspaceRoot];
    let scanned = 0;
    while (
      queue.length > 0
      && scanned < MISSING_BASENAME_LOOKUP_SCAN_LIMIT
      && matches.length < MISSING_BASENAME_LOOKUP_CANDIDATE_LIMIT
    ) {
      const directory = queue.shift()!;
      const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const child = resolve(directory, entry.name);
        if (entry.isDirectory()) {
          if (!COMMAND_FILE_CHANGE_IGNORED_DIRECTORIES.has(entry.name)) queue.push(child);
          continue;
        }
        if (!entry.isFile()) continue;
        scanned += 1;
        if (entry.name !== name) continue;
        const canonical = await fs.realpath(child).catch(() => undefined);
        if (canonical === undefined) continue;
        this.assertContained(canonical);
        const workspacePath = relative(this.workspaceRoot, canonical).split(sep).join("/");
        matches.push({
          absolutePath: canonical,
          workspacePath,
          directoryPriority: directoryPriority(workspacePath),
          depth: pathDepth(workspacePath),
        });
        if (matches.length >= MISSING_BASENAME_LOOKUP_CANDIDATE_LIMIT) break;
      }
    }
    return matches.sort(compareLocatedReadableFiles);
  }

  private async resolveExisting(path: string): Promise<string> {
    const target = this.lexicalPath(path);
    const canonical = await fs.realpath(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        throw new AppError("NOT_FOUND", `Path not found: ${path}`, 404);
      }
      throw error;
    });
    this.assertContained(canonical);
    return canonical;
  }

  private async resolveCommandCwd(path: string): Promise<CommandRootResolution> {
    // Use the same Run-bound alias as command arguments. Resolve through the
    // ordinary workspace path checks; no extra command root is authorized.
    if (path === WORKSPACE_ARGUMENT_ALIAS || path.startsWith(`${WORKSPACE_ARGUMENT_ALIAS}/`)) {
      return { path: await this.resolveExisting(path === WORKSPACE_ARGUMENT_ALIAS ? "." : path.slice(WORKSPACE_ARGUMENT_ALIAS.length + 1)), authorizationRoot: this.workspaceRoot };
    }
    const mounted = await this.resolveCommandRootPath(path);
    if (mounted !== undefined) return mounted;
    return { path: await this.resolveExisting(path), authorizationRoot: this.workspaceRoot };
  }

  /**
   * A command may execute from a read-only Skill root while its inputs and
   * outputs belong to the Run workspace. Keep that binding Runtime-owned:
   * `@workspace/foo` is resolved only against this executor's scoped root.
   * It is deliberately an entire argument, rather than shell text expansion.
   */
  private resolveCommandArgumentAliases(args: readonly string[]): string[] {
    return args.map((argument) => {
      if (argument === WORKSPACE_ARGUMENT_ALIAS) return this.workspaceRoot;
      if (!argument.startsWith(`${WORKSPACE_ARGUMENT_ALIAS}/`)) return argument;
      const target = resolve(this.workspaceRoot, argument.slice(WORKSPACE_ARGUMENT_ALIAS.length + 1));
      this.assertContained(target);
      return target;
    });
  }

  private async resolveCommandRootPath(path: string): Promise<CommandRootResolution | undefined> {
    const normalized = path.replace(/\\/g, "/").replace(/\/+$/u, "") || ".";
    if ((normalized.startsWith("@skills/") || normalized.startsWith("@visible/")) && !this.commandRoots.some((root) =>
      normalized === root.id || normalized.startsWith(`${root.id}/`)
    )) {
      throw forbidden(`Command root is not authorized for this run: ${normalized.split("/").slice(0, 2).join("/")}`);
    }
    for (const root of this.commandRoots) {
      if (normalized !== root.id && !normalized.startsWith(`${root.id}/`)) continue;
      const suffix = normalized === root.id ? "." : normalized.slice(root.id.length + 1);
      const target = resolve(root.path, suffix);
      const canonical = await fs.realpath(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") {
          throw new AppError("NOT_FOUND", `Path not found: ${path}`, 404);
        }
        throw error;
      });
      assertInsideRoot(canonical, root.path, `Command root ${root.id}`);
      return { path: canonical, authorizationRoot: root.path, readOnlyRoot: root };
    }
    return undefined;
  }

  private async assertCommandInvocationRoots(args: readonly string[], cwd: CommandRootResolution): Promise<void> {
    const protectedRoots = this.commandRoots.filter(root => root.executionAccess === "references-only");
    if (!protectedRoots.length) return;
    const reject = (root: CommandRootMount): never => {
      throw invocationDenied("This package permits execution only through its currently authorized named actions. Keep the task and existing inputs; select an action's native schema.", {
        code: "direct_invocation_not_allowed", phase: "preflight", toolName: "computer_run_command", operationToolName: "computer_run_command",
        binding: { state: "active", skillId: root.skillId, packageHash: root.packageHash },
      });
    };
    for (const root of protectedRoots) if (isInsideRoot(cwd.path, root.path)) reject(root);
    for (const argument of args) {
      const candidates = [argument, ...absolutePathCandidates(argument), ...relativePathEscapeCandidates(argument)];
      for (const candidate of candidates) {
        const normalized = resolve(cwd.path, candidate);
        const canonical = await fs.realpath(normalized).catch(() => normalized);
        for (const root of protectedRoots) if (isInsideRoot(normalized, root.path) || isInsideRoot(canonical, root.path)) reject(root);
      }
    }
  }

  private async assertCommandArgumentsDoNotEscape(
    args: readonly string[],
    cwdResolution: CommandRootResolution,
  ): Promise<void> {
    const allowedRoots = [this.workspaceRoot, ...this.commandRoots.map((root) => root.path)];
    for (const argument of args) {
      const normalizedArgument = argument.replace(/\\/g, "/");
      if (normalizedArgument.startsWith("@skills/") || normalizedArgument.startsWith("@visible/")) {
        throw forbidden("Virtual command-root aliases may only be used as computer_run_command.cwd, not as command arguments");
      }
      for (const candidate of absolutePathCandidates(argument)) {
        const normalized = resolve(candidate);
        const canonical = await fs.realpath(normalized).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return normalized;
          throw error;
        });
        if (allowedRoots.some((root) => isInsideRoot(canonical, root))) continue;
        throw forbidden("Command arguments must not reference absolute filesystem paths outside the workspace root or authorized command roots; use @workspace/<relative-path> for a Runtime-bound workspace path");
      }
      for (const candidate of relativePathEscapeCandidates(argument)) {
        const normalized = resolve(cwdResolution.path, candidate);
        const canonical = await fs.realpath(normalized).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return normalized;
          throw error;
        });
        if (isInsideRoot(canonical, cwdResolution.authorizationRoot)) continue;
        throw forbidden("Command arguments must not reference relative filesystem paths outside the current command root");
      }
    }
  }

  private async resolveWritable(path: string): Promise<string> {
    const normalized = path.replace(/\\/g, "/");
    if (normalized.startsWith("@skills/") || normalized.startsWith("@visible/")) {
      throw forbidden("Virtual command-root aliases are read-only and cannot be used as computer write targets");
    }
    const target = this.lexicalPath(path);
    this.assertNotReadOnly(target);
    const parentTarget = dirname(target);
    await this.ensureWritableDirectory(parentTarget);
    const parent = await fs.realpath(parentTarget);
    this.assertContained(parent);
    this.assertNotReadOnly(parent);
    const targetStat = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (targetStat?.isSymbolicLink()) throw forbidden("Symbolic links are not writable computer targets");
    return target;
  }

  private async resolveExistingWritableFile(path: string): Promise<string> {
    const normalized = path.replace(/\\/g, "/");
    if (normalized.startsWith("@skills/") || normalized.startsWith("@visible/")) {
      throw forbidden("Virtual command-root aliases are read-only and cannot be used as computer write targets");
    }
    const target = this.lexicalPath(path);
    this.assertNotReadOnly(target);
    const targetStat = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (targetStat === undefined) throw new AppError("NOT_FOUND", "Patch target file not found", 404);
    if (targetStat.isSymbolicLink()) throw forbidden("Symbolic links are not writable computer targets");
    if (!targetStat.isFile()) throw badRequest("Patch target must be a regular file");
    return target;
  }

  private async ensureWritableDirectory(directory: string): Promise<void> {
    this.assertContained(directory);
    this.assertNotReadOnly(directory);
    const relativeDirectory = relative(this.workspaceRoot, directory);
    if (relativeDirectory === "") return;
    let cursor = this.workspaceRoot;
    for (const segment of relativeDirectory.split(sep)) {
      cursor = resolve(cursor, segment);
      let stat = await fs.lstat(cursor).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (stat === undefined) {
        await fs.mkdir(cursor, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
        stat = await fs.lstat(cursor);
      }
      if (stat.isSymbolicLink()) throw forbidden("Symbolic links are not writable computer targets");
      if (!stat.isDirectory()) throw badRequest("A writable file parent must be a directory");
      this.assertNotReadOnly(cursor);
    }
  }

  private assertNotReadOnly(path: string): void {
    for (const root of [...this.readOnlyRoots, ...this.writeProtectedRoots]) {
      const offset = relative(root, path);
      if (offset === "" || (!offset.startsWith(`..${sep}`) && offset !== ".." && !isAbsolute(offset))) {
        throw forbidden("Computer writes cannot modify an installed Skill package");
      }
    }
  }

  private assertContained(path: string): void {
    const offset = relative(this.workspaceRoot, path);
    if (offset === "" || (!offset.startsWith(`..${sep}`) && offset !== ".." && !isAbsolute(offset))) return;
    throw forbidden("Computer path escapes the configured workspace root");
  }
}

/** Promote control only after the command root has supplied Skill provenance. */
function commandControlSignals(content: string, allowControlSignals: boolean): readonly HumanLoopControlSignal[] | undefined {
  if (!allowControlSignals) return undefined;
  const parsed = parseJsonRecord(content);
  const signal = createHumanLoopControlSignal(parsed?.humanLoopRequirement);
  return signal === undefined ? undefined : [signal];
}

function parseJsonRecord(value: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(value);
    return isPlainRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function extractStdoutEvidenceReceipt(content: string): Record<string, unknown> | undefined {
  const parsed = parseJsonRecord(content);
  return parsed === undefined ? undefined : extractEvidenceReceipt(parsed);
}

function extractEvidenceReceipt(record: Record<string, unknown>): Record<string, unknown> | undefined {
  const receipt = isPlainRecord(record.evidenceReceipt) ? record.evidenceReceipt : undefined;
  if (receipt?.schema !== "agentloop.toolEvidenceReceipt/v1") return undefined;
  if (!isPlainRecord(receipt.evidenceKinds)) return undefined;
  return receipt;
}

/**
 * This is intentionally a neutral data-transformation envelope. Runtime owns
 * source hashes and only matches the declared input paths; it does not accept
 * caller-supplied hashes as authority or interpret the facts/domain method.
 */
function parseCommandComputationArtifact(
  content: string,
  inputs: readonly CapturedCommandComputationInput[],
): CommandComputationArtifact | undefined {
  const observed = parseCommandComputationObservation(content);
  if (observed === undefined || !samePaths(observed.inputRefs, inputs.map((item) => item.path))) return undefined;
  return observed;
}

function parseCommandComputationObservation(content: string): CommandComputationObservation | undefined {
  const artifact = parseJsonRecord(content);
  if (artifact?.schema !== "agentloop.commandComputation/v1") return undefined;
  const inputRefs = Array.isArray(artifact.inputRefs)
    && artifact.inputRefs.every((item) => isPlainRecord(item) && typeof item.path === "string" && item.path.trim().length > 0)
    ? artifact.inputRefs.map((item) => String((item as Record<string, unknown>).path))
    : undefined;
  if (inputRefs === undefined) return undefined;
  const facts = isPlainRecord(artifact.facts) && Object.keys(artifact.facts).length > 0
    ? artifact.facts
    : undefined;
  if (facts === undefined) return undefined;
  const caveats = artifact.caveats === undefined
    ? []
    : Array.isArray(artifact.caveats) && artifact.caveats.every((item) => typeof item === "string" && item.trim().length > 0)
      ? artifact.caveats.map((item) => item.trim())
      : undefined;
  return caveats === undefined ? undefined : { inputRefs, facts, caveats };
}

function samePaths(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((path, index) => path === right[index]);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFileAlreadyExistsError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "EEXIST";
}

function inspectWrittenText(content: string): WrittenFileInspection {
  const lines = splitTextLines(content);
  const outline = lines
    .map((line, index) => ({ line: index + 1, text: line.trim() }))
    .filter((entry) => /^#{1,6}\s+\S/.test(entry.text))
    .slice(0, WRITTEN_FILE_OUTLINE_LIMIT);
  const outlineCount = lines.reduce((count, line) => count + (/^#{1,6}\s+\S/.test(line.trim()) ? 1 : 0), 0);
  return {
    sha256: createHash("sha256").update(content).digest("hex"),
    characters: content.length,
    totalLines: lines.length,
    outline,
    outlineTruncated: outlineCount > outline.length,
    sampleRanges: writtenFileSampleRanges(lines),
    tail: { characterOffset: Math.max(0, content.length - 800), content: content.slice(-800) },
  };
}

function splitTextLines(content: string): string[] {
  if (content.length === 0) return [];
  const lines = content.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function linesEqual(actual: readonly string[], expected: readonly string[]): boolean {
  return actual.length === expected.length && actual.every((line, index) => line === expected[index]);
}

function writtenFileSampleRanges(lines: readonly string[]): WrittenFileSampleRange[] {
  if (lines.length === 0) return [];
  const ranges = [
    { start: 1, end: Math.min(lines.length, WRITTEN_FILE_SAMPLE_EDGE_LINES) },
    { start: Math.max(1, lines.length - WRITTEN_FILE_SAMPLE_EDGE_LINES + 1), end: lines.length },
  ];
  const merged: Array<{ start: number; end: number }> = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous !== undefined && range.start <= previous.end + 1) {
      previous.end = Math.max(previous.end, range.end);
    } else {
      merged.push(range);
    }
  }
  return merged.map((range) => {
    const raw = lines.slice(range.start - 1, range.end).join("\n");
    const truncated = raw.length > WRITTEN_FILE_SAMPLE_RANGE_CHAR_LIMIT;
    return {
      startLine: range.start,
      endLine: range.end,
      content: truncated ? raw.slice(0, WRITTEN_FILE_SAMPLE_RANGE_CHAR_LIMIT) : raw,
      truncated,
    };
  });
}

function extractTextEvidenceFact(path: string, content: string, truncated: boolean): TextEvidenceFact {
  const lines = splitTextLines(content);
  const outline = lines
    .map((line, index) => ({ line: index + 1, text: line.trim() }))
    .filter((entry) => /^#{1,6}\s+\S/u.test(entry.text))
    .slice(0, 24);
  const title = outline[0]?.text.replace(/^#{1,6}\s+/u, "");
  return {
    path,
    ...(title === undefined ? {} : { title }),
    outline,
    fields: extractLabelFields(lines),
    sections: extractLabelSections(lines),
    excerpt: compactEvidenceExcerpt(content),
    truncated,
  };
}

function extractLabelFields(lines: readonly string[]): Array<{ readonly name: string; readonly value: string }> {
  const fields: Array<{ name: string; value: string }> = [];
  for (const raw of lines.slice(0, 80)) {
    const line = raw.trim();
    const match = /^([^:：#\n]{1,40})[:：]\s*(\S.{0,800})$/u.exec(line);
    if (match === null) continue;
    fields.push({ name: match[1].trim(), value: match[2].trim() });
    if (fields.length >= 12) break;
  }
  return fields;
}

function extractLabelSections(lines: readonly string[]): Array<{ readonly name: string; readonly value: string }> {
  const sections: Array<{ name: string; value: string }> = [];
  let active: { name: string; lines: string[] } | undefined;
  const flush = (): void => {
    if (active === undefined) return;
    const value = active.lines.join("\n").trim();
    if (value.length > 0) {
      sections.push({ name: active.name, value: value.length > 1_200 ? `${value.slice(0, 1_200)}\n[section truncated]` : value });
    }
    active = undefined;
  };
  for (const raw of lines.slice(0, 160)) {
    const line = raw.trim();
    const standalone = /^([^:：#\n]{1,40})[:：]\s*$/u.exec(line);
    const inline = /^([^:：#\n]{1,40})[:：]\s*(\S.*)$/u.exec(line);
    if (standalone !== null) {
      flush();
      active = { name: standalone[1].trim(), lines: [] };
      continue;
    }
    if (inline !== null) {
      flush();
      sections.push({
        name: inline[1].trim(),
        value: inline[2].trim().slice(0, 1_200),
      });
      continue;
    }
    if (active !== undefined) active.lines.push(raw);
    if (sections.length >= 12) break;
  }
  flush();
  return sections.slice(0, 12);
}

function compactEvidenceExcerpt(content: string): string {
  const normalized = content
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
  return normalized.length <= 1_200 ? normalized : `${normalized.slice(0, 1_200)}\n[excerpt truncated]`;
}

function readFileResolutionMetadata(
  resolvedFile: ResolvedReadableFile,
): { readonly resolvedPath?: string; readonly requestedPath?: string } {
  return resolvedFile.requestedPath === undefined
    ? {}
    : { requestedPath: resolvedFile.requestedPath, resolvedPath: resolvedFile.workspacePath };
}

function displayPathWithinRoot(absolutePath: string, root: string, displayRoot: string): string {
  const rel = relative(root, absolutePath).split(sep).join("/") || ".";
  if (displayRoot === ".") return rel;
  return rel === "." ? displayRoot : `${displayRoot}/${rel}`;
}

function projectSearchPath(absolutePath: string, workspaceRoot: string, projection?: SearchPathProjection): string {
  if (projection !== undefined && isInsideRoot(absolutePath, projection.root)) {
    return displayPathWithinRoot(absolutePath, projection.root, projection.displayRoot);
  }
  return relative(workspaceRoot, absolutePath).split(sep).join("/") || ".";
}

function normalizeReadLineRanges(ranges: readonly ReadLineRange[]): NormalizedReadLineRange[] {
  if (ranges.length === 0 || ranges.length > READ_RANGE_MAX_RANGES) {
    throw badRequest(`ranges must contain between 1 and ${READ_RANGE_MAX_RANGES} entries`);
  }
  return ranges.map((range, index) => {
    if (!Number.isSafeInteger(range.offset) || range.offset < 1) {
      throw badRequest(`ranges[${index}].offset must be a positive integer`);
    }
    const limit = range.limit ?? READ_RANGE_DEFAULT_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > READ_RANGE_MAX_LIMIT) {
      throw badRequest(`ranges[${index}].limit must be an integer between 1 and ${READ_RANGE_MAX_LIMIT}`);
    }
    return { offset: range.offset, limit };
  });
}

async function readLineRanges(
  path: string,
  ranges: readonly NormalizedReadLineRange[],
): Promise<{ ranges: ReadFileRangeResult[]; totalLines: number; readSha256: string; bytes: number }> {
  const collected = ranges.map((range) => ({
    range,
    lines: [] as string[],
  }));
  let lineNumber = 0;
  const hash = createHash("sha256");
  const stream = createReadStream(path);
  let bytes = 0;
  stream.on("data", chunk => { hash.update(chunk); bytes += chunk.length; });
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      lineNumber += 1;
      for (const item of collected) {
        const start = item.range.offset;
        const end = item.range.offset + item.range.limit - 1;
        if (lineNumber >= start && lineNumber <= end) item.lines.push(line);
      }
    }
  } finally {
    reader.close();
    stream.destroy();
  }
  if (lineNumber === 0) throw badRequest("file has no readable lines");
  const result = collected.map(({ range, lines }, index) => {
    if (range.offset > lineNumber) {
      throw badRequest(`ranges[${index}].offset ${range.offset} is beyond the file line count (${lineNumber})`);
    }
    const endLine = Math.min(lineNumber, range.offset + range.limit - 1);
    const nextOffset = endLine < lineNumber ? endLine + 1 : undefined;
    return {
      offset: range.offset,
      limit: range.limit,
      startLine: range.offset,
      endLine,
      content: lines.join("\n"),
      truncated: nextOffset !== undefined,
      ...(nextOffset === undefined ? {} : { nextOffset }),
    };
  });
  return { ranges: result, totalLines: lineNumber, readSha256: hash.digest("hex"), bytes };
}

function formatReadRangeContent(path: string, ranges: readonly ReadFileRangeResult[]): string {
  if (ranges.length === 1) {
    const range = ranges[0];
    return range.content + (range.nextOffset === undefined
      ? ""
      : `\n[More readable content available. Use offset=${range.nextOffset} to continue.]`);
  }
  return ranges.map((range) => {
    const marker = range.nextOffset === undefined
      ? ""
      : `\n[More readable content available after this range. Use offset=${range.nextOffset} to continue.]`;
    return `--- ${path} lines ${range.startLine}-${range.endLine} ---\n${range.content}${marker}`;
  }).join("\n\n");
}

function isBareFilename(path: string): boolean {
  return path.length > 0
    && path === path.trim()
    && path !== "."
    && path !== ".."
    && !path.includes("/")
    && !path.includes("\\")
    && basename(path) === path;
}

function interpreterEntryPointMismatch(command: string, args: readonly string[]): string | undefined {
  if (!isSourceFileInterpreter(command)) return undefined;
  if (args.some((arg) => arg === "-" || arg === "-c" || arg === "-m")) return undefined;

  const entryPoint = args.find((arg) => isPotentialEntrypointPath(arg));
  if (entryPoint === undefined) return undefined;

  const extension = extname(entryPoint).toLowerCase();
  if (!DATA_ARTIFACT_EXTENSIONS.has(extension)) return undefined;

  return [
    `${command} cannot use ${entryPoint} as its entry point`,
    "use a source file or inline code instead of a structured data artifact",
  ].join("; ");
}

function isSourceFileInterpreter(command: string): boolean {
  return (
    /^python(?:\d+(?:\.\d+)*)?$/u.test(command)
    || /^pypy(?:\d+(?:\.\d+)*)?$/u.test(command)
    || command === "node"
    || command === "nodejs"
    || command === "deno"
    || command === "ruby"
    || command === "perl"
    || command === "php"
    || command === "sh"
    || command === "bash"
    || command === "zsh"
    || command === "ksh"
    || command === "fish"
  );
}

function isPotentialEntrypointPath(value: string): boolean {
  return value.startsWith(".")
    || value.startsWith("@")
    || value.includes("/")
    || value.includes("\\")
    || extname(value) !== "";
}

const DATA_ARTIFACT_EXTENSIONS = new Set([
  ".csv",
  ".doc",
  ".docx",
  ".htm",
  ".html",
  ".jpeg",
  ".jpg",
  ".json",
  ".md",
  ".pdf",
  ".png",
  ".pptx",
  ".tsv",
  ".txt",
  ".webp",
  ".xlsx",
  ".xls",
  ".yaml",
  ".yml",
]);

function directoryPriority(workspacePath: string): number {
  const directories = workspacePath.split("/").slice(0, -1).map((segment) => segment.toLowerCase());
  let best: number = BASENAME_LOOKUP_DIRECTORY_PRIORITY.length;
  for (const directory of directories) {
    const index = BASENAME_LOOKUP_DIRECTORY_PRIORITY.indexOf(
      directory as (typeof BASENAME_LOOKUP_DIRECTORY_PRIORITY)[number],
    );
    if (index !== -1) best = Math.min(best, index);
  }
  return best;
}

function pathDepth(workspacePath: string): number {
  return Math.max(0, workspacePath.split("/").length - 1);
}

function compareLocatedReadableFiles(left: LocatedReadableFile, right: LocatedReadableFile): number {
  return left.directoryPriority - right.directoryPriority
    || left.depth - right.depth
    || left.workspacePath.localeCompare(right.workspacePath);
}

async function summarizeFileChanges(
  workspaceRoot: string,
  before: { readonly files: ReadonlyMap<string, CommandFileSnapshotEntry>; readonly truncated: boolean },
  after: { readonly files: ReadonlyMap<string, CommandFileSnapshotEntry>; readonly truncated: boolean },
): Promise<{ readonly changes: CommandFileChange[]; readonly truncated: boolean }> {
  const changes: CommandFileChange[] = [];
  let truncated = before.truncated || after.truncated;
  const push = (change: CommandFileChange): void => {
    if (changes.length >= COMMAND_FILE_CHANGE_RESULT_LIMIT) {
      truncated = true;
      return;
    }
    changes.push(change);
  };
  const presentChanges: Array<{ readonly path: string; readonly changeType: "created" | "modified"; readonly bytes: number }> = [];
  for (const [path, next] of after.files) {
    const prior = before.files.get(path);
    if (prior === undefined) {
      presentChanges.push({ path, changeType: "created", bytes: next.size });
    } else if (prior.size !== next.size || prior.mtimeMs !== next.mtimeMs) {
      presentChanges.push({ path, changeType: "modified", bytes: next.size });
    }
  }
  for (const change of presentChanges) {
    // Hash only the bounded, observed delta rather than every workspace file.
    // This makes the command receipt an immutable artifact identity without
    // turning normal command setup into a whole-workspace content scan.
    const sha256 = await sha256File(resolve(workspaceRoot, change.path));
    push({ ...change, sha256 });
  }
  for (const path of before.files.keys()) {
    if (!after.files.has(path)) push({ path, changeType: "deleted" });
  }
  return {
    changes: changes.sort((left, right) => left.path.localeCompare(right.path)),
    truncated,
  };
}

function commandRootEnvironment(roots: readonly CommandRootMount[]): Record<string, string> {
  return Object.fromEntries(roots.filter(root => root.executionAccess !== "references-only")
    .filter((root) => root.id.startsWith("@skills/"))
    .map((root) => [commandRootEnvironmentName(root.id), root.path]));
}

function commandRootEnvironmentName(id: string): string {
  const [kind, name] = id.replace(/^@/u, "").split("/", 2);
  const normalized = (name ?? "ROOT").replace(/[^A-Za-z0-9]+/gu, "_").replace(/^_+|_+$/gu, "").toUpperCase() || "ROOT";
  return kind === "skills"
    ? `AGENTLOOP_SKILL_ROOT_${normalized}`
    : `AGENTLOOP_VISIBLE_ROOT_${normalized}`;
}

function assertInsideRoot(candidate: string, root: string, label: string): void {
  if (isInsideRoot(candidate, root)) return;
  throw forbidden(`${label} path escapes its authorized root`);
}

function isInsideRoot(candidate: string, root: string): boolean {
  const offset = relative(root, candidate);
  return offset === "" || (!offset.startsWith(`..${sep}`) && offset !== ".." && !isAbsolute(offset));
}

/** Inspect Node inline source as source, not as a shell argv/path string.
 * Acorn discards comments and identifies regex literals, while decoded strings
 * and template quasis (including interpolated expressions) remain checked.
 * Other interpreters and ordinary argv keep the existing conservative scan.
 */
function commandArgumentPathInputs(executable: string, args: readonly string[]): string[] {
  if (executable !== "node" && executable !== "nodejs") return [...args];
  const result: string[] = [];
  let optionsEnded = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (optionsEnded || argument === "--") {
      optionsEnded = true;
      result.push(argument);
      continue;
    }
    const separate = ["-e", "--eval", "-p", "--print"].includes(argument);
    const attached = /^(?:--eval|--print)=(.*)$/su.exec(argument);
    if (!separate && !attached) {
      if (!argument.startsWith("-")) optionsEnded = true;
      result.push(argument);
      continue;
    }
    const source = attached?.[1] ?? args[++index];
    if (source === undefined) { result.push(argument); continue; }
    optionsEnded = true;
    try {
      const literals: string[] = [];
      for (const token of tokenizer(source, { ecmaVersion: "latest", allowHashBang: true })) {
        const value: unknown = (token as { readonly value?: unknown }).value;
        if ((token.type.label === "string" || token.type.label === "template") && typeof value === "string") {
          // Preserve literal contents for path checks. A leading blank marks
          // embedded text rather than a complete absolute-path argv element.
          literals.push(` ${value}`);
        }
      }
      result.push(...literals);
    } catch {
      // Unknown or invalid source must not silently lose path checks. Node
      // still owns syntax validation and its original diagnostic/exit status.
      result.push(source);
    }
  }
  return result;
}

function absolutePathCandidates(value: string): string[] {
  // A complete argv element is one path even when it contains spaces. Scan
  // embedded paths only for arguments that are not themselves absolute paths.
  if (isAbsolute(value)) return [value];
  const candidates: string[] = [];
  // '<' introduces markup, not a filesystem argument (e.g. </h1>).
  // Quoted paths inside source remain checked, including '/etc/passwd'.
  const pattern = /(?:^|[\s"'=([{,])((?:\/[^\s"'`<>|;&),\]}]+)+)/gu;
  for (const match of value.matchAll(pattern)) {
    const candidate = match[1]?.replace(/[.:]+$/u, "");
    if (candidate === undefined || candidate === "/" || candidate === "/*" || candidate.startsWith("//")) continue;
    candidates.push(candidate);
  }
  return candidates;
}

function relativePathEscapeCandidates(value: string): string[] {
  const candidates: string[] = [];
  for (const token of value.split(/[\s"'`<>|;&(),\[\]{}]+/u)) {
    const candidate = token.replace(/[.:]+$/u, "").replace(/\\/g, "/");
    if (candidate === "" || isAbsolute(candidate) || candidate.includes("://")) continue;
    if (
      candidate === ".."
      || candidate.startsWith("../")
      || candidate.startsWith("./../")
      || candidate.includes("/../")
      || candidate.endsWith("/..")
    ) {
      candidates.push(candidate);
    }
  }
  return candidates;
}

function globMatcher(pattern: string): (path: string) => boolean {
  const normalized = pattern.replace(/\\/g, "/");
  const expression = globToRegExp(normalized);
  return (path) => expression.test(path.replace(/\\/g, "/"));
}

function globToRegExp(pattern: string): RegExp {
  let source = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === "*") {
      if (pattern[index + 1] === "*") {
        index += 1;
        if (pattern[index + 1] === "/") {
          index += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (character === "?") {
      source += "[^/]";
    } else {
      source += escapeRegExp(character);
    }
  }
  source += "$";
  return new RegExp(source);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Parse one ripgrep `--json` line into a workspace-relative match. JSON output
 * keeps the path, line number and line text in distinct fields, so neither a
 * Windows drive letter nor a `:` inside a path/text can corrupt the parse.
 */
export function parseRgJsonLine(
  line: string,
  workspaceRoot: string,
  projection?: SearchPathProjection,
): SearchMatch | undefined {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (record === null || typeof record !== "object" || Array.isArray(record)) return undefined;
  const object = record as Record<string, unknown>;
  if (object.type !== "match") return undefined;
  const data = object.data as Record<string, unknown> | undefined;
  const path = (data?.path as Record<string, unknown> | undefined)?.text;
  const lineNumber = data?.line_number;
  if (typeof path !== "string" || !Number.isSafeInteger(lineNumber) || (lineNumber as number) < 1) return undefined;
  const rawText = (data?.lines as Record<string, unknown> | undefined)?.text;
  const text = typeof rawText === "string" ? rawText.replace(/\r?\n$/, "") : "";
  return {
    path: projectSearchPath(path, workspaceRoot, projection),
    line: lineNumber as number,
    text: text.slice(0, 2_000),
  };
}

/**
 * Parse one grep line of the form `<root><sep><relative>:<line>:<text>`. The
 * known search root is stripped first so a Windows drive letter (or any `:` in
 * the root) is not mistaken for a field separator; the remaining relative path
 * cannot contain `:` on Windows.
 */
export function parseGrepLine(
  line: string,
  searchRoot: string,
  workspaceRoot: string,
  projectionRoot?: string,
  projectionDisplayRoot?: string,
): SearchMatch | undefined {
  let remainder = line;
  if (remainder.startsWith(searchRoot)) {
    remainder = remainder.slice(searchRoot.length).replace(/^[\\/]+/, "");
  }
  const firstColon = remainder.indexOf(":");
  if (firstColon === -1) return undefined;
  const secondColon = remainder.indexOf(":", firstColon + 1);
  if (secondColon === -1) return undefined;
  const relativePath = remainder.slice(0, firstColon);
  const lineNumber = Number(remainder.slice(firstColon + 1, secondColon));
  if (!Number.isSafeInteger(lineNumber) || lineNumber < 1) return undefined;
  const absolutePath = resolve(searchRoot, relativePath);
  const projection = projectionRoot === undefined || projectionDisplayRoot === undefined
    ? undefined
    : { root: projectionRoot, displayRoot: projectionDisplayRoot };
  return {
    path: projectSearchPath(absolutePath, workspaceRoot, projection),
    line: lineNumber,
    text: remainder.slice(secondColon + 1).slice(0, 2_000),
  };
}

/** Validate before any model-accessible command or host tool probe. */
export function validateCommandEnvironment(environment: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  return Object.freeze(Object.fromEntries(Object.entries(environment).map(([name, value]) => {
    if (!ENVIRONMENT_NAME_PATTERN.test(name)) throw new TypeError(`Trusted command environment has an invalid name: ${name}`);
    if (SENSITIVE_ENVIRONMENT_NAME_PATTERN.test(name)) throw new TypeError(`Trusted command environment must not contain sensitive variable ${name}`);
    if (typeof value !== "string" || value.includes("\0")) throw new TypeError(`Trusted command environment ${name} must be a string without NUL bytes`);
    return [name, value];
  })));
}

/** Preserve platform process essentials; trusted server environment is applied last. */
export function buildCommandEnvironment(commandEnvironment: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  if (process.env.PATH !== undefined) env.PATH = process.env.PATH;
  else if (process.platform !== "win32") env.PATH = "/usr/bin:/bin";
  if (process.platform === "win32") {
    if (process.env.TEMP !== undefined) env.TEMP = process.env.TEMP;
    if (process.env.TMP !== undefined) env.TMP = process.env.TMP;
    if (process.env.SystemRoot !== undefined) env.SystemRoot = process.env.SystemRoot;
  } else {
    env.LANG = process.env.LANG ?? "C.UTF-8";
    env.LC_ALL = process.env.LC_ALL ?? "C.UTF-8";
    env.TMPDIR = process.env.TMPDIR ?? tmpdir();
  }
  env.PYTHONDONTWRITEBYTECODE = "1";
  return { ...env, ...commandEnvironment };
}

function sha256File(path: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", rejectHash);
    stream.on("end", () => resolveHash(hash.digest("hex")));
  });
}

function sortSearchMatches(matches: SearchMatch[]): SearchMatch[] {
  return matches.sort((left, right) => {
    if (left.path !== right.path) return left.path < right.path ? -1 : 1;
    return left.line - right.line;
  });
}

function isTextLikePath(path: string): boolean {
  const extension = extname(path).toLowerCase();
  return extension === ""
    || [
      ".csv",
      ".json",
      ".log",
      ".md",
      ".mdx",
      ".rst",
      ".text",
      ".tsv",
      ".txt",
      ".yaml",
      ".yml",
    ].includes(extension);
}

function parseProfileFieldLine(line: string): { field: string; value: string } | undefined {
  const match = /^\s{0,3}([^:#：|<>{}\[\]`*_-][^:：\n]{0,40})\s*[:：]\s*(\S.{0,400})\s*$/u.exec(line);
  if (match === null) return undefined;
  const field = normalizeFieldProfileText(match[1]);
  const value = normalizeFieldProfileText(match[2]);
  if (field.length === 0 || value.length === 0) return undefined;
  if (/^(?:https?|file|mailto)$/iu.test(field)) return undefined;
  return { field, value };
}

function normalizeFieldProfileText(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function buildFieldHierarchy(
  values: ReadonlyMap<string, { count: number; samples: readonly string[] }>,
): { hierarchy: DirectoryFieldProfile["hierarchy"] } | undefined {
  const nodes = new Map<string, { path: string[]; count: number }>();
  for (const [value, data] of values) {
    if (!value.includes(">")) continue;
    const parts = value.split(">").map((part) => normalizeFieldProfileText(part)).filter(Boolean).slice(0, 8);
    for (let index = 0; index < parts.length; index += 1) {
      const path = parts.slice(0, index + 1);
      const key = path.join(" > ");
      const current = nodes.get(key) ?? { path, count: 0 };
      current.count += data.count;
      nodes.set(key, current);
    }
  }
  if (nodes.size === 0) return undefined;
  return {
    hierarchy: {
      delimiter: ">",
      nodes: [...nodes.values()]
        .sort((a, b) => b.count - a.count || a.path.join(" > ").localeCompare(b.path.join(" > ")))
        .slice(0, DIRECTORY_PROFILE_FIELD_HIERARCHY_LIMIT),
    },
  };
}

/** Command argv and declared evidence must resolve the same Run-relative file. */
function commandEvidencePath(path: string): string {
  return path.startsWith(`${WORKSPACE_ARGUMENT_ALIAS}/`) ? path.slice(WORKSPACE_ARGUMENT_ALIAS.length + 1) : path;
}

function assertCommandNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new AppError("CANCELLED", "Command execution was cancelled before launch", 409, {
    executionReceipt: { schema: "agentloop.commandExecutionReceipt/v1", startState: "not_started", completionState: "not_started", effectScope: "none" },
  });
}

/** Hash raw bytes; decoding is only a separate text-readability diagnostic. */
async function physicalFileIdentity(path: string): Promise<{ sha256: string; bytes: number; textReadable: boolean }> {
  const stat = await fs.stat(path);
  if (!stat.isFile()) throw badRequest("path must identify a regular file");
  const hash = createHash("sha256");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0, textReadable = true;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk); bytes += chunk.length;
    if (textReadable) {
      try { decoder.decode(chunk, { stream: true }); }
      catch { textReadable = false; }
    }
  }
  if (textReadable) { try { decoder.decode(); } catch { textReadable = false; } }
  return { sha256: hash.digest("hex"), bytes, textReadable };
}
import { selectObservationText, type ObservationInputReference } from "../runtime/observation-identity.ts";
