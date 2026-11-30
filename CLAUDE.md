# CLAUDE.md

A headless, multi-tenant MCP server (stdio) for nonprofit emergency-assistance funding: TypeScript, PostgreSQL 17 and Docker Compose.

- **Behaviour** is defined in `docs/SPEC.md`. Read the relevant section before changing behaviour.
- **Structure:** `docs/ARCHITECTURE.md`.
- **Key decisions and changes, with reasons:** `docs/CHANGELOG.md`.

## Commands

| Goal | Docker (only Docker needed) | Host (Node 24, Postgres from `make up`) |
|---|---|---|
| Start Postgres | `make up` | same |
| Reset schema and seed | `make reset` | `npm run db:reset` |
| Full check (typecheck, lint, trace, tests) | `make check` | `npm run check` |
| Demo | `make demo` | `npm run demo` |
| Build `dist/` (needed by `.mcp.json`) | `make build` (images) | `npm run build` |
| Regenerate generated docs | — | `npm run dump-schemas`, `npm run trace`, `npm run test:report` |

## Rules that must never break

1. **Money is integer cents** (`BIGINT`, `*_cents`). Never use floats. Amounts enter as decimal strings and are parsed in `src/domain/money.ts`.
2. **The caller's nonprofit and role come only from the resolved `Actor`,** never from tool input, `_meta` or stored text. Input schemas stay strict (`z.strictObject`).
3. **All database access goes through `withTenant`,** as the runtime role `app_runtime`. Every query also filters on `nonprofit_id`.
4. **Approval locks the fund row (`FOR UPDATE`) before reading balances,** then re-checks status, then makes a guarded `UPDATE … WHERE status = …`. Don't reorder these steps.
5. **Every failed or unauthorized call leaves all business state unchanged.** No audit rows for failures; failures are logged to stderr only.
6. **stdout belongs to the MCP protocol.** No `console.*` in `src/` (lint enforces this); use the pino logger. Never log stored text (purpose, note, reason).
7. **Changing a status or transition means editing both `src/domain/stateMachine.ts` and the trigger,** plus tests.
8. **Schema changes go in a new migration file.** Never edit an existing migration once it has been shared.

## How to make a change

1. **Behaviour change:** update `docs/SPEC.md` (requirement row, acceptance criterion) and add a `docs/CHANGELOG.md` entry with the reason. Do this first.
2. **Write or adjust tests** whose titles start with the requirement ID, e.g. `it('[REQ-BUD-02] …')`. Comment the enforcing code with the same ID.
3. **Implement,** then run `npm run check`. It fails if a requirement has no test, or if a test or comment uses an undefined ID.
4. **Touching concurrency, guards or validation?** Break the protection on purpose, confirm the relevant tests fail, restore it, and record the result in the changelog with **[evidence]**.
5. **Never weaken or delete a test to make it pass.** Explain the failure instead.

## Limits

- **No new dependencies without asking.** Don't change pinned versions casually.
- **Don't silently edit `docs/SPEC.md`.** Disagreements with it go in the changelog, marked *needs decision*.
- **Don't edit generated files by hand:** `docs/tool-schemas.json`, `docs/TRACEABILITY.md`, `docs/TEST_RESULTS.md`.
- **Keep scope to the brief.** See the non-goals in `docs/SPEC.md` §1.

## Definition of done

- `npm run check` passes (or `make check`).
- The spec and changelog are updated for any behaviour change.
- Generated docs are regenerated.
- For risky changes: the manual mutation check is done and recorded.
