import { request } from 'node:http'
import { object, type Payload } from '../hub/client.ts'
import type { SkillPackageRef } from './scope.ts'

export type SandboxInput = { content: Buffer; binding: SkillPackageRef }

export function requestSkillSandbox(socketPath: string, path: string, input: SandboxInput, extra: Payload,
  signal: AbortSignal, maxResponseBytes: number): Promise<Payload> {
  const body = JSON.stringify({ ...extra, archive: input.content.toString('base64'), sha256: input.binding.sha256 })
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: 'POST', signal,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, res => {
      const chunks: Buffer[] = []
      let bytes = 0
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > maxResponseBytes) req.destroy(new Error('Skill sandbox result is too large'))
        else chunks.push(chunk)
      })
      res.on('error', reject)
      res.on('end', () => {
        try {
          if (res.statusCode !== 200 && res.statusCode !== 422) throw new Error('Skill sandbox request failed')
          resolve(object(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
        } catch (error) { reject(error) }
      })
    })
    req.on('error', reject)
    req.end(body)
  })
}
