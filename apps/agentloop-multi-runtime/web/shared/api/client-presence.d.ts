export function startClientPresence(report: (value: { clientId: string; online: boolean }) => Promise<unknown>): () => void;
