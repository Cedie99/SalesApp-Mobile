// Fired by push-batch.ts when the server rejects a NEW client as a duplicate
// (unique index on normalized company name + city). Plain in-memory pub/sub,
// same shape as ./sync-events.ts and free of React/native imports so it stays
// testable; lib/use-sync.ts subscribes and tells the agent right away instead
// of leaving the client silently stuck on their phone.

export interface RejectedDuplicateClient {
  clientId: string;
  companyName: string;
}

type Listener = (client: RejectedDuplicateClient) => void;

const listeners = new Set<Listener>();

export function notifyClientDuplicateRejected(client: RejectedDuplicateClient): void {
  for (const listener of listeners) listener(client);
}

export function subscribeClientDuplicateRejected(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Company name from a clients outbox payload, falling back to a generic label for a malformed one. */
export function companyNameFromPayload(payload: string): string {
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    if (typeof parsed.company_name === 'string' && parsed.company_name.trim()) return parsed.company_name.trim();
  } catch {
    // fall through
  }
  return 'This client';
}
