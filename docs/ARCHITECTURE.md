# Architecture

How the Assistance Funding MCP server (`nonprofit-assistance-funding-mcp`) is built. It is a headless MCP server over stdio, with PostgreSQL as the only stateful component. Every correctness guarantee (no overspend, pay once, tenant isolation) is enforced in the database transaction, never in process memory, so any number of server processes can share one database.

## 1. System context

```mermaid
flowchart LR
  subgraph Client["MCP client: Claude Desktop, VS Code, demo script, e2e tests"]
    CW["entry: assistance-caseworker"]
    PM["entry: assistance-manager"]
    FI["entry: assistance-finance"]
  end
  CW -->|"spawns, stdio<br/>STAFF_ID=staff_cb_caseworker"| S1["server process"]
  PM -->|"spawns, stdio<br/>STAFF_ID=staff_cb_manager"| S2["server process"]
  FI -->|"spawns, stdio<br/>STAFF_ID=staff_cb_finance"| S3["server process"]
  S1 & S2 & S3 -->|"role app_runtime<br/>pool of 5 connections"| DB[("PostgreSQL<br/>schema: app")]
  S1 & S2 & S3 -.->|"JSON logs"| ERR["stderr"]
```

- **One process per client entry.** An MCP client starts the server and talks JSON-RPC over its stdin/stdout. The staff identity is fixed when the process is launched, from `STAFF_ID`, and is never taken from tool arguments.
- **stdout is reserved for the protocol.** Application logs go to stderr as JSON (pino). The `no-console` lint rule enforces this, and an e2e test fails if stdout carries anything that is not a protocol message.
- **The database is the coordination point.** Three clients means three processes writing concurrently. The design treats that as the normal case (see §4).

## 2. Inside one server process

```mermaid
flowchart TD
  IDX["src/index.ts<br/>config, logger, pool, DB readiness check, stdio transport"]
  MCP["src/mcp/<br/>server.ts: McpServer, registerTool, executeTool<br/>tools.ts + schemas.ts: names, descriptions, zod I/O schemas"]
  AUTH["src/auth/identity.ts<br/>IdentityResolver: STAFF_ID to Actor"]
  SVC["src/services/<br/>requests, payments, funds, participants"]
  DOM["src/domain/<br/>money, stateMachine, permissions, errors (pure, no I/O)"]
  POOL["src/db/pool.ts<br/>withTenant: one transaction per call, tenant set txn-local"]
  PG[("PostgreSQL")]
  IDX --> MCP
  MCP --> AUTH
  MCP --> SVC
  SVC --> DOM
  SVC --> POOL
  AUTH --> PG
  POOL --> PG
```

Layer rules:

| Layer | Owns | Must not |
|---|---|---|
| `domain/` | Business rules as data and pure functions: transition table, permission matrix, cent arithmetic | Do I/O |
| `services/` | Use cases `(pool, actor, input)`: authorize, then run SQL inside `withTenant`, throw `AppError` | Know about MCP |
| `mcp/` | Tool contracts, descriptions, error envelope, logging per call | Contain business rules |
| `auth/` | Turning a trusted credential into an `Actor` | Trust anything in tool input |
| `index.ts` | Wiring and shutdown | Write to stdout |

Because services do not depend on MCP, the integration and concurrency suites call them directly. The e2e suite covers the same behaviour through the real protocol.

## 3. Life of a tool call

1. **Input shape.** The SDK validates the arguments against the tool's strict zod schema. Unknown keys such as `role` or `nonprofit_id` are rejected. A failure here comes back as SDK text: `Input validation error: …`.
2. **Identity.** `resolveActor()` looks up `STAFF_ID` through `app.resolve_staff` on every call. A missing, unknown or inactive identity gives `UNAUTHENTICATED`.
3. **Permission.** The service calls `authorize(actor, permission)` before touching data and returns `FORBIDDEN`. Because this happens before any lookup, the response reveals nothing about which records exist.
4. **Tenant transaction.** `withTenant` runs `BEGIN` and `set_config('app.nonprofit_id', …, true)`. The setting lasts only for this transaction, so it is safe with pooled connections.
5. **Scoped lookup.** Every query filters on `nonprofit_id`, and RLS filters again. A record that belongs to another nonprofit is indistinguishable from a missing one and gives `NOT_FOUND`.
6. **Business checks and writes.** Transition, funds and idempotency checks; guarded `UPDATE`/`INSERT`; one audit event; `COMMIT`.
7. **Result.** Success returns `structuredContent` plus the same JSON as text. A business error returns `isError` with `{"error":{code,message,details}}` as text and no `structuredContent`, because the SDK client validates `structuredContent` against the success schema even on errors. Each call writes one stderr line with `tool, staff_id, outcome, error_code, duration_ms`.

## 4. Approval under concurrency

