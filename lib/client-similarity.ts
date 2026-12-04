import { getDb } from './db';
import { companyNameWords } from './company-name';
import type { SQLiteDatabase } from 'expo-sqlite';

// T-014 (ADR-022 #12): duplicate-detection SOFT warnings — split out of
// client-service.ts (300-line file limit), same pattern as sync-down.ts's
// split from sync-engine.ts. This is advisory only; the hard save gate is
// `checkCompanyNameDuplicate` in client-service.ts and is unchanged.

const MAX_SIMILAR_NAME_MATCHES = 3;

export interface SimilarCompanyWarnings {
  /** "Company (City)" labels, most shared words first. */
  similarNames: string[];
  samePhoneClient: { id: string; company_name: string } | null;
}

// Fixed 2026-12: this used to split `normalized_name` on spaces, but
// Migration 099 made normalization strip ALL separators ("abctrading"), so
// every name was a single token and nothing ever matched. Words now come
// from the raw company name (`companyNameWords`, lib/company-name.ts).
async function findSimilarNames(db: SQLiteDatabase, inputWords: string[], excludeId: string): Promise<string[]> {
  const candidates = await db.getAllAsync<{ company_name: string; city: string | null }>(
    `SELECT company_name, city FROM clients WHERE id != ?
     UNION
     SELECT company_name, city FROM company_names_snapshot WHERE client_id != ?`,
    [excludeId, excludeId]
  );

  const scored: { label: string; score: number }[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const candidateWords = companyNameWords(candidate.company_name);
    const score = inputWords.filter((word) => candidateWords.includes(word)).length;
    if (score === 0) continue;
    const label = candidate.city ? `${candidate.company_name.trim()} (${candidate.city.trim()})` : candidate.company_name.trim();
    if (seen.has(label.toLowerCase())) continue;
    seen.add(label.toLowerCase());
    scored.push({ label, score });
  }
  return scored
    .sort((a, b) => b.score - a.score || a.label.localeCompare(b.label))
    .slice(0, MAX_SIMILAR_NAME_MATCHES)
    .map((entry) => entry.label);
}

/**
 * Advisory-only, NEVER blocks save — the hard gate is
 * `checkCompanyNameDuplicate` (client-service.ts), which remains the actual
 * save gate. A cheap word-overlap heuristic (share >=1 significant token,
 * excluding common corporate words) is enough for a soft "did you mean an
 * existing client?" prompt; a full trigram/Levenshtein match is overkill for
 * v1 and would cost more on-device CPU than the UX benefit justifies. Shown
 * under Company Name on Create Client (app/(tabs)/clients/create.tsx).
 */
export async function checkSimilarCompanyWarnings(
  companyName: string,
  contactNumber: string | null,
  excludeClientId?: string
): Promise<SimilarCompanyWarnings> {
  const inputWords = companyNameWords(companyName);
  const excludeId = excludeClientId ?? '';
  const db = await getDb();

  const similarNames = inputWords.length ? await findSimilarNames(db, inputWords, excludeId) : [];

  const trimmedPhone = contactNumber?.trim();
  const samePhoneClient = trimmedPhone
    ? await db.getFirstAsync<{ id: string; company_name: string }>(
        'SELECT id, company_name FROM clients WHERE contact_number = ? AND id != ? LIMIT 1',
        [trimmedPhone, excludeId]
      )
    : null;

  return { similarNames, samePhoneClient: samePhoneClient ?? null };
}
