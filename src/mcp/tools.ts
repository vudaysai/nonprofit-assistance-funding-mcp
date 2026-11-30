import { z } from 'zod';
import type { IdentityResolver } from '../auth/identity.js';
import type { Pool } from '../db/pool.js';
import { PERMISSIONS, isAllowed, type Actor, type Permission } from '../domain/permissions.js';
import { getFundingSummary, listFunds } from '../services/funds.js';
import { searchParticipants } from '../services/participants.js';
import { recordPayment } from '../services/payments.js';
import { approveRequest, createRequest, getRequest, listRequests, rejectRequest } from '../services/requests.js';
import {
  amountInput,
  categoryEnum,
  fundSummaryOutput,
  historyEntryOutput,
  idInput,
  idempotencyKeyInput,
  moneyOutput,
  paymentOutput,
  requestOutput,
  roleEnum,
  statusEnum,
  textInput,
} from './schemas.js';

export interface ToolContext {
  pool: Pool;
  resolveActor: IdentityResolver;
}

export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ToolDefinition<I extends z.ZodObject = z.ZodObject, O extends z.ZodObject = z.ZodObject> {
  name: string;
  title: string;
  description: string;
  input: I;
  output: O;
  annotations: ToolAnnotations;
  run: (ctx: ToolContext, actor: Actor, args: z.output<I>) => Promise<z.input<O>>;
}

function defineTool<I extends z.ZodObject, O extends z.ZodObject>(def: ToolDefinition<I, O>): ToolDefinition<I, O> {
  return def;
}