```mermaid
sequenceDiagram
  participant A as approve call A
  participant B as approve call B
  participant DB as PostgreSQL
  A->>DB: BEGIN, read request (PENDING)
  B->>DB: BEGIN, read request (PENDING)
  A->>DB: SELECT fund FOR UPDATE (lock granted)
  B->>DB: SELECT fund FOR UPDATE (waits)
  A->>DB: re-check status, sum balances, UPDATE request WHERE status = PENDING, audit
  A->>DB: COMMIT (lock released)
  DB-->>B: lock granted
  B->>DB: re-check status, sum balances (now includes A)
  Note over B,DB: not enough left gives INSUFFICIENT_FUNDS and rollback, otherwise approve and COMMIT
```

- **Lock first, then read balances.** In READ COMMITTED each statement sees everything committed before it starts. So once B holds the fund lock, its sum includes A's reservation. Taking the lock after reading the balance would reopen the race.
- **The lock covers one fund, not the database.** Approvals on different funds never wait for each other.
- **Re-check the status after the lock.** If a competing call approved or rejected this same request while B was waiting, B returns `INVALID_TRANSITION` rather than a misleading `INSUFFICIENT_FUNDS`.
- **The guarded `UPDATE … WHERE status = 'PENDING'`** is the final at-most-once guarantee. The table trigger rejects any illegal transition the code might still attempt.
- **Payment takes no fund lock**, because available does not change (it was already reduced at approval). `UPDATE … WHERE status = 'APPROVED'` plus `UNIQUE(request_id)` on payments ensure a request is paid once.
- **Verified** by `tests/concurrency/races.test.ts` (20 concurrent approvals on a $500 fund, five rounds; same-request and payment races) and by the 4-process test in `tests/e2e/mcp.test.ts`. Mutation check: with `FOR UPDATE` removed, all 20 approvals succeeded ($1,200 committed on $500) and the tests failed.

## 5. Data model and states

```mermaid
erDiagram
  NONPROFITS ||--o{ STAFF : employs
  NONPROFITS ||--o{ PARTICIPANTS : serves
  NONPROFITS ||--o{ FUNDS : holds
  PARTICIPANTS ||--o{ ASSISTANCE_REQUESTS : "receives"
  FUNDS ||--o{ ASSISTANCE_REQUESTS : "pays for"
  STAFF ||--o{ ASSISTANCE_REQUESTS : "creates / decides"
  ASSISTANCE_REQUESTS ||--o| PAYMENTS : "paid by"
  ASSISTANCE_REQUESTS ||--o{ AUDIT_EVENTS : "history"
  FUNDS {
    text id PK
    text nonprofit_id FK
    bigint allocation_cents
  }
  ASSISTANCE_REQUESTS {
    text id PK
    bigint seq "pagination order"
    text nonprofit_id FK
    text participant_id FK
    text fund_id FK
    bigint amount_cents
    text status
    text idempotency_key
  }
  PAYMENTS {
    text id PK
    text request_id "UNIQUE"
    bigint amount_cents
    text idempotency_key
  }
```

```mermaid
stateDiagram-v2
  [*] --> PENDING: create (nothing reserved)
  PENDING --> APPROVED: approve (reserve full amount)
  PENDING --> REJECTED: reject (funding unchanged)
  APPROVED --> PAID: record_payment (committed to paid)
  REJECTED --> [*]
  PAID --> [*]
```

- **Every child row carries `nonprofit_id`.** Foreign keys are composite, `(nonprofit_id, fund_id) → funds(nonprofit_id, id)`, so a request cannot reference another nonprofit's fund, participant or staff member.
- **Money is `BIGINT` cents** with `CHECK (> 0)`. Input is a decimal string parsed without floating point. The pg int8 parser rejects values above 2^53.
- **Balances are derived, not stored:** committed = Σ APPROVED, paid = Σ PAID, available = allocation − committed − paid. Nothing can drift out of sync.
- **The state table** in `src/domain/stateMachine.ts` is mirrored by the trigger `app.guard_request_update`. Changing a transition means editing both, plus tests.

## 6. Defence in depth

| Invariant | Application layer | Database layer | Tests |
|---|---|---|---|
| Nonprofit isolation | `nonprofit_id` from `Actor` in every query | RLS on every table, composite FKs | `integration/access`, `integration/database-guards` |
| No overspend | Fund lock, then derived balance check | Row lock (`FOR UPDATE`) | `concurrency/races`, `e2e/mcp` |
| Requests immutable after submission | No edit tool | Column-level grants, trigger | `integration/database-guards` |
| Legal transitions only | Transition table, status-guarded `UPDATE` | Trigger | `integration/lifecycle`, `integration/database-guards` |
| Pay once, full amount | Guarded `UPDATE`, amount copied from the request (no amount input) | `UNIQUE(request_id)` | `integration/lifecycle`, `concurrency/races` |
| No duplicate create or pay on retry | Idempotency key + input hash, replay or `IDEMPOTENCY_CONFLICT` | `UNIQUE(nonprofit_id, staff, key)` | `integration/lifecycle`, `concurrency/races` |
| Identity and role from the server only | Strict input schemas, `resolve_staff` per call | `SECURITY DEFINER` lookup | `integration/access`, `e2e/mcp` |
| Exact money | String parsing, integer cents | `BIGINT`, `CHECK` | `unit/domain` |

