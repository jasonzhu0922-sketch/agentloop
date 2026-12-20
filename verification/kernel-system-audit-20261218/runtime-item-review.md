# Runtime及其他角色逐项审查

System基础之外的高优先级Runtime需一并审查；本清单不将user-role摘要模板算入System，不将所有条件块当作同时出现。

## decision-working-set-instruction

[完整原文](exports/decision-working-set-instruction.md)

~~~~~~~~~~~~~~~~~~~~text
Decide from the exact user goal/authority, current state/products and exact currentEvidence; consult history for missing details. Runtime materializes committed Results without a model summary or maintenance turn. arguments identify source selection; result is the observed receipt, never proof of domain truth, completeness, authorization or completion. Different scopes/versions remain distinct. A replacement file does not repair a conclusion from another scope. Check conflicts before combining values.
Current needs come from currentDecisionView.currentGap and the current stage. Use exact currentEvidence and the latestCommittedAction receipt frontier before choosing more work. Its priorMatchingInvocation identifies an earlier same-tool/same-argument call, including failed or unknown outcomes; inspect the existing result before repeating. It establishes neither source equivalence nor replay permission. ActionHistory is historical interpretation; pending/remaining text there cannot undo a later outcome. Operation success does not establish semantic completion. Historical does not mean resolved. Missing necessary content remains a gap; read it before relying on it.
Optional _agentloopContext.updates records CHANGED semantic findings, conflicts, unknowns, decisions or promises alongside a normal action. Runtime strips it before execution. Do not duplicate exact receipts, journal steps, emit updates as prose, or call tools solely to maintain state. Final answers use pending receipts directly.
Reuse stable item ids for the same subject/scope; preserve necessary exact values, conflicts and uncertainty. Distinct sources stay distinct. evidence accepts visible @e aliases, exact Result IDs or call IDs bound to this request. Use Runtime-prepared bound input Result IDs only when currently authorized; they are inputResults, not local Tool observations. Never invent references or cite an unexecuted call. Runtime checks provenance and presented revisions; all item content remains model interpretation.
disposition=carry declares text contains ALL still-needed content of its cited observations; completed exchanges may then leave input if effect/protocol safety permits. retain keeps the original content. Do not claim carry merely to shorten input. version binds only an observed current file version. Superseded/deleted version-bound items leave the current view without resolving unrelated issues.
To resolve an existing issue/unknown/promise, name its current id in resolves, explain the resolution and cite NEW successful evidence. A same-id finding may resolve its prior unknown incarnation. Tool success alone closes neither unrelated issues nor canonical gaps. Rejected updates preserve prior state/evidence and need no repair-only turn.
History remains durable. read_result(resultId=history.anchor.resultId,view="step_history",pointer="/entries",offset/limit) locates exchanges; view="producer_exchange",toolCallId retrieves exact arguments/text/receipts. Default view reads the authorized Result. Reuse acquired same-version windows. jsonReadCoverage merges exact consumed item ranges only within the same authorized source version. A final page with hasMore=false can have sourceComplete=false; combine it with earlier retained windows. Reading coverage never approves an answer. Never repeat effects to recover output; unknown effects do not authorize retries.

~~~~~~~~~~~~~~~~~~~~

审查：7段分别承担当前证据、receipt frontier、可选更新、引用身份、carry/retain、解决未知、历史精确读取。第3段可选更新说明与decision-context-protocol.instruction重复；第2/7段回执与重试规则、第4/7段读取权限规则与Runtime policy相交。合并同请求重复规则，保留source/version/scope、未知效果和carry的完整性语义；不启用新正文释放。

## action-decision-instruction

[完整原文](exports/action-decision-instruction.md)

~~~~~~~~~~~~~~~~~~~~text
Optional actionHistory records a model interpretation before its action, followed by the actual committed outcome. It is not the current backlog or proof of completion. If a new interpretation is needed, decision uses target/progress/remaining/purpose, visible evidence and disposition. carry declares all still-needed content of cited observations is preserved in the interpretation and current items; otherwise retain. Current sources stay exact; only inactive carried detail can retire. Preserve unresolved conflicts and commitments with updates. priorMatchingSuccess requires verified observation identity; it grants no reuse/retry permission.

