# @zhujun/agentloop (kernel)

Goal-driven single-agent runtime kernel for professional AI agents. This package
is a **headless library**: it ships the planning/runtime/storage/tool
engine and exposes it through the `@zhujun/agentloop` entry point only.

- Identity is an opaque `userId` string; bring your own authentication.
- Persistence goes through injectable connections/stores (SQLite default).
- HTTP application routing is host-owned; `streamRuntimeRun` supplies the shared durable SSE transport. See `apps/agentloop-desktop` for the Desktop host and
  `apps/agentloop-multi-runtime` for the multi-runtime application.
- Bundled Skills live in `@zhujun/agentloop-skills`.

Execution owns local correction from committed receipts, including empty results,
input rejection and quarantined operations. Use `request_work_transition` for
method-set changes or graph changes through the regular v2 Planner. The independent
`ModelRecoveryPlanner`, `RecoveryPlanner` and `RecoveryPlannerFactory` APIs and
`RunService.recoveryPlannerFactory` option have retired; old JavaScript options
fail explicitly. `recoveryForRun`, `advanceRecovery` and `resumeRecovery` remain
technical checkpoint APIs and never authorize blind tool replay. Historical
records remain readable; uncommitted old business proposals are rejected.
See [migration and verification](../../docs/verification/execution-owned-recovery/20261231/README.md).

Tools may opt into the versioned output protocol without changing their existing
payload fields. Import `defineToolOutput` and add `toolOutput` alongside those
fields (for MCP, inside `structuredContent`):

```ts
toolOutput: defineToolOutput({
  operation: { status: "succeeded" },
  content: { completeness: "partial", scope: { selection: "current-page" } },
  continuation: { state: "ready", actions: [{ name: "next_page", arguments: { cursor } }] },
})
```

Runtime exposes `ToolReceipt` using the existing Action/Result identity. Operation
success, content completeness and task acceptance are independent. Domain data
belongs in namespaced extensions; continuations never grant access or execute
automatically. Legacy tools keep their output format and minimal operation outcome.

New model planning defaults to `agentloop.planDraft/v2`. A v2 leaf declares
its objective, owned targets and any concrete inputs it needs. When the current
planning view lists `directDeliveryTargetIds`, a production or delivery leaf
owning only listed targets can omit `execution` for ordinary delivery from
supplied context. Source acquisition, prior-product reuse, edits, and required
Skills retain explicit method selection. An explicit `conversation` method
keeps its conversation-only meaning.

Deterministic hosts can pass a `PlanDraftV2Input` to `compilePlanDraft(draft, task)`.
The compiler checks the same current target, resolved intent and capability
conditions. Standalone `PLAN_DRAFT_V2_SCHEMA` and `PlanDraftV2` continue to
describe drafts with fully specified methods.
Admission checks references and permissions and binds the execution contract.

Intent uses `clarify_goal` for an ambiguous outcome or object, an explicit
confirmation or missing user-designated originals. Runtime prepares the answer
form. Planning uses `request_planning_input` for missing production inputs,
decisions or consent. Both create a durable HIL request
and `run.waiting_user` before admission, without a placeholder Plan or Step.
Answered requests resume the same Run; `source_files` controls upload real files
and bind only validated owner/conversation-scoped identities. Available retrieval
capabilities do not make inputs mandatory, and model knowledge cannot replace
specified objects or required external evidence. Minimum source provenance is
derived from a selected source method; it need not be repeated in `receipts`.
See [implementation and verification](../../docs/task-prerequisite-planning-v2-results-20261212.md).
Execution `request_human_loop` uses the same `source_files` upload schema and
`fileCount` normalization. Accepted uploads bind to the current Run before
continuation; legacy `file_ref` fields remain string references or paths.
See [HIL upload compatibility and verification](../../docs/hil-upload-unification-results-20261212.md).
An explicitly selected upload carries a source evidence obligation. A prerequisite
step publishes a Result that downstream steps consume through `dependsOn`.