**Database roles:**
- `postgres` (superuser) is used only by the reset command and the test harness.
- `app_owner` (`NOLOGIN`) owns the schema and runs migrations.
- `app_runtime` is the only role the server uses. It is not the table owner, so RLS applies, and it is `NOBYPASSRLS`. It may:
  - read reference data;
  - insert requests, payments and audit events;
  - update only the lifecycle columns, plus `funds.updated_at`. Postgres requires an update grant on at least one column to take `FOR UPDATE`; the allocation itself stays read-only.

## 7. Local topology

| Compose service | Image | Role | Started by |
|---|---|---|---|
| `db` | `postgres:17.12-alpine`, `127.0.0.1:55432`, volume `pgdata` | The only stateful component | `make up` (also run by the other targets) |
| `app` | `nonprofit-assistance-funding-mcp:0.1.0` (runtime stage: production deps + `dist/`, non-root) | stdio MCP server, one container per client session | MCP client config, `make reset`, `make demo`, `make start` |
| `dev` | `nonprofit-assistance-funding-mcp-dev:0.1.0` (dev stage: source + tooling) | Typecheck, lint, tests | `make test`, `make check` |

- MCP clients launch `docker compose run --rm -i -T -e STAFF_ID=<id> app`. The `-T` flag is required: a TTY would corrupt the stdio stream.
- Host mode runs the same code with `node dist/src/index.js` and `DATABASE_URL` pointing at `127.0.0.1:55432`.
- Tests use a separate `assistance_funding_test` database, reset once per run and cleared before each test.

## 8. Scaling and the production path

- **Locally, scaling means more processes.** Correctness lives in the database, so concurrent processes are safe. The 4-process e2e test exercises this.
- **No Node cluster mode.** A stdio pipe belongs to one process and cannot be shared between workers. Production scaling would use container replicas, not `cluster`.
- **Production (not built):** stateless Streamable HTTP behind a load balancer, with the `IdentityResolver` swapped for OAuth access-token validation and a mapping to staff membership. The services, RLS and audit trail stay unchanged. The full design is in [SPEC §8](SPEC.md#8-production-security-http-hosted-server-not-built) and the open questions A1–A9 in [SPEC §9](SPEC.md#9-open-questions).

## 9. Key decisions

| Decision | Chosen | Alternatives considered | Reason |
|---|---|---|---|
| Storage | PostgreSQL 17 in Docker Compose | SQLite | Per-fund row locks, RLS, column grants; matches production. Cost: Docker is required. |
| Balance model | Derived from request statuses | Stored counters on the fund | One source of truth, no drift. Cost: one indexed `SUM` per approval. |
| Concurrency control | `FOR UPDATE` on the fund row | `SERIALIZABLE` with retries, advisory locks, conditional counter update | Explicit and per-fund, with no retry loop; easy to trace and to break in a mutation test. |
| Amount input | Decimal string `"300.00"` | Integer cents | An AI client sending `300` meaning dollars cannot become $3.00. Parsed without floats. |
| Cross-tenant response | `NOT_FOUND` | `FORBIDDEN` | Does not reveal that another nonprofit's record exists. |
| Identity resolution | On every call | Once at startup | Deactivation takes effect immediately; matches per-request token validation over HTTP. |
| MCP server API | `McpServer` (high level) | Low-level `Server`, which is marked deprecated | Uses the supported API. Cost: schema errors arrive as SDK text, not the JSON envelope. |
| Query layer | Raw SQL with `pg` | ORM or query builder | Locking, RLS and guarded updates are visible in the code. |

## 10. Code map

```
db/migrations/001_init.sql   schema, constraints, trigger, RLS policies, resolve_staff, grants
src/
  index.ts                   stdio entry: config, DB readiness check, shutdown (drains in-flight calls)
  config.ts, logger.ts       env defaults, stderr-only logger
  auth/identity.ts           STAFF_ID -> Actor (UNAUTHENTICATED on failure)
  domain/                    money.ts, stateMachine.ts, permissions.ts, errors.ts, text.ts (unsafe-character rule)
  services/
    requests.ts              create (idempotent), approve (locked), reject, get, list
    payments.ts              record_payment (guarded, idempotent)
    funds.ts                 derived balances, summaries
    participants.ts          lookup
  mcp/                       server.ts (registration, execution), tools.ts, schemas.ts,
                             drain.ts (unanswered requests, for shutdown)
  db/                        pool.ts (withTenant), reset.ts, fixtures.ts
scripts/                     reset-db, demo-client, mcp-client (shared by demo and e2e), dump-schemas
tests/                       unit, integration, concurrency, e2e
```