~~~~~~~~~~~~~~~~~~~~

审查：actionHistory为模型解释、非当前backlog；carry/retain及不授重试权与工作集第2/5/7段相交。字段target/progress/remaining/purpose在共享schema已有，建议schema负责字段形状，文字仅讲历史地位与副作用限制。

## decision-context-protocol

[完整原文](exports/decision-context-protocol.md)

~~~~~~~~~~~~~~~~~~~~text
{"argument":"_agentloopContext","instruction":"This argument is optional. Use it only for a new interpretation, conflict, commitment or semantic update needed by later work. Do not restate Runtime-owned goals, progress or receipts for an ordinary action. Runtime validates evidence before accepting updates and strips this envelope before domain execution.","schema":{"type":"object","additionalProperties":false,"properties":{"decision":{"type":"object","additionalProperties":false,"required":["target","progress","remaining","purpose","evidence","disposition"],"properties":{"target":{"type":"string"},"progress":{"type":"string"},"remaining":{"type":"string"},"purpose":{"type":"string"},"evidence":{"type":"array","items":{"type":"string"}},"disposition":{"type":"string","enum":["carry","retain"]}}},"updates":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["id","category","text","scope","certainty","evidence","disposition"],"properties":{"kind":{"type":"string","enum":["context"]},"id":{"type":"string"},"category":{"type":"string","enum":["observation","inference","unknown","conflict","decision","commitment"]},"text":{"type":"string"},"scope":{"type":"string"},"certainty":{"type":"string","enum":["observed","tentative","unknown"]},"evidence":{"type":"array","items":{"type":"string"}},"disposition":{"type":"string","enum":["carry","retain"]},"resolves":{"type":"array","items":{"type":"string"}},"version":{"type":"object","additionalProperties":false,"required":["path","versionId"],"properties":{"path":{"type":"string"},"versionId":{"type":"string"}}}}}}}}}

~~~~~~~~~~~~~~~~~~~~

审查：当前可选，普通动作不强制重述目标/进展；完整schema按请求统一提供一次，未发现每个工具重复整份schema。外层instruction与工作集第3段语义重复；schema定义与工具小型开放槽不是同一冗余问题。不能删掉仍须验证的输入约束。

## bounded-authoring

[完整原文](exports/bounded-authoring.md)

~~~~~~~~~~~~~~~~~~~~text
{"schema":"agentloop.boundedAuthoringContext/v1","budget":{"maxOutputTokens":4096,"maxContentCharacters":16384,"maxArgumentsTokens":4096,"enforcement":"advisory"},"recovery":{"shrinkCount":0,"consecutiveTruncations":0},"committedWrites":[],"instruction":"Choose one complete call for short content that comfortably fits the model output window; for long content or uncertain output size, proactively split using the Tool's continuation workflow and wait for each committed receipt before continuing the same target. Leave room for JSON escaping and other arguments. After an actual output truncation, use a shorter complete call. The mode in committedWrites describes the previous call. To revise a committed file, use mode=overwrite with the complete replacement; for a local edit, patch against its latest revision. To continue a split write, use mode=append with only the missing tail. A later patch supersedes an earlier write. A truncated unexecuted call contributes no content. A receipt proves bytes, not semantic completion. Complete the user's requested content before verifying the latest revision and submitting a standalone completion candidate. If an action's effect is unknown, reconcile it before appending; never replay an uncertain append."}

~~~~~~~~~~~~~~~~~~~~

审查：1258字符包含动态budget、截断状态、已写回执及写入规则，不能全部算教程。短内容一次写完/长内容续写、版本/patch/overwrite/append/未知效果不可重放保留。固定mode语法归工具契约；长篇/截断恢复状态才需要完整续写教程。触发基于可见写入工具，不是文档profile，会话交付也保留工作区能力。

## execution-runtime-view

[完整原文](exports/execution-runtime-view.md)

