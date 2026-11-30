# Bound Result Preparation Contract (2026-11-30)

## Failure boundary

Production Run `ae1b7dce-e7e6-43a0-a568-1fd27ad913da` ran the same installed kernel archive as release manifest 424/424. Its admitted repair leaf received three bound Result refs; the Runtime exposed `read_result` and repeatedly asked the execution model to call it. The model kept authoring and inspecting the artifact without that call. `RunService.evaluateCandidate` then rejected each candidate before semantic Assessment, while publication repeated the same model-call prerequisite. This was a workflow contract failure, not a stale deployed package.

The archived events in `data-agent/data/qa/production-release-20261130/bar-chart-internal-events.json` show that the three repair refs were command outputs from a prior leaf, not three independent facts. The latest successful computation and current artifact identity are reusable evidence; an invalid computation receipt and duplicate command observations remain audit history, not automatic mandatory inputs. Recovery selection now retains current target versions and latest valid computation provenance, and does not turn a matching path or failed diagnostic into an input dependency.

## Runtime contract

- `runtime.bound_results.prepared` records Runtime preparation with origin `runtime_input` or `assessment_evidence`, exact Run/Plan/version/Step scope, binding digest, Result identities, producer, payload version, format, integrity, windows, completeness, truncation, and source coverage. Event payloads omit content; the corresponding model context contains bounded content.
- Runtime-authorized preparation injects current bound contents before the first execution model request. It does not create a `read_result` ToolCall, ToolEvidence item, execution receipt, or model-read event.
- Explicit execution-model reads remain real `read_result` ToolCalls. Their persisted `context.history.read` origin is `execution_model_read`.
- Assessment preparation is separate from execution reads. The assessor receives independent source evidence; additional reads use the current Step grant and are recorded with origin `assessment_model_read`. Preparation/read provenance cannot be projected as an execution ToolCall.
- A candidate can enter Assessment without an execution-model read. Publication requires an approved semantic Assessment supported by integrity-checked, authorized, current-version evidence windows for every bound input. The assessor reads additional windows when a needed fact is absent; full payload consumption is not a prerequisite when the available windows already support the candidate. The publication receipt is tied to the exact candidate digest and Plan version. All authorized binding identities remain in the published Result's `inputs`.
- Stored Result completeness, upstream source coverage and sufficiency for a specific claim are separate. Truncated windows, paging offsets, JSON source ranges, unavailable refs, and integrity failures remain explicit. Assessment may read more under the same scope. Missing necessary facts or a version change prevents approval; unrelated omitted payload does not force a rejection/revision cycle.
- Physical file acceptance does not establish semantic correctness or terminal delivery. Existing current artifact versions and accepted checks remain reusable evidence; do not recreate an equivalent artifact unless the current objective, version, or acceptance evidence requires a change. Terminal delivery remains its own completion boundary.

## Compatibility and verification

The public `RuntimeContextSnapshot`, `StepEvidence`, and `SkillComplianceAssessment` additions are optional and additive. Historical assessments with no bound-result receipt remain readable; they cannot authorize publication for a newly executing Plan step with bound refs. Existing event readers tolerate additive event types and fields; `context.history.read.phase` remains stable, with additive `origin` distinguishing actual execution and assessment-model reads. No tool name or persisted Result identity changed.

The production event file is an archived read-only fixture. It proves the original authorization, tool availability, repeated pre-Assessment rejection, duplicate artifact hash and final uncommitted delivery; it does not prove a new production Run. Production remains undeployed.

See the targeted regression `packages/agentloop/tests/bound-result-preparation.test.ts` for multiple bound results, first-request injection, semantic rejection/approval, authorization and version checks, paging, truncation, JSON/text payloads, stale windows, recovery input selection, no fabricated ToolCall, and published input identity.

## Package and consumer synchronization

Both consumer workspaces now depend on `file:vendor/zhujun-agentloop-0.1.0-bound-result-dccec716b43e.tgz` (`@zhujun/agentloop@0.1.0`).

- SHA-256: `dccec716b43e96a0809e87610d6feaf3f921781be04a6f8b31fd3368b371146a`
- npm lock integrity: `sha512-e8hhQPMZ3sFqOutF4ixNOVOJFygqdnIPNBgFzRlWti9vBVtMmHsOWchs4QiXCb14xoNobsxirAj2NrOYFyYWuw==`
- A second `npm pack --json --pack-destination /tmp` reproduced the same bytes/SHA-256. Each installed package was compared against all 428 archive files; root dependency, lock resolved path and integrity agree.
- The package was built from the current workspace, including its pre-existing assessment projection changes. No unrelated source changes were reverted or included in a new Git commit. This is a reproducible archive of this workspace, not a clean-HEAD release claim.