const READ: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
// Writes are idempotent in effect: create/pay replay on the same key, approve/reject are status-guarded.
const WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export const TOOLS = [
  defineTool({
    name: 'whoami',
    title: 'Who am I',
    description:
      'Returns the staff identity this server is acting as: name, role, nonprofit and the actions that role may perform. ' +
      'Identity is configured by the launcher, not by tool arguments.',
    input: z.strictObject({}),
    output: z.object({
      staff_id: z.string(),
      display_name: z.string(),
      role: roleEnum,
      nonprofit: z.object({ nonprofit_id: z.string(), name: z.string() }),
      permissions: z.array(z.string()),
    }),
    annotations: READ,
    run: async (_ctx, actor) => ({
      staff_id: actor.staffId,
      display_name: actor.displayName,
      role: actor.role,
      nonprofit: { nonprofit_id: actor.nonprofitId, name: actor.nonprofitName },
      permissions: (Object.keys(PERMISSIONS) as Permission[]).filter((p) => isAllowed(actor.role, p)),
    }),
  }),

  defineTool({
    name: 'search_participants',
    title: 'Search participants',
    description:
      "Look up participants in your nonprofit by exact participant_id and/or a case-insensitive name fragment. " +
      'Returns ID, name and status (only ACTIVE participants can receive new requests). Any staff role.',
    input: z.strictObject({
      query: textInput(1, 100).optional().describe('Name fragment, e.g. "alex" or "garcia".'),
      participant_id: idInput('Participant').optional(),
      limit: z.number().int().min(1).max(100).optional().describe('Default 25.'),
    }),
    output: z.object({
      participants: z.array(
        z.object({
          participant_id: z.string(),
          first_name: z.string(),
          last_name: z.string(),
          status: z.enum(['ACTIVE', 'INACTIVE']),
        }),
      ),
    }),
    annotations: READ,
    run: (ctx, actor, args) => searchParticipants(ctx.pool, actor, args),
  }),

  defineTool({
    name: 'list_funds',
    title: 'List funds',
    description: "List your nonprofit's funds with allocation and currently available amount. Any staff role.",
    input: z.strictObject({}),
    output: z.object({
      funds: z.array(z.object({ fund_id: z.string(), name: z.string(), allocation: moneyOutput, available: moneyOutput })),
    }),
    annotations: READ,
    run: (ctx, actor) => listFunds(ctx.pool, actor),
  }),

  defineTool({
    name: 'get_funding_summary',
    title: 'Get funding summary',
    description:
      'Funding summary per fund: allocation, committed (approved, unpaid), paid, available (allocation - committed - paid), ' +
      'pending (informational, not reserved) and request counts by status. Omit fund_id for all funds plus totals. Any staff role.',
    input: z.strictObject({ fund_id: idInput('Fund').optional() }),
    output: z.object({
      funds: z.array(fundSummaryOutput),
      totals: z.object({
        allocation: moneyOutput,
        committed: moneyOutput,
        paid: moneyOutput,
        available: moneyOutput,
        pending: moneyOutput,
      }),
    }),
    annotations: READ,
    run: (ctx, actor, args) => getFundingSummary(ctx.pool, actor, args),
  }),

  defineTool({
    name: 'create_assistance_request',
    title: 'Create assistance request',
    description:
      'Submit an assistance request for an existing ACTIVE participant against one of your funds. The request starts PENDING and ' +
      'reserves NO money; funds are reserved only when a program manager approves it. Requests cannot be edited after submission. ' +
      'Requires CASE_WORKER. Retrying with the same idempotency_key and identical inputs returns the original request (replayed=true).',
    input: z.strictObject({
      participant_id: idInput('Participant'),
      fund_id: idInput('Fund'),
      category: categoryEnum.describe('What the assistance is for.'),
      purpose: textInput(1, 500).describe('Short description of the need, 1-500 characters.'),
      amount: amountInput,
      idempotency_key: idempotencyKeyInput,
    }),
    output: z.object({
      request: requestOutput,
      replayed: z.boolean().describe('True if this matched an earlier call with the same idempotency_key.'),
    }),
    annotations: WRITE,
    run: (ctx, actor, args) => createRequest(ctx.pool, actor, args),
  }),

  defineTool({
    name: 'approve_request',
    title: 'Approve request',
    description:
      'Approve a PENDING request, atomically reserving its full amount against its fund. Fails with INSUFFICIENT_FUNDS if the fund ' +
      'cannot cover it, or INVALID_TRANSITION if the request is not PENDING (e.g. already approved). Requires PROGRAM_MANAGER.',
    input: z.strictObject({
      request_id: idInput('Request'),
      note: textInput(1, 500).optional().describe('Optional approval note.'),
    }),
    output: z.object({ request: requestOutput, fund: fundSummaryOutput }),
    annotations: WRITE,
    run: (ctx, actor, args) => approveRequest(ctx.pool, actor, args),
  }),

  defineTool({
    name: 'reject_request',
    title: 'Reject request',
    description:
      'Reject a PENDING request with a reason. Funding is unchanged. Fails with INVALID_TRANSITION if the request is not PENDING. ' +
      'Requires PROGRAM_MANAGER.',
    input: z.strictObject({
      request_id: idInput('Request'),
      reason: textInput(1, 500).describe('Why the request is rejected (required).'),
    }),
    output: z.object({ request: requestOutput, fund: fundSummaryOutput }),
    annotations: WRITE,
    run: (ctx, actor, args) => rejectRequest(ctx.pool, actor, args),
  }),

  defineTool({
    name: 'record_payment',
    title: 'Record simulated payment',
    description:
      'Record a simulated payment for the FULL approved amount of an APPROVED request (no amount input). Moves the amount from ' +
      'committed to paid; available is unchanged. A request can be paid only once. Requires FINANCE. Retrying with the same ' +
      'idempotency_key returns the original payment (replayed=true).',
    input: z.strictObject({
      request_id: idInput('Request'),
      idempotency_key: idempotencyKeyInput,
    }),
    output: z.object({
      request: requestOutput,
      payment: paymentOutput,
      fund: fundSummaryOutput,
      replayed: z.boolean(),
    }),
    annotations: WRITE,
    run: (ctx, actor, args) => recordPayment(ctx.pool, actor, args),
  }),

  defineTool({
    name: 'get_request',
    title: 'Get request',
    description: 'Get one assistance request in your nonprofit, including payment details and its full status history. Any staff role.',
    input: z.strictObject({ request_id: idInput('Request') }),
    output: z.object({ request: requestOutput, history: z.array(historyEntryOutput) }),
    annotations: READ,
    run: (ctx, actor, args) => getRequest(ctx.pool, actor, args),
  }),

  defineTool({
    name: 'list_requests',
    title: 'List requests',
    description:
      'List assistance requests in your nonprofit, newest first, optionally filtered by status, fund or participant. ' +
      'Pass next_cursor back as cursor to get the next page. Any staff role.',
    input: z.strictObject({
      status: statusEnum.optional(),
      fund_id: idInput('Fund').optional(),
      participant_id: idInput('Participant').optional(),
      limit: z.number().int().min(1).max(200).optional().describe('Default 50.'),
      cursor: z.string().min(1).max(200).optional(),
    }),
    output: z.object({ requests: z.array(requestOutput), next_cursor: z.string().nullable() }),
    annotations: READ,
    run: (ctx, actor, args) => listRequests(ctx.pool, actor, args),
  }),
] as const;