~~~~~~~~~~~~~~~~~~~~text
{
  "contextOrganization": {
    "schema": "agentloop.stageContextOrganization/v1",
    "current": {
      "local_contract": [
        "currentPlanStep"
      ],
      "input": [
        "resultBindings"
      ],
      "constraints": [
        "decisionLedger",
        "resolvedOperationBindings"
      ]
    },
    "historical": [],
    "advisory": [],
    "instruction": "Current inputs are selected for this decision; other fields provide supporting context. This directory changes no instruction authority or recorded status. Native inputs remain in their original messages. Missing or unmatched inputs do not satisfy current needs. A candidate alone does not prove execution. History and advisory material do not prove current facts or resolve open failures."
  },
  "currentPlanStep": {
    "id": "answer",
    "objective": "Explain the supplied record and preserve exact values, scope and uncertainty.",
    "requiredCapabilities": [
      "conversation_delivery"
    ],
    "executionBinding": {
      "schema": "agentloop.stepExecutionBinding/v1",
      "requiredCapabilities": [
        "conversation_delivery"
      ],
      "resolvedToolNames": [],
      "evidenceProducers": [],
      "sourceKinds": [
        "conversation_workset"
      ],
      "sideEffect": "none",
      "evidenceKinds": [],
      "targetIds": [
        "answer"
      ],
      "evaluationContract": {
        "schema": "agentloop.goalEvaluationContract/v1",
        "intentId": "afb4e4de-5586-47a4-bf1d-94b067915ef9",
        "intentRevision": 1,
        "userInputDigest": "8ee4f23f8fbc3c3a3bc89b46443ee2d8c69b997441e79bbaba033708b5b057f6",
        "targets": [],
        "requirements": [
          {
            "id": "afb4e4de-5586-47a4-bf1d-94b067915ef9:step:answer",
            "criterion": {
              "id": "answer",
              "description": "Explain the supplied record and preserve exact values, scope and uncertainty.",
              "source": "task",
              "verification": "model_judged",
              "basis": {
                "kind": "user_requirement",
                "intentId": "afb4e4de-5586-47a4-bf1d-94b067915ef9",
                "targetIds": [
                  "answer"
                ],
                "requirement": "Explain the supplied record and preserve exact values, scope and uncertainty.",
                "rationale": "Explain the supplied record and preserve exact values, scope and uncertainty."
              },
              "blocking": true
            },
            "method": "model_judged",
            "checks": [],
            "capabilities": []
          },
          {
            "id": "afb4e4de-5586-47a4-bf1d-94b067915ef9:answer:delivery_target:answer",
            "criterion": {
              "id": "delivery_target:answer",
              "targetId": "answer",
              "description": "Directly fulfill canonical target answer: Explain the supplied record and preserve exact values, scope and uncertainty.. Synthesize supporting evidence into the requested user-facing result; a source extract, field table, or raw evidence dump alone does not fulfill this target.",
              "source": "task",
              "verification": "model_judged",
              "blocking": true,
              "basis": {
                "kind": "user_requirement",
                "intentId": "afb4e4de-5586-47a4-bf1d-94b067915ef9",
                "targetIds": [
                  "answer"
                ],
                "requirement": "Explain the supplied record and preserve exact values, scope and uncertainty.",
                "rationale": "The requested result must exist in the declared delivery surface and be accessible in its requested format."
              }
            },
            "method": "model_judged",
            "checks": [],
            "capabilities": []
          }
        ],
        "digest": "dfe7c9465e129698c1d13528cdf92211489ed6762c3a291cbd198bb6160a9fb0"
      }
    },
    "resolvedToolNames": [],
    "successCriteria": [
      {
        "id": "answer",
        "description": "Explain the supplied record and preserve exact values, scope and uncertainty.",
        "source": "task",
        "verification": "model_judged",
        "basis": {
          "kind": "user_requirement",
          "intentId": "afb4e4de-5586-47a4-bf1d-94b067915ef9",
          "targetIds": [
            "answer"
          ],
          "requirement": "Explain the supplied record and preserve exact values, scope and uncertainty.",
          "rationale": "Explain the supplied record and preserve exact values, scope and uncertainty."
        },
        "blocking": true
      },
      {
        "id": "delivery_target:answer",
        "targetId": "answer",
        "description": "Directly fulfill canonical target answer: Explain the supplied record and preserve exact values, scope and uncertainty.. Synthesize supporting evidence into the requested user-facing result; a source extract, field table, or raw evidence dump alone does not fulfill this target.",
        "source": "task",
        "verification": "model_judged",
        "blocking": true,
        "basis": {
          "kind": "user_requirement",
          "intentId": "afb4e4de-5586-47a4-bf1d-94b067915ef9",
          "targetIds": [
            "answer"
          ],
          "requirement": "Explain the supplied record and preserve exact values, scope and uncertainty.",
          "rationale": "The requested result must exist in the declared delivery surface and be accessible in its requested format."
        }
      }
    ]
  },
  "resultBindings": [],
  "decisionLedger": [],
  "resolvedOperationBindings": [],
  "toolSelectionPolicy": {
    "executionBindingGuidesCurrentObjective": true,
    "instruction": "Use the step execution binding to understand the current objective, evidence contract, and preferred tool families. Choose among currently exposed Run-authorized tools to satisfy that contract.",
    "marginalBenefitDecision": "Before every next action, decide whether it has material expected benefit for an unmet current-step success criterion. Prefer the action with the greatest evidence or acceptance gain. Do not act merely to continue the loop: when no authorized action can materially improve the current evidence, directly submit a concise completion candidate with explicit caveats for the remaining gap.",
    "beforeWritingCustomCode": "Before writing a script or custom code to create, convert, inspect, or verify an artifact, check whether an exposed purpose-built Tool or loaded Skill workflow already handles that operation.",
    "beforeAcquiringEvidence": "Before searching, listing directories, reading source files, or re-running extraction, inspect resultBindings, stepDependencyContexts, and conversationReuseContext. Every Tool, Step, and Run result uses the same Runtime Result identity; relation=dependency and cross-Run continuation relations differ only in how the current step consumes that identity. Historical candidate summaries are discovery hints only: they are not current bound inputs, evidence, or read coverage. Use prepared bound content first. Only call read_result for an ID in readableResultIds; an unbound candidate is never a reader target. Reuse existing satisfied receipts, source summaries, and artifact references first; acquire new evidence only for missing, stale, unresolved conflicts, or explicitly refreshed requirements. A prior result's source lineage is provenance, not a reason to reacquire it. When successful scope-matched current-stage evidence conflicts with a dependency, use the current-stage evidence for this stage and preserve the dependency as provenance. When several missing facts are independent, batch the reads/searches/queries in the same turn instead of fetching one fact, waiting for assessment, and then fetching the next."
  },
  "evidenceProductionPolicy": {
    "instruction": "Reuse authorized Results first. Source observations must match the required source identity, current version and observed coverage. A kernel upload read can contribute those neutral observations across a changed execution method. Explicit Skill/workflow obligations still require their admitted producer; a similar evidence-kind label cannot replace that action.",
    "producers": []
  },
  "decisionAuthority": {
    "instruction": "Every exact/required decisionLedger entry is a Runtime-authoritative user choice. Preserve its selected option IDs and identity references in downstream work. A changed choice requires a new Human-in-the-Loop request; do not substitute a related entity, option, or interpretation.",
    "conflicts": "If an exposed Tool declares identity or option binding fields, the Runtime rejects contradictory values before its effect and returns repair feedback. An explicit contradiction that survives in external evidence is retained as a delivery caveat, not treated as a missing HIL response."
  },
  "stepSemanticFrame": {
    "schema": "agentloop.stepSemanticFrame/v1",
    "stepId": "answer",
    "phaseRole": "analysis",
    "operation": "direct_answer",
    "evidenceMode": "produce_without_external_evidence",
    "evidenceSources": [
      {
        "kind": "none",
        "required": false
      }
    ],
    "firstAction": "answer_from_context",
    "completionBoundary": [],
    "outcomePolicy": {
      "primaryResult": "analysis",
      "currentStepInstruction": "Publish the current step's reusable analysis result and its supporting evidence.",
      "earlyDownstreamArtifactPolicy": "not_applicable",
      "earlyDownstreamArtifactInstruction": "No separate downstream artifact policy applies to this analysis step."
    },
    "forbiddenMoves": [
      "do not make Skill-owned QA or optional tool signals a Runtime completion blocker"
    ],
    "qaOwnership": {
      "runtimeCore": [],
      "skillRubric": [],
      "toolSignals": []
    }
  },
  "planStepHandoffFrame": {
    "schema": "agentloop.stepHandoffFrame/v1",
    "mode": "terminal_current_only",
    "currentStepId": "answer",
    "instruction": "This is the final active Plan step. Complete the current step's boundary directly; no next-step handoff is required.",
    "currentStep": {
      "id": "answer",
      "objective": "Explain the supplied record and preserve exact values, scope and uncertainty.",
      "status": "pending"
    },
    "handoffContract": {
      "reusableEvidenceKinds": [],
      "resultPublicationPolicy": "Submit only the candidate and evidence needed for Assessment to publish the current Step Result; do not invent a downstream handoff.",
      "currentStepBoundary": "phaseRole=analysis; evidenceMode=produce_without_external_evidence; firstAction=answer_from_context; primaryResult=analysis; completionBoundary=none",
      "forbiddenMoves": [
        "do not invent a downstream step or handoff target when no next active Plan stage exists"
      ]
    }
  },
  "workspace": {
    "root": "/Users/zhujun/coding/agentloop/verification/kernel-system-audit-20261218/private/audit-workspace/",
    "filePolicy": "workspace-write"
  },
  "visibleDirectories": [],
  "visibleCommandRoots": [],
  "sources": [],
  "skillExecutionRoots": [],
  "operationProfile": {
    "id": "direct_answer"
  }
}

