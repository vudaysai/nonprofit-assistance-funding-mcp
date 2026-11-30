import { AppError } from './errors.js';

export const ROLES = ['CASE_WORKER', 'PROGRAM_MANAGER', 'FINANCE'] as const;
export type Role = (typeof ROLES)[number];

/** The caller, resolved on the server from a trusted identity. Never taken from tool input. */
export interface Actor {
  staffId: string;
  displayName: string;
  role: Role;
  nonprofitId: string;
  nonprofitName: string;
}

/** REQ-PERM-01..04: permission matrix within a nonprofit. */
export const PERMISSIONS = {
  'records:read': ['CASE_WORKER', 'PROGRAM_MANAGER', 'FINANCE'],
  'request:create': ['CASE_WORKER'],
  'request:decide': ['PROGRAM_MANAGER'],
  'payment:record': ['FINANCE'],
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

export function isAllowed(role: Role, permission: Permission): boolean {
  return (PERMISSIONS[permission] as readonly Role[]).includes(role);
}

export function authorize(actor: Actor, permission: Permission): void {
  if (!isAllowed(actor.role, permission)) {
    throw new AppError('FORBIDDEN', `Role ${actor.role} is not permitted to perform ${permission}.`, {
      role: actor.role,
      required_permission: permission,
      allowed_roles: PERMISSIONS[permission],
    });
  }
}
