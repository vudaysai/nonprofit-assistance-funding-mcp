import type { Role } from '../domain/permissions.js';

/**
 * Synthetic seed data: two fictional nonprofits, each with fixture staff
 * identities, participants and funds. IDs are stable so the demo, client
 * configs and tests can refer to them.
 */

export const NONPROFITS = [
  { id: 'np_community_bridge', name: 'Community Bridge' },
  { id: 'np_harbor_relief', name: 'Harbor Relief Network' },
] as const;

export interface StaffFixture {
  id: string;
  nonprofitId: string;
  displayName: string;
  role: Role;
  active: boolean;
}

export const STAFF: readonly StaffFixture[] = [
  { id: 'staff_cb_caseworker', nonprofitId: 'np_community_bridge', displayName: 'Casey Rivera', role: 'CASE_WORKER', active: true },
  { id: 'staff_cb_caseworker_2', nonprofitId: 'np_community_bridge', displayName: 'Jordan Lee', role: 'CASE_WORKER', active: true },
  { id: 'staff_cb_manager', nonprofitId: 'np_community_bridge', displayName: 'Morgan Patel', role: 'PROGRAM_MANAGER', active: true },
  { id: 'staff_cb_finance', nonprofitId: 'np_community_bridge', displayName: 'Avery Chen', role: 'FINANCE', active: true },
  { id: 'staff_cb_inactive', nonprofitId: 'np_community_bridge', displayName: 'Riley Brooks', role: 'CASE_WORKER', active: false },
  { id: 'staff_hr_caseworker', nonprofitId: 'np_harbor_relief', displayName: 'Dana Okafor', role: 'CASE_WORKER', active: true },
  { id: 'staff_hr_manager', nonprofitId: 'np_harbor_relief', displayName: 'Quinn Alvarez', role: 'PROGRAM_MANAGER', active: true },
  { id: 'staff_hr_finance', nonprofitId: 'np_harbor_relief', displayName: 'Rowan Kim', role: 'FINANCE', active: true },
];

export const PARTICIPANTS = [
  { id: 'part_cb_001', nonprofitId: 'np_community_bridge', firstName: 'Alex', lastName: 'Johnson', status: 'ACTIVE' },
  { id: 'part_cb_002', nonprofitId: 'np_community_bridge', firstName: 'Sam', lastName: 'Garcia', status: 'ACTIVE' },
  { id: 'part_cb_003', nonprofitId: 'np_community_bridge', firstName: 'Taylor', lastName: 'Nguyen', status: 'ACTIVE' },
  { id: 'part_cb_004', nonprofitId: 'np_community_bridge', firstName: 'Jamie', lastName: 'Smith', status: 'INACTIVE' },
  { id: 'part_hr_001', nonprofitId: 'np_harbor_relief', firstName: 'Morgan', lastName: 'Davis', status: 'ACTIVE' },
  { id: 'part_hr_002', nonprofitId: 'np_harbor_relief', firstName: 'Chris', lastName: 'Martinez', status: 'ACTIVE' },
  { id: 'part_hr_003', nonprofitId: 'np_harbor_relief', firstName: 'Pat', lastName: 'Wilson', status: 'ACTIVE' },
] as const;

export const FUNDS = [
  // $10,000 fund reproduces the business-case example ($300 approve/pay -> $9,700 available).
  { id: 'fund_cb_emergency', nonprofitId: 'np_community_bridge', name: 'Emergency Housing & Utilities Fund', allocationCents: 1_000_000 },
  // Small fund for insufficient-funds and race scenarios.
  { id: 'fund_cb_transport', nonprofitId: 'np_community_bridge', name: 'Transportation Assistance Fund', allocationCents: 50_000 },
  { id: 'fund_hr_general', nonprofitId: 'np_harbor_relief', name: 'General Relief Fund', allocationCents: 2_500_000 },
  { id: 'fund_hr_utilities', nonprofitId: 'np_harbor_relief', name: 'Utility Shutoff Prevention Fund', allocationCents: 100_000 },
] as const;
