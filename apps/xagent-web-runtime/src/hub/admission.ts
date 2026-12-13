import { object, type Payload } from './client.ts'

export function readAdmissionScope(trusted: Payload) {
  const current = Object.hasOwn(trusted, 'admission_scope')
  const scope = object(current ? trusted.admission_scope : trusted.connector_scope)
  return { current, scope, evidence: object(scope.evidence) }
}
