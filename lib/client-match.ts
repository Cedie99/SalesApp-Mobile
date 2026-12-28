import { companyNameWords, normalizeCompanyName } from './company-name';

// Pure matching rules behind Create Client's "this client already exists"
// message. No native imports, so this runs under Vitest; the SQLite read is
// in ./client-match-lookup.ts.

export interface ClientCandidate {
  id: string;
  company_name: string;
  city: string | null;
  /** Owner, for clients stored on this phone. Null = known only by name from the company directory. */
  agent_id: string | null;
}

export interface RelatedClient extends ClientCandidate {
  /** 'same': same name, another city. 'close': near-identical name. 'loose': shares a distinctive word. */
  kind: 'same' | 'close' | 'loose';
}

export interface ClientMatches {
  /** Same name AND same city: creating is blocked. */
  exact: ClientCandidate | null;
  /** Most relevant first. 'same' and 'close' need the agent's confirmation; 'loose' is only a hint. */
  related: RelatedClient[];
}

const MAX_RELATED = 3;
const MIN_PREFIX_LENGTH = 5;

function sameCity(a: string | null, b: string | null): boolean {
  return (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase();
}

/** "ABC Trading" / "ABC Trading Corp", or every distinctive word of the shorter name appears in the longer. */
function isClose(aKey: string, bKey: string, aWords: string[], bWords: string[]): boolean {
  const [shortKey, longKey] = aKey.length <= bKey.length ? [aKey, bKey] : [bKey, aKey];
  if (shortKey.length >= MIN_PREFIX_LENGTH && longKey.startsWith(shortKey)) return true;
  const [shortWords, longWords] = aWords.length <= bWords.length ? [aWords, bWords] : [bWords, aWords];
  return shortWords.length > 0 && shortWords.every((word) => longWords.includes(word));
}

/** `city` is null until the agent picks one; nothing is 'exact' before then. */
export function matchClients(companyName: string, city: string | null, candidates: readonly ClientCandidate[]): ClientMatches {
  const key = normalizeCompanyName(companyName);
  if (!key) return { exact: null, related: [] };
  const words = companyNameWords(companyName);

  let exact: ClientCandidate | null = null;
  const scored: { client: RelatedClient; rank: number; shared: number }[] = [];
  for (const candidate of candidates) {
    const candidateKey = normalizeCompanyName(candidate.company_name);
    if (!candidateKey) continue;
    if (candidateKey === key) {
      if (city && sameCity(candidate.city, city)) {
        // Prefer a copy stored on this phone: the agent can open that one.
        if (!exact || (exact.agent_id === null && candidate.agent_id !== null)) exact = candidate;
        continue;
      }
      scored.push({ client: { ...candidate, kind: 'same' }, rank: 0, shared: 0 });
      continue;
    }
    const candidateWords = companyNameWords(candidate.company_name);
    const shared = words.filter((word) => candidateWords.includes(word)).length;
    if (isClose(key, candidateKey, words, candidateWords)) {
      scored.push({ client: { ...candidate, kind: 'close' }, rank: 1, shared });
    } else if (shared > 0) {
      scored.push({ client: { ...candidate, kind: 'loose' }, rank: 2, shared });
    }
  }
  const related = scored
    .sort((a, b) => a.rank - b.rank || b.shared - a.shared || a.client.company_name.localeCompare(b.client.company_name))
    .slice(0, MAX_RELATED)
    .map((entry) => entry.client);
  return { exact, related };
}

/**
 * Identifies what the agent is being asked to confirm, or null if nothing.
 * Changes whenever the name or the matched clients do, so a confirmation
 * never carries over to a different name.
 */
export function confirmationKey(companyName: string, related: readonly RelatedClient[]): string | null {
  const ids = related.filter((client) => client.kind !== 'loose').map((client) => client.id);
  return ids.length > 0 ? [normalizeCompanyName(companyName), ...ids].join('|') : null;
}
