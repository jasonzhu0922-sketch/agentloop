import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

export const LOOP_AGENT_CODE = 'loop'

export type Payload = Readonly<Record<string, unknown>>
export type PublishedArtifact = {
  object_id: string
  name: string
  url: string
  version: string
  size: number
  zone: 'final_product'
}
export type McpReceipt = {
  invocationId: string
  toolName: string
  outcome: string
  receiptStatus: 'recorded' | 'failed' | 'not_required'
}
export type Outcome = {
  status: 'succeeded' | 'failed' | 'cancelled' | 'blocked'
  result?: { response: string; artifacts?: readonly PublishedArtifact[]; mcpReceipts?: readonly McpReceipt[] }
  error?: { code: string; message: string }
}

export class HubError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string) {
    super(code)
    this.status = status
    this.code = code
  }
}

export function object(value: unknown): Payload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid()
  return value as Payload
}

export function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw invalid()
  return value
}

export function identifier(value: unknown): string {
  const result = text(value)
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(result) || result === '.' || result === '..') throw invalid()
  return result
}

export function positiveInteger(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw invalid()
  return value
}

function invalid() {
  return new HubError(502, 'INVALID_HUB_RESPONSE')
}

function timestamp(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw invalid()
  return value * 1000
}

function digest(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw invalid()
  return value
}

export function hubBase(value: string, localDocker = false) {
  const base = new URL(value)
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)
  if ((base.protocol !== 'https:' && !((local || localDocker) && base.protocol === 'http:'))
    || base.username || base.password || base.search || base.hash) {
    throw new Error('XAGENT_HUB_URL requires HTTPS or loopback HTTP')
  }
  return base.href.replace(/\/+$/, '')
}

type RuntimeConfig = {
  url: string
  credential: string
  runtimeName: string
  assignmentId?: string
  generation?: number
  localDocker?: boolean
  fetch?: typeof fetch
}

export type Claim = {
  runId: string
  snapshotRef: string
  expiresAt: number
  holder: {
    runtime_instance_id: string
    runtime_generation: number
    worker_id: string
    fencing_token: number
  }
}

export type Checkout = {
  grant: Payload
  run: Payload
  claim: Claim
}

export const MAX_RUN_FILE_BYTES = 32 * 1024 * 1024
const MAX_SKILL_PACKAGE_BYTES = 50 * 1024 * 1024

export class HubRuntime {
  readonly #base: string
  readonly #fetch: typeof fetch
  readonly #name: string
  readonly #credential: string
  readonly #assignmentId?: string
  readonly #startupKey = randomUUID()
  readonly #workerId = randomUUID()
  #generation?: number
  #heartbeatSequence = 0
  #pendingClaimKey?: string

