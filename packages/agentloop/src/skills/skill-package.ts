import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { AppError, badRequest } from "../shared/errors.ts";
import { readSkillExecutionManifest, SKILL_EXECUTION_MANIFEST_FILE } from "./skill-execution-manifest.ts";
import {
  SKILL_AGENT_LOOP_ARTIFACT_KIND_VALUES,
  SKILL_AGENT_LOOP_EXECUTION_PROFILE_VALUES,
  SKILL_AGENT_LOOP_PRODUCED_EVIDENCE_KIND_VALUES,
  SKILL_AGENT_LOOP_QA_KIND_VALUES,
  SKILL_AGENT_LOOP_ROLE_VALUES,
  SKILL_AGENT_LOOP_SOURCE_KIND_VALUES,
} from "./agentloop-metadata.ts";
import type {
  SkillAgentLoopArtifactKind,
  SkillAgentLoopExecutionProfile,
  SkillAgentLoopProducedEvidenceKind,
  SkillAgentLoopMetadata,
  SkillAgentLoopQaKind,
  SkillAgentLoopRole,
  SkillAgentLoopSourceKind,
} from "./agentloop-metadata.ts";
import {
  declarationFromLegacyMetadata,
  parseSkillDeclarationJson,
  projectSkillAgentLoopMetadata,
  type SkillDeclaration,
  type SkillDeclarationSource,
} from "./skill-declaration.ts";

export type {
  SkillAgentLoopArtifactKind,
  SkillAgentLoopExecutionProfile,
  SkillAgentLoopProducedEvidenceKind,
  SkillAgentLoopMetadata,
  SkillAgentLoopQaKind,
  SkillAgentLoopRole,
  SkillAgentLoopSourceKind,
} from "./agentloop-metadata.ts";

const MAX_PACKAGE_FILES = 10_000;
const MAX_PACKAGE_BYTES = 256 * 1024 * 1024;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_SKILL_INSTRUCTION_BYTES = 200_000;
const PRESERVED_NON_PACKAGE_DIRECTORY_NAMES = new Set([".git", "node_modules"]);
const TRANSIENT_DIRECTORY_NAMES = new Set([
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".workbuddy",
  "__pycache__",
]);
const IGNORED_DIRECTORY_NAMES = new Set([
  ...PRESERVED_NON_PACKAGE_DIRECTORY_NAMES,
  ...TRANSIENT_DIRECTORY_NAMES,
]);
const TRANSIENT_FILE_NAMES = new Set([".DS_Store"]);
const TRANSIENT_FILE_EXTENSIONS = new Set([".pyc", ".pyo"]);
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SKILL_ROLE_VALUES = new Set<string>(SKILL_AGENT_LOOP_ROLE_VALUES);
const ARTIFACT_KIND_VALUES = new Set<string>(SKILL_AGENT_LOOP_ARTIFACT_KIND_VALUES);
const SOURCE_KIND_VALUES = new Set<string>(SKILL_AGENT_LOOP_SOURCE_KIND_VALUES);
const QA_KIND_VALUES = new Set<string>(SKILL_AGENT_LOOP_QA_KIND_VALUES);
const EXECUTION_PROFILE_VALUES = new Set<string>(SKILL_AGENT_LOOP_EXECUTION_PROFILE_VALUES);
const PRODUCED_EVIDENCE_KIND_VALUES = new Set<string>(SKILL_AGENT_LOOP_PRODUCED_EVIDENCE_KIND_VALUES);
const MAX_AGENT_LOOP_SEMANTIC_TAGS = 32;
const MAX_AGENT_LOOP_INTENT_EXAMPLES = 16;
export const SKILL_DECLARATION_FILE = "agentloop.skill.json" as const;

export interface SkillPackageInspection {
  readonly root: string;
  readonly entrypointPath: "SKILL.md";
  readonly instructions: string;
  readonly name: string;
  readonly description: string;
  readonly packageHash: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly files: readonly string[];
  readonly agentLoop?: SkillAgentLoopMetadata;
  /** Versioned sidecar declaration. Legacy frontmatter is projected here during migration. */
  readonly declaration?: SkillDeclaration;
  readonly declarationSource?: SkillDeclarationSource;
}