~~~~~~~~~~~~~~~~~~~~

审查：11236是pretty JSON展示长度，实际fixture Runtime为8994，不混计。逐字段有数据和指导：contextOrganization边界保留；currentPlanStep/contract是正式派生事实不按重复字符串任删；resultBindings/decisionLedger保留实际值；toolSelectionPolicy.marginalBenefitDecision与EXECUTION-FINAL-022语义重复；decisionAuthority.instruction与018/006重复；beforeAcquiringEvidence与evidenceProductionPolicy/工作集相交，保留绑定读取、当前覆盖和显式Skill动作义务；handoff与020/021相交。workspace与授权目录是能力事实，不能按conversation删除。

## summary-request-user-instructions

[完整原文](exports/summary-request-user-instructions.md)

~~~~~~~~~~~~~~~~~~~~text
The complete replacement summary must be at most 2048 estimated tokens.

Prefer short bullets. Preserve durable facts, exact identifiers, paths, hashes, errors, constraints, and next actions; omit repetitive raw rows after listing their canonical ToolCall IDs and hashes.

Use this exact structure:

## Goal
[The current user goal and admitted step]

## Constraints & Preferences
- [Preserve explicit user and runtime constraints]

## Progress
### Done
- [Completed work and durable outputs]

### In Progress
- [Current work]

