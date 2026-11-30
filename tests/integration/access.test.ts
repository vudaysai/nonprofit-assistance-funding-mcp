import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fixtureIdentityResolver } from '../../src/auth/identity.js';
import type { Pool } from '../../src/db/pool.js';
import type { Actor } from '../../src/domain/permissions.js';
import { getFundingSummary, listFunds } from '../../src/services/funds.js';
import { searchParticipants } from '../../src/services/participants.js';
import { recordPayment } from '../../src/services/payments.js';
import { approveRequest, createRequest, getRequest, listRequests, rejectRequest } from '../../src/services/requests.js';
import {
  clearActivity,
  connectAdmin,
  createTestPool,
  expectAppError,
  expectRejectedWithoutChange,
  loadCast,
  requestInput,
  STAFF_IDS,
  submit,
  type Cast,
} from '../helpers.js';

let pool: Pool;
let admin: pg.Client;
let cast: Cast;

beforeAll(async () => {
  pool = createTestPool();
  admin = await connectAdmin();
  cast = await loadCast(pool);
});
afterAll(async () => {
  await pool.end();
  await admin.end();
});
beforeEach(() => clearActivity(admin));

describe('identity', () => {
  it('[REQ-ID-01] missing identity is UNAUTHENTICATED', async () => {
    await expectAppError(fixtureIdentityResolver(pool, undefined)(), 'UNAUTHENTICATED');
  });

  it('[REQ-ID-02] unknown identity is UNAUTHENTICATED', async () => {
    await expectAppError(fixtureIdentityResolver(pool, 'staff_does_not_exist')(), 'UNAUTHENTICATED');
  });

  it('[REQ-ID-03] inactive identity is UNAUTHENTICATED', async () => {
    await expectAppError(fixtureIdentityResolver(pool, STAFF_IDS.cbInactive)(), 'UNAUTHENTICATED');
  });

  it('[REQ-ID-04] role and nonprofit come from the server-side staff record', async () => {
    expect(cast.manager).toEqual({
      staffId: 'staff_cb_manager',
      displayName: 'Morgan Patel',
      role: 'PROGRAM_MANAGER',
      nonprofitId: 'np_community_bridge',
      nonprofitName: 'Community Bridge',
    });
  });
});

describe('role restrictions', () => {
  it('[REQ-PERM-01] all three roles can read records and summaries', async () => {
    const id = await submit(pool, cast.caseWorker);
    for (const actor of [cast.caseWorker, cast.manager, cast.finance]) {
      expect((await searchParticipants(pool, actor, { query: 'alex' })).participants).toHaveLength(1);
      expect((await listFunds(pool, actor)).funds).toHaveLength(2);
      expect((await getFundingSummary(pool, actor, {})).funds).toHaveLength(2);
      expect((await listRequests(pool, actor, {})).requests).toHaveLength(1);
      expect((await getRequest(pool, actor, { request_id: id })).request.request_id).toBe(id);
    }
  });

  it.each([
    ['manager', 'manager'],
    ['finance', 'finance'],
  ] as const)('[REQ-PERM-02] %s cannot create requests', async (_label, who) => {
    await expectRejectedWithoutChange(admin, () => createRequest(pool, cast[who], requestInput()), 'FORBIDDEN');
  });

  it.each([
    ['case worker', 'caseWorker'],
    ['finance', 'finance'],
  ] as const)('[REQ-PERM-03] %s cannot approve or reject', async (_label, who) => {
    const id = await submit(pool, cast.caseWorker);
    await expectRejectedWithoutChange(admin, () => approveRequest(pool, cast[who], { request_id: id }), 'FORBIDDEN');
    await expectRejectedWithoutChange(admin, () => rejectRequest(pool, cast[who], { request_id: id, reason: 'no' }), 'FORBIDDEN');
  });

  it.each([
    ['case worker', 'caseWorker'],
    ['manager', 'manager'],
  ] as const)('[REQ-PERM-04] %s cannot record payments', async (_label, who) => {
    const id = await submit(pool, cast.caseWorker);
    await approveRequest(pool, cast.manager, { request_id: id });
    await expectRejectedWithoutChange(
      admin,
      () => recordPayment(pool, cast[who], { request_id: id, idempotency_key: 'pay-forbidden-1' }),
      'FORBIDDEN',
    );
  });

  it('[REQ-PERM-03] role is checked before the record is looked up (no existence leak)', async () => {
    const id = await submit(pool, cast.caseWorker);
    await expectAppError(approveRequest(pool, cast.hrCaseWorker, { request_id: id }), 'FORBIDDEN');
  });
});

describe('nonprofit boundaries', () => {
  let cbRequest: string;
  beforeEach(async () => {
    cbRequest = await submit(pool, cast.caseWorker);
  });

  it('[REQ-TEN-01] other nonprofits cannot see records (NOT_FOUND, not FORBIDDEN)', async () => {
    const hr: Actor = cast.hrFinance;
    await expectAppError(getRequest(pool, hr, { request_id: cbRequest }), 'NOT_FOUND');
    expect((await listRequests(pool, hr, {})).requests).toEqual([]);
    expect((await searchParticipants(pool, hr, { participant_id: 'part_cb_001' })).participants).toEqual([]);
    expect((await searchParticipants(pool, hr, { query: 'alex' })).participants).toEqual([]);
    await expectAppError(getFundingSummary(pool, hr, { fund_id: 'fund_cb_emergency' }), 'NOT_FOUND');
    expect((await listFunds(pool, hr)).funds.map((f) => f.fund_id).sort()).toEqual(['fund_hr_general', 'fund_hr_utilities']);
  });

  it('[REQ-TEN-02] other nonprofits cannot approve, reject or pay', async () => {
    await expectRejectedWithoutChange(admin, () => approveRequest(pool, cast.hrManager, { request_id: cbRequest }), 'NOT_FOUND');
    await expectRejectedWithoutChange(
      admin,
      () => rejectRequest(pool, cast.hrManager, { request_id: cbRequest, reason: 'x' }),
      'NOT_FOUND',
    );
    await approveRequest(pool, cast.manager, { request_id: cbRequest });
    await expectRejectedWithoutChange(
      admin,
      () => recordPayment(pool, cast.hrFinance, { request_id: cbRequest, idempotency_key: 'pay-cross-0001' }),
      'NOT_FOUND',
    );
  });

  it("[REQ-TEN-02] cannot create a request against another nonprofit's participant or fund", async () => {
    await expectRejectedWithoutChange(
      admin,
      () => createRequest(pool, cast.hrCaseWorker, requestInput({ participant_id: 'part_cb_001', fund_id: 'fund_hr_general' })),
      'NOT_FOUND',
    );
    await expectRejectedWithoutChange(
      admin,
      () => createRequest(pool, cast.hrCaseWorker, requestInput({ participant_id: 'part_hr_001', fund_id: 'fund_cb_emergency' })),
      'NOT_FOUND',
    );
  });
});