Hosts migrating from `requiredFacts` should remove the field from drafts,
step proposals and recovery revisions. Preserve the original user request and
any specific acceptance criteria. Keep source identities in inputs and scope
prerequisites through dependencies. Older v1 hosts can still send an empty
array. Pending nonempty declarations require migration. Previously admitted
plans retain their persisted criteria, evidence bindings and assessment IDs.

Optional `TaskSpec.executionContexts` carries scoped, versioned host constraints
or advisory references into persisted step bindings and the read-only
`ToolExecutionContext.grant.executionContexts`. This adds no tool or data authority;
domain tools must enforce their own current authorization and semantic contracts.
Work changes bind selected Result inputs through the regular v2 Planner while inheriting
the effective user requirements; Result handoff authorization remains leaf-specific.
See the repository's `docs/data-agent-planning-recovery-adaptation-20261206.md`
and `docs/kernel-planning-recovery-implementation-results-20261206.md` for migration
and verification boundaries.

## Kernel architecture

AgentLoop combines goal-driven orchestration, evidence-driven execution and
Runtime-owned state transitions:

```text
User goal → Goal Loop / Round planning → Plan admission → Dependency scheduler
  → Step Agent Loop: current state → model → Tool → committed evidence
  → Assessment → bounded repair / recovery / next Step
  → Round Result → next Round or Terminal Committer
```

The Goal Loop keeps global goals and open gaps across Rounds. Each Plan describes
the current Round; the Step loop advances one admitted leaf at a time. Its
`loopStepFrame` identifies the current action and conditions for the next action
inside that Step. Models propose plans, operations and completion candidates;
Runtime owns authorization, commits and terminal transitions. Assessment follows
the host's configured evaluation policy. A successful Tool or an existing file
alone does not establish completion.

`RunService.assessmentMode` defaults to `"auto_approve"`; select `"model"` for
independent model assessment. New Runs persist their policy and always use the
admitted goal evaluation contract. For steps requiring file delivery, automatic
approval checks the current artifact path and non-empty content before publishing
the step result. Missing evidence goes back to the executing step for repair.
There is no legacy receipt-shape evaluator or
opt-in switch. Assessment records alone are not proof of independent semantic review.

Current context is derived from `CanonicalRunState`, committed Actions/Results
and versioned work products. `CurrentDecisionView` presents current gaps,
evidence, delivery bindings and candidate readiness; `DecisionWorkingSet` carries
bounded exact observations and provenance-checked model interpretations.
Execution, assessment and recovery consume projections of those same records.
A historical statement cannot override a later committed outcome, and a check
on old bytes cannot validate a new artifact version. Request/observation identity
uses verified producer declarations; unknown semantics remain unknown rather
than being inferred from business field names.

Tools, assessed Steps and published Run outputs share Runtime Result identities
and authorized `read_result` access. Dependency and prior-work bindings preserve
provenance across Steps, Rounds and Runs. Skill discovery exposes a catalog;
execution loads exact instructions whose active scope, installation and authority
are checked separately from historical loading. Summaries cannot authorize a
Skill, grant a Tool or accept a deliverable.

The headless engine exposes model, Tool/MCP, execution strategy, persistence,
history and archive contracts. Durable Actions, checkpoints, HIL and Steer inputs
support recovery under the existing effect/replay policy; unknown effects do not
authorize blind replay. Desktop and cloud applications supply authentication,
HTTP routing and UI around these contracts.

See the source repository's [technical overview](../../README.md#内核技术概览),
[decision working set](../../docs/KERNEL-DECISION-WORKING-SET.md) and
[observation identity contract](../../docs/kernel-context-observation-identity-20261204.md).

## Independent context compression engine

The [compression engine](src/runtime/context-compression/index.ts) runs inside
the kernel. It requires no separate service or configuration. Each phase selects
its evidence. The Runtime retains authority over grants, versions, retention,
summary commits and delivery. An internal strategy chooses among request-local
options. An identity strategy lets tests compare the original representation.

