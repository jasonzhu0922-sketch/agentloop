import { isDeepStrictEqual } from 'node:util'
import { identifier, object, text, type Payload } from '../hub/client.ts'
import { RunBlocked } from '../runtime/contracts.ts'

export type SkillPackageRef = { skillId: string; versionId: string; sha256: string; version: string }

export type FrozenSkill = {
  id: string
  row: Payload
  retained?: { ref: SkillPackageRef; qualification: Payload }
}

export type FrozenSkills = {
  skills: readonly FrozenSkill[]
  members: readonly unknown[]
  mcpDependencies: Payload
}

export function verifySelectedSkill(context: Payload, scope: FrozenSkills): void {
  if (context.selected_tool_type === 'skill' && !scope.skills.some(skill => skill.id === context.selected_tool_id)) {
    throw mismatch()
  }
}

export function readFrozenSkills(runId: string, grant: Payload, scope: Payload, retained: unknown, allowCatalogDependencies = false): FrozenSkills {
  const selection = object(grant.skills)
  const members = selection.member_capabilities ?? []
  const mcpDependencies = object(selection.mcp_dependencies_by_skill ?? {})
  const records = grant.skill_packages
  const retainedRecords = retained ?? []
  if (selection.schema_version !== 2 || !Array.isArray(selection.skills) || !Array.isArray(selection.active_skill_ids)
    || !Array.isArray(members) || !Array.isArray(records) || !Array.isArray(retainedRecords)) throw mismatch()
  if (!selection.active_skill_ids.length && !selection.skills.length && !members.length
    && !records.length && !retainedRecords.length && !Object.keys(mcpDependencies).length) {
    return { skills: [], members, mcpDependencies }
  }
  const trusted = object(scope.frozen_skill_selection ?? {})
  if (!isDeepStrictEqual(selection, trusted)) throw mismatch()
  const rows = selection.skills.map(object)
  const allowed = new Set(selection.active_skill_ids.map(identifier))
  if (allowed.size !== selection.active_skill_ids.length || allowed.size !== rows.length
    || new Set(rows.map(row => row.skill_id)).size !== rows.length
    || rows.some(row => !allowed.has(identifier(row.skill_id)))) throw mismatch()
  const dependencies = Object.entries(mcpDependencies)
  if (dependencies.some(([key, value]) => !Array.isArray(value)
    || (!allowed.has(identifier(key)) && !allowCatalogDependencies))) throw mismatch()
  const expectedPackageCount = rows.filter(row => row.source_kind === 'market').length
  if (records.length !== expectedPackageCount || retainedRecords.length !== expectedPackageCount) throw mismatch()
  const consumed = new Set<Payload>()
  const skills = rows.map(row => {
    const id = identifier(row.skill_id)
    if (row.source_kind !== 'market') return { id, row }
    const ref = { skillId: identifier(row.market_skill_id), versionId: identifier(row.market_version_id),
      sha256: text(row.package_hash), version: text(row.version) }
    const locator = matchExactlyOne(records, item => item.skill_id === ref.skillId && item.version_id === ref.versionId && item.sha256 === ref.sha256)
    const qualification = matchExactlyOne(retainedRecords.map(item => object(item).qualification), item =>
      item.skillEname === id && item.skillId === ref.skillId && item.versionId === ref.versionId && item.packageSha256 === ref.sha256)
    if (consumed.has(locator) || !/^[a-f0-9]{64}$/.test(ref.sha256)
      || locator.content_path !== `/internal/v1/runs/${runId}/skill-packages/${ref.skillId}/${ref.versionId}/${ref.sha256}/content`
      || qualification.versionName !== ref.version || qualification.packageFormat !== row.package_format
      || qualification.encrypted !== row.encrypted || qualification.policyRevision !== row.policy_revision
      || qualification.authorized !== true || qualification.installable !== true) throw mismatch()
    consumed.add(locator)
    return { id, row, retained: { ref, qualification } }
  })
  // A catalog Skill's dependency is not an authorization to load that Skill.
  return { skills, members, mcpDependencies: Object.fromEntries(dependencies.filter(([id]) => allowed.has(id))) }
}

function matchExactlyOne(values: unknown[], matches: (value: Payload) => boolean): Payload {
  const found = values.map(object).filter(matches)
  if (found.length !== 1) throw mismatch()
  return found[0]!
}

function mismatch(): RunBlocked {
  return new RunBlocked('RUN_SKILL_SCOPE_MISMATCH', 'Hub 冻结的 Skill、版本和执行授权不一致。')
}
