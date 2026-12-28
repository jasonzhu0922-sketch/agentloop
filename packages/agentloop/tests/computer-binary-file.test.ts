import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ComputerExecutor } from '../src/computer/computer-executor.ts';
test('host binary import preserves bytes and issues the existing Run file revision', async t => {
 const root=await mkdtemp(join(tmpdir(),'binary-import-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const executor=new ComputerExecutor(root,{fileRevisionScope:'binary-test-run'}), bytes=Buffer.from([0,255,128,1,13,10]);
 const result=await executor.writeBinaryFile('image/data.bin',bytes);
 assert.deepEqual(await readFile(join(root,result.path)),bytes);assert.equal(result.sha256,createHash('sha256').update(bytes).digest('hex'));assert.match(result.revisionId!,/^rev_/);
 await assert.rejects(executor.writeBinaryFile(result.path,Buffer.from('replace')),/already exists/);
 await assert.rejects(executor.writeBinaryFile('../escape.bin',bytes));await assert.rejects(executor.writeBinaryFile(join(root,'absolute.bin'),bytes));
 await assert.rejects(executor.writeBinaryFile('empty.bin',Buffer.alloc(0)));await assert.rejects(executor.writeBinaryFile('big.bin',Buffer.alloc(32*1024*1024+1)));
 const outside=await mkdtemp(join(tmpdir(),'binary-outside-'));t.after(()=>rm(outside,{recursive:true,force:true}));
 await symlink(outside,join(root,'link'));await assert.rejects(executor.writeBinaryFile('link/escape.bin',bytes));
 await mkdir(join(root,'managed'));const protectedExecutor=new ComputerExecutor(root,{readOnlyRoots:[join(root,'managed')]});await assert.rejects(protectedExecutor.writeBinaryFile('managed/escape.bin',bytes));
});