### Blocked
- [Current blockers, or none]

## Key Decisions
- **[Decision]**: [Rationale]

## Evidence
- [ToolCall IDs, files, hashes, receipts, and observations needed to continue]

## Next Steps
1. [Concrete next action]

## Critical Context
- [Exact identifiers, paths, error messages, and facts that must survive]

Rules:
- Preserve user constraints, evidence-backed conclusions, unresolved questions, failed attempts, and next actions from the previous summary unless later evidence supersedes them.
- Replace repetitive raw rows and completed write bodies with their existing ToolCall/Result identities, paths, hashes, and coverage. Do not replace exact identifiers with paraphrases or create new identities.
- Distinguish observations, inferences, and unverified claims. Tool success does not establish task completion; an artifact write does not establish acceptance.
- The summary is a navigation and continuity aid, never authority for permissions, Plan state, evidence verification, or completion.
- Update progress instead of duplicating it.
- Never invent success, evidence, files, commands, or completion.
- A Skill body omitted from the transcript is not summarized authority. Only Runtime-protected exact current instructions or a successful reload can supply it.
- Keep exact paths, IDs, hashes, error messages, and user constraints.

~~~~~~~~~~~~~~~~~~~~

审查：1877字符是摘要请求user-role，不计System。保留精确未决约束、失败与未知、Skill身份、未来读取和非事实声明边界；摘要模板本身的压缩应另按摘要质量验证。