For eligible values the Runtime verifies exact reconstruction and compares
complete requests, including native messages and tools. Built-in adapters can
preview SDK conversion locally without a network call or a cache observation.
A failed or unhelpful trial retains the original representation, subject to
normal capacity checks.

A domain provider may nominate repeated metadata with `shareableValuePointers`
and call the optional `measureProjection` before deciding how many complete
results fit. Return the full logical projection. Local references have no
meaning outside the encoded block and confer no Result read access.

See the [implementation and verification notes](../../docs/context-compression-engine-results.md).

## Context projection and compaction

`ContextAssembler` first projects current evidence, committed write receipts and
large Result references, then prunes or summarizes history when capacity requires
it. Completed exchanges may leave native history only when evidence lifecycle,
authorized history access and adapter capabilities permit it. Exact current read
windows, pending calls, unknown effects and required continuation remain protected.
Canonical events and Results stay available through their original identities.

Compaction works on complete exchanges, incrementally summarizes older history
and admits the complete next invocation before committing a replacement summary,
history boundary or epoch. It accepts only a smaller usable projection; failure
preserves the previous state. Summary generation and reduction have bounded
budgets, durable attempt diagnostics and usage accounting. A summary is a
continuation aid, not an authority or a guarantee of semantic losslessness.

Input capacity includes rules, exact Skill instructions, Runtime state, Tool
schemas, retained messages and protocol continuation, with output reserve and a
safety margin deducted from the window. Planning, recovery and assessment use
their own projections and input admission; they do not inherit all execution
compaction behavior. Built-in adapters also check the final SDK/transport body
before HTTP dispatch. Estimates are heuristic, not provider tokenization.

These mechanisms do not guarantee constant input size or successful convergence
for every long task. See [compaction contracts](../../docs/RUNTIME-CONTEXT-COMPACTION.md),
[phase budgets](../../docs/phase-input-budget-results-20261205.md) and the
[known recovery budget case](../../docs/run-e3b1bb9e-context-budget-diagnosis-20261206.md).

## Prefix caching layouts

Configure `promptLayout` on `RunService` (or `AgentLoopOptions` for a direct
`runAgentLoop` call), uniformly across model profiles. For example:

```ts
const runs = new RunService({ ...options, decisions, promptLayout: "history-prefix-v1" });
```

The selected Runtime policy overrides legacy model/provider selectors, including
an explicit `"legacy"`. Old model/provider fields remain read-compatible for hosts
that have not migrated; they are no longer model editor settings. Without either
configuration, the layout is `"legacy"`.
`"stable-prefix-v1"` puts fixed rules and the current exact Skill before dynamic
state. `"history-prefix-v1"` additionally places retained chronological history
before a current Runtime system/developer tail. Both require
system/developer Runtime state. Explicit Runtime selection supplies that state
contract, including when an old model profile used user-envelope placement.

Inputs without structured prompt sections still use the complete legacy form.
Built-in recovery and Step/revision assessment paths now construct paired
content/sections and apply phase input admission; old or custom unsegmented
requests remain legacy. Invalid or mismatched sections are rejected explicitly.
Skill changes, revocation, history release and compaction can rebuild the prefix;
the layout never pins obsolete evidence or permissions. SDK encodings that lose
the privileged Runtime tail are rejected before dispatch. Verify the endpoint's
support and business workflow before enabling; cache hits do not guarantee lower
latency and still consume context capacity. Diagnostics distinguish prefix
continuity from provider-reported cache hits, and explicit zero from unreported
cache usage. Layout selection does not itself prove a cache hit. See
[provider measurements](../../docs/history-prefix-implementation-results-20261205.md)
and [Runtime configuration](../../docs/runtime-prompt-layout-configuration-results-20261205.md)
for compatibility and validation boundaries.

