import { publicRegisteredArtifact, type ArtifactRegistrationService } from "./artifact-registration.ts";
import { acceptedCanonicalDelivery, type CanonicalRunState } from "./canonical-run-state.ts";
import { notFound } from "../shared/errors.ts";
import {
  collectProcessArtifacts,
  previewProcessArtifactContent,
  readProcessArtifact,
  type ProcessArtifact,
  type ProcessArtifactPreview,
} from "./process-artifacts.ts";

export interface ArtifactQueryRun {
  readonly id: string;
  readonly ownerUserId: string;
  readonly conversationId?: string;
  readonly createdAt: number;
}

export interface ArtifactQueryEvent {
  readonly seq: number;
  readonly type: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
}

/**
 * Read-only artifact reconstruction from durable Run evidence.
 * It owns no planning, execution, assessment, or terminal state transitions.
 */
export class RuntimeArtifactQueryService {
  private readonly input: {
    readonly registrations?: ArtifactRegistrationService;
    readonly run: (actorUserId: string, runId: string) => Promise<ArtifactQueryRun>;
    readonly events: (actorUserId: string, runId: string) => Promise<readonly ArtifactQueryEvent[]>;
    readonly canonicalState: (runId: string) => Promise<CanonicalRunState | undefined>;
    readonly workspaceRoot: (run: ArtifactQueryRun) => string;
  };

  constructor(input: RuntimeArtifactQueryService["input"]) {
    this.input = input;
  }

  async list(actorUserId: string, runId: string): Promise<ProcessArtifact[]> {
    const run = await this.input.run(actorUserId, runId);
    const events = await this.input.events(actorUserId, runId);
    const canonicalState = await this.input.canonicalState(runId);
    const legacy = await collectProcessArtifacts({
      runId,
      workspaceRoot: this.input.workspaceRoot(run),
      runCreatedAt: run.createdAt,
      events,
      canonicalState,
    });
    const registrations = this.input.registrations;
    if (!registrations) return legacy;
    let stored = await registrations.list(actorUserId, runId);
    // Compatibility boundary: only canonically committed legacy deliveries are
    // migrated. Generated process files never become deliveries by discovery.
    const pending = legacy.filter(item => item.role === "final" && !stored.some(saved => saved.path === item.path && saved.sha256 === item.sha256));
    if (pending.length) {
      await registrations.register({ owner: actorUserId, runId, workspaceRoot: this.input.workspaceRoot(run), files: pending.map(item => ({ path: item.path })), legacy: pending });
      stored = await registrations.list(actorUserId, runId);
    }
    const committed = canonicalState?.terminal?.status === "completed" ? Object.values(canonicalState.targets).flatMap(target => {
      const claim = acceptedCanonicalDelivery(target);
      return (claim?.artifacts ?? (claim?.artifact ? [claim.artifact] : [])).map(file => ({ file, targetId: target.targetId }));
    }) : [];
    const registered = stored.map((snapshot): ProcessArtifact => {
      const item = publicRegisteredArtifact(snapshot);
      const samePath = committed.filter(({ file }) => file.path === item.path);
      if (!samePath.length) return item;
      const targetIds = samePath.filter(({ file }) => file.sha256 === item.sha256 && file.bytes === item.bytes).map(t => t.targetId);
      const accepted = targetIds.length > 0;
      return { ...item, role: accepted ? "final" : "process", verification: {
        file: item.verification?.file ?? "unverified", result: accepted ? "accepted" : "unverified",
        delivery: accepted ? "committed" : "uncommitted", targetIds, limitations: item.verification?.limitations ?? [],
      } };
    });
    registered.sort((a, b) => Number(b.role === "final") - Number(a.role === "final"));
    return [...registered, ...legacy.filter(item => !stored.some(saved => saved.path === item.path && saved.sha256 === item.sha256))];
  }

  async read(actorUserId: string, runId: string, artifactId: string): Promise<{ artifact: ProcessArtifact; content: Buffer }> {
    await this.input.run(actorUserId, runId);
    const stored = (await this.input.registrations?.list(actorUserId, runId))?.find(item => item.id === artifactId);
    if (stored) return { artifact: publicRegisteredArtifact(stored), content: await this.input.registrations!.read(stored) };
    const artifact = (await this.list(actorUserId, runId)).find((item) => item.id === artifactId);
    if (artifact === undefined) throw notFound("Process artifact");
    const migrated = (await this.input.registrations?.list(actorUserId, runId))?.find(item => item.id === artifactId);
    if (migrated) return { artifact: publicRegisteredArtifact(migrated), content: await this.input.registrations!.read(migrated) };
    const run = await this.input.run(actorUserId, runId);
    try {
      return { artifact, content: await readProcessArtifact({ artifact, workspaceRoot: this.input.workspaceRoot(run) }) };
    } catch {
      throw notFound("Process artifact");
    }
  }

  async preview(actorUserId: string, runId: string, artifactId: string): Promise<ProcessArtifactPreview> {
    const { artifact, content } = await this.read(actorUserId, runId, artifactId);
    return previewProcessArtifactContent(artifact, content);
  }
}