export async function inspectSkillPackage(directory: string): Promise<SkillPackageInspection> {
  const root = await fs.realpath(resolve(directory)).catch(() => {
    throw badRequest("Skill package directory does not exist");
  });
  const rootStat = await fs.stat(root);
  if (!rootStat.isDirectory()) throw badRequest("Skill package source must be a directory");
  await cleanTransientPackageArtifacts(root);

  const files: string[] = [];
  let totalBytes = 0;
  const visit = async (current: string): Promise<void> => {
    const entries = (await fs.readdir(current, { withFileTypes: true }))
      .sort((left, right) => left.name.localeCompare(right.name, "en"));
    for (const entry of entries) {
      if (entry.name.includes("\0")) throw invalidPackage("Skill package contains a NUL path segment");
      if (entry.isSymbolicLink()) throw invalidPackage("Skill packages must not contain symbolic links");
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORY_NAMES.has(entry.name)) continue;
        await visit(resolve(current, entry.name));
        continue;
      }
      if (!entry.isFile()) throw invalidPackage("Skill packages may contain only regular files and directories");
      const absolute = resolve(current, entry.name);
      const stat = await fs.stat(absolute);
      const packagePath = toPackagePath(root, absolute);
      if (packagePath === "SKILL.md" && stat.size > MAX_SKILL_INSTRUCTION_BYTES) {
        throw invalidPackage(`SKILL.md exceeds ${MAX_SKILL_INSTRUCTION_BYTES} bytes`);
      }
      if (stat.size > MAX_FILE_BYTES) {
        throw invalidPackage(`Skill package file exceeds ${MAX_FILE_BYTES} bytes`);
      }
      totalBytes += stat.size;
      if (totalBytes > MAX_PACKAGE_BYTES) {
        throw invalidPackage(`Skill package exceeds ${MAX_PACKAGE_BYTES} bytes`);
      }
      files.push(packagePath);
      if (files.length > MAX_PACKAGE_FILES) {
        throw invalidPackage(`Skill package contains more than ${MAX_PACKAGE_FILES} files`);
      }
    }
  };
  await visit(root);
  files.sort((left, right) => left.localeCompare(right, "en"));
  if (!files.includes("SKILL.md")) throw invalidPackage("Skill package root must contain SKILL.md");
  if (files.includes(SKILL_EXECUTION_MANIFEST_FILE)) {
    try {
      for (const executor of await readSkillExecutionManifest(root)) {
        if (!files.includes(executor.script)) throw new Error(`Missing executor script: ${executor.script}`);
      }
    } catch (error) {
      if (error instanceof AppError && error.code === "SKILL_PACKAGE_INVALID" && error.details?.reason === "skill_execution_manifest_version_unsupported") throw error;
      throw invalidPackage(`Invalid ${SKILL_EXECUTION_MANIFEST_FILE}: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }

  const hash = createHash("sha256");
  hash.update("agentloop.skillPackage/v1\0");
  for (const packagePath of files) {
    const content = await fs.readFile(resolve(root, ...packagePath.split("/")));
    hash.update("file\0");
    hash.update(packagePath);
    hash.update("\0");
    hash.update(String(content.length));
    hash.update("\0");
    hash.update(content);
    hash.update("\0");
  }

  const instructions = await fs.readFile(resolve(root, "SKILL.md"), "utf8");
  const metadata = parseSkillFrontmatter(instructions);
  const declarationPath = resolve(root, SKILL_DECLARATION_FILE);
  const declarationSource = await fs.readFile(declarationPath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw invalidPackage("Skill declaration could not be read");
  });
  let declaration: SkillDeclaration | undefined;
  try {
    declaration = declarationSource === undefined
      ? metadata.agentLoop === undefined
        ? undefined
        : declarationFromLegacyMetadata(metadata.name, metadata.description, metadata.agentLoop, files.includes("agentloop.executors.json"))
      : parseSkillDeclarationJson(declarationSource);
  } catch (error) {
    throw invalidPackage(`Invalid ${SKILL_DECLARATION_FILE}: ${error instanceof Error ? error.message : "unknown error"}`);
  }
  if (declaration !== undefined && (declaration.identity.name !== metadata.name || declaration.identity.description !== metadata.description)) {
    throw invalidPackage("Skill declaration identity does not match SKILL.md frontmatter");
  }
  if (declaration !== undefined && declarationSource !== undefined && metadata.agentLoop !== undefined) {
    const legacyProjection = declarationFromLegacyMetadata(metadata.name, metadata.description, metadata.agentLoop, files.includes("agentloop.executors.json"));
    if (JSON.stringify(projectSkillAgentLoopMetadata(declaration)) !== JSON.stringify(projectSkillAgentLoopMetadata(legacyProjection))) {
      throw invalidPackage("Skill declaration conflicts with legacy SKILL.md metadata");
    }
  }
  const projected = declaration === undefined ? metadata.agentLoop : projectSkillAgentLoopMetadata(declaration);
  return {
    root,
    entrypointPath: "SKILL.md",
    instructions,
    name: metadata.name,
    description: metadata.description,
    packageHash: hash.digest("hex"),
    fileCount: files.length,
    totalBytes,
    files,
    ...(projected === undefined ? {} : { agentLoop: projected }),
    ...(declaration === undefined ? {} : {
      declaration,
      declarationSource: declarationSource === undefined ? "legacy-frontmatter" as const : "package" as const,
    }),
  };
}

async function cleanTransientPackageArtifacts(root: string): Promise<void> {
  const visit = async (current: string): Promise<void> => {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.includes("\0")) continue;
      const target = resolve(current, entry.name);
      if (TRANSIENT_DIRECTORY_NAMES.has(entry.name)) {
        await removeTransientPackagePath(current, target);
        continue;
      }
      if (isTransientFileName(entry.name)) {
        await removeTransientPackagePath(current, target);
        continue;
      }
      if (entry.isDirectory() && !entry.isSymbolicLink() && !PRESERVED_NON_PACKAGE_DIRECTORY_NAMES.has(entry.name)) {
        await visit(target);
      }
    }
  };
  await visit(root).catch((error) => {
    throw invalidPackage(`Skill package transient cleanup failed: ${error instanceof Error ? error.message : "unknown error"}`);
  });
}

async function removeTransientPackagePath(parent: string, target: string): Promise<void> {
  await withWritableDirectory(parent, async () => {
    await makeWritableForRemoval(target);
    await fs.rm(target, { recursive: true, force: true });
  });
}

async function withWritableDirectory<T>(directory: string, operation: () => Promise<T>): Promise<T> {
  const stat = await fs.stat(directory);
  const originalMode = stat.mode & 0o777;
  const writableMode = originalMode | 0o700;
  if (writableMode !== originalMode) await fs.chmod(directory, writableMode);
  try {
    return await operation();
  } finally {
    if (writableMode !== originalMode) await fs.chmod(directory, originalMode).catch(() => undefined);
  }
}

async function makeWritableForRemoval(target: string): Promise<void> {
  const stat = await fs.lstat(target).catch(() => undefined);
  if (stat === undefined || stat.isSymbolicLink()) return;
  if (!stat.isDirectory()) return;
  await fs.chmod(target, (stat.mode & 0o777) | 0o700).catch(() => undefined);
  const entries = await fs.readdir(target, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    await makeWritableForRemoval(resolve(target, entry.name));
  }
}

function isTransientFileName(name: string): boolean {
  if (TRANSIENT_FILE_NAMES.has(name)) return true;
  return [...TRANSIENT_FILE_EXTENSIONS].some((extension) => name.endsWith(extension));
}

export async function copySkillPackage(
  inspection: SkillPackageInspection,
  destination: string,
): Promise<SkillPackageInspection> {
  const target = resolve(destination);
  await fs.mkdir(target, { recursive: false, mode: 0o700 });
  for (const packagePath of inspection.files) {
    const source = resolve(inspection.root, ...packagePath.split("/"));
    const output = resolve(target, ...packagePath.split("/"));
    await fs.mkdir(dirname(output), { recursive: true, mode: 0o700 });
    await fs.copyFile(source, output);
  }
  const copied = await inspectSkillPackage(target);
  if (copied.packageHash !== inspection.packageHash) {
    throw invalidPackage("Copied Skill package does not match its source hash");
  }
  await makeSkillPackageReadOnly(copied);
  return copied;
}

export function assertPathInside(candidate: string, allowedRoot: string, label: string): void {
  const offset = relative(allowedRoot, candidate);
  if (offset === "" || (!offset.startsWith(`..${sep}`) && offset !== ".." && !isAbsolute(offset))) return;
  throw new AppError("SKILL_PACKAGE_INVALID", `${label} is outside an allowed Skill import root`, 403);
}

export async function removeSkillPackage(directory: string): Promise<void> {
  const root = resolve(directory);
  const makeWritable = async (current: string): Promise<void> => {
    await fs.chmod(current, 0o700).catch(() => undefined);
    const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      await makeWritable(resolve(current, entry.name));
    }
  };
  await makeWritable(root);
  await fs.rm(root, { recursive: true, force: true });
}

/**
 * Reassert the filesystem-level immutability expected for a Runtime-owned
 * package copy. Directory-discovered sources remain developer-owned and are
 * never chmod'ed in place.
 */
export async function makeSkillPackageReadOnly(inspection: SkillPackageInspection): Promise<void> {
  const directories = new Set<string>([inspection.root]);
  for (const packagePath of inspection.files) {
    const absolute = resolve(inspection.root, ...packagePath.split("/"));
    await fs.chmod(absolute, 0o444);
    let cursor = dirname(absolute);
    while (cursor !== inspection.root) {
      directories.add(cursor);
      cursor = dirname(cursor);
    }
  }
  for (const directory of [...directories].sort((left, right) => right.length - left.length)) {
    await fs.chmod(directory, 0o555);
  }
}

function parseSkillFrontmatter(source: string): { name: string; description: string; agentLoop?: SkillAgentLoopMetadata } {
  const normalized = source.replaceAll("\r\n", "\n");
  const lines = normalized.split("\n");
  if (lines[0] !== "---") throw invalidPackage("SKILL.md must begin with YAML frontmatter");
  const closing = lines.indexOf("---", 1);
  if (closing < 0) throw invalidPackage("SKILL.md frontmatter is not closed");
  const values = new Map<string, string>();
  for (let index = 1; index < closing; index += 1) {
    const line = lines[index];
    const match = line.match(/^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/u);
    if (match === null) continue;
    const block = match[2].match(/^([|>])([+-])?$/u);
    if (block === null) {
      values.set(match[1], parseScalar(match[2]));
      continue;
    }
    const blockLines: string[] = [];
    let cursor = index + 1;
    while (cursor < closing) {
      const candidate = lines[cursor];
      if (candidate.length > 0 && !/^[ ]/u.test(candidate)) break;
      if (/^\t/u.test(candidate)) {
        throw invalidPackage("SKILL.md frontmatter block scalars must use spaces for indentation");
      }
      blockLines.push(candidate);
      cursor += 1;
    }
    if (blockLines.every((item) => item.trim().length === 0)) {
      throw invalidPackage(`SKILL.md frontmatter ${match[1]} block scalar is empty`);
    }
    values.set(match[1], parseBlockScalar(blockLines, block[1] as "|" | ">", block[2]));
    index = cursor - 1;
  }
  const name = values.get("name")?.trim() ?? "";
  const description = values.get("description")?.trim() ?? "";
  if (!SKILL_NAME_PATTERN.test(name) || name.length > 80) {
    throw invalidPackage("SKILL.md frontmatter name must use lowercase kebab-case and be at most 80 characters");
  }
  if (description.length === 0 || description.length > 2_000) {
    throw invalidPackage("SKILL.md frontmatter description must contain between 1 and 2000 characters");
  }
  const agentLoop = parseAgentLoopFrontmatter(lines, closing);
  return { name, description, ...(agentLoop === undefined ? {} : { agentLoop }) };
}

export function readSkillAgentLoopMetadata(source: string): SkillAgentLoopMetadata | undefined {
  const normalized = source.replaceAll("\r\n", "\n");
  const lines = normalized.split("\n");
  if (lines[0] !== "---") return undefined;
  const closing = lines.indexOf("---", 1);
  if (closing < 0) return undefined;
  return parseAgentLoopFrontmatter(lines, closing);
}

function parseAgentLoopFrontmatter(lines: readonly string[], closing: number): SkillAgentLoopMetadata | undefined {
  let start = -1;
  for (let index = 1; index < closing; index += 1) {
    if (/^agentloop:\s*$/u.test(lines[index])) {
      start = index + 1;
      break;
    }
  }
  if (start < 0) return undefined;
  const fields = new Map<string, string[]>();
  for (let index = start; index < closing;) {
    const line = lines[index];
    if (line.trim().length === 0) {
      index += 1;
      continue;
    }
    if (!line.startsWith("  ")) break;
    const match = line.match(/^  ([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/u);
    if (match === null) throw invalidPackage("agentloop Skill metadata must use two-space YAML fields");
    const key = match[1];
    const inline = match[2].trim();
    if (inline === "[]") {
      fields.set(key, []);
      index += 1;
      continue;
    }
    if (inline.length > 0) {
      throw invalidPackage(`agentloop.${key} must be a YAML list`);
    }
    const values: string[] = [];
    index += 1;
    while (index < closing) {
      const itemLine = lines[index];
      if (itemLine.trim().length === 0) {
        index += 1;
        continue;
      }
      if (!itemLine.startsWith("    - ")) break;
      values.push(parseScalar(itemLine.slice(6)));
      index += 1;
    }
    fields.set(key, values);
  }
  const roles = requireAgentLoopList(fields, "roles")
    .map((value) => parseAgentLoopRole(value));
  const artifactKinds = requireAgentLoopList(fields, "artifactKinds")
    .map((value) => parseAgentLoopArtifactKind(value));
  const sourceKinds = (fields.get("sourceKinds") ?? [])
    .map((value) => parseAgentLoopSourceKind(value));
  const qaKinds = (fields.get("qaKinds") ?? [])
    .map((value) => parseAgentLoopQaKind(value));
  const executionProfiles = (fields.get("executionProfiles") ?? [])
    .map((value) => parseAgentLoopExecutionProfile(value));
  const semanticTags = (fields.get("semanticTags") ?? [])
    .map((value) => parseAgentLoopSemanticTag(value));
  const intentExamples = (fields.get("intentExamples") ?? [])
    .map((value) => parseAgentLoopIntentExample(value));
  const producesEvidenceKinds = (fields.get("producesEvidenceKinds") ?? [])
    .map((value) => parseAgentLoopProducedEvidenceKind(value));
  const requiredSkillNames = (fields.get("requiredSkillNames") ?? [])
    .map((value) => normalizeAgentLoopSkillName(value));
  const requiredToolCapabilities = fields.get("requiredToolCapabilities") ?? [];
  const optionalToolCapabilities = fields.get("optionalToolCapabilities") ?? [];
  if (optionalToolCapabilities.some(id => id === "authorized_tool_use" || requiredToolCapabilities.includes(id))) {
    throw invalidPackage("Optional capabilities must be distinct specific methods");
  }
  for (const capabilities of [requiredToolCapabilities, optionalToolCapabilities]) {
    if (capabilities.length > 32 || capabilities.some(value =>
      value.length > 200 || !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(value))) {
      throw invalidPackage("Skill method lists must contain at most 32 capability identifiers");
    }
  }
  if (roles.length === 0) throw invalidPackage("agentloop.roles must declare at least one role");
  if (roles.includes("source_provider") && producesEvidenceKinds.length === 0) {
    throw invalidPackage("agentloop.source_provider must declare at least one producesEvidenceKinds value");
  }
  if (semanticTags.length > MAX_AGENT_LOOP_SEMANTIC_TAGS) {
    throw invalidPackage(`agentloop.semanticTags must contain at most ${MAX_AGENT_LOOP_SEMANTIC_TAGS} values`);
  }
  if (intentExamples.length > MAX_AGENT_LOOP_INTENT_EXAMPLES) {
    throw invalidPackage(`agentloop.intentExamples must contain at most ${MAX_AGENT_LOOP_INTENT_EXAMPLES} values`);
  }
  return {
    roles: unique(roles),
    artifactKinds: unique(artifactKinds),
    sourceKinds: unique(sourceKinds),
    qaKinds: unique(qaKinds),
    ...(executionProfiles.length === 0 ? {} : { executionProfiles: unique(executionProfiles) }),
    ...(semanticTags.length === 0 ? {} : { semanticTags: unique(semanticTags) }),
    ...(intentExamples.length === 0 ? {} : { intentExamples: unique(intentExamples) }),
    ...(producesEvidenceKinds.length === 0 ? {} : { producesEvidenceKinds: unique(producesEvidenceKinds) }),
    ...(requiredSkillNames.length === 0 ? {} : { requiredSkillNames: unique(requiredSkillNames) }),
    ...(optionalToolCapabilities.length === 0 ? {} : { optionalToolCapabilities: unique(optionalToolCapabilities) }),
    ...(requiredToolCapabilities.length === 0 ? {} : { requiredToolCapabilities: unique(requiredToolCapabilities) }),
  };
}

function requireAgentLoopList(fields: ReadonlyMap<string, readonly string[]>, key: string): readonly string[] {
  const value = fields.get(key);
  if (value === undefined) throw invalidPackage(`agentloop.${key} is required`);
  return value;
}

function parseAgentLoopRole(value: string): SkillAgentLoopRole {
  if (SKILL_ROLE_VALUES.has(value)) return value as SkillAgentLoopRole;
  throw invalidPackage(`agentloop.roles contains unsupported role ${value}`);
}

function parseAgentLoopArtifactKind(value: string): SkillAgentLoopArtifactKind {
  if (ARTIFACT_KIND_VALUES.has(value)) return value as SkillAgentLoopArtifactKind;
  throw invalidPackage(`agentloop.artifactKinds contains unsupported artifact kind ${value}`);
}

function parseAgentLoopSourceKind(value: string): SkillAgentLoopSourceKind {
  const normalized = normalizeAgentLoopString(value, "sourceKinds");
  if (SOURCE_KIND_VALUES.has(normalized)) return normalized as SkillAgentLoopSourceKind;
  throw invalidPackage(`agentloop.sourceKinds contains unsupported source kind ${normalized}`);
}

function parseAgentLoopQaKind(value: string): SkillAgentLoopQaKind {
  const normalized = normalizeAgentLoopString(value, "qaKinds");
  if (QA_KIND_VALUES.has(normalized)) return normalized as SkillAgentLoopQaKind;
  throw invalidPackage(`agentloop.qaKinds contains unsupported QA kind ${normalized}`);
}

function parseAgentLoopExecutionProfile(value: string): SkillAgentLoopExecutionProfile {
  if (EXECUTION_PROFILE_VALUES.has(value)) return value as SkillAgentLoopExecutionProfile;
  throw invalidPackage(`agentloop.executionProfiles contains unsupported execution profile ${value}`);
}

function parseAgentLoopSemanticTag(value: string): string {
  return normalizeAgentLoopString(value, "semanticTags");
}

function parseAgentLoopIntentExample(value: string): string {
  const normalized = value.trim().replace(/\s+/gu, " ");
  if (normalized.length === 0 || normalized.length > 500) {
    throw invalidPackage("agentloop.intentExamples values must contain between 1 and 500 characters");
  }
  return normalized;
}

function parseAgentLoopProducedEvidenceKind(value: string): SkillAgentLoopProducedEvidenceKind {
  const normalized = normalizeAgentLoopString(value, "producesEvidenceKinds");
  if (PRODUCED_EVIDENCE_KIND_VALUES.has(normalized)) return normalized as SkillAgentLoopProducedEvidenceKind;
  throw invalidPackage(`agentloop.producesEvidenceKinds contains unsupported evidence kind ${normalized}`);
}

function normalizeAgentLoopSkillName(value: string): string {
  const normalized = value.trim();
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(normalized)) {
    throw invalidPackage("agentloop.requiredSkillNames contains an invalid Skill name");
  }
  return normalized;
}

function normalizeAgentLoopString(value: string, key: string): string {
  const normalized = value.trim();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(normalized)) {
    throw invalidPackage(`agentloop.${key} contains an invalid value`);
  }
  return normalized;
}

function unique<T extends string>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

function parseBlockScalar(lines: readonly string[], style: "|" | ">", chomping: string | undefined): string {
  const nonEmptyIndents = lines
    .filter((line) => line.trim().length > 0)
    .map((line) => line.match(/^ */u)?.[0].length ?? 0);
  const indentation = Math.min(...nonEmptyIndents);
  if (indentation === 0) {
    throw invalidPackage("SKILL.md frontmatter block scalar content must be indented");
  }
  const contentLines = lines.map((line) => line.trim().length === 0 ? "" : line.slice(indentation));
  const body = style === "|" ? contentLines.join("\n") : foldBlockLines(contentLines);
  if (chomping === "-") return body.replace(/\n+$/u, "");
  if (chomping === "+") return `${body}\n`;
  return `${body.replace(/\n+$/u, "")}\n`;
}

function foldBlockLines(lines: readonly string[]): string {
  let value = "";
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    value += line;
    if (index === lines.length - 1) continue;
    value += line.length === 0 || lines[index + 1].length === 0 ? "\n" : " ";
  }
  return value;
}

function parseScalar(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === "string") return parsed;
    } catch {
      throw invalidPackage("SKILL.md contains invalid quoted frontmatter");
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  return trimmed;
}

function toPackagePath(root: string, absolute: string): string {
  const value = relative(root, absolute);
  if (value === "" || value.startsWith(`..${sep}`) || value === "..") {
    throw invalidPackage("Skill package traversal escaped its root");
  }
  return value.split(sep).join("/");
}

function invalidPackage(message: string): AppError {
  return new AppError("SKILL_PACKAGE_INVALID", message, 422);
}
