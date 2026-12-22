import { mock } from "node:test";
import { RunService } from "../../src/runtime/run-service.ts";
import type { PlanningDriver } from "../../src/planning/contracts.ts";
import type { ModelAdapter } from "../../src/runtime/contracts.ts";

/** Unit fixtures for consumers of already compiled plans. Scope the mock to
 * this instance. Admission, storage and execution still use their real owners.
 * Module, compiler and binding tests construct RunService directly. */
export function withPlanFixture({ compiledPlan, ...options }: ConstructorParameters<typeof RunService>[0] & {
  compiledPlan?: (model: ModelAdapter) => PlanningDriver;
}) {
  const service = new RunService(options);
  if (compiledPlan) mock.method(service as any, "planningRuntime", compiledPlan);
  return service;
}
