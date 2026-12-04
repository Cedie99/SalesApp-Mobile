// T-005: must stay byte-for-byte equivalent to the (drafted, not-yet-applied)
// Postgres function in Migration-014-Report.md:
//   regexp_replace(lower(raw), '[^a-z0-9]+', '', 'g')
// so the local dup-check and the eventual server constraint agree on what
// counts as "the same company name". Change both sides together.
export function normalizeCompanyName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

// Test vectors mirrored from the SQL doc's sanity-check comments, plus a few
// edge cases. No test runner is configured in this repo (see package.json) —
// this dev-time assertion is the drift guard until one exists.
const NORMALIZE_TEST_VECTORS: ReadonlyArray<readonly [string, string]> = [
  ['Oracle  Petroleum.', 'oraclepetroleum'],
  ['ORACLE-PETROLEUM', 'oraclepetroleum'],
  ['Oracle Petroleum', 'oraclepetroleum'],
  ['  Oracle   Petroleum  ', 'oraclepetroleum'],
  ['Test 1', 'test1'],
  ['test1', 'test1'],
  ["O'Brien & Sons, Inc.", 'obriensonsinc'],
  ['', ''],
];

if (process.env.NODE_ENV !== 'production') {
  for (const [input, expected] of NORMALIZE_TEST_VECTORS) {
    const actual = normalizeCompanyName(input);
    console.assert(
      actual === expected,
      `normalizeCompanyName(${JSON.stringify(input)}) = ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`
    );
  }
}

// Words that appear in so many company names that sharing one says nothing
// about whether two names are the same business ("Santos Trading" vs
// "Reyes Trading"). Used by the advisory similar-name hint only.
const COMMON_COMPANY_WORDS = new Set([
  'the', 'and', 'inc', 'ltd', 'co', 'corp', 'corporation', 'incorporated', 'company',
  'trading', 'enterprise', 'enterprises', 'group', 'international', 'philippines',
  'industries', 'store', 'stores', 'hardware', 'marketing', 'merchandising',
  'services', 'supply', 'supplies', 'sales', 'center', 'centre', 'general',
]);
const COMPANY_WORD_MIN_LENGTH = 3;

/**
 * Distinctive words of a RAW company name, for the similar-name hint. Must
 * split the raw name: `normalizeCompanyName()` removes every separator
 * (Migration 099), so "abctrading" has no word boundaries left to split on.
 */
export function companyNameWords(raw: string): string[] {
  const words = raw.toLowerCase().split(/[^a-z0-9]+/);
  return [...new Set(words.filter((w) => w.length >= COMPANY_WORD_MIN_LENGTH && !COMMON_COMPANY_WORDS.has(w)))];
}
