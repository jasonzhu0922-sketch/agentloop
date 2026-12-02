import { mkdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createEngine } from './runtime/engine.ts'
import { modelCredentialResolver } from './hub/credentials.ts'
import { HubError, HubRuntime, object, positiveInteger } from './hub/client.ts'
import { XAgentMcp } from './mcp/client.ts'
import { PresentationSandbox } from './skills/presentation.ts'
import { runWorker } from './runtime/worker.ts'

function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing ${name}`)
  return value
}

async function secret(name: string): Promise<string> {
  const file = process.env[`${name}_FILE`]
  if (!file) return required(name)
  const value = (await readFile(file, 'utf8')).trim()
  if (!value) throw new Error(`Missing ${name}`)
  return value
}

async function main() {
  const url = required('XAGENT_HUB_URL')
  const localDocker = process.env.XAGENT_RUNTIME_LOCAL_DOCKER === '1'
  const sharedKeyFile = process.env.XAGENT_RUNTIME_SHARED_MODEL_KEY_FILE
  const skillSocket = process.env.AGENTLOOP_SKILL_SANDBOX_SOCKET
  const mcpSocket = process.env.AGENTLOOP_MCP_SOCKET
  const workspaceRoot = resolve(process.env.XAGENT_RUNTIME_WORKDIR ?? './data/xagent-web-runtime')
  await mkdir(workspaceRoot, { recursive: true, mode: 0o700 })
  const config = object(JSON.parse(await readFile(required('XAGENT_RUNTIME_MODEL_CONFIG'), 'utf8')))
  const generation = process.env.XAGENT_RUNTIME_GENERATION?.trim() || undefined
  const hub = new HubRuntime({
    url, localDocker, runtimeName: required('XAGENT_RUNTIME_NAME'), credential: await secret('XAGENT_RUNTIME_CREDENTIAL'),
    assignmentId: process.env.XAGENT_RUNTIME_ASSIGNMENT_ID?.trim() || undefined,
    generation: generation === undefined ? undefined : positiveInteger(Number(generation)),
  })
  const execute = createEngine({
    workspaceRoot, models: config, files: hub,
    ...(skillSocket ? { presentationSandbox: new PresentationSandbox(skillSocket), skillResourceSocket: skillSocket } : {}),
    ...(mcpSocket ? { mcp: new XAgentMcp(mcpSocket) } : {}),
    resolveKey: modelCredentialResolver({
      url, localDocker, serviceToken: await secret('XAGENT_RUNTIME_GATEWAY_SERVICE_TOKEN'),
      sharedModelKey: sharedKeyFile ? (await readFile(sharedKeyFile, 'utf8')).trim() : undefined,
    }),
  })
  const stop = new AbortController()
  const onStop = () => stop.abort()
  process.once('SIGTERM', onStop)
  process.once('SIGINT', onStop)
  try {
    await runWorker(hub, execute, stop.signal)
  } finally {
    process.off('SIGTERM', onStop)
    process.off('SIGINT', onStop)
  }
}

main().catch(error => {
  // Protocol details, upstream payloads and model text can contain credentials.
  console.error('AgentLoop Web Runtime stopped', error instanceof HubError ? error.code : 'RUNTIME_START_OR_EXECUTION_FAILED')
  process.exitCode = 1
})
