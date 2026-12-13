import { readAdmissionScope } from './admission.ts'
import { hubBase, HubError, object, text, type Checkout } from './client.ts'

export function modelCredentialResolver(config: {
  url: string
  serviceToken: string
  localDocker?: boolean
  sharedModelKey?: string
  request?: typeof fetch
}) {
  const base = hubBase(config.url, config.localDocker)
  text(config.serviceToken)
  const request = config.request ?? fetch
  const validKey = /^[!-~]{1,16384}$/
  if (config.sharedModelKey !== undefined && !validKey.test(config.sharedModelKey)) {
    throw new Error('Invalid shared model credential')
  }
  return async ({ run, claim }: Checkout, signal: AbortSignal): Promise<string> => {
    const actor = text(run.user_id)
    const conversation = text(run.conversation_id)
    const tenant = run.tenant_id ?? (() => {
      // Older Hub checkouts omitted the top-level tenant. The server-owned
      // frozen scope still carries it and the broker verifies the binding.
      const trusted = object(run.trusted_runtime_context)
      if (trusted.scope_hash !== claim.snapshotRef) throw new HubError(502, 'RUN_MODEL_CREDENTIAL_BINDING_MISMATCH')
      return readAdmissionScope(trusted).evidence.tenant_id
    })()
    const response = await request(base + '/api/v1/internal/conversation-run-credentials/resolve', {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      headers: { 'Content-Type': 'application/json', 'X-Service-Token': config.serviceToken },
      body: JSON.stringify({
        reference: text(run.credential_ref),
        binding: {
          run_id: claim.runId, scope_hash: claim.snapshotRef, auth_source: 'run_credential',
          user_id: actor, tenant_id: text(tenant), conversation_id: conversation,
        },
        worker_id: claim.holder.worker_id, fencing_token: claim.holder.fencing_token,
      }),
    })
    if (!response.ok) throw new HubError(502, 'RUN_MODEL_CREDENTIAL_UNAVAILABLE')
    const receipt = object(await response.json())
    const identity = object(receipt.execution_identity)
    if (receipt.scope_hash !== claim.snapshotRef || identity.run_id !== claim.runId
      || identity.user_id !== actor || identity.tenant_id !== tenant || identity.conversation_id !== conversation
      || identity.worker_id !== claim.holder.worker_id || identity.fencing_token !== claim.holder.fencing_token) {
      throw new HubError(502, 'RUN_MODEL_CREDENTIAL_BINDING_MISMATCH')
    }
    const raw = text(receipt.credential)
    if (Buffer.byteLength(raw) > 50_000) throw new HubError(502, 'RUN_MODEL_CREDENTIAL_INVALID')
    const credential = object(JSON.parse(raw))
    if (credential.schema_version !== 2 || typeof credential.model_api_key !== 'string') {
      throw new HubError(502, 'RUN_MODEL_CREDENTIAL_INVALID')
    }
    if (validKey.test(credential.model_api_key)) return credential.model_api_key
    // Hub sends an empty field when the run uses the platform model key.
    // Transport errors, identity mismatches and malformed keys fail closed.
    if (credential.model_api_key === '' && config.sharedModelKey !== undefined) return config.sharedModelKey
    throw new HubError(502, 'RUN_MODEL_CREDENTIAL_INVALID')
  }
}
