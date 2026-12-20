"""Build a reviewable source candidate from HEAD plus selected task hunks only."""
import difflib, hashlib, io, json, pathlib, re, subprocess, tarfile, tempfile
root = pathlib.Path(__file__).resolve().parents[2]
out = pathlib.Path(__file__).resolve().parent
stage = pathlib.Path(tempfile.mkdtemp(prefix='agentloop-first-pass-source-'))
archive = subprocess.check_output(['git', 'archive', 'HEAD', 'packages/agentloop'], cwd=root)
with tarfile.open(fileobj=io.BytesIO(archive)) as tf:
    tf.extractall(stage, filter='data')
files = [
 'src/index.ts', 'src/planning/contracts.ts', 'src/runtime/agent-loop.ts',
 'src/runtime/canonical-run-state.ts', 'src/runtime/run-service.ts', 'src/runtime/terminal-committer.ts',
 'src/runtime/runtime-clock.ts', 'src/runtime/step-result-committer.ts',
 'src/runtime/runtime-result.ts', 'src/runtime/runtime-conversation-working-set-query-service.ts',
 'src/runtime/decision-context-transport.ts', 'src/tools/tool-registry.ts',
 'tests/capability-unavailable.test.ts',
]
whole = {'src/runtime/runtime-clock.ts', 'src/runtime/runtime-result.ts',
 'src/runtime/runtime-conversation-working-set-query-service.ts', 'src/runtime/decision-context-transport.ts', 'src/tools/tool-registry.ts'}
markers = re.compile(r'const history = workset|initialTemporalInterpretation|originalTime|effectiveTemporalContext|canonicalTurnResolution|data.requiredCapabilityReferences === undefined|claim.temporalScopeVersion === undefined|adoptInitialTemporalScope|resolveTemporalScope|ResolvedTemporalScope|parseRuntimeResult|temporalDiagnostics|pendingTemporalRequirements|deferLocalDecisions|localDecisions|decisionObligations|DeferredDecisionObligation|parseDeferredDecisionObligations|PendingTemporalRequirement|EffectiveTemporalContext|temporalContext|requiresExplicitTemporalScopeVersion|scope\.adoption|coveredExpressions|executionTemporalContext|temporalEvidenceIds|temporalControl|temporalTools|hasPendingTemporalScope|explicitlyRequiredSkillIds|resolve_temporal_scope|pendingTime|refreshTemporalProjection')
changes = []; decisions = []
for rel in files:
    path = 'packages/agentloop/' + rel
    diff = subprocess.check_output(['git','diff','--unified=0','HEAD','--',path], cwd=root, text=True)
    blocks = re.split(r'(?=^@@ )',diff,flags=re.M)
    if len(blocks) < 2: continue
    kept = []; edits = []
    for block in blocks[1:]:
        lines = block.splitlines(keepends=True)
        body = lines[1:]
        include = rel in whole or bool(markers.search(''.join(line[1:] for line in body if line.startswith('+'))))
        # This import shared a hunk with an unrelated planning-input change.
        body = [line for line in body if not line.startswith('+import { PLANNING_INPUT_TOOL,')]
        decisions.append({'path':path,'hunk':lines[0].strip(),'included':include})
        if include:
            m = re.match(r'@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)', lines[0])
            before = sum(line.startswith(('-', ' ')) for line in body)
            after = sum(line.startswith(('+', ' ')) for line in body)
            kept.append(f'@@ -{m[1]},{before} +{m[2]},{after} @@{m[3]}\n'+''.join(body))
            edits.append((int(m[1]) - (1 if before else 0), before,
                [line[1:] for line in body if line.startswith(('+', ' '))],
                [line[1:] for line in body if line.startswith(('-', ' '))]))
    if kept:
        target = stage/path
        original = target.read_text().splitlines(keepends=True)
        amended = original[:]
        for start, count, replacement, expected in reversed(edits):
            assert amended[start:start+count] == expected, (path,start)
            amended[start:start+count] = replacement
        target.write_text(''.join(amended))
        changes.append(''.join(difflib.unified_diff(original, amended, fromfile='a/'+path, tofile='b/'+path)))
patch = ''.join(changes)
(out/'candidate.patch').write_text(patch)

for rel in ['tests/pending-temporal-scope.test.ts','tests/pending-temporal-wire.test.ts','tests/rolling-temporal-contract.test.ts','tests/runtime-clock.test.ts']:
    target=stage/'packages/agentloop'/rel; target.write_bytes((root/'packages/agentloop'/rel).read_bytes())
(stage/'node_modules').symlink_to(root/'node_modules', target_is_directory=True)
manifest={'baseCommit':subprocess.check_output(['git','rev-parse','HEAD'],cwd=root,text=True).strip(),
 'sourceStage':str(stage), 'patchSha256':hashlib.sha256(patch.encode()).hexdigest(), 'hunks':decisions}
(out/'candidate-source-manifest.json').write_text(json.dumps(manifest,indent=2)+'\n')
print(json.dumps({key:manifest[key] for key in ['baseCommit','sourceStage','patchSha256']}))
