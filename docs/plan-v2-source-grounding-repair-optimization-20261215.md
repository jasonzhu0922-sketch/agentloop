# Plan v2 source-method repair optimization

Date: 2026-12-15.

## Failure evidence

Run `daa0ab9e-4c39-48b5-9fde-d803724bf133` used the general-agent Host and entered planning with 34 available tools. Its capability snapshot contained a read-only “宝武帐套查询” operation and the 高德 tool set; it contained no `nl2sql.ask`, `nl2sql.get_result`, or other 问数 operation. The source registry evidence therefore does not establish that the requested 问数 MCP was loaded.

The Run then failed before execution. Admission rejected a conversation-only Plan because it lacked a bound source method for the `source_grounded` request. The repair projection represented this one method gap as both `leaves[0].inputs` and `leaves[0].execution`. Across six submitted drafts, the model kept editing the candidate without supplying a valid source method. It later received `BAD_REQUEST` for a stale/invalid field correction and exhausted its planning budget. The history’s objective, proposed Plan values, tool arguments and answer contents were not modified.

## Change

For new `agentloop.planDraft/v2` failures of this admission class, field repair now targets only `leaves[i].execution`. Its instruction states the minimum required provenance (`source_summary`), lists source-producing capabilities with their ToolSource IDs, and preserves the exact user inputs, target ownership and dependencies. It explicitly leaves receipts out of the correction. This keeps the model’s decision at the method-selection boundary and removes a misleading route that suggested an existing file/input could fix an unbound source capability.

Admission retains the previous `sourceGrounding.requiredEvidenceKinds` and `availableProducers` fields for existing v1 recovery consumers. It adds separate `minimumEvidenceKinds` and `sourceMethods` fields for the v2 repair projection. Historical `agentloop.planDraft/v1` field-correction paths remain unchanged.

## Verification boundary

An isolated v2 Planner regression submits a conversation-only candidate, receives a correction for the execution field alone, selects a declared source-producing MCP capability, and passes Admission with one correction. This verifies the repair contract and exact capability binding. It does not demonstrate the original Run can pass with its historical model response or supply an unavailable `nl2sql` tool. Run `daa0ab9e` remains failed and was not replayed; the real 问数 MCP is not registered in the current runtime catalog.

## Follow-up: explicit generic MCP source binding

Run `b22ad379-f6b0-4481-baca-fc9659ad2632` confirmed that the prior v2 repair shape was still insufficient. `general-01` had loaded `baowu-ask` and the Run required that ToolSource, but the MCP declared no domain `sourceKinds`. The Planner selected `authorized_tool_use` plus `conversation_delivery`; Admission bound the exact required ToolSource, yet its source-grounding selector ignored `authorized_tool_use` because its generic capability intentionally has no domain `sourceKinds`. It therefore failed to derive the `source_summary` completion obligation, rejected the Plan again, and the model repeated the same correction until the repair budget ended. No `nl2sql` call was made.

Admission now compiles selected source methods once per Plan step. Exact ToolSource binding and minimum source-evidence derivation both consume this compiled view. `authorized_tool_use` enters the view only when (a) the current Run explicitly requires a ToolSource ID and (b) the selected generic capability advertises that exact source ID. Runtime then derives the minimum `source_summary` evidence obligation from the task's existing lookup/source-grounded intent. Generic tool availability alone remains insufficient, and the model does not need to restate a derived receipt requirement. A targeted v2 Planner + Admission regression reproducing an explicitly required MCP with no domain capability declarations passes after one `execution` correction; its paired assertion confirms the same generic capability does not bind a source or provenance when the Run has no explicit source requirement.

Validation: the two targeted v2 source-grounding repair tests pass; multi-runtime and account-service type checks pass; the dynamic MCP Run-binding integration test passes. Kernel `dist` has been rebuilt locally. Run `b22ad379` remains failed and was not replayed; its recorded event confirms the MCP had loaded. The live `general-01` Host was offline at the last status check, so this source fix has not yet been exercised by a new Run on a restarted Host. MCP business calls and real BaoWu acceptance are not verified by the Plan regression.
