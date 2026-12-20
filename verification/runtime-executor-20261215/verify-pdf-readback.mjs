// Complete local read-back of the already finished isolated model Run; no model call.
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { AppDatabase, RunService, SkillService, FileRuntimeArchiveStore } from '../../packages/agentloop/dist/index.js';
const root = resolve('verification/runtime-executor-20261215/live-pdf');
const report = JSON.parse(await readFile(join(root, 'summary.json'), 'utf8'));
const database = new AppDatabase(join(root, 'runtime.sqlite'));
const runs = new RunService({ database, skills: new SkillService(database), workspaceRoot: join(root, 'workspace'),
  artifactArchiveStore: new FileRuntimeArchiveStore(join(root, 'archives')),
  modelFactory() { throw Error('readback cannot call models'); } });
try {
  const current = await runs.get('executor-verification', report.runId);
  const artifact = (await runs.processArtifacts('executor-verification', report.runId))
    .find(item => item.path.endsWith('.pdf') && item.registration?.status === 'registered');
  if (!artifact) throw Error('registered PDF unavailable');
  const downloaded = await runs.readProcessArtifact('executor-verification', report.runId, artifact.id);
  const saved = join(root, 'merged.pdf'); await writeFile(saved, downloaded.content);
  const original = resolve('apps/agentloop-multi-runtime/data/local/workspace/conversations/816753d6-926f-47e3-ae46-14cacab5fdf3');
  const python = resolve('apps/agentloop-multi-runtime/data/local/runtime-tools/bin/python3');
  report.pdfValidation = JSON.parse(execFileSync(python, ['-I', '-B', '-c', `import json,sys,hashlib
from pypdf import PdfReader
def pages(path):
 r=PdfReader(path)
 return [hashlib.sha256((p.get_contents().get_data() if p.get_contents() else b'')+str(p.mediabox).encode()+str(p.get('/Rotate',0)).encode()).hexdigest() for p in r.pages]
a,b,c=[pages(p) for p in sys.argv[1:]]
print(json.dumps({'sourcePages':[len(a),len(b)],'mergedPages':len(c),'pageStreamsAndGeometryPreserved':c==a+b or c==b+a}))`,
    join(original, 'inputs/src_99e8623b23cf4f7683c4254cef3a7a36/2603.16975v1.pdf'),
    join(original, 'inputs/src_b63ceed90ddc4452839ce7069a5021e1/关于发布合同管理常见问题及提升合同管理质量的通知.pdf'), saved], { encoding: 'utf8' }));
  report.downloadedArtifact = saved;
  report.readbackVerifiedAt = new Date().toISOString();
  report.accepted = current.status === 'completed' && report.pdfValidation.pageStreamsAndGeometryPreserved;
  await writeFile(join(root, 'summary.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ accepted: report.accepted, validation: report.pdfValidation, artifact: saved }));
  if (!report.accepted) process.exitCode = 1;
} finally { await runs.closeRunEvents(); await database.close(); }
