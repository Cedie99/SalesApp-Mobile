// Pure helpers (no native imports, so they run under Vitest) for deciding
// whether this phone's offline copy of the company directory
// (`company_names_snapshot`, refreshed about every 20 minutes online) is recent
// enough to trust when the live server duplicate check can't be reached.

/** Older than this, an offline duplicate check is too stale to allow creating a client. */
export const COMPANY_DIRECTORY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function isCompanyDirectoryFresh(refreshedAt: string | null, now: number = Date.now()): boolean {
  if (!refreshedAt) return false;
  const time = new Date(refreshedAt).getTime();
  if (Number.isNaN(time)) return false;
  return now - time <= COMPANY_DIRECTORY_MAX_AGE_MS;
}

/** "5m ago" / "3h ago" / "2d ago" / "never" — for the Create Client warning copy. */
export function formatDirectoryAge(refreshedAt: string | null, now: number = Date.now()): string {
  if (!refreshedAt) return 'never';
  const time = new Date(refreshedAt).getTime();
  if (Number.isNaN(time)) return 'never';
  const minutes = Math.max(0, Math.floor((now - time) / 60000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}
