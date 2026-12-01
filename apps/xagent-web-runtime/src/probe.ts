import { hubBase, LOOP_AGENT_CODE } from './hub/client.ts'

const url = process.env.XAGENT_HUB_URL
if (!url) throw new Error('Set XAGENT_HUB_URL to the target Hub')
const base = hubBase(url, process.env.XAGENT_RUNTIME_LOCAL_DOCKER === '1')
const result = await fetch(base + '/internal/v1/runtime-instances', {
  method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5_000),
  headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'agentloop-runtime-route-probe' },
  body: JSON.stringify({ runtime_name: `runtime-${LOOP_AGENT_CODE}-probe`, agent_code: LOOP_AGENT_CODE, owned_capacity: 1 }),
})
const data = await result.json()
if (result.status !== 401 || data.detail?.code !== 'RUNTIME_AUTH_REQUIRED') {
  throw new Error(`Hub Runtime v1 route probe returned HTTP ${result.status}`)
}
console.log('Hub Runtime v1 route and authentication check passed')
