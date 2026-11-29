import assert from 'node:assert/strict';
import test from 'node:test';
import { migrateManifestV2 } from './migrate-skill-executors-v2.mjs';
const original = { schema: 'agentloop.skillExecutors/v1', executors: [{ id: 'query', command: 'python3', script: 'scripts/query.py', description: 'Read source', actions: [{ id: 'probe', description: 'Probe selected source', result: 'Source result', inputs: [
  { name: 'request', description: 'Opaque JSON text', required: true, evidenceInput: 'immutable_workspace_artifact' },
  { name: 'limit', description: 'Optional limit', required: false },
], args: ['probe', '--limit', '{{limit}}', '--request', '{{request}}'], producesEvidenceKinds: ['source_summary'], decisionBinding: { identityRefInputs: ['request'] } }] }] };
test('v2 authoring preserves source, evidence and decisions while separating optional flag shapes', () => {
  const snapshot = structuredClone(original), {manifest, variants} = migrateManifestV2(original);
  assert.deepEqual(original, snapshot);
  const [defaultAction, explicit] = manifest.executors[0].actions;
  assert.equal(manifest.schema, 'agentloop.skillExecutors/v2');
  assert.deepEqual(defaultAction.args, ['probe', '--request', '{{request}}']);
  assert.deepEqual(explicit.args, original.executors[0].actions[0].args);
  assert.ok(explicit.inputs.every(input => input.required));
  assert.deepEqual(defaultAction.inputs[0], {...original.executors[0].actions[0].inputs[0], schema:{type:'string'}, serialization:'text'});
  assert.deepEqual(defaultAction.decisionBinding, original.executors[0].actions[0].decisionBinding);
  assert.deepEqual(defaultAction.producesEvidenceKinds, ['source_summary']);
  assert.equal(defaultAction.effect, 'write');assert.equal(defaultAction.replayPolicy, 'never');
  assert.equal(variants[0].explicitActionId, 'probe-limit');
});
test('multiple optional flags require author review instead of inventing a positional mapping', () => {
  const value=structuredClone(original);const action=value.executors[0].actions[0];
  action.inputs.push({name:'offset',description:'Offset',required:false});action.args.push('--offset','{{offset}}');
  assert.throws(()=>migrateManifestV2(value),/manual_migration_required/);
});