## Reasoning history and evidence

Tool observations have the same semantic identity whether their assistant
exchange contains reasoning or not. Native history transport is a separate
adapter contract: `completedExchangePolicy: "releasable"` allows completed
exchanges, and `reasoningHistoryPolicy: "releasable"` additionally guarantees
that reasoning-bearing completed exchanges may be released. Custom adapters
must forward both capabilities through wrappers. Missing capabilities retain
native history; they never authorize dropping pending calls or unknown effects.

The model/provider registry accepts the optional server-owned
`reasoningHistoryPolicy` (`"retain"` or `"releasable"`). Chat Completions defaults
to `"retain"`; use `"releasable"` only after verifying the endpoint's continuation
protocol. Responses without encrypted continuation can release these exchanges;
encrypted continuation requires retained history and rejects a conflicting
release setting. This setting changes neither thinking strength nor visibility
and is never sent as a provider generation parameter.

With an authorized history reader, bounded exact evidence can replace a complete
releasable exchange. Protocol-required native exchanges keep their exact tool
results without another full copy in structured context. Canonical events and
Result history remain unchanged. `context.assembled` includes bounded transport
diagnostics (retention reasons and character counts), without private reasoning.

## Delivery to baowu-super-agent

Only this directory is the integration artifact. Build and pack it with:

```sh
npm run pack:kernel
```

Bundled Skills are packaged separately with:

```sh
npm run pack:skills
```

The generated package contains the compiled kernel only; it does not contain
the Desktop App or bundled Skills. The host should install the generated
tarball (or the published `@zhujun/agentloop` package) and import only from the
package entry point:

```ts
import { AppDatabase, RunService, SkillService } from "@zhujun/agentloop";
```

The Desktop App is an independent local host. Its HTTP server, authentication,
and web UI are not part of the kernel delivery contract.

## Decision modules

Install matching versions of @zhujun/agentloop, @zhujun/agentloop-resolver-default
and @zhujun/agentloop-planner-default for the standard host. The kernel requires
explicit decisions. For a custom host, implement the public module-api/resolver
or module-api/planner contract and version its descriptor when its behavior changes.
Use `OPEN_WORK_POLICY` for ordinary tasks. Set `allowFirstAnswer` and `allowFirstMethods` independently when an application
requires a separate decision. A module with only `work_graph` in its purposes requests
the graph path. Both paths use the same Runtime authorization and admission.

Resolver modules use `resolver/v2`. In an uncommitted proposal, specify a file once
in `taskIntent.fileRequests`. Set the member's `action` to `modify` or `transform`
for an existing original, or omit it for creation. Only independent work categories
belong in the optional `operation` field. Runtime derives the file operation and
retains the canonical `agentloop.conversationTaskIntent/v1` record. Old Resolver
descriptors cannot start new decisions. Upgrade the kernel and host modules together.

## Usage

```ts
import { createDefaultResolver } from "@zhujun/agentloop-resolver-default";
import { createDefaultPlanner } from "@zhujun/agentloop-planner-default";
import {
  OPEN_WORK_POLICY,
  AppDatabase,
  LlmProviderRegistry,
  RunService,
  SkillService,
} from "@zhujun/agentloop";

const database = new AppDatabase("./data/app.db");
const skills = new SkillService(database, { skillDirectories: ["./custom-skills"] });
const providers = await LlmProviderRegistry.fromConfigFile("./llm-providers.json");
const decisions = {
  resolver: createDefaultResolver(),
  planner: createDefaultPlanner(),
  workPolicy: OPEN_WORK_POLICY,
};
const runs = new RunService({
  decisions,
  database,
  skills,
  modelFactory: (onRetry, modelKey) => providers.create(modelKey, onRetry),
  defaultModelKey: providers.defaultModelKey,
  modelKeys: providers.modelKeys(),
  workspaceRoot: "./workspace",
});
```

## Execution state and long-term history

