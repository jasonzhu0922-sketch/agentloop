export interface ProcessTurn {
  status: string;
  events: readonly Record<string, any>[];
  text?: string;
  inputMessages?: readonly Record<string, any>[];
  toolEvidence?: Record<string, Record<string, any>>;
}
export function visibleToolCalls(events: readonly Record<string, any>[], runStatus?: string): Record<string, any>[];
export function renderProcess(turn: ProcessTurn, openTools?: Record<string, boolean>, openProtocol?: Record<string, boolean>, processOpen?: boolean, openToolDetails?: Record<string, boolean>, liveProgressForEvent?: (event: Record<string, any>) => string | undefined, markdown?: {
  renderMarkdown: (source: string, options: { breaks: boolean }) => string;
  cacheOwner?: object;
  planContent?: string;
  fallbackToolLabel?: (name: string, args: Record<string, unknown>) => string;
}): string;
/** Fast presentation-only reveal for newly received plans; history mounts are immediate. */
export function revealPlan(next: HTMLElement, previous: HTMLElement | undefined, live: boolean, scroll?: HTMLElement): void;
