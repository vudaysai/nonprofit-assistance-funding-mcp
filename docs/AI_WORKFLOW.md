# AI workflow

**How AI was used:**
- **Planning:** the plan was made in a planning session with Claude (Claude Code).
- **Building:** the build was delegated one task at a time, each with a verification gate ([SPEC §7](SPEC.md#7-implementation-methodology)).
- **Moving into this repository:** a separate Claude sub-agent did this, one commit per task. The author reviewed, and often edited, every commit before it was made.
- **Ground rules:** the agent never decided business behaviour on its own, and nothing counted as done because the agent said so. Each example below names the independent check.

## 1. Requirements and specification: re-reviewing the plan before coding

- **Prompt (author):** "Before finalization could you re review and see if anything missed"
- **What the AI found:** gaps in its own first plan that would have shipped silently:
  - zod drops unknown keys, so a smuggled `role` or `nonprofit_id` argument would be ignored rather than rejected;
  - auditing failed attempts would itself change state;
  - SQLite ignores foreign keys unless they are enabled per connection;
  - the order of checks was undefined.
- **What changed:**
  - strict input schemas;
  - failures logged to stderr only;
  - a defined check order;
  - later, at the author's suggestion, PostgreSQL in place of SQLite.
- **A gap caught in review:** the author asked, *"Tool arguments, prompts and stored text must not grant additional permissions. Did we have a test case to verify prompt injection and other issues?"*
  - That review found that an existing e2e test titled "cannot claim a role or nonprofit" never actually sent `nonprofit_id`.
  - It was fixed, and smuggled-argument tests were added for all 10 tools.
- **Independent evidence:** making the schemas non-strict on purpose made 12 tests fail; restoring them made the tests pass again.

## 2. Planning and coding: atomic approval and the SDK's error format

- **Prompt (author):** "why not use postgres and containerize the application for easy to setup in local to run?"
- **Result:** approval locks the fund row (`SELECT … FOR UPDATE`), re-checks the status, sums the derived balances, then makes a status-guarded `UPDATE`.
- **Corrections found while building:**
  - Postgres rejected `FOR UPDATE` for the least-privileged runtime role. The fix grants `UPDATE(updated_at)` on funds only; the allocation stays read-only.
  - A request that lost an approval race returned a misleading `INSUFFICIENT_FUNDS`. A status re-check after taking the lock now returns `INVALID_TRANSITION`.
  - The AI did not assume the MCP SDK's error behaviour; it read the SDK source. That showed the client validates `structuredContent` against the success schema even on `isError` results, so errors are sent as a JSON envelope in text only.
- **Independent evidence:** with `FOR UPDATE` removed on purpose:
  - all 20 concurrent $60 approvals on a $500 fund succeeded (only 8 should);
  - 8 of 8 approvals across separate processes succeeded;
  - the race tests failed.

  With the lock restored, the tests passed.

## 3. Debugging and verification: replies lost at shutdown

- **Context:** while moving the code into this repository, the porting sub-agent smoke-tested the built server with `printf '<initialize> <tools/list> <whoami>' | node dist/src/index.js`. It got no reply to `whoami`.
- **Diagnosis:** on stdin close the server shut down straight away, without waiting for calls still in progress.
  - Real MCP clients keep stdin open, so they were unaffected.
  - Checking the database showed the unanswered create had rolled back (0 rows), so no data was at risk.
- **Author's decision:** "commit C8 * add fix". The defect was recorded in the C8 commit message and fixed as a normal change:
  1. a spec requirement (REQ-MCP-04) and acceptance criterion (AC-17);
  2. an end-to-end test, which **failed before the fix**;
  3. the fix: shutdown now waits, up to 10 seconds, until every received request has been answered.
- **Independent evidence:**
  - the test passed 5 runs in a row;
  - skipping the wait on purpose made it fail again;
  - the original `printf` pipe now gets all three replies.

## Other corrections

- **Left behind by the AI, caught by the author:**
  - after the product was renamed away from "Community Bridge" (one tenant, not the product), the environment variable was still `CB_STAFF_ID`. The author asked *"why this still CB_STAFF_ID?"*, and it became `STAFF_ID`.
- **Caught by the porting sub-agent:** the example MCP configs named the local working folder instead of the repository.
- **Caught by tests:** the first reset seeded with `now()`, so two resets didn't match; the reset test failed, and the seed now uses a fixed timestamp.