`RuntimePersistence` owns execution commits. Redis hosts use native records and
atomically register object-versioned history updates in the same Redis Lua commit.
`RuntimeHistoryReader`, `RuntimeHistorySink` and `RuntimeHistoryOutbox` are the
separate long-term query, projection and durable retry contracts. Assemble them
with `createRuntimeHistory`; pass `RuntimeHistoryView` to host history routes.
The writer and reader have independent bounded TiDB pools. TiDB is lazy and
never participates in Run admission, tools, HIL or terminal acknowledgement.

`runtime_history_objects` stores versioned entities, partial/final Results,
Plans/Steps/revisions, deletion tombstones and verified content references.
There is no history `run_events` projection. Full process archives and immutable
artifact bytes live in `RuntimeArchiveStore`; SQL contains checksums and stable
keys. Downloads read verified content through the uniform view. File archival
and history ingestion run independently. The previous optional single-row
summary API remains deprecated for existing integrations and is not the new
history mechanism.

SQLite hosts continue using SQLite history through
`PersistenceRuntimeHistoryReader` without Redis, TiDB or another projection
worker. No automatic Redis cleanup or legacy-history migration is performed.
See the repository document `docs/RUNTIME-HISTORY-STORAGE.md` for the version,
retry, deletion, configuration and verification contracts.

## Conversation reconstruction

`executeConversation` and `startConversation` resolve the latest request against
durable conversation history before admitting a new Plan. Original Run inputs
remain available even when a provider or planning failure prevented a Plan from
being created. Historical Plans and published Results remain immutable.

The Resolver owns the semantic relation and input mode. Runtime validates
selected historical bindings; it does not infer a prior-Result dependency from
words in the request. A resolved `new_goal` with no historical input proceeds
to ordinary planning, even when historical Results are absent or the request
mentions results as part of its new deliverable. Automatic Result binding is
limited to the selected prior goal's own published Results.

A prior-work binding rejection starts model-driven intent reconstruction within
the existing three-call resolution budget. The model receives chronological
requests, prior constraints, Plan step states, failure boundaries, and published
Result/artifact candidates. It reconstructs the latest goal and output contract;
the ordinary Planner then creates a new Plan with validated input bindings.
Selecting a Result can supply its producer identity without a duplicate goal
selector. Changing delivery preserves that Result's historical time scope, while
an explicit source refresh uses the new Run clock. Execution reads full bound
Results through `read_result`, rather than treating history summaries as complete.

Reconstruction emits `conversation.turn.reconstruction_started`, followed by
`reconstruction_completed` or `reconstruction_unresolved` under the same event
prefix. An unresolved historical target becomes a tool-free clarification; it
does not authorize arbitrary prior results or suppress unrelated schema errors.
History and Plan projections disclose their bounded coverage. This mechanism
does not imply that every historical Run is present in the current context.
Clarification asks about the unresolved user decision using user-facing names
and choices. Internal name-to-identifier resolution stays in the authorized
execution workflow; a missing history binding cannot establish missing source
configuration or new business prerequisites.

## Tools in conversational replies

A `reply` delivers a conversational answer using the existing Run-authorized Tool
catalog. Conversation mode selects orchestration and delivery; it does not
remove Tools based on their effect declarations. Workspace files, visible
directories, uploaded sources, published Results, and connected services retain
the same Run authority. A `clarify` turn remains tool-free.

Tool visibility does not require invocation. The model uses Tools only as needed
for the user's requested outcome. Account and connection selection, resource
scope, dangerous-tool settings, selected Skill bindings, and execution policy
plugins still apply before operations execute. Reply mode neither grants nor
revokes these permissions. Tool effect metadata describes operations and remains
independent of replay safety and authorization.

The same Run authorization is preserved through recovery and restart. Explicit
prior-Result inputs must be consumed through `read_result`; their identities are
retained in the published answer's provenance. History summaries are not full
Result content. Replies with Tool access use semantic assessment against the
latest request and evidence rather than accepting any non-empty answer.

