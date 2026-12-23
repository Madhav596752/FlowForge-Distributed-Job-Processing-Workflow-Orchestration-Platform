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


---

## Phase 2: REST API, Idempotency & Auth

### Q5: A client sends `POST /jobs` with `Idempotency-Key: order-99`, and two identical requests hit two different API replicas at the exact same millisecond. How does FlowForge handle this without race conditions?

**Strong Answer:**  
Checking `SELECT ... WHERE idempotency_key = $1` before `INSERT` is a classic **TOCTOU (Time-of-Check to Time-of-Use)** race condition — both replicas see "not found" and both try to insert.
Instead, FlowForge relies on PostgreSQL's atomic partial unique index (`jobs_tenant_idempotency_key ON jobs (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL`):
1. Both replicas run `INSERT INTO jobs (...) VALUES (...) ON CONFLICT (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING *` inside a transaction.
2. PostgreSQL serializes the unique index check: **exactly one** replica gets `rowCount === 1` and inserts the `outbox_events` row in the same transaction (`202 Accepted`).
3. The second replica gets `rowCount === 0`, immediately queries the committed row (`SELECT * FROM jobs WHERE tenant_id = $1 AND idempotency_key = $2`), verifies `type` and `queue` match (throwing `409 IDEMPOTENCY_KEY_CONFLICT` if the client reused the key for a different job!), and returns `200 OK` with `deduplicated: true` and the original `job.id`.

**Follow-up soundbite:** *"Never implement idempotency with check-then-insert in application code; push uniqueness down to a database constraint with `ON CONFLICT DO NOTHING`."*

---

### Q6: Why did you use keyset (cursor) pagination (`(created_at, id) < ($ts, $id)`) on `GET /jobs` instead of `LIMIT/OFFSET`? And why fetch `limit + 1` rows?

**Strong Answer:**  
`LIMIT 20 OFFSET 50000` has two production flaws:
1. **O(N) wasted work:** Postgres still has to scan and discard 50,000 rows before returning 20.
2. **Page drift (duplicates/skips):** In a live queue where new jobs are inserted every second, `OFFSET` shifts the window so users see the same job twice across pages.

Keyset pagination uses `(created_at, id) < ($cursor_ts, $cursor_id) ORDER BY created_at DESC, id DESC` backed by `jobs_tenant_created_idx`:
- Postgres jumps directly to the cursor position in the B-tree in **O(log N)** regardless of how deep the user paginates.
- Including `id` as a tie-breaker guarantees deterministic ordering even when two jobs share the exact same microsecond `created_at`.
- Fetching `limit + 1` rows tells us `has_more` without running a separate `SELECT count(*)` (which requires a full filtered scan in Postgres MVCC).

**Follow-up soundbite:** *"`OFFSET` degrades linearly and drifts on live inserts; keyset pagination with `(created_at, id)` stays O(log N) and stable."*


---

## Phase 3: Redis Queue, Outbox Relay & Worker Pool

### Q7: Why do `enqueue`, `dequeue`, `renewLease`, and `ack` in `RedisQueue` use Lua scripts instead of sequential Redis commands (`LPOP` followed by `ZADD` and `SET`)?

**Strong Answer:**  
If a worker runs `LPOP ff:queue:ready:default:normal` and then crashes (or loses network) *before* running `ZADD ff:queue:processing`, that `jobId` is **gone from Redis forever** until the slow Postgres reconciler notices.  
Redis executes a Lua script **atomically on its single-threaded event loop**: no other client can interleave commands, and either the whole transition happens or none of it does.
- `dequeue.lua` pops from ready, adds to `ff:queue:processing` with `score = nowMs + leaseTtlMs` (using Redis's own `TIME`), and sets `ff:lease:{jobId}` in **one atomic step**.
- `ack.lua` checks `GET ff:lease:{jobId} == workerId:leaseToken` before deleting the lease and removing from `processing`, so a **zombie worker** that wakes up late can never accidentally delete a newer worker's active lease.

**Follow-up soundbite:** *"Redis Lua scripts turn multi-key queue transitions into atomic state changes, eliminating the pop-and-crash window and unsafe lock deletions."*

---

### Q8: How does FlowForge handle worker concurrency and graceful shutdown on `SIGTERM` without dropping or corrupting in-flight jobs?

**Strong Answer:**  
FlowForge workers are **pull-based**:
1. **Bounded Concurrency (Backpressure):** The worker tracks an `#inFlight` `Set<Promise>` and only calls `dequeue.lua` when `inFlight.size < WORKER_CONCURRENCY`. A slow worker never gets overwhelmed by a broker pushing work into its memory.
2. **LIFO Graceful Shutdown (`ShutdownManager`):** On `SIGTERM`, hooks run in reverse registration order:
   - First, `worker.stop()` sets `#stopping = true`, wakes the poll loop so it stops pulling new jobs, and awaits `Promise.allSettled([...#inFlight])` to drain every running job cleanly to `COMPLETED` (up to `SHUTDOWN_TIMEOUT_MS`).
   - Next, `outboxRelay.stop()` finishes any active relay batch.
   - Only *after* work has drained do `redis.quit()` and `db.end()` close the connections.

**Follow-up soundbite:** *"Pull-based workers give natural backpressure, and LIFO shutdown drains active work before closing Redis and Postgres."*
