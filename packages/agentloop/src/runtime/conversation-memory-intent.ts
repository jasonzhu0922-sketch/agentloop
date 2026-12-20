import { MEMORY_APPLICABILITY_SCHEMA } from './memory-plugin.ts';

/** Resolver control definitions only; candidates are never a persistence receipt or a grant. */
export const CONVERSATION_MEMORY_INTAKE_INSTRUCTION = [
  'Judge durable memory semantically from the latest user message. Propose every independent preference or objective user fact explicitly established for future use, including unfamiliar concepts. Temporary task instructions, a one-time HIL choice, hypothetical examples, unadopted quoted/attached content and assistant statements do not establish durable memory.',
  'Preserve who the preference or fact concerns. Put user conditions and exclusions in applicability.conditions/exclusions; contentMarkdown alone does not restrict future use. Distinguish how the user wishes to be addressed from what the user calls the assistant; an assistant nickname is an interaction convention, not an objective identity claim. Prior preferences help match the same subject/property but are not evidence for a new instruction.',
  'Return memoryAction and memoryIntents using their schema. Proposals are not persistence receipts and never authorize tools or effects.',
].join('\n');

export const CONVERSATION_MEMORY_ACTION_SCHEMA = {
  type: 'string', enum: ['none', 'commit'],
  description: 'Required durability decision: commit with one or more explicit durable-memory proposals; otherwise none with memoryIntents=[]. The two fields must agree.',
} as const;

export const CONVERSATION_MEMORY_INTENTS_SCHEMA = {
  type: 'array', maxItems: 4,
  description: 'Proposed durable preferences and user facts grounded in verbatim latest-user sourceQuote evidence; use [] when none are explicitly established. These proposals are not already persisted.',
  items: {
    type: 'object', additionalProperties: false,
    required: ['schema', 'kind', 'subtype', 'canonicalKey', 'value', 'sourceQuote', 'persistenceIntent', 'sensitivity', 'applicationTargets', 'confidence'],
    properties: {
      schema: { type: 'string', enum: ['agentloop.memoryIntentCandidate/v1'] },
      kind: { type: 'string', enum: ['preference', 'fact'], description: 'Use fact for objective user-provided information; preference for the user\'s chosen convention or behavior.' },
      subtype: { type: 'string', minLength: 1, maxLength: 120, pattern: '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$',
        description: 'Stable lowercase dotted semantic key for one subject/property. Reuse the matching priorPreferences subtype for a revision; separate independent concepts. Keys are open-ended, not limited to examples or legacy shapes.' },
      canonicalKey: { type: 'string', minLength: 1, maxLength: 120, pattern: '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$', description: 'Same key as subtype for this semantic subject/property.' },
      value: { type: 'object', additionalProperties: true, description: 'Small structured value. Existing interaction.address/value.preferredAddress and other convenience shapes remain compatible; they do not restrict new concepts.' },
      contentMarkdown: { type: 'string', maxLength: 500, description: 'Self-contained declaration preserving who it concerns, conditions and limits.' },
      sourceQuote: { type: 'string', minLength: 1, maxLength: 1_000, description: 'Verbatim supporting text from the latest user message, never prior preferences or assistant prose.' },
      persistenceIntent: { type: 'string', enum: ['explicit', 'future_oriented', 'inferred'], description: 'Choose explicit or future_oriented from the user\'s wording; do not infer durability from task-local instructions.' },
      sensitivity: { type: 'string', enum: ['normal', 'private', 'restricted', 'secret'] },
      applicationTargets: { type: 'array', minItems: 1, maxItems: 5, items: { type: 'string', enum: ['response', 'planner', 'execution', 'artifact', 'human_loop'] },
        description: 'Select the requested uses; interaction preferences and profile facts normally use response and human_loop. global_interaction permits only those two targets.' },
      confidence: { type: 'number', minimum: 0, maximum: 1 },
      applicability: { ...MEMORY_APPLICABILITY_SCHEMA,
        description: 'Include applicability whenever the user establishes conditions or exclusions. global_interaction requires an explicitly durable, topic-independent interaction preference; facts, business definitions, task formats, sources and methods use task or omit scope. Absence of conditions does not prove global scope.',
        properties: { ...MEMORY_APPLICABILITY_SCHEMA.properties,
          conditions: { ...MEMORY_APPLICABILITY_SCHEMA.properties.conditions, description: 'User-established conditions as natural language; retain every applicable qualifier.' },
          exclusions: { ...MEMORY_APPLICABILITY_SCHEMA.properties.exclusions, description: 'User-established exclusions as natural language; do not broaden applicability by dropping them.' },
          context: { ...MEMORY_APPLICABILITY_SCHEMA.properties.context, description: 'Only exact structured keys and values already supplied in current task context. A topic mentioned in user text is not by itself a structured context key. Omit otherwise.' },
          excludedContext: { ...MEMORY_APPLICABILITY_SCHEMA.properties.excludedContext, description: 'Only established structured task-context keys and values; otherwise preserve exclusions as natural language.' },
        } },
      validFrom: { type: 'number', minimum: 0, description: 'Explicitly established effective time, in epoch milliseconds; otherwise omit.' },
      expiresAt: { type: 'number', minimum: 0, description: 'Explicitly established expiry time, in epoch milliseconds; otherwise omit.' },
    },
  },
} as const;