Model assessment receives a writing contract derived from the submitted tool
schema, with exact criterion/Skill identities and field-specific evidence rules.
Runtime supplies structure, never preapproved judgments. Invalid root envelopes
require complete resubmission; valid roots use a bounded field repair. Repeating
the same invalid draft and diagnosis stops repair without approving the candidate.
Saved legacy repair checkpoints are classified from their actual draft before
retrying. See [protocol changes and verification boundaries](../../docs/assessment-submission-protocol-results-20261205.md).

## Reading files and committed evidence

The model sees two read entries: `computer_read_file` for workspace/Skill files,
and `read_result` for authorized committed Runtime evidence. File JSON reads use
`select.kind="json"`; `computer_read_json` is no longer registered. Historical
JSON receipts remain readable through their original Result identity.

```js
computer_read_file({ path: "data.json", select: {
  kind: "json", queries: [{ pointer: "/rows", itemOffset: 0, itemCount: 50 }]
} })
computer_read_file({ path: "main.ts", select: {
  kind: "lines", startLine: 20, lineCount: 40
} })
computer_read_file({ path: "source.txt", select: {
  kind: "characters", characterOffset: 0, characterCount: 12000
} })
read_result({ resultId: "rr_00000000-0000-0000-0000-000000000123" })
```

Omit `select` for a text file read. JSON selection without `queries` returns a
profile; a query with `pointer:""` selects the root. Selector branches reject
mixed units and unknown fields. Old file line/range/character arguments remain
executable for existing calls but are absent from the advertised schema.

Copy the returned `nextRead` call for pagination (per query for JSON). File
continuations include `expectedSha256`; a changed file fails explicitly rather
than mixing pages from different versions. Direct workspace and JSON reads
retain `revisionId` for revision-bound patches. Hashes cannot replace it.
Result continuations retain the original authorized Result identity and history
view, and do not publish another Result. File source pointers and Result envelope
pointers remain separate; use the returned `resultPointer` to recover stored
query values.

## Table inspection and computation

The Runtime binds the only ready spreadsheet to `extract_source_tables`. With multiple ready spreadsheets, select a `sourceId` from the current schema.
A committed extraction supplies its table catalog directly. For unclassified
workspace JSON, `computer_read_file` accepts `select.kind="tables"` with optional
`tables: [{pointer, valuePointer?, itemOffset?, itemCount?}]` and catalog paging.
The separate inspection tool is retired. Historical results remain readable.
Runtime binds the selected version and validates its hash before computation.
When multiple tables are available, choose the advertised `tableIds` explicitly.
Selections combine rows within one result only.

Inputs may be root object arrays, arbitrary nested JSON arrays selected by pointer,
or the optional `agentloop.tableData/v1` envelope (exported as `TableDataDocument`).
The existing `visibleTableExtraction/v1` format has a structural adapter; computation
uses the common object-array contract. `valuePointer` unwraps rows such as
`{values:{...}}`. Exact field keys are preserved. Unknown documents' ordinary
fields named `complete` or `columns` have no control meaning.

```js
// Only needed for unclassified JSON files.
computer_read_file({ path: "tables.json", select: { kind: "tables" } })
// For a single bound table:
computer_compute_table({
  queries: [{ operation: "sum", field: "amount", groupBy: "category" }]
})
```

`count_distinct` counts distinct non-null scalar values. `count_rows` counts records and takes no field.
`count_non_null` counts records with a non-null field. Grouped field counts and means include `acrossAllGroups` calculated from the same filtered records.
`groupsWithoutMatchingRows` identifies observed scalar groups with no matching records for a filter. Numeric operations
use finite numbers only and report missing/null/non-numeric counts; no coercion,
rounding, joins, unit conversion or business rules are inferred. Missing requested
fields in a selected table fail explicitly. All-null numeric input returns null;
row count for empty input is zero. `maxGroups` bounds the inline response only.

