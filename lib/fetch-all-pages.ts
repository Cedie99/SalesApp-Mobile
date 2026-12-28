// Supabase caps every response at 1,000 rows and signals it only by returning
// fewer rows: no error, no flag. Any read that can exceed that must page, or it
// silently drops records (bulk-imported clients missing on mobile, 2026-12).

/** Supabase's `db-max-rows` on this project. */
export const SUPABASE_PAGE_SIZE = 1000;

interface PageResult {
  data: unknown[] | null;
  error: { message: string } | null;
}

/**
 * Reads every page of a live query. `page` gets an inclusive row range for
 * `.range()`. The query MUST end its ordering with a unique column (`id`):
 * a bulk import gives thousands of rows the same `created_at`, and tied rows
 * can otherwise repeat or go missing between pages.
 */
export async function fetchAllPages<T>(page: (from: number, to: number) => PromiseLike<PageResult>): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += SUPABASE_PAGE_SIZE) {
    const { data, error } = await page(from, from + SUPABASE_PAGE_SIZE - 1);
    if (error) throw error;
    const batch = (data ?? []) as T[];
    for (const row of batch) rows.push(row);
    if (batch.length < SUPABASE_PAGE_SIZE) return rows;
  }
}
