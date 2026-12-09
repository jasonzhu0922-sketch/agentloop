import assert from 'node:assert/strict';
import test from 'node:test';
import {assertSkillInputSchema, materializeSkillInputSchema, validateSkillInput} from '../src/skills/skill-input-schema.ts';

const recursive = {type:'object', properties:{value:{$ref:'#/$defs/json'}}, required:['value'], additionalProperties:false,
  $defs:{json:{type:['null','boolean','number','string','array','object'], properties:{}, required:[],
    additionalProperties:{$ref:'#/$defs/json'}, items:{$ref:'#/$defs/json'}}}};

test('input-local refs preserve recursive JSON, scalar types and native serialization', () => {
  assertSkillInputSchema(recursive, '/input');
  const input = {value:{and:[false, null, 0, '中文 " \\ $(literal)', {x:[1.5, '']}]}};
  validateSkillInput(input, recursive);
  const schema = {type:'object', properties:{'native/request':materializeSkillInputSchema(recursive, 'native/request')},
    required:['native/request'], additionalProperties:false};
  assertSkillInputSchema(schema, '/tool');
  validateSkillInput({'native/request':input}, schema);
  assert.deepEqual(JSON.parse(JSON.stringify(input)), input);
  assert.equal(recursive.properties.value.$ref, '#/$defs/json', 'materialization cannot mutate package schema');
});

test('independent native argument faults include repair facts and fail before effects', () => {
  const schema = {type:'object', additionalProperties:false, required:['context','aggregate'], properties:{
    context:{type:'string'}, aggregate:{type:'object', additionalProperties:false, required:['function'], properties:{
      function:{type:'string', enum:['count_rows','sum']}, field:{type:'object', additionalProperties:false,
        properties:{source:{type:'string'}, name:{type:'string'}}, required:['source','name']}}}}};
  assert.throws(() => validateSkillInput({context:'retain', aggregate:{function:'count', field:'id', extra:true}}, schema), (error:any) => {
    assert.deepEqual(error.details.issues.map((item:any)=>item.path), ['/aggregate/function','/aggregate/field','/aggregate/extra']);
    assert.deepEqual(error.details.issues[0].allowed_values, ['count_rows','sum']);
    assert.deepEqual(error.details.issues[1].required_fields, ['source','name']);
    assert.equal(error.details.context_refresh_required, false);
    assert.equal(error.details.executionReceipt.startState, 'not_started');
    assert.equal(JSON.stringify(error.details).includes('retain'), false, 'diagnostics do not echo input values');
    return true;
  });
});

test('unsupported, unresolved, external and cyclic alias schemas fail closed', () => {
  for (const schema of [{$ref:'https://example.test/schema'}, {$ref:'#/$defs/missing'},
    {type:'object',properties:{},required:[],additionalProperties:true},
    {type:'string',anyOf:[]}, {type:['string','mystery']},
    {type:'object',properties:{x:{$ref:'#/properties'}},required:[],additionalProperties:false},
    {$ref:'#/$defs/a',$defs:{a:{$ref:'#/$defs/a'}}},
    {type:'object',properties:{x:{$ref:'#/$defs/a'}},required:[],additionalProperties:false,$defs:{a:{$ref:'#/$defs/b'},b:{$ref:'#/$defs/a'}}}]) {
    assert.throws(()=>assertSkillInputSchema(schema, '/input'));
  }
});

test('enum literal data is not rebased as a schema and unknown prototype keys are rejected', () => {
  const schema = {type:'object',properties:{'$ref':{type:'string'}},required:['$ref'],additionalProperties:false,
    enum:[{'$ref':'literal-data'}]};
  const rebased = materializeSkillInputSchema(schema, 'request');
  assert.deepEqual(rebased.enum, schema.enum);
  assertSkillInputSchema(schema, '/input');
  validateSkillInput({'$ref':'literal-data'}, schema);
  assert.throws(()=>validateSkillInput(JSON.parse('{"toString":1}'), {type:'object',properties:{},required:[],additionalProperties:false}));
});

test('recursive value validation is bounded and unsafe scalars remain rejected', () => {
  for (const value of [Infinity, NaN, Number.MAX_SAFE_INTEGER+1, undefined]) assert.throws(()=>validateSkillInput({value},recursive));
  const value:any = {}; value.self=value;
  assert.throws(()=>validateSkillInput({value},recursive), (error:any)=>error.details.issues.some((item:any)=>item.keyword==='validation_budget'));
});