`coverage.input` describes selected stored arrays and declared incompleteness,
`coverage.processing` describes processing, and `coverage.returned` describes the
inline catalog or values. None proves upstream acquisition, business correctness,
or model consumption. Complete processing may coexist with partial returned output.
`resultArtifact` pins full computed JSON and does not shadow Runtime `resultRef`.
Copy per-query `nextRead` to retrieve omitted groups. Inspection catalog paging
also returns version-pinned `nextRead`. Neither tool attests delivery or acceptance.

The retired `computer_summarize_table_artifact` and
`computer_aggregate_table_artifact` are not registered aliases. Historical receipts
remain durable evidence; callers must migrate to invoke the new contract.
Inspection belongs to `workspace_structured_artifact_read`; computation belongs to
`workspace_table_computation` and reports workspace write for its internal result
artifact. Assessment follows admitted receipt contracts rather than prose or a
particular summary schema.

## Build & test

```sh
npm run build   # tsc -> dist/ (the published artifact)
npm test        # stable Unit + SQLite Kernel contracts
npm run test:unit
npm run test:kernel
npm run test:full # extended suite; includes environment-dependent coverage
```

Artifact loop fixtures declare explicit `ArtifactTarget` objects through the
test-only `artifactProgressPolicyForTest` helper. The unused internal
`artifactStepToolProgressPolicy` convenience entry point has been retired;
target-free or format-only fixtures must not establish a parallel artifact
delivery contract. Production hosts continue to derive progress policy from
the admitted Step through `buildStepToolProgressPolicy`.

## Runtime performance diagnostics

Performance diagnostics are independent from `run_events`: they use a bounded
in-memory queue and asynchronously batch JSONL records to a local file or an
injected `RuntimePerformanceSink`. Diagnostic write failures and queue overflow
are counted and never fail a Run. Formal Runtime events are not sampled or
dropped by this feature.

Enable the default JSONL sink before constructing `RunService`:

```sh
AGENTLOOP_RUNTIME_DIAGNOSTICS_FILE=./diagnostics/runtime-performance.jsonl \
AGENTLOOP_RUNTIME_DIAGNOSTICS_CAPACITY=8192 \
AGENTLOOP_RUNTIME_DIAGNOSTICS_BATCH_SIZE=128 \
AGENTLOOP_RUNTIME_DIAGNOSTICS_FLUSH_MS=250 \
node your-runtime-host.mjs
```

Or inject a sink explicitly with `new RuntimePerformanceDiagnostics({ sink })`
and pass it as `RunService.performanceDiagnostics`. Call
`runs.closePerformanceDiagnostics()` during graceful host shutdown to flush the
queue, close the sink, and record any spans still incomplete at shutdown.

The JSONL contains correlated `runId`, `stepId`, `actionId`, `requestId`,
`toolCallId`, `spanId`, `parentSpanId`, and `transactionId` when available. SQL
records contain only a normalized template and operation; parameters, prompt
content, credentials, and business values are excluded. TiDB environment facts
retain only the endpoint host/port and database name.

Summarize one file or one Run:

```sh
node packages/agentloop/scripts/summarize-runtime-performance.mjs \
  ./diagnostics/runtime-performance.jsonl [runId]
```

`durationMs` on existing model events keeps its inclusive wall-clock meaning.
New model timing fields mark request send, response headers, first raw stream
chunk, stream end, and Runtime sink callback waits. Transport, SDK, sink, event,
and transaction spans can overlap, and sink backpressure can delay subsequent
reads; category totals and child spans must not be added to reconstruct Run
wall time or subtracted to claim a pure provider/tool/server duration. Database
SQL spans are client elapsed time including driver, pool/connection state,
network, and server round trip—not server execution time.

## Selectable Runtime execution state

