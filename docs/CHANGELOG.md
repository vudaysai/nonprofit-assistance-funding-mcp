# Changelog

Key decisions, the discussions that shaped them, and the changes that followed. Current behaviour is defined in [SPEC.md](SPEC.md) and structure in [ARCHITECTURE.md](ARCHITECTURE.md); the plan made before any code is [history/initial-plan.md](history/initial-plan.md). Entries marked **[evidence]** were confirmed by an independent check (a failing test, a deliberate mutation, or reading library source) rather than taken on trust.

## Key decisions

| Decision | Chosen | Alternatives considered | Why |
|---|---|---|---|
| Storage | PostgreSQL in Docker Compose | SQLite (the first plan) | Per-fund row locks, row-level security and column grants; real interleaving inside one async process. Docker is the only prerequisite. |
| Money | `BIGINT` integer cents; input as a decimal string such as `"300.00"` | Float; `NUMERIC` | Floats round. `NUMERIC` comes back from `pg` as a string (needs a decimal library) and silently rounds `1.005`. Cents are exact in JavaScript up to 2^53. USD only. |
| Balances | Derived from request statuses | Stored counters on the fund | One source of truth that cannot drift. Cost: one indexed sum per approval. |
| Approval under concurrency | Lock the fund row (`FOR UPDATE`), re-check status, sum, guarded `UPDATE` | `SERIALIZABLE` with retries; advisory locks; conditional counter update | Explicit and per fund; `READ COMMITTED` is enough; one lock order, so no deadlocks. |
| Retries | Required idempotency key on create and pay; a replay returns the current state | No keys | AI clients retry. Same key with different input is `IDEMPOTENCY_CONFLICT`. |
| Unknown arguments | Rejected (strict input schemas) | zod's default of silently dropping them | A `role` or `nonprofit_id` argument must fail loudly, not be ignored. |
| Identity | `STAFF_ID` from the launcher, resolved on every call | Resolve once at startup | Deactivation takes effect immediately; mirrors per-request token checks over HTTP. |
| Production auth | Documented only (SPEC §8, open questions in §9) | A placeholder token endpoint or JWT check | Over stdio it adds no real security and is outside the brief. |
| Other nonprofit's records | `NOT_FOUND` | `FORBIDDEN` | Does not reveal that the record exists. |
| Failed calls | Logged to stderr only; no audit row | Audit failures too | Writing an audit row would itself be a state change. |
| Unfundable requests | Stay `PENDING` until a manager rejects them | Auto-reject when approval fails | Auto-rejecting breaks "failures change nothing" and would reject requests that only lost a lock race. |
| Request IDs | Prefixed text, matched exactly | UUIDs; prefix matching | Readable fixtures. The server never guesses an ID for an irreversible action. Production would add a UUID key behind the public ID. |
| Naming | `nonprofit-assistance-funding-mcp`, env `STAFF_ID` | Names based on "Community Bridge" | Community Bridge is one tenant in the seed data, not the product. |
| Traceability | Generated from the spec and enforced by `npm run check` | A hand-kept matrix | A requirement without a test, or a test citing an unknown ID, fails the build. |

## Changes

### Planning review, before any code
- **[evidence]** A second review of the first plan found gaps that would have shipped silently:
  - SQLite ignores foreign keys unless enabled per connection;
  - zod drops unknown keys, so smuggled `role` arguments would pass unnoticed (→ strict schemas);
  - auditing failed attempts is itself a state change (→ stderr only);
  - the order of checks and the retry-key edge cases were undefined;
  - a payment needs no amount input.
- Storage moved from SQLite to PostgreSQL with Docker Compose, adding row-level security, column grants and per-fund locks.

### Found while building
- **[evidence]** Reading the MCP SDK source showed that input-schema failures come back as plain text. So the JSON error envelope covers business errors only.
- **[evidence]** The SDK client validates `structuredContent` against the success schema even when `isError` is set. So error results carry the envelope as text, with no `structuredContent`.
- `SELECT … FOR UPDATE` needs an update privilege, so the runtime role got `UPDATE(updated_at)` on funds only; the allocation stays read-only.
- A status re-check after taking the lock means the loser of an approval race gets `INVALID_TRANSITION`, not a misleading `INSUFFICIENT_FUNDS`.
- **[evidence]** The reset test failed because the seed used `now()`. The seed now uses a fixed timestamp, so two resets produce identical data.

### Untrusted input
- One text rule, shared by the input schemas and the services, rejects control, zero-width and bidirectional-override characters. The approval note gained the same length check.
- New tests cover:
  - injected instructions in stored text;
  - unsafe characters in every text field;
  - SQL-injection strings;
  - `role`, `staff_id` and `nonprofit_id` arguments on all 10 tools;
  - identity claims in `_meta`;
  - stored text never reaching the logs.
- **[evidence]** A test titled "cannot claim a role or nonprofit" never actually sent `nonprofit_id`. It does now.

### Specification and traceability
- `SPEC.md` was reconciled with the implementation. The original plan is kept unchanged alongside it.
- `scripts/trace.ts` generates `TRACEABILITY.md` and fails the check on gaps. `CLAUDE.md` sets the rules for AI coding agents working in the repo.

### Replies dropped at shutdown (REQ-MCP-04)
- **Found during porting:** a client that sent a request and closed stdin straight away got no reply. Real MCP clients keep stdin open, so they were not affected.
- **[evidence]** No data was at risk: the unanswered transaction rolled back, leaving 0 rows.
- **Fixed in the change workflow's order:**
  1. spec requirement and acceptance criterion;
  2. a test that failed first;
  3. the fix: shutdown waits, up to 10 seconds, until every received request has been answered.

## Evidence: protections broken on purpose

Each protection was removed, the tests were run, and the protection was restored and re-verified.

| Protection removed | What happened |
|---|---|
| `FOR UPDATE` on the approval fund lock | 20 concurrent $60 approvals on a $500 fund all succeeded (8 should); 8 of 8 cross-process approvals succeeded. The race tests failed. |
| Strict input schemas | 12 argument-smuggling tests failed. |
| Invisible-character rule | 20 tests failed. |
| Shutdown wait | The shutdown test failed. |
| Traceability (a requirement with no test; a test citing an undefined ID) | `npm run check` exited with code 1. |

## Known gaps

- **Performance:** a covering index for the approval sum, and a `(nonprofit_id, seq)` index for listing.
- **Hardening:** lock, statement and idle-transaction timeouts. A stuck transaction would block approvals on its fund indefinitely.
- **Tests:**
  - no test yet proves that approvals on different funds don't block each other;
  - whether an AI client acts on injected text needs an evaluation with a real model, which is out of scope.