Consumer reports: `/Users/zhujun/coding/data-agent/docs/kernel-bound-results-20261130.md` and `/Users/zhujun/coding/report-agent/docs/kernel-bound-results-20261130.md`. Package/lock/vendor are updated in both; no production deployment, push, service restart or new production Run was performed.

## Final validation

Logs are retained under `outputs/kernel-bound-results-20261130/` in this repository and each consumer.

| Scope | Actual result |
| --- | --- |
| Kernel build | passed |
| Targeted bound-result regression (latest correction) | 6/6 passed; includes correct first candidate with partial large input and same-assessment tail read |
| Kernel unit suite | 505 total, 504 passed, 1 pre-existing failure |
| Kernel integration suite | 975 total, 970 passed, 3 pre-existing failures, 2 skipped |
| Desktop | typecheck passed; 225/225 tests passed |
| Local Runtime | typecheck passed; 127/127 tests passed |
| Multi Runtime | typecheck passed; 18/18 contract tests passed |
| data-agent | typecheck passed; Node 132/132; Python gateway 269 total/13 skipped; catalog 64 total/2 skipped; no failures |
| data-agent production bar evidence replay | 3/3 passed; archived production evidence remained read-only; real local Matplotlib PNG, semantic rejection/correction, one draw/one physical check, published input identity, terminal delivery and reopen verified |
| report-agent | typecheck passed; Node 76 total/74 passed/2 skipped; Python reports+HR 34/34; HTTP 7/7 |
| report-agent real-model HR flow | completed Run `ad213227-9b11-46cd-b2e3-88ecf31d0eec`, one query, HTML terminal delivery and reopen; local synthetic HR source, not production business-source acceptance |

The four distinct failing Kernel cases were reproduced from original HEAD source in an isolated baseline: `failure-report` expects `RUN_LIMIT_EXCEEDED` instead of existing `STEP_NOT_COMPLETED`; the TiDB migration fixture expects an obsolete `information_schema.CHECK_CONSTRAINTS` query instead of `SHOW CREATE TABLE`; two planner capability fixtures reference missing local custom Skill packages. They were not hidden, skipped or rewritten for this task. The two report-agent Node skips are live TiDB/Redis migration environments; no live TiDB migration acceptance is claimed.

## Migration and remaining limits

- `StepResultCommitter(plans, results?)` remains source-compatible for unbound steps. Direct callers publishing steps with bound inputs must supply the current `RuntimeResultRepository` and a new Runtime-prepared semantic assessment. Existing saved Results and historical Runs remain readable without retroactive receipts. New/resumed execution prepares and assesses current bindings again.
- Preparation receipts persist in existing assessment `inspection_json`; no database schema migration is required. Optional types and events are additive, and existing event `phase`, Result IDs and `inputs` identities remain stable. Runtime injection proves input availability, explicit reads prove actual model Tool usage, assessment evidence proves independent evaluator access; publication requires approved claims supported by current authorized windows, not an execution Tool call or exhaustive reading of unrelated content.
- Default execution/evaluation content budgets are 24k/48k characters and shrink with model context. Exact windows and JSON escaping count toward the budget. An incomplete payload stays marked incomplete after successful publication; this cannot be presented as full consumption. If necessary facts are missing, assessment obtains authorized additional windows within budget or needs a narrower admitted dependency/staged task. A JSON pointer or partial source page does not attest full upstream coverage.
- Automatic recovery filters only automatically promoted historical observations. Explicit admitted bindings remain authoritative. In the production fixture the latest valid computation `rr_a1bfbed1-5cc8-4e38-9107-094030ab1396` is reusable; the equivalent earlier computation and invalid diagnostic remain auditable, without becoming automatic mandatory dependencies.
- File profile aliases deduplicate only the built-in `kernel.file` generic check. Hosts registering a format-specific provider retain exact profile separation. Physical acceptance remains separate from semantic Assessment and terminal delivery.
- data-agent's bar regression uses deterministic model responses over original production evidence with real Runtime, source authorization, evaluator protocol and plotting. A fresh external-model production bar Run is still unverified. Desktop installation and production business-source flows were not exercised.

## Normal-flow acceptance

The target is successful execution from prepared inputs to a correct candidate, semantic approval and terminal delivery. Recovery is reserved for actual missing or contradictory evidence. The follow-up regression supplies multiple inputs including a 60k-character retained history payload, verifies bounded source facts in the first execution and independent assessment requests, and publishes the first correct candidate with zero repair-step assessment rejections. A separate contradictory-candidate case still rejects the false value. Both persist honest partial windows instead of claiming complete consumption. This corrects the earlier implementation's unnecessarily exhaustive payload gate, rather than making rejection/retry the normal way to obtain required context.
