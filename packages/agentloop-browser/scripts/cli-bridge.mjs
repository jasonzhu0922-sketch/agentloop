// Fixed executor entrypoint. Model values are typed request data, never shell/code arguments.
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
const bytes = await readFile(process.argv[2]);
if (createHash('sha256').update(bytes).digest('hex') !== process.argv[3]) throw Error('browser_request_version_changed');
const request = JSON.parse(bytes);
const child = spawn(process.env.AGENTLOOP_AGENT_BROWSER_BINARY, request.args, { stdio: ['ignore', 'inherit', 'inherit'], env: process.env });
child.once('error', () => { process.exitCode = 1; });
child.once('exit', (code, signal) => { process.exitCode = signal ? 1 : code ?? 1; });
