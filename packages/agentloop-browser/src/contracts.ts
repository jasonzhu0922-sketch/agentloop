export class BrowserError extends Error {
  readonly code: string;
  diagnostic?: string;
  readonly actionOutcome: 'not_started' | 'unknown';
  constructor(code: string, actionOutcome: 'not_started' | 'unknown' = 'not_started') { super(code); this.code = code; this.actionOutcome = actionOutcome; }
}
export interface BrowserTransport {
  request(operation: string, parameters: Record<string, unknown>, signal?: AbortSignal, execution?: { actionId: string; attempt: number; fence: number }): Promise<Record<string, unknown>>;
  readonly alive?: boolean;
  close(): Promise<void>;
}
