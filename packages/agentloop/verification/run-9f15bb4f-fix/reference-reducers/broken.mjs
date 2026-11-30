import { createHash } from "node:crypto";
import { posix } from "node:path";
import { parseJsonRecord } from "./tool-result-evidence.js";
/** Read a single canonical tool result, without reading files or interpreting model prose. */
export function normalizeWorkProductObservations(event) {
    const { evidence } = event;
    const root = parseJsonRecord(evidence.result);
    const source = {
        runId: event.runId, workspaceId: event.workspaceId, seq: event.seq, toolCallId: evidence.toolCallId,
        toolName: evidence.toolName, resultSha256: digest(evidence.result), pointer: "",
        ...(event.sequenceKind === undefined ? {} : { sequenceKind: event.sequenceKind }),
        ...(event.sequenceScope === undefined ? {} : { sequenceScope: event.sequenceScope }),
    };
    const status = operationStatus(evidence, root);
    const observations = [];
    const issues = [];
    const issue = (code, pointer) => {
        issues.push({ seq: event.seq, code, pointer });
    };
    const contentRefs = [];
    for (const key of ["stdoutRef", "stderrRef", "contentLocation"]) {
        const ref = record(root?.[key]);
        if (typeof ref?.path === "string" && hash(ref.sha256) !== undefined) {
            contentRefs.push({ path: ref.path, sha256: hash(ref.sha256), ...size(ref.bytes) });
        }
    }
    const outputBindings = ["computer_run_command", "bind_delivery_target"].includes(evidence.toolName) && Array.isArray(root?.outputBindings)
        ? root.outputBindings.flatMap((entry) => {
            const value = record(entry);
            return typeof value?.targetId === "string" && typeof value?.path === "string"
                ? [{ targetId: value.targetId, path: value.path }] : [];
        }) : undefined;
    const slots = record(root?.skillAction)?.deliveryOutputs;
    const formalOutputSets = evidence.toolName === "computer_run_command" && Array.isArray(slots) ? slots.flatMap(value => {
        const paths = record(value)?.paths;
        return Array.isArray(paths) && paths.length > 0 && paths.every(path => typeof path === "string") ? [paths] : [];
    }) : [];
    const operation = { source, status, contentRefs,
        ...(formalOutputSets.length === 0 ? {} : { formalOutputSets, formalOutputPaths: formalOutputSets.flat() }),
        ...(outputBindings === undefined ? {} : { outputBindings }) };
    if (root === undefined) {
        // Plain-text tools are valid, but they do not declare file observations.
        if (/^\s*[{[]/.test(evidence.result)) {
            try {
                JSON.parse(evidence.result);
            }
            catch {
                issue("invalid_result", "");
            }
        }
        return { operation, observations, issues };
    }
    const add = (value, pointer, kind, basis, checks = []) => {
        const path = workspacePath(value.path);
        if (path === undefined) {
            issue("invalid_path", pointer);
            return;
        }
        if ((value.bytes !== undefined && size(value.bytes).bytes === undefined)
            || (value.sha256 !== undefined && hash(value.sha256) === undefined))
            issue("invalid_metadata", pointer);
        const location = { ...source, pointer };
        observations.push({
            id: digest(JSON.stringify([location, kind, status])),
            objectId: JSON.stringify([event.workspaceId, path]), path, kind, basis,
            ...(kind === "deleted" ? {} : size(value.bytes)),
            ...(kind === "deleted" || hash(value.sha256) === undefined ? {} : { sha256: hash(value.sha256) }),
            ...(deliveryTargetId(value) === undefined ? {} : { deliveryTargetId: deliveryTargetId(value) }),
            ...(deliveryBindingStatus(root) === undefined ? {} : { deliveryBindingStatus: deliveryBindingStatus(root) }),
            operationStatus: status, source: location, checks,
        });
    };
    // This list is a transport-format adapter, not a business/extension classifier.
    // fileChanges are Runtime-observed side effects even when the operation failed.
    if (["computer_run_command", "bind_delivery_target"].includes(evidence.toolName)) {
        if (root.fileChangesTruncated === true)
            issue("incomplete_file_changes", "/fileChanges");
        const outputBindings = Array.isArray(root.outputBindings) ? root.outputBindings
            .map((value) => record(value))
            .filter((value) => value !== undefined
            && typeof value.targetId === "string" && typeof value.path === "string") : [];
        if (Array.isArray(root.fileChanges))
            root.fileChanges.forEach((value, index) => {
                const change = record(value);
                if (change !== undefined && ["created", "modified", "deleted"].includes(String(change.changeType))) {
                    const binding = outputBindings.find((candidate) => candidate.path === change.path);
                    add(binding === undefined ? change : { ...change, deliveryTargetId: binding.targetId }, `/fileChanges/${index}`, change.changeType, "file_change");
                }
                else
                    issue("invalid_metadata", `/fileChanges/${index}`);
            });
        if (status === "succeeded" && Array.isArray(root.outputArtifacts))
            root.outputArtifacts.forEach((value, index) => {
                const artifact = record(value);
                const binding = artifact === undefined ? undefined : outputBindings.find(binding => binding.path === artifact.path && binding.targetId === artifact.targetId);
                if (artifact !== undefined && binding !== undefined)
                    add({ ...artifact, deliveryTargetId: binding.targetId }, `/outputArtifacts/${index}`, "observed", "receipt");
            });
    }
    if (status === "succeeded" && evidence.toolName === "computer_write_file") {
        add(root, "", root.mode === "create" ? "created" : "modified", "file_metadata");
    }
    else if (status === "succeeded" && evidence.toolName === "computer_patch_file") {
        add({ ...record(root.after), path: root.path }, "/after", "modified", "file_metadata");
    }
    else if (status === "succeeded" && FILE_METADATA_TOOLS.has(evidence.toolName) && root.path !== undefined) {
        add(root, "", "observed", "file_metadata");
    }
    if (status === "succeeded" && ["computer_inspect_table", "computer_compute_table"].includes(evidence.toolName)) {
        const source = record(root.source);
        if (source !== undefined)
            add(source, "/source", "observed", "file_metadata");
        const resultArtifact = record(root.resultArtifact);
        if (resultArtifact !== undefined && evidence.toolName === "computer_compute_table")
            add(resultArtifact, "/resultArtifact", "observed", "file_metadata");
    }
    // A receipt remains a reference unless its originating Runtime tool actually
    // observed the file. In particular, never upgrade arbitrary command stdout.
    const receipts = [[root, ""], [record(root.artifactReceipt), "/artifactReceipt"]];
    for (const [receipt, pointer] of receipts) {
        if (receipt === undefined || !["agentloop.artifactReceipt/v1", "agentloop.artifactAcceptance/v1"].includes(String(receipt.schema)))
            continue;
        const artifact = record(receipt.artifact);
        if (artifact === undefined)
            continue;
        const trustedAcceptance = evidence.toolName === "verify_artifact_acceptance"
            && receipt.schema === "agentloop.artifactAcceptance/v1"
            && evidence.invocationStatus !== "failed" && evidence.invocationStatus !== "rejected";
        const trustedReceipt = status === "succeeded" && RECEIPT_TOOLS.has(evidence.toolName);
        const checks = trustedAcceptance && Array.isArray(receipt.checks)
            ? receipt.checks.flatMap((value) => {
                const check = record(value);
                return typeof check?.id === "string" && ["passed", "failed", "skipped_unavailable"].includes(String(check.status))
                    ? [{ id: check.id, status: String(check.status) }] : [];
            }) : [];
        add({
            ...artifact,
            ...(deliveryTargetId(receipt) === undefined && deliveryTargetId(root) === undefined
                ? {}
                : { deliveryTargetId: deliveryTargetId(receipt) ?? deliveryTargetId(root) }),
        }, `${pointer}/artifact`, trustedAcceptance || trustedReceipt ? "observed" : "referenced", "receipt", checks);
    }
    return { operation, observations, issues };
}
/**
 * Derive from the COMPLETE applicable event set, then let a future consumer
 * project it. No windowing, filesystem IO, delivery/purpose inference or writes.
 * seq is the persisted per-Run observation order, not proof of concurrent write order.
 * Other Runs/workspaces are excluded; authorized dependency merging is future work.
 */
export function deriveWorkProductObservations(input) {
    const groups = new Map();
    for (const event of input.events) {
        if (event.runId !== input.runId || event.workspaceId !== input.workspaceId)
            continue;
        if (!Number.isSafeInteger(event.seq) || event.seq < 0)
            throw new Error("Work-product events require a durable non-negative seq");
        const key = stableJson(event.evidence);
        const group = groups.get(event.seq) ?? new Map();
        group.set(key, event);
        groups.set(event.seq, group);
    }
    const operations = [];
    const observations = [];
    const issues = [];
    const conflictedSeqs = new Set();
    for (const [seq, group] of [...groups].sort(([a], [b]) => a - b)) {
        if (group.size > 1) {
            conflictedSeqs.add(seq);
            issues.push({ seq, code: "conflicting_event", pointer: "" });
        }
        for (const [, event] of [...group].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
            const normalized = normalizeWorkProductObservations(event);
            operations.push(normalized.operation);
            observations.push(...normalized.observations);
            issues.push(...normalized.issues);
        }
    }
    const byObject = new Map();
    for (const observation of observations) {
        const group = byObject.get(observation.objectId) ?? [];
        group.push(observation);
        byObject.set(observation.objectId, group);
    }
    const objects = [...byObject].map(([id, history]) => {
        const ambiguous = new Set();
        const bySeq = new Map();
        for (const item of history) {
            if (item.kind === "referenced")
                continue;
            const group = bySeq.get(item.source.seq) ?? [];
            group.push(item);
            bySeq.set(item.source.seq, group);
        }
        for (const [seq, sameEvent] of bySeq) {
            if (new Set(sameEvent.map((item) => item.sha256).filter((hash) => hash !== undefined)).size > 1
                || new Set(sameEvent.map((item) => item.bytes).filter((bytes) => bytes !== undefined)).size > 1
                || (sameEvent.some((item) => item.kind === "deleted") && sameEvent.some((item) => item.kind !== "deleted"))) {
                ambiguous.add(seq);
                issues.push({ seq, code: "conflicting_observations", pointer: id });
            }
        }
        const versions = [];
        const checks = [];
        let current;
        for (const observation of history) {
            if (conflictedSeqs.has(observation.source.seq) || ambiguous.has(observation.source.seq)) {
                current = undefined; // Retain observations, but do not invent a winner.
            }
            else if (observation.kind !== "referenced") {
                const sameContent = observation.kind === "observed" && current?.presence === "present"
                    && observation.sha256 !== undefined && observation.sha256 === current.sha256
                    && (observation.bytes === undefined || current.bytes === undefined || observation.bytes === current.bytes);
                if (sameContent) {
                    current = { ...current, ...(observation.bytes === undefined ? {} : { bytes: observation.bytes }),
                        observationIds: [...current.observationIds, observation.id] };
                    versions[versions.length - 1] = current;
                }
                else {
                    current = {
                        id: observation.id, presence: observation.kind === "deleted" ? "deleted" : "present",
                        ...(observation.bytes === undefined ? {} : { bytes: observation.bytes }),
                        ...(observation.sha256 === undefined ? {} : { sha256: observation.sha256 }),
                        observationIds: [observation.id],
                    };
                    versions.push(current);
                }
            }
            for (const check of observation.checks)
                checks.push({
                    ...check, observationId: observation.id, binding: "unknown",
                    ...(observation.sha256 !== undefined && current?.presence === "present"
                        && current.sha256 === observation.sha256 ? { versionId: current.id } : {}),
                });
        }
        return {
            id, path: history[0].path, presence: current?.presence ?? "unknown",
            ...(current === undefined ? {} : { currentVersionId: current.id }), versions,
            observationIds: history.map((observation) => observation.id),
            checks: checks.map((check) => ({ ...check, binding: check.versionId === undefined || current === undefined
                    ? "unknown" : check.versionId === current.id && current.presence === "present" ? "current" : "historical" })),
        };
    });
    return {
        schema: "agentloop.workProductObservations/v1", runId: input.runId, workspaceId: input.workspaceId,
        throughSeq: groups.size === 0 ? null : [...groups.keys()].reduce((max, seq) => Math.max(max, seq), 0),
        operations, observations, objects, issues,
    };
}
const FILE_METADATA_TOOLS = new Set(["computer_read_file", "computer_read_json", "materialize_source_file"]);
const RECEIPT_TOOLS = new Set(["computer_write_file", "computer_patch_file", "convert_artifact"]);
function deliveryTargetId(value) {
    const targetId = value?.deliveryTargetId;
    return typeof targetId === "string" && targetId.trim().length > 0 && targetId.length <= 128 ? targetId : undefined;
}
function deliveryBindingStatus(value) {
    const status = record(value?.deliveryBinding)?.status;
    return status === "omitted" || status === "support_only" || status === "partial" || status === "explicit" || status === "unknown_target"
        ? status
        : undefined;
}
function operationStatus(evidence, result) {
    if (evidence.isError || evidence.operationStatus === "failed" || evidence.invocationStatus === "failed"
        || evidence.invocationStatus === "rejected" || result?.timedOut === true || typeof result?.signal === "string"
        || [evidence.exitCode, result?.exitCode].some((code) => typeof code === "number" && code !== 0))
        return "failed";
    if (evidence.operationStatus === "succeeded" || evidence.exitCode === 0 || result?.exitCode === 0)
        return "succeeded";
    // Legacy evidence has only isError. A completed non-command tool result is observable.
    if (evidence.toolName !== "computer_run_command" && evidence.operationStatus !== "unknown")
        return "succeeded";
    return "unknown";
}
function workspacePath(value) {
    if (typeof value !== "string" || !value.trim() || value.includes("\0") || value.includes("\\")
        || value.startsWith("/") || value.startsWith("@") || /^[a-z]+:/i.test(value))
        return undefined;
    const path = posix.normalize(value);
    return path === "." || path === ".." || path.startsWith("../") ? undefined : path;
}
function record(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}
function hash(value) {
    return typeof value === "string" && /^[a-f\d]{64}$/i.test(value) ? value.toLowerCase() : undefined;
}
function size(value) {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? { bytes: value } : {};
}
function digest(value) { return createHash("sha256").update(value).digest("hex"); }
function stableJson(value) {
    if (Array.isArray(value))
        return `[${value.map(stableJson).join(",")}]`;
    const obj = record(value);
    return obj === undefined ? JSON.stringify(value) : `{${Object.keys(obj).sort().filter((key) => obj[key] !== undefined)
        .map((key) => `${JSON.stringify(key)}:${stableJson(obj[key])}`).join(",")}}`;
}