## 工作集7段逐项判定

### RUNTIME-WORKSET-001

~~~~~~~~~~~~~~~~~~~~text
Decide from the exact user goal/authority, current state/products and exact currentEvidence; consult history for missing details. Runtime materializes committed Results without a model summary or maintenance turn. arguments identify source selection; result is the observed receipt, never proof of domain truth, completeness, authorization or completion. Different scopes/versions remain distinct. A replacement file does not repair a conclusion from another scope. Check conflicts before combining values.
~~~~~~~~~~~~~~~~~~~~

审查：保留当前目标、精确证据、来源和范围；“回执不证明领域事实/完成”与Execution028及后续第2段相交，合并一次。

### RUNTIME-WORKSET-002

~~~~~~~~~~~~~~~~~~~~text
Current needs come from currentDecisionView.currentGap and the current stage. Use exact currentEvidence and the latestCommittedAction receipt frontier before choosing more work. Its priorMatchingInvocation identifies an earlier same-tool/same-argument call, including failed or unknown outcomes; inspect the existing result before repeating. It establishes neither source equivalence nor replay permission. ActionHistory is historical interpretation; pending/remaining text there cannot undo a later outcome. Operation success does not establish semantic completion. Historical does not mean resolved. Missing necessary content remains a gap; read it before relying on it.
~~~~~~~~~~~~~~~~~~~~

审查：保留currentGap及latestCommittedAction事实优先、unknown也检查后再重试；历史pending不能覆盖后续正式结果。通用成功不等于完成与第1段可合并。

### RUNTIME-WORKSET-003

~~~~~~~~~~~~~~~~~~~~text
Optional _agentloopContext.updates records CHANGED semantic findings, conflicts, unknowns, decisions or promises alongside a normal action. Runtime strips it before execution. Do not duplicate exact receipts, journal steps, emit updates as prose, or call tools solely to maintain state. Final answers use pending receipts directly.
~~~~~~~~~~~~~~~~~~~~

审查：与共享协议instruction同义重复；可选更新、不抄回执、不额外维护轮的要求由协议维护一次。

### RUNTIME-WORKSET-004

~~~~~~~~~~~~~~~~~~~~text
Reuse stable item ids for the same subject/scope; preserve necessary exact values, conflicts and uncertainty. Distinct sources stay distinct. evidence accepts visible @e aliases, exact Result IDs or call IDs bound to this request. Use Runtime-prepared bound input Result IDs only when currently authorized; they are inputResults, not local Tool observations. Never invent references or cite an unexecuted call. Runtime checks provenance and presented revisions; all item content remains model interpretation.
~~~~~~~~~~~~~~~~~~~~

审查：保留source/version/scope、合法evidence引用、输入Result与本叶观察区分；与第7段读取身份规则统一，不能把不同来源合并。

### RUNTIME-WORKSET-005

~~~~~~~~~~~~~~~~~~~~text
disposition=carry declares text contains ALL still-needed content of its cited observations; completed exchanges may then leave input if effect/protocol safety permits. retain keeps the original content. Do not claim carry merely to shorten input. version binds only an observed current file version. Superseded/deleted version-bound items leave the current view without resolving unrelated issues.
~~~~~~~~~~~~~~~~~~~~

审查：carry是所引观察的全部仍需内容，不是随意摘要释放；retain保持原文。固定字段语法归schema，完整性条件保留。

