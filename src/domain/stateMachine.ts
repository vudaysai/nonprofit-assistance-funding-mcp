import { AppError } from './errors.js';

export const REQUEST_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'PAID'] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

/**
 * REQ-ST-01: the only permitted transitions. Kept as data so a requirement
 * change (e.g. adding CANCELLED) is a one-line edit plus tests.
 * The database trigger app.guard_request_update mirrors this table.
 */
export const ALLOWED_TRANSITIONS: Readonly<Record<RequestStatus, readonly RequestStatus[]>> = {
  PENDING: ['APPROVED', 'REJECTED'],
  APPROVED: ['PAID'],
  REJECTED: [],
  PAID: [],
};

export function canTransition(from: RequestStatus, to: RequestStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function invalidTransition(requestId: string, from: RequestStatus, to: RequestStatus): AppError {
  return new AppError(
    'INVALID_TRANSITION',
    `Request ${requestId} is ${from}; it cannot move to ${to}.`,
    { request_id: requestId, current_status: from, attempted_status: to, allowed: ALLOWED_TRANSITIONS[from] },
  );
}

export function assertTransition(requestId: string, from: RequestStatus, to: RequestStatus): void {
  if (!canTransition(from, to)) throw invalidTransition(requestId, from, to);
}
