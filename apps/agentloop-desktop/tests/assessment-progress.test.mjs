import assert from 'node:assert/strict';
import test from 'node:test';
import {liveProgressForEvent} from '../web/reference/projections/assistant-event-projection.js';
test('approval presentation distinguishes explicit policy, model assessment and unknown old events',()=>{
 const label=data=>liveProgressForEvent({type:'candidate.approved',data});
 assert.match(label({approvalPolicy:'auto_approve',assessmentMethod:'rule'}),/自动批准.*未做业务核验/);
 assert.match(label({approvalPolicy:'assessed',assessmentMethod:'model'}),/模型评估/);
 assert.doesNotMatch(label({}),/核验|模型评估/);
});
