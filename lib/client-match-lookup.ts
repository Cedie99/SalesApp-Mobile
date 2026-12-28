import { getDb } from './db';
import { matchClients, type ClientCandidate, type ClientMatches } from './client-match';

/**
 * Existing clients matching a typed name, from this phone only (its own
 * clients plus the downloaded company directory), so it works offline.
 * Drives the Create Client message; createClient() still runs its own gate.
 */
export async function findClientMatches(companyName: string, city: string | null): Promise<ClientMatches> {
  const db = await getDb();
  const candidates = await db.getAllAsync<ClientCandidate>(
    `SELECT id, company_name, city, agent_id FROM clients
     UNION ALL
     SELECT client_id AS id, company_name, city, NULL AS agent_id FROM company_names_snapshot
      WHERE client_id NOT IN (SELECT id FROM clients)`
  );
  return matchClients(companyName, city, candidates);
}
