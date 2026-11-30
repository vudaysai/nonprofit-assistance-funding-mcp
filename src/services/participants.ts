import { withTenant, type Pool } from '../db/pool.js';
import { authorize, type Actor } from '../domain/permissions.js';

export interface ParticipantView {
  participant_id: string;
  first_name: string;
  last_name: string;
  status: 'ACTIVE' | 'INACTIVE';
}

export interface SearchParticipantsInput {
  query?: string | undefined;
  participant_id?: string | undefined;
  limit?: number | undefined;
}

/** Participant lookup by ID and/or case-insensitive name substring, scoped to the caller's nonprofit. */
export async function searchParticipants(
  pool: Pool,
  actor: Actor,
  input: SearchParticipantsInput,
): Promise<{ participants: ParticipantView[] }> {
  authorize(actor, 'records:read');
  const limit = input.limit ?? 25;
  return withTenant(pool, actor.nonprofitId, async (client) => {
    const { rows } = await client.query<{ id: string; first_name: string; last_name: string; status: 'ACTIVE' | 'INACTIVE' }>(
      `SELECT id, first_name, last_name, status
         FROM app.participants
        WHERE nonprofit_id = $1
          AND ($2::text IS NULL OR id = $2)
          AND ($3::text IS NULL OR position(lower($3) IN lower(first_name || ' ' || last_name)) > 0)
        ORDER BY last_name, first_name, id
        LIMIT $4`,
      [actor.nonprofitId, input.participant_id ?? null, input.query ?? null, limit],
    );
    return {
      participants: rows.map((r) => ({
        participant_id: r.id,
        first_name: r.first_name,
        last_name: r.last_name,
        status: r.status,
      })),
    };
  });
}
