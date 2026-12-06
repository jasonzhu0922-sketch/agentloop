/** Compatibility exports for existing embedded Hosts and consumers. Implementation is audience-scoped. */
export { createRouterHttpServer } from "./server.ts";
export type { RouterTaskApi, RouterHttpOptions } from "./contracts.ts";
export { taskFromRequest } from "./task-submission.ts";
export { assignmentIdFromPath, bindRouterEvents, streamEvents, webOriginMatches } from "./shared/http-support.ts";
