import type { Pool } from '../db/pool.js';
import { AppError } from '../domain/errors.js';
import { ROLES, type Actor, type Role } from '../domain/permissions.js';

/**
 * Resolves the caller for one tool call. Locally this is a fixture staff ID
 * chosen by the launcher (STAFF_ID). In an HTTP deployment the same
 * interface would be backed by a validated OAuth access token, leaving the
 * services unchanged.
 */
export type IdentityResolver = () => Promise<Actor>;

interface StaffRow {
  staff_id: string;
  nonprofit_id: string;
  nonprofit_name: string;
  display_name: string;
  role: string;
  active: boolean;
}

/**
 * REQ-ID-01..03: resolved on every call (so deactivation takes effect
 * immediately); missing, unknown or inactive identities are rejected.
 * Role and nonprofit come only from the server-side staff record.
 */
export function fixtureIdentityResolver(pool: Pool, staffId: string | undefined): IdentityResolver {
  return async () => {
    if (!staffId) {
      throw new AppError(
        'UNAUTHENTICATED',
        'No staff identity configured. The launcher must set STAFF_ID to a known staff ID.',
      );
    }
    const { rows } = await pool.query<StaffRow>('SELECT * FROM app.resolve_staff($1)', [staffId]);
    const row = rows[0];
    if (!row) throw new AppError('UNAUTHENTICATED', 'Unknown staff identity.');
    if (!row.active) throw new AppError('UNAUTHENTICATED', 'Staff identity is inactive.');
    if (!(ROLES as readonly string[]).includes(row.role)) {
      throw new AppError('UNAUTHENTICATED', 'Staff identity has no recognised role.');
    }
    return {
      staffId: row.staff_id,
      displayName: row.display_name,
      role: row.role as Role,
      nonprofitId: row.nonprofit_id,
      nonprofitName: row.nonprofit_name,
    };
  };
}
