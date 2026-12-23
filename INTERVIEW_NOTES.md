# FlowForge — Interview Notes

> High-signal Q&A curated as we build FlowForge from scratch.

---

## Phase 0: Architecture & System Design

### Q1: Suppose your API inserts a job into PostgreSQL and then pushes the `job_id` to Redis. What can go wrong, and how does FlowForge prevent it?

**Strong Answer:**  
That naive approach is a **dual-write** across two independent systems (PostgreSQL and Redis) with no shared transaction. Two bad failures happen:
1. **Lost job (silent drop):** The Postgres `INSERT` commits, and then the API container crashes or Redis times out before `LPUSH` runs. The client got `202 Accepted`, Postgres says the job exists, but no worker will ever see it.
2. **Ghost job:** If you reverse the order (`LPUSH` first, then Postgres `INSERT`) and Postgres fails, a worker pops an ID that doesn't exist in Postgres.

FlowForge solves this with the **Transactional Outbox** pattern:
- The API writes both `jobs` (`status = 'PENDING'`) and an `outbox_events` row (`published_at = NULL`) inside **one PostgreSQL transaction**. Either both commit, or neither does.
- A separate **Outbox Relay** polls unpublished rows using `SELECT ... FOR UPDATE SKIP LOCKED`, enqueues the `job_id` to Redis via an **idempotent Lua script** (`enqueue.lua` with a dedupe key), and marks `published_at = NOW()`.
- If the relay crashes *after* pushing to Redis but *before* marking `published_at`, it may enqueue twice — which is why workers always check/claim state in Postgres and handlers are idempotent.

**Follow-up soundbite:** *"Dual writes across DB + broker guarantee inconsistency under crashes. Transactional Outbox trades a few milliseconds of polling latency for zero lost jobs."*

---

### Q2: Why didn't you just use Redis as your only store — or just use PostgreSQL as your queue? Why both? And what stops a "zombie worker" from corrupting state?

**Strong Answer:**  
Each store has a different superpower:
- **Redis alone** is ultra-fast for queuing, TTL leases, and heartbeats, *but* it's primarily in-memory. Even with AOF persistence, you can lose recent writes on abrupt crashes, hit OOM eviction, or lack rich relational querying/audit logs (`job_attempts`, DLQ filtering, cron schedules, unique constraints).
- **PostgreSQL alone** (`FOR UPDATE SKIP LOCKED`) works well at moderate throughput, *but* high-frequency polling, frequent row updates (MVCC dead tuples / vacuum pressure), and lease/heartbeat churn put heavy load on your primary OLTP database.
- **Hybrid (FlowForge):** PostgreSQL is the **single source of truth** (all committed jobs survive even a Redis `FLUSHALL`), while Redis handles **high-churn coordination** (ready queues, delayed ZSETs, in-flight processing ZSETs, heartbeats, locks).

For **zombie workers** (a worker that stalls due to GC pause or network cut after its Redis lease expired, while Worker 2 already took over the job):
- FlowForge uses a monotonically increasing **fencing token (`lease_version`)** in PostgreSQL and a unique **lease token** in Redis.
- Worker 2 increments `lease_version` from `1` to `2` when claiming the job.
- When Worker 1 wakes up and tries `UPDATE jobs SET status = 'COMPLETED' WHERE id = $1 AND lease_version = 1`, Postgres updates **0 rows** — Worker 1 detects the stale lease and discards its result.
- On Redis, `ack.lua` checks the lease token before deleting the key, so Worker 1 cannot accidentally unlock Worker 2's active lease.

**Follow-up soundbite:** *"Locks without fencing tokens are only an optimization, not a correctness guarantee — fencing at the storage layer (Postgres `lease_version`) is what stops zombie writes."*


---

## Phase 1: Monorepo, Config, Migrations & Schema Design

### Q3: Your `jobs` table will grow to tens of millions of completed rows, yet the reaper and outbox relay query it every few seconds. How do you keep those queries fast without bloating indexes?

**Strong Answer:**  
Two database techniques keep hot queries fast regardless of historical table size:
1. **Partial Indexes:** Most rows in `jobs` are `COMPLETED` or `CANCELLED`, and most rows in `outbox_events` have `published_at IS NOT NULL`. Indexing the entire table wastes RAM and slows every `INSERT`/`UPDATE`. Instead, we create **partial indexes**:
   - `jobs_running_lease_idx ON jobs (lease_expires_at) WHERE status = 'RUNNING'` — only indexes currently active jobs (at most the number of worker slots!).
   - `jobs_runnable_idx ON jobs (status, run_at) WHERE status IN ('PENDING', 'QUEUED', 'RETRY_WAIT')` — excludes finished jobs completely.
   - `outbox_events_unpublished_idx ON outbox_events (id) WHERE published_at IS NULL` — shrinks back to ~0 entries as soon as events are published.
2. **Keyset (Cursor) Pagination instead of `OFFSET`:** For the dashboard (`jobs_tenant_created_idx ON jobs (tenant_id, created_at DESC, id DESC)`), `OFFSET 100000` forces Postgres to scan and discard 100,000 rows. Keyset pagination (`WHERE (created_at, id) < ($cursor_ts, $cursor_id)`) jumps straight to the next page in O(log N) via the B-tree, with `id` breaking ties for jobs created in the same microsecond.

**Follow-up soundbite:** *"Partial indexes keep your hot-loop index proportional to active in-flight work, not total historical data."*

---

### Q4: How do you prevent two API/service replicas from running the same SQL migration concurrently at startup, and how do you handle `CREATE INDEX CONCURRENTLY`?

**Strong Answer:**  
Our custom migration runner (`shared/src/db/migrator.js`) uses three safeguards:
1. **Cluster-wide Advisory Lock:** On startup, the migrator opens a dedicated Postgres connection and calls `SELECT pg_advisory_lock(727274001)`. If two replicas boot at the exact same millisecond, Replica 2 blocks on the lock, then wakes up after Replica 1 finishes and sees zero pending migrations. If Replica 1 crashes mid-lock, Postgres automatically releases session-level advisory locks when the TCP connection closes.
2. **LF-Normalized SHA-256 Checksums:** Each migration's SQL (normalized to `\n` so Windows CRLF vs Linux LF doesn't cause false mismatches) is hashed and stored in `schema_migrations`. Editing or deleting an already-applied migration or merging an older-numbered migration causes an immediate fail-fast error.
3. **Transaction-wrapped by default, opt-out for `CONCURRENTLY`:** Normal migrations run inside `BEGIN ... COMMIT` alongside the `schema_migrations` insert so a failure rolls back cleanly. Operations Postgres forbids inside a transaction (like `CREATE INDEX CONCURRENTLY`) opt out via `-- flowforge:no-transaction` and must be written idempotently (`IF NOT EXISTS`).

**Follow-up soundbite:** *"A migration runner needs three things in production: an advisory lock against concurrent boots, checksums against history drift, and transactional rollback."*
