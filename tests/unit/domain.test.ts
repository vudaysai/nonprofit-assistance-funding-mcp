import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/domain/errors.js';
import { formatCents, MAX_REQUEST_CENTS, parseAmountToCents } from '../../src/domain/money.js';
import { isAllowed, PERMISSIONS, ROLES } from '../../src/domain/permissions.js';
import { ALLOWED_TRANSITIONS, canTransition, REQUEST_STATUSES } from '../../src/domain/stateMachine.js';

describe('money', () => {
  it.each([
    ['300', 30_000],
    ['300.5', 30_050],
    ['300.50', 30_050],
    ['0.01', 1],
    ['0.10', 10],
    ['1000000.00', MAX_REQUEST_CENTS],
  ])('[REQ-VAL-01] parses %s to %d cents exactly', (input, cents) => {
    expect(parseAmountToCents(input)).toBe(cents);
  });

  it.each(['0', '0.00', '-1', '1.005', '1e3', ' 300', '300 ', '01.00', '.50', '1,000.00', 'abc', '', '1000000.01', 'NaN'])(
    '[REQ-VAL-01] rejects %j',
    (input) => {
      expect(() => parseAmountToCents(input)).toThrow(AppError);
    },
  );

  it('[REQ-VAL-01] uses integer arithmetic: 0.10 + 0.20 is exactly 0.30', () => {
    expect(formatCents(parseAmountToCents('0.10') + parseAmountToCents('0.20'))).toBe('0.30');
  });

  it('formats cents without floating point', () => {
    expect(formatCents(0)).toBe('0.00');
    expect(formatCents(5)).toBe('0.05');
    expect(formatCents(970_000)).toBe('9700.00');
    expect(formatCents(-150)).toBe('-1.50');
  });
});

describe('state machine', () => {
  it('[REQ-ST-01] permits exactly Pending->Approved, Pending->Rejected, Approved->Paid', () => {
    const allowed = REQUEST_STATUSES.flatMap((from) =>
      REQUEST_STATUSES.filter((to) => canTransition(from, to)).map((to) => `${from}->${to}`),
    );
    expect(allowed.sort()).toEqual(['APPROVED->PAID', 'PENDING->APPROVED', 'PENDING->REJECTED']);
  });

  it('[REQ-ST-01] REJECTED and PAID are terminal', () => {
    expect(ALLOWED_TRANSITIONS.REJECTED).toEqual([]);
    expect(ALLOWED_TRANSITIONS.PAID).toEqual([]);
  });
});

describe('permission matrix', () => {
  it('[REQ-PERM-01] every role can read', () => {
    for (const role of ROLES) expect(isAllowed(role, 'records:read')).toBe(true);
  });

  it('[REQ-PERM-02] [REQ-PERM-03] [REQ-PERM-04] each write permission belongs to exactly one role', () => {
    expect(PERMISSIONS['request:create']).toEqual(['CASE_WORKER']);
    expect(PERMISSIONS['request:decide']).toEqual(['PROGRAM_MANAGER']);
    expect(PERMISSIONS['payment:record']).toEqual(['FINANCE']);
  });
});
