import { setTimeout as delay } from 'node:timers/promises'
import { HubError, type Checkout, type Claim, type HubRuntime, type Outcome } from './hub.ts'

export type Execute = (checkout: Checkout, signal: AbortSignal) => Promise<Outcome>
type Timing = { heartbeatMs: number; renewalMs: number; pollMs: number }
const timing: Timing = { heartbeatMs: 5_000, renewalMs: 3_000, pollMs: 1_000 }
const cancelled: Outcome = { status: 'cancelled' }

function isHubTransportError(error: unknown) {
  return error instanceof HubError && error.code === 'HUB_TRANSPORT_UNAVAILABLE'
}

export class RunBlocked extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export async function executeClaim(
  hub: HubRuntime,
  claim: Claim,
  execute: Execute,
  instanceSignal: AbortSignal,
  renewalMs = timing.renewalMs,
) {
  const renewalStop = new AbortController()
  const lost = new AbortController()
  const cancel = new AbortController()
  const writeSignal = AbortSignal.any([instanceSignal, lost.signal])
  const renewSignal = AbortSignal.any([writeSignal, renewalStop.signal])
  const executionSignal = AbortSignal.any([writeSignal, cancel.signal])
  let deadline: NodeJS.Timeout
  const setDeadline = (expiresAt: number) => {
    clearTimeout(deadline)
    if (expiresAt <= Date.now()) lost.abort()
    deadline = setTimeout(() => lost.abort(), Math.max(0, expiresAt - Date.now()))
  }
  setDeadline(claim.expiresAt)
  const renew = async () => {
    const receipt = await hub.renew(claim, renewSignal)
    setDeadline(receipt.expiresAt)
    if (receipt.cancelled) cancel.abort()
  }
  const pulse = (async () => {
    try {
      while (!renewSignal.aborted) {
        await delay(renewalMs, undefined, { signal: renewSignal })
        await renew()
      }
    } catch {
      if (!renewSignal.aborted) lost.abort()
    }
  })()
  try {
    let result: Outcome
    try {
      const checkout = await hub.checkout(claim, writeSignal)
      result = checkout.run.status === 'cancel_requested' || cancel.signal.aborted
        ? cancelled : await execute(checkout, executionSignal)
    } catch (error) {
      writeSignal.throwIfAborted()
      if (cancel.signal.aborted) result = cancelled
      else if (error instanceof RunBlocked) result = {
        status: 'blocked', error: { code: error.code, message: error.message },
      }
      else if (error instanceof HubError) {
        if ([404, 409].includes(error.status)) throw error
        result = { status: 'failed', error: { code: error.code, message: 'Hub 执行授权或接口暂不可用。' } }
      } else result = {
        status: 'failed', error: { code: 'AGENTLOOP_EXECUTION_FAILED', message: 'AgentLoop 执行失败。' },
      }
    }
    writeSignal.throwIfAborted()
    if (cancel.signal.aborted) result = cancelled
    let sequence = 0
    if (result.status === 'succeeded' && result.result?.response) {
      await hub.assistantText(claim, 1, result.result.response, writeSignal)
      sequence = 1
    }
    writeSignal.throwIfAborted()
    await hub.outcome(claim, cancel.signal.aborted ? cancelled : result, sequence, writeSignal)
  } finally {
    renewalStop.abort()
    clearTimeout(deadline!)
    await pulse
    clearTimeout(deadline!)
  }
}

export async function runWorker(hub: HubRuntime, execute: Execute, stop: AbortSignal, options = timing) {
  stop.throwIfAborted()
  await hub.register()
  let expiresAt = await hub.heartbeat(stop.aborted ? 'draining' : 'ready')
  const life = new AbortController()
  const pulseStop = new AbortController()
  const pollSignal = AbortSignal.any([stop, life.signal])
  let draining = stop.aborted
  let deadline: NodeJS.Timeout
  const watch = () => {
    clearTimeout(deadline)
    deadline = setTimeout(() => life.abort(new HubError(409, 'RUNTIME_HEARTBEAT_EXPIRED')), Math.max(0, expiresAt - Date.now()))
  }
  watch()
  const pulse = (async () => {
    try {
      while (!pulseStop.signal.aborted) {
        await delay(options.heartbeatMs, undefined, { signal: pulseStop.signal })
        draining = stop.aborted
        try {
          expiresAt = await hub.heartbeat(draining ? 'draining' : 'ready')
          if (!pulseStop.signal.aborted) watch()
        } catch (error) {
          if (!isHubTransportError(error) || life.signal.aborted) throw error
        }
      }
    } catch (error) {
      if (!pulseStop.signal.aborted) life.abort(error)
    }
  })()
  try {
    while (!pollSignal.aborted) {
      // Complete an in-flight claim even if shutdown starts while Hub is replying.
      const claim = await hub.claim(life.signal).catch(error => {
        if (!isHubTransportError(error) || life.signal.aborted) throw error
      })
      if (claim) await executeClaim(hub, claim, execute, life.signal, options.renewalMs)
      else await delay(options.pollMs, undefined, { signal: pollSignal }).catch(error => {
        if (!pollSignal.aborted) throw error
      })
    }
    life.signal.throwIfAborted()
  } finally {
    pulseStop.abort()
    clearTimeout(deadline!)
    await pulse
    if (!draining && !life.signal.aborted) await hub.heartbeat('draining')
  }
}