  constructor(config: RuntimeConfig) {
    this.#base = hubBase(config.url, config.localDocker)
    this.#fetch = config.fetch ?? fetch
    this.#name = identifier(config.runtimeName)
    if (!/^runtime-loop-[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(this.#name)) {
      throw new Error('Runtime name must start with runtime-loop-')
    }
    if (!/^rtv1_[A-Za-z0-9_-]{43}$/.test(config.credential)) throw new Error('Invalid Runtime credential')
    this.#credential = config.credential
    this.#assignmentId = config.assignmentId
    this.#generation = config.generation
  }

  async #request(method: string, path: string, body: Payload | Uint8Array<ArrayBuffer>, key: string, signal?: AbortSignal,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    const wire = body instanceof Uint8Array ? body : JSON.stringify(body)
    for (let attempt = 0; ; attempt += 1) {
      let response: Response
      try {
        const timeout = AbortSignal.timeout(5_000)
        response = await this.#fetch(this.#base + '/internal/v1' + path, {
          method, body: wire, redirect: 'error',
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          headers: {
            'Content-Type': 'application/json',
            'X-Runtime-Authorization': this.#credential,
            'Idempotency-Key': key,
            ...headers,
          },
        })
      } catch {
        signal?.throwIfAborted()
        if (attempt >= 1) throw new HubError(503, 'HUB_TRANSPORT_UNAVAILABLE')
        await delay(200, undefined, { signal })
        continue
      }
      if (response.ok) return response
      const data: unknown = await response.json().catch(() => undefined)
      const detail = (data as { detail?: { code?: unknown } } | undefined)?.detail?.code
      const code = typeof detail === 'string' && /^[A-Z][A-Z0-9_]{1,100}$/.test(detail)
        ? detail : 'HUB_REQUEST_REJECTED'
      if (response.status < 500 || attempt >= 1) throw new HubError(response.status, code)
      await delay(200, undefined, { signal })
    }
  }

  async #json(method: string, path: string, body: Payload, key = randomUUID() as string, signal?: AbortSignal) {
    const response = await this.#request(method, path, body, key, signal)
    if (response.status === 204) return undefined
    return object(await response.json().catch(() => { throw invalid() }))
  }

  async register() {
    if (this.#generation !== undefined) return
    const receipt = await this.#json('POST', '/runtime-instances', {
      runtime_name: this.#name, agent_code: LOOP_AGENT_CODE, owned_capacity: 1,
      capabilities: ['conversation.run.v1'],
      ...(this.#assignmentId === undefined ? {} : { assignment_id: this.#assignmentId }),
    }, this.#startupKey)
    if (receipt?.runtime_instance_id !== this.#name || receipt.state !== 'starting') throw invalid()
    this.#generation = positiveInteger(receipt.runtime_generation)
  }

  async heartbeat(state: 'ready' | 'draining') {
    const sequence = Math.max(Date.now(), this.#heartbeatSequence + 1)
    const receipt = await this.#json('PUT', `/runtime-instances/${this.#name}/heartbeat`, {
      runtime_generation: positiveInteger(this.#generation), heartbeat_seq: sequence, state, owned_capacity: 1,
    })
    if (receipt?.heartbeat_seq !== sequence || receipt.state !== state) throw invalid()
    this.#heartbeatSequence = sequence
    return timestamp(receipt.expires_at)
  }

  async claim(signal?: AbortSignal): Promise<Claim | undefined> {
    const generation = positiveInteger(this.#generation)
    const key = this.#pendingClaimKey ??= randomUUID()
    const receipt = await this.#json('POST', `/runtime-instances/${this.#name}/run-claims`, {
      runtime_generation: generation, worker_id: this.#workerId,
    }, key, signal)
    this.#pendingClaimKey = undefined
    if (!receipt) return
    if (receipt.agent_code !== LOOP_AGENT_CODE || receipt.worker_id !== this.#workerId) throw invalid()
    return {
      runId: identifier(receipt.run_id), snapshotRef: digest(receipt.snapshot_ref),
      expiresAt: timestamp(receipt.lease_expires_at),
      holder: {
        runtime_instance_id: this.#name, runtime_generation: generation,
        worker_id: this.#workerId, fencing_token: positiveInteger(receipt.fencing_token),
      },
    }
  }

  async checkout(claim: Claim, signal: AbortSignal): Promise<Checkout> {
    const grant = await this.#json('POST', `/runs/${claim.runId}/execution-grants`, {
      ...claim.holder, snapshot_ref: claim.snapshotRef, checkout: true,
    }, undefined, signal)
    if (!grant || grant.run_id !== claim.runId || grant.agent_code !== LOOP_AGENT_CODE
      || grant.snapshot_ref !== claim.snapshotRef) throw invalid()
    const run = object(grant.worker_checkout)
    if (run.id !== claim.runId || run.agent_code !== LOOP_AGENT_CODE || run.scope_hash !== claim.snapshotRef
      || !Object.entries(claim.holder).every(([key, value]) => run[key] === value)) throw invalid()
    return { grant, run, claim }
  }

  async renew(claim: Claim, signal?: AbortSignal) {
    const receipt = await this.#json('POST', `/runs/${claim.runId}/lease-renewals`, claim.holder, undefined, signal)
    if (receipt?.desired_action !== 'cancel' && receipt?.desired_action !== 'continue') throw invalid()
    return { cancelled: receipt.desired_action === 'cancel', expiresAt: timestamp(receipt.lease_expires_at) }
  }

  async assistantText(claim: Claim, sequence: number, delta: string, signal: AbortSignal) {
    const eventId = createHash('sha256').update(`${claim.runId}:${claim.holder.fencing_token}:${sequence}`).digest('hex')
    const receipt = await this.#json('POST', `/runs/${claim.runId}/events`, {
      ...claim.holder, event_id: eventId, producer_sequence: sequence, schema_version: 1,
      event_type: 'message_update',
      payload: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta } },
    }, eventId, signal)
    if (receipt?.event_id !== eventId) throw invalid()
    return positiveInteger(receipt.sequence)
  }

  async outcome(claim: Claim, outcome: Outcome, sequence: number, signal: AbortSignal) {
    const { result, ...terminal } = outcome
    const artifacts = result?.artifacts
    const mcpReceipts = result?.mcpReceipts
    const context = {
      ...(artifacts?.length ? { current_turn_artifact_previews: artifacts } : {}),
      ...(mcpReceipts?.length ? { mcp_invocation_receipts: mcpReceipts } : {}),
    }
    const receipt = await this.#json('POST', `/runs/${claim.runId}/outcomes`, {
      ...claim.holder, ...terminal, last_producer_sequence: sequence,
      ...(result ? { result: { response: result.response,
        ...(Object.keys(context).length ? { context } : {}) } } : {}),
      ...(artifacts?.length ? { worker_outcome: { terminal_payload: { event: 'agent_end', status: outcome.status } } } : {}),
    }, `outcome-${claim.runId}-${claim.holder.fencing_token}`, signal)
    if (receipt?.run_id !== claim.runId || receipt.status !== outcome.status) throw invalid()
    return positiveInteger(receipt.sequence)
  }

  async readInput(claim: Claim, objectId: string, signal: AbortSignal): Promise<Buffer> {
    if (!/^[a-f0-9]{32}$/.test(objectId)) throw invalid()
    const body = { ...claim.holder, snapshot_ref: claim.snapshotRef }
    const response = await this.#request('POST', `/runs/${claim.runId}/input-objects/${objectId}/content`, body, randomUUID(), signal)
    return this.#readBytes(response, MAX_RUN_FILE_BYTES, 'RUN_INPUT_TOO_LARGE')
  }

  async readSkillPackage(claim: Claim, binding: { skillId: string; versionId: string; sha256: string }, signal: AbortSignal): Promise<Buffer> {
    const { skillId, versionId, sha256 } = binding
    const parts = [identifier(skillId), identifier(versionId), digest(sha256)].map(encodeURIComponent).join('/')
    const response = await this.#request('POST', `/runs/${claim.runId}/skill-packages/${parts}/content`, {
      ...claim.holder, snapshot_ref: claim.snapshotRef,
    }, randomUUID(), signal)
    const bytes = await this.#readBytes(response, MAX_SKILL_PACKAGE_BYTES, 'RUN_SKILL_PACKAGE_TOO_LARGE')
    if (!bytes.length || createHash('sha256').update(bytes).digest('hex') !== sha256) {
      throw new HubError(502, 'RUN_SKILL_PACKAGE_DIGEST_MISMATCH')
    }
    return bytes
  }

  async #readBytes(response: Response, limit: number, errorCode: string): Promise<Buffer> {
    const reader = response.body?.getReader()
    if (!reader) throw invalid()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        const item = await reader.read()
        if (item.done) return Buffer.concat(chunks, size)
        size += item.value.byteLength
        if (size > limit) throw new HubError(413, errorCode)
        chunks.push(item.value)
      }
    } finally {
      await reader.cancel().catch(() => undefined)
    }
  }

  async publishArtifact(claim: Claim, name: string, content: Buffer, signal: AbortSignal): Promise<PublishedArtifact> {
    if (content.byteLength > MAX_RUN_FILE_BYTES) throw new HubError(413, 'RUN_ARTIFACT_TOO_LARGE')
    const sha256 = createHash('sha256').update(content).digest('hex')
    const key = createHash('sha256').update(JSON.stringify([claim.runId, name, sha256])).digest('hex')
    const response = await this.#request('POST', `/runs/${claim.runId}/artifacts`, Uint8Array.from(content), key, signal, {
      'Content-Type': 'application/octet-stream',
      'X-Runtime-Artifact-Metadata': JSON.stringify({
        ...claim.holder, snapshot_ref: claim.snapshotRef, logical_name: name, sha256, size: content.byteLength,
      }).replace(/[^\x20-\x7e]/g, character => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0')),
    })
    const receipt = object(await response.json())
    const objectId = text(receipt.object_id)
    if (!/^[a-f0-9]{32}$/.test(objectId) || receipt.sha256 !== sha256 || receipt.size !== content.byteLength
      || receipt.content_url !== `/api/v1/agents/${LOOP_AGENT_CODE}/artifacts/${objectId}/content`) throw invalid()
    return { object_id: objectId, name, url: String(receipt.content_url), version: String(positiveInteger(receipt.object_version)),
      size: content.byteLength, zone: 'final_product' }
  }
}