`openRuntimeState({ backend: "sqlite", filename })` opens disk SQLite.
`openRuntimeState({ backend: "redis", url, namespace })` opens native versioned Redis records, indexes and ordered events, with atomic optimistic transactions and commit receipts. `RunService` and execution repositories share `RuntimePersistence`; Redis execution never uses SQLite or synchronous TiDB. Legacy `RuntimeStateConnection` remains explicitly a changeset compatibility adapter.

Redis requires healthy AOF, `appendfsync always`, and `noeviction`; connection/persistence failure does not select another engine. `RuntimeRecordMaintenance` independently archives terminal snapshots/events and optionally projects long-term summaries. No automatic TTL/pruning occurs. Large files require persistent/shared workspace storage. `RuntimeArchiveStore` exposes object-storage archive integration.

Use the explicit offline `scripts/transfer-runtime-state.mjs` from the source package for checksummed migration or archive restore. Configuration switches do not copy history. See [backend contracts, host defaults, migration and limitations](../../docs/RUNTIME-NATIVE-RECORDS-STATUS.md).

Common contracts: `npm run test:runtime-records --workspace @zhujun/agentloop`. Real Redis tests create their own AOF service, namespace and files. Performance evidence is under `verification/runtime-records`; short local benchmarks are not production capacity guarantees.

## Goal evaluation contract preview

The default delivery policy is a usable first version followed by user feedback.
Result properties remain semantic request-matching conditions; attached physical
checks prove only their recorded scope. Optional checks and rejected planner-added
quality obligations remain observations. Explicit pre-delivery checks, current
artifact identity, defects established by task/Skill evidence and execution authority remain enforced.
Verification requirements follow current Runtime target bindings, never file format
alone. See [light delivery implementation](../../docs/ARTIFACT-LIGHT-DELIVERY-IMPLEMENTATION-20261128.md)
for regression evidence and release limitations.

New Runs always pin `agentloop.goalEvaluationContract/v1`; every admitted leaf
uses that contract for physical checks and semantic assessment. Historical records
remain readable. Runs without the contract are not migrated and cannot continue
through a removed evaluator; start a new Run. This is an internal acceptance
contract, not a network protocol.

Admission binds each requested artifact check to declared ready verifier
capabilities. Runtime propagates the frozen contract digest through the grant,
receipt, assessment and final commit. Current target/version/hash bindings and
terminal byte inspection prevent another file or stale bytes from satisfying
the requirement. Blocking conditions survive recovery; an assessor cannot
silently reclassify an admitted blocking content requirement as advisory.

The unified artifact evidence entrypoint records current file identity, byte count,
readability and SHA-256. It does not validate HTML/Office/PDF/CSV/media structure,
render documents or test controls. Those checks belong to Skills. Routing labels
and file extensions are not format proof. Requested unsupported checks remain
explicitly unverified; no browser QA provider is registered by the Host by default.
Bounded untrusted contentInspection supports evidence-grounded task/Skill
assessment without certifying its content. Existing externally supplied provider
receipts retain their provenance and version binding; this change adds no new
Skill registration protocol.

See [implementation and acceptance evidence](../../docs/GOAL-EVALUATION-CONTRACT-IMPLEMENTATION-20261128.md)
for known semantic misses, model failures and remaining release conditions.

## Current decision working set

Execution derives bounded exact current evidence and the committed action frontier even when the model emits no context updates. Normal Tool calls may carry changed semantic interpretations in optional `_agentloopContext`; Runtime validates provenance and strips this metadata before execution. Equivalent reads and proven obsolete consumed file versions may leave resident history; current dependencies, large native read windows, unknown effects and provider continuation keep their own lifecycles. Full exchanges remain in the original ledger with authorized Result history access. User/HIL authority and product acceptance retain their existing owners. See [the contract](../../docs/KERNEL-DECISION-WORKING-SET.md) and [current implementation, measurements and unverified boundaries](../../docs/KERNEL-CURRENT-EVIDENCE-20261125.md).