### RUNTIME-WORKSET-006

~~~~~~~~~~~~~~~~~~~~text
To resolve an existing issue/unknown/promise, name its current id in resolves, explain the resolution and cite NEW successful evidence. A same-id finding may resolve its prior unknown incarnation. Tool success alone closes neither unrelated issues nor canonical gaps. Rejected updates preserve prior state/evidence and need no repair-only turn.
~~~~~~~~~~~~~~~~~~~~

审查：解决未决事项须新成功证据，工具成功不关闭不相关问题；不叠加repair-only回合。与其他回执规则合并时保留事项身份及责任。

### RUNTIME-WORKSET-007

~~~~~~~~~~~~~~~~~~~~text
History remains durable. read_result(resultId=history.anchor.resultId,view="step_history",pointer="/entries",offset/limit) locates exchanges; view="producer_exchange",toolCallId retrieves exact arguments/text/receipts. Default view reads the authorized Result. Reuse acquired same-version windows. jsonReadCoverage merges exact consumed item ranges only within the same authorized source version. A final page with hasMore=false can have sourceComplete=false; combine it with earlier retained windows. Reading coverage never approves an answer. Never repeat effects to recover output; unknown effects do not authorize retries.
~~~~~~~~~~~~~~~~~~~~

审查：精确历史读回、范围覆盖与hasMore/sourceComplete区别是必要契约；固定reader参数和窗口导航可归工具契约，未知效果不得重放仍须直观可见。

## 合成Runtime视图指导字段逐项判定

此处只列指令/政策文字；currentPlanStep、Result绑定、用户决定、正式标准和workspace等事实字段保留原始视图供检查，不把重复值直接等同于冗余。

### /contextOrganization/instruction

~~~~~~~~~~~~~~~~~~~~text
Current inputs are selected for this decision; other fields provide supporting context. This directory changes no instruction authority or recorded status. Native inputs remain in their original messages. Missing or unmatched inputs do not satisfy current needs. A candidate alone does not prove execution. History and advisory material do not prove current facts or resolve open failures.
~~~~~~~~~~~~~~~~~~~~

审查：保留派生目录不改变权威/状态、候选不证明执行；与工作集来源/历史说明交叉，不能把目录当读取凭据。

### /toolSelectionPolicy/instruction

~~~~~~~~~~~~~~~~~~~~text
Use the step execution binding to understand the current objective, evidence contract, and preferred tool families. Choose among currently exposed Run-authorized tools to satisfy that contract.
~~~~~~~~~~~~~~~~~~~~

审查：当前目标与exposed工具范围提示保留；不要要求模型重新绑定Runtime已经决定的身份。

### /toolSelectionPolicy/marginalBenefitDecision

~~~~~~~~~~~~~~~~~~~~text
Before every next action, decide whether it has material expected benefit for an unmet current-step success criterion. Prefer the action with the greatest evidence or acceptance gain. Do not act merely to continue the loop: when no authorized action can materially improve the current evidence, directly submit a concise completion candidate with explicit caveats for the remaining gap.
~~~~~~~~~~~~~~~~~~~~

审查：与EXECUTION-FINAL-022同义重复，同请求表达一次即可。

### /toolSelectionPolicy/beforeWritingCustomCode

~~~~~~~~~~~~~~~~~~~~text
Before writing a script or custom code to create, convert, inspect, or verify an artifact, check whether an exposed purpose-built Tool or loaded Skill workflow already handles that operation.
~~~~~~~~~~~~~~~~~~~~

审查：真实方法选择指导，可在有相应工具/Skill且考虑编写代码时提供；不禁止必要脚本或会话任务使用工作区。

### /toolSelectionPolicy/beforeAcquiringEvidence

