import type { AdminRunRecord } from '../../src/router/admin/ports/runs.ts';
import type { RuntimeRunUsage } from '../../src/shared/contracts.ts';
export function usageCoverage(usage?: RuntimeRunUsage): string;
export function runRows(rows: readonly AdminRunRecord[]): string;
