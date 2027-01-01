import type { ModelAdapter, ModelInvocation } from "../contracts.ts";
import { directPrompt, type PromptBlock } from "../prompt-sections.ts";
import { assertModelRequestCurrent } from "../model-request-guard.ts";
import { inputBudget } from "./admission.ts";
import type { ContextCompressionEngine } from "./candidates.ts";
import { chooseCarrier } from "./request.ts";
import { encodeSelectedContext } from "./encoding/selected-context-encoding.ts";
import type { StageContextCopy } from "./encoding/stage-context-sharing.ts";

/** Both representations come from the same typed owner, before formatting. */
export function renderSelection(view: Readonly<Record<string,unknown>>, primary: readonly string[],
  copies: readonly StageContextCopy[] = [], format: (json: string) => string = json => json): Pick<PromptBlock,"content"|"directContent"> {
  const shared = encodeSelectedContext(view,primary,copies);
  return { content:format(JSON.stringify(shared.view)), ...(shared.applied && {directContent:format(JSON.stringify(view))}) };
}

/** Called before telemetry and action dispatch. No reverse parsing of prompt
 * strings. A serialized projection has only its complete existing carrier. */
export async function prepareStageRequest(model: ModelAdapter, request: ModelInvocation, signal?: AbortSignal,
  engine?: ContextCompressionEngine): Promise<ModelInvocation> {
  signal?.throwIfAborted();
  assertModelRequestCurrent(request);
  const context = request.runtimeContext;
  const direct = context?.promptSections && directPrompt(context.content,context.promptSections);
  if (!direct || !context) return request;
  const original = { ...request, runtimeContext:{...context,...direct} };
  const {usableInputTokens} = inputBudget(model.limits,request);
  const trial = await chooseCarrier({direct:original,shared:request,model,engine,signal,
    usableInputTokens,targetInputTokens:usableInputTokens,current:()=>{assertModelRequestCurrent(request);return true;}});
  stageDiagnostics.set(trial.value,trial.diagnostics);
  return trial.value;
}

const stageDiagnostics = new WeakMap<ModelInvocation,object>();
export const requestCompressionDiagnostics = (request:ModelInvocation) => stageDiagnostics.get(request);