~~~~~~~~~~~~~~~~~~~~text
Before searching, listing directories, reading source files, or re-running extraction, inspect resultBindings, stepDependencyContexts, and conversationReuseContext. Every Tool, Step, and Run result uses the same Runtime Result identity; relation=dependency and cross-Run continuation relations differ only in how the current step consumes that identity. Historical candidate summaries are discovery hints only: they are not current bound inputs, evidence, or read coverage. Use prepared bound content first. Only call read_result for an ID in readableResultIds; an unbound candidate is never a reader target. Reuse existing satisfied receipts, source summaries, and artifact references first; acquire new evidence only for missing, stale, unresolved conflicts, or explicitly refreshed requirements. A prior result's source lineage is provenance, not a reason to reacquire it. When successful scope-matched current-stage evidence conflicts with a dependency, use the current-stage evidence for this stage and preserve the dependency as provenance. When several missing facts are independent, batch the reads/searches/queries in the same turn instead of fetching one fact, waiting for assessment, and then fetching the next.
~~~~~~~~~~~~~~~~~~~~

审查：长段混合绑定Result、读取权限、历史候选、覆盖、新事实获取与批量独立读；和evidenceProductionPolicy/工作集统一重复部分，保留实际绑定和新鲜度条件。

### /evidenceProductionPolicy/instruction

~~~~~~~~~~~~~~~~~~~~text
Reuse authorized Results first. Source observations must match the required source identity, current version and observed coverage. A kernel upload read can contribute those neutral observations across a changed execution method. Explicit Skill/workflow obligations still require their admitted producer; a similar evidence-kind label cannot replace that action.
~~~~~~~~~~~~~~~~~~~~

审查：和beforeAcquiringEvidence共享复用与scope原则；显式Skill工作流不能被相似evidence-kind替代是独有边界。

### /decisionAuthority/instruction

~~~~~~~~~~~~~~~~~~~~text
Every exact/required decisionLedger entry is a Runtime-authoritative user choice. Preserve its selected option IDs and identity references in downstream work. A changed choice requires a new Human-in-the-Loop request; do not substitute a related entity, option, or interpretation.
~~~~~~~~~~~~~~~~~~~~

审查：与EXECUTION-FINAL-006/018重复；精确用户选择及变更须新HIL单源表达。

### /decisionAuthority/conflicts

~~~~~~~~~~~~~~~~~~~~text
If an exposed Tool declares identity or option binding fields, the Runtime rejects contradictory values before its effect and returns repair feedback. An explicit contradiction that survives in external evidence is retained as a delivery caveat, not treated as a missing HIL response.
~~~~~~~~~~~~~~~~~~~~

审查：确定性矛盾由Runtime拒绝，外部矛盾保留为事实；可在确有相关选择/冲突时提供，不能把它当缺HIL重问。

### /stepSemanticFrame/outcomePolicy/currentStepInstruction

~~~~~~~~~~~~~~~~~~~~text
Publish the current step's reusable analysis result and its supporting evidence.
~~~~~~~~~~~~~~~~~~~~

审查：是当前叶动态结果边界；与handoff和正式目标重叠时从同一语义帧派生一次，不丢支持证据。

### /stepSemanticFrame/outcomePolicy/earlyDownstreamArtifactInstruction

~~~~~~~~~~~~~~~~~~~~text
No separate downstream artifact policy applies to this analysis step.
~~~~~~~~~~~~~~~~~~~~

审查：当前not_applicable仍附一条无政策说明，候选移除；真正有下游限制时保留其边界。

### /planStepHandoffFrame/instruction

~~~~~~~~~~~~~~~~~~~~text
This is the final active Plan step. Complete the current step's boundary directly; no next-step handoff is required.
~~~~~~~~~~~~~~~~~~~~

审查：终止叶无需下游handoff，与System020/021交叉；当前叶状态由正式Plan派生，不能由提示自行改变。

### /planStepHandoffFrame/handoffContract/resultPublicationPolicy

~~~~~~~~~~~~~~~~~~~~text
Submit only the candidate and evidence needed for Assessment to publish the current Step Result; do not invent a downstream handoff.
~~~~~~~~~~~~~~~~~~~~

审查：候选与证据供Assessment发布，与System024/027及stepSemanticFrame交叉；保留不虚构下游目标。
