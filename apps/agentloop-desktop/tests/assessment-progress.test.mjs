import assert from 'node:assert/strict';
import test from 'node:test';
import {liveProgressForEvent} from '../web/reference/projections/assistant-event-projection.js';
test('approval presentation distinguishes explicit policy, model assessment and unknown old events',()=>{
 const label=data=>liveProgressForEvent({type:'candidate.approved',data});
 assert.match(label({approvalPolicy:'auto_approve',assessmentMethod:'rule'}),/自动提交未调用模型审阅/);
 assert.match(label({approvalPolicy:'assessed',assessmentMethod:'model'}),/模型评估/);
 assert.match(label({approvalPolicy:'execution',assessmentMethod:'rule'}),/已定稿/);
 assert.doesNotMatch(label({}),/核验|模型评估/);
});
