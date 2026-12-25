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


---

## Phase 3.5: Concurrency Lab — Race Conditions, Redis Locks vs `SKIP LOCKED`

### Q9: Compare Redis distributed locks (`SET key token NX PX ttl` + Lua release) vs PostgreSQL `SELECT ... FOR UPDATE SKIP LOCKED` for claiming jobs. Which do you recommend and why?

**Strong Answer:**  
Both prevent the check-then-act race condition where 3 workers claim the same job, *but* they solve different layers:
- **`SELECT ... FOR UPDATE SKIP LOCKED`** is **simpler and strictly transactional** when your queue lives in Postgres: row-level locking is built into MVCC, requires zero extra infrastructure, and automatically releases the lock if the worker crashes mid-transaction. *However*, high-frequency polling (`SKIP LOCKED` every 100ms across 50 workers) creates Postgres connection pressure and MVCC dead-tuple bloat at high throughput.
- **Redis `SET NX PX` + Lua release** is ultra-fast in memory and great for **coordination/rate-limiting/leader-locks**, *but* a naive `SET NX PX` lock alone still requires scanning/knowing which `jobId` to lock, and if the lock expires mid-job, two workers can still overlap unless you also fence in Postgres.
- **Recommendation (FlowForge's Hybrid):** Use **Redis `LIST` + `DEQUEUE_LUA`** (atomic `LPOP` -> `processing` ZSET + `lease` key) for fast work distribution without DB polling, paired with **PostgreSQL `lease_version` fencing** for correctness. For low-to-medium throughput or **multi-replica cron scheduling** (`schedules` table), use **`FOR UPDATE SKIP LOCKED`**.

**Follow-up soundbite:** *"Use `SKIP LOCKED` when Postgres is already your trigger source (like cron schedules); use Redis atomic `LPOP` + Lua leases + DB fencing when you need high-throughput worker dispatch without hammering Postgres."*

---

### Q10: What happens if a Redis lock (`SET key token NX PX 30000`) expires while Worker 1 is still running the job (e.g., due to a GC pause or slow API call)?

**Strong Answer:**  
Two dangerous things happen if you only use a naive Redis lock:
1. **Concurrent duplicate execution:** Once `30000ms` passes, Redis auto-deletes the key. Worker 2 calls `SET ... NX PX`, **succeeds**, and starts running the exact same job while Worker 1 is still running it.
2. **Accidental unlock (if you used plain `DEL`):** When Worker 1 finishes and runs `DEL lockKey`, it **deletes Worker 2's active lock**, letting Worker 3 enter too!

FlowForge prevents #2 with a **unique token + Lua compare-and-delete** (`GET == token` before `DEL`), prevents premature expiry with **periodic lease heartbeats** (`RENEW_LEASE_LUA`), and prevents #1 from corrupting state with **PostgreSQL fencing (`WHERE id = $1 AND lease_version = $2`)** + **idempotent handlers**.

**Follow-up soundbite:** *"A unique token + Lua release stops Worker 1 from breaking Worker 2's lock, but only heartbeats + storage-layer fencing (`lease_version`) stop stale writes."*


---

## Phase 4: Exponential Backoff, Delay Queue & Dead-Letter Queue (DLQ)

### Q11: Why does FlowForge use Exponential Backoff with **Full Jitter** instead of a fixed retry delay or deterministic exponential backoff?

**Strong Answer:**  
Suppose 1,000 jobs fail at the exact same second because a downstream payment gateway blips for 2 seconds:
- With a **fixed delay** (e.g., always 5s) or **deterministic exponential backoff** (`1s, 2s, 4s`), all 1,000 jobs wake up in synchronized waves and hammer the recovering API at the exact same millisecond — the **thundering herd** problem.
- With **Exponential Backoff + Full Jitter**, we compute `cap = min(maxDelayMs, baseDelayMs * 2^(attempt - 1))` and pick `random(0, cap)`. That spreads the 1,000 retries evenly across `[0, cap]`, giving the downstream service breathing room to recover while still backing off exponentially on repeated failures.

**Follow-up soundbite:** *"Exponential backoff reduces retry rate over time; full jitter breaks synchronization so retries don't create thundering herds."*

---

### Q12: How does your Dead-Letter Queue (DLQ) requeue preserve audit history without hitting unique constraint errors?

**Strong Answer:**  
In FlowForge, `jobs` holds the current state (`DEAD_LETTER`) and `job_attempts` holds the immutable timeline of every try, keyed by `(job_id, lease_version)`.
When an operator calls `POST /dlq/:id/requeue`:
1. Inside a transaction (`FOR UPDATE`), we verify `status === 'DEAD_LETTER'` (returning `409 JOB_NOT_DEAD` otherwise).
2. We reset `status = 'PENDING'`, `attempts = 0`, increment `replay_count`, clear `finished_at`/`last_error`, and insert a `JOB_REPLAY` event into `outbox_events`.
3. Crucially, we **never reset `lease_version`**, and we **never delete old `job_attempts` rows**. So if a job failed twice (`lease_version = 1, 2`) and is replayed, attempt 1 of the replay gets `lease_version = 3` — preserving the full debugging history while satisfying the unique constraint.

**Follow-up soundbite:** *"Reset `attempts` for the new retry budget on replay, but keep `lease_version` monotonic forever so `job_attempts` stays an immutable audit log."*


---

## Phase 5: Heartbeats, Reaper Crash Recovery & Chaos Testing

### Q13: Explain **at-least-once** vs **exactly-once** delivery honestly. Why can't FlowForge promise true "exactly-once execution", and what must handlers do to be safe?

**Strong Answer:**  
In a distributed system with external side effects (sending an email via SendGrid, charging a card via Stripe, generating an S3 file), **true exactly-once execution across network boundaries is impossible** (Two Generals' Problem):
- Suppose Worker 1 calls Stripe's `charge()` API (which **succeeds**), and **1 millisecond later** Worker 1 gets `SIGKILL` (`kill -9`) before committing `status = 'COMPLETED'` to PostgreSQL.
- The Reaper sees the expired lease and re-queues the job. Worker 2 runs it again. That's **at-least-once delivery**.

To make at-least-once behave like **"effectively-once"** safely, handlers must be **idempotent**:
1. **Pass a deterministic idempotency key** downstream (e.g., `job.id` or `job.idempotency_key` in Stripe's `Idempotency-Key` header).
2. **Use `UPSERT` / `ON CONFLICT DO NOTHING`** for database writes (e.g., `INSERT INTO invoices (job_id, ...) ON CONFLICT (job_id) DO NOTHING`).
3. **Overwrite deterministic paths** for object storage (e.g., `s3://bucket/reports/${job.id}.pdf`) instead of creating random filenames on every attempt.
4. **Never rely on in-memory state** across attempts, and respect `ctx.signal` (`AbortSignal`) so if a heartbeat detects lease loss or cancellation, the handler aborts before doing more work.

**Follow-up soundbite:** *"True exactly-once across external APIs doesn't exist; production queues guarantee at-least-once delivery and achieve effectively-once outcomes through idempotent handlers."*

---

### Q14: How do worker heartbeats and the Reaper work together so long-running jobs don't get reaped while dead workers *do* get recovered fast?

**Strong Answer:**  
It's a **lease + heartbeat** contract:
- Every claimed job gets a finite lease (`WORKER_LEASE_TTL_MS`, e.g., 30s) in both Redis (`ff:lease:{jobId}` + `ff:queue:processing` score) and Postgres (`jobs.lease_expires_at`).
- While the handler runs, a background timer (`WORKER_HEARTBEAT_INTERVAL_MS`, at most half the lease TTL) calls `RENEW_LEASE_LUA` (which only extends if the worker's `leaseToken` still matches) and updates Postgres `lease_expires_at` (guarded by `lease_version`).
- If a worker dies (`SIGKILL` / OOM), heartbeats stop, the lease expires, and the **Reaper** scans `jobs_running_lease_idx` (`WHERE status = 'RUNNING' AND lease_expires_at < now() FOR UPDATE SKIP LOCKED`), marks the attempt `LEASE_EXPIRED`, clears the Redis lease, and re-queues the job (or moves it to `DEAD_LETTER` if `attempts >= max_attempts`).

**Follow-up soundbite:** *"Short leases give fast crash recovery; periodic heartbeats let healthy long-running jobs outlive the lease TTL safely."*


---

## Phase 6: Distributed Cron Scheduler, Misfire Policies & `/schedules` API

### Q15: How do you run 2+ cron scheduler replicas in production without ever firing the same schedule twice, and without relying on a single-point-of-failure leader lock?

**Strong Answer:**  
FlowForge uses **two layers of defense** in PostgreSQL:
1. **`SELECT ... FOR UPDATE SKIP LOCKED` (`schedules_due_idx`):** Each scheduler replica claims up to `batchSize` due schedules (`enabled = true AND next_run_at <= now()`). Postgres hands completely disjoint rows to each replica — zero lock contention and zero wasted work.
2. **Idempotent Occurrence Constraint (`jobs_schedule_occurrence_key`):** Every triggered job is inserted with `(schedule_id, scheduled_for)` backed by a partial `UNIQUE` index (`ON CONFLICT (schedule_id, scheduled_for) WHERE schedule_id IS NOT NULL DO NOTHING`), and `outbox_events` is only inserted if `rowCount === 1`.

Even if a bug or split-brain ever caused two schedulers to see the same schedule, the database makes duplicate cron jobs mathematically impossible.

**Follow-up soundbite:** *"Active-active `SKIP LOCKED` distributes work without a leader SPOF, and the unique `(schedule_id, scheduled_for)` constraint guarantees at-most-once job creation per cron tick."*

---

### Q16: Your scheduler was down for 3 hours, and an hourly cron schedule missed 3 runs. What happens when it boots back up?

**Strong Answer:**  
If you naively fire every missed tick in a loop, a 3-hour outage on a every-minute cron triggers a **180-job stampede** on startup. Instead, FlowForge supports a configurable **`misfire_policy`** per schedule (`planScheduleTick` in `shared/src/queue/cron.js`):
- **`skip`:** Ignores all missed occurrences and jumps `next_run_at` straight to the next future slot (`> now`) without creating a job — ideal for periodic cache refreshes or metrics snapshots.
- **`run_once`:** Fires **exactly one** catch-up job immediately and advances `next_run_at` to the next future slot (`> now`) — ideal for daily billing summaries or reports where you still want the latest run after downtime without a stampede.

**Follow-up soundbite:** *"Always bound downtime catch-up with an explicit misfire policy (`skip` vs `run_once`) so recovering from an outage doesn't cause a second outage."*


---

## Phase 7: Priority Queues, Per-Type Concurrency & Token-Bucket Rate Limiting

### Q17: Why did you use a Redis ZSET scored by expiry timestamp for per-job-type concurrency limits instead of a simple Redis `INCR`/`DECR` counter?

**Strong Answer:**  
A plain `INCR`/`DECR` counter in Redis **leaks permanently** if a worker process crashes (`SIGKILL` / OOM) mid-job before running `DECR`. After a few crashes, `generate_report` concurrency appears full (`2/2`) even when 0 workers are running it!  
Instead, FlowForge stores active slots in a **Redis ZSET** (`ff:concurrency:type:{jobType}`) where each member is `jobId` and its score is `nowMs + leaseTtlMs` (computed via Redis `TIME`):
- Inside `ACQUIRE_TYPE_SLOT_LUA`, we first prune expired members (`ZREMRANGEBYSCORE key -inf nowMs`), then check `ZCARD key < limit`.
- Healthy jobs renew their slot score on heartbeat (`RENEW_TYPE_SLOT_LUA`) and remove themselves on finish (`ZREM`).
- If a worker dies with `SIGKILL`, its slot automatically expires and self-heals — zero manual intervention needed.

**Follow-up soundbite:** *"Never use bare `INCR/DECR` for distributed concurrency semaphores; use a TTL-scored ZSET so crashed workers self-heal."*

---

### Q18: Why use a **Token Bucket** rate limiter in Redis Lua instead of a fixed-window `INCR` + `EXPIRE` counter?

**Strong Answer:**  
A fixed-window counter (`INCR key` + `EXPIRE 60`) has a well-known **boundary burst bug**: if the limit is 60 req/min, a client can send 60 requests at `00:59` and another 60 requests at `01:00` — hammering your API with **120 requests in 2 seconds**!  
FlowForge's **Token Bucket** (`TOKEN_BUCKET_LUA` using Redis `TIME`):
- Continuously refills tokens proportional to elapsed milliseconds (`min(capacity, tokens + elapsed * refillRatePerMs)`).
- Smoothly caps sustained throughput while still allowing controlled bursts up to `capacity`.
- Runs atomically in a single Redis Lua script (no race conditions between reading remaining tokens and updating the bucket), returning exact `X-RateLimit-Remaining` and `Retry-After` headers.

**Follow-up soundbite:** *"Fixed windows allow 2x boundary bursts; a Redis Lua token bucket enforces both burst capacity and sustained rate atomically."*


---

## Phase 8: Multi-Tenancy, Security Hardening & Audit Logging

### Q19: How do you design API key storage and authentication so key lookups are O(1) without ever storing plaintext keys or leaking timing side-channels?

**Strong Answer:**  
FlowForge uses a **`ff_<prefix>_<secret>`** split-token format:
1. **`key_prefix`** (12 random hex chars, not secret) is indexed with a `UNIQUE` index (`api_keys_key_prefix_key`). On every request, we extract the prefix and do a single O(log N) lookup.
2. **`key_hash`** stores `SHA-256(rawKey)` (32 bytes). Because the key has 192 bits of cryptographic entropy, fast SHA-256 is safe against brute-force (unlike user passwords which need Argon2/bcrypt), keeping auth overhead < 1ms.
3. We compare `SHA-256(incomingKey)` against `key_hash` using **`crypto.timingSafeEqual`** to prevent timing side-channels.
4. The `raw_key` is returned **once** at creation (`POST /api-keys`), never stored, and `GET /api-keys` never selects `key_hash`. Every creation and revocation is written to `audit_logs` inside the same transaction.

**Follow-up soundbite:** *"Split keys into an indexed non-secret prefix for O(1) lookup and a 256-bit random secret verified via `timingSafeEqual(sha256(key))`."*

---

### Q20: How do you protect a multi-tenant job platform against a "noisy neighbor" tenant?

**Strong Answer:**  
A noisy neighbor can hurt other tenants in two ways: flooding the **API** or flooding the **Workers**. FlowForge defends both layers per `tenant_id`:
1. **API Layer (Token-Bucket Rate Limit + Body Size Limit):** Each tenant gets an isolated Redis token bucket (`ff:ratelimit:{tenantId}` with optional per-tenant `rate_limit_capacity` and `rate_limit_refill_per_sec` overrides), plus `helmet()` headers and a strict `256kb` JSON body limit (`413 PAYLOAD_TOO_LARGE`).
2. **Storage Layer (Queued Job Quota):** `createJob` checks active/queued jobs against `tenants.max_queued_jobs` inside the transaction, returning `429 TENANT_QUOTA_EXCEEDED` before Postgres/Redis fill up.
3. **Tenant Isolation:** Every query (`jobs`, `dlq`, `schedules`, `api_keys`, `audit_logs`) scopes by `tenant_id = $tenantId` from the verified API key — returning `404` (never `403`) on cross-tenant IDs so Tenant A cannot even probe whether a UUID belongs to Tenant B.

**Follow-up soundbite:** *"Defend multi-tenancy at every boundary: token-bucket rate limits on ingress, queued quotas in Postgres, and `tenant_id` scoping returning 404 on cross-tenant IDs."*


---

## Phase 9: Observability (Prometheus, Grafana & Correlation IDs)

### Q21: Why measure job execution duration with a **Histogram** (`p50`, `p95`, `p99`) instead of an average (`avg`)?

**Strong Answer:**  
Averages hide tail latency! If 99 jobs take `20ms` and 1 job hangs for `20s`, the average is `220ms` ("looks fine!"), even though 1% of users/jobs are timing out.  
A Prometheus **Histogram** (`flowforge_job_duration_seconds` with buckets `[0.01 .. 30]`) lets Grafana compute `histogram_quantile(0.95, ...)` and `p99` across all worker replicas:
- **p50** tells you normal job speed.
- **p95 / p99** spikes immediately reveal downstream DB locks, slow third-party APIs, or GC pauses before timeouts cascade.

**Follow-up soundbite:** *"Averages lie about tail latency; histograms let you alert on p95/p99 degradation across distributed workers."*

---

### Q22: How do correlation IDs help debug a distributed async job failure across API, Outbox Relay, Worker, and Reaper?

**Strong Answer:**  
In an async queue, the HTTP request finishes in `5ms` (`202 Accepted`), while the worker might fail 10 seconds later on a different container, and the Reaper might recover it 30 seconds after that. Without a shared ID, logs from 4 processes are impossible to stitch together.  
FlowForge captures `x-request-id` at the API (`pino-http`), stores it in `jobs.correlation_id`, and attaches `correlation_id` to every structured `pino` log in `API`, `OutboxRelay`, `Worker`, `Scheduler`, and `Reaper`. Filtering logs by one `correlation_id` shows the entire lifecycle from HTTP ingress to final completion or DLQ.

**Follow-up soundbite:** *"Store the API's `x-request-id` on the job row so every downstream service (`Relay`, `Worker`, `Reaper`) logs the exact same `correlation_id`."*


---

## Phase 10: Real-Time Dashboard & Server-Sent Events (SSE)

### Q23: Why did you choose Server-Sent Events (`SSE` via `/events`) over polling or WebSockets for the dashboard?

**Strong Answer:**  
The dashboard only needs **one-way** live updates (server → browser: KPIs, job status transitions, worker heartbeats, DAG progress).
- **Heavy polling** hammers the API and database with repeated requests even when nothing changed.
- **WebSockets** add bidirectional protocol complexity, sticky sessions, and extra connection management that we do not need.
- **SSE** runs over plain HTTP (`text/event-stream`), supports automatic reconnection, and streams straight through Caddy with `flush_interval -1`. Because native `EventSource` cannot send custom headers, FlowForge uses `fetch` + `ReadableStream` so `X-API-Key` stays in the header (never leaked in URL query logs).

**Follow-up soundbite:** *"Use SSE for server-to-browser live feeds, and `fetch` streaming when you need `X-API-Key` auth headers instead of query params."*

---

### Q24: Why does a production React dashboard behind Caddy strip `/api/*` and disable response buffering?

**Strong Answer:**  
In development, Vite proxies `/api/*` to `http://localhost:3100/*` so the browser stays same-origin (no CORS headaches). In production, Caddy mirrors that exact contract (`handle_path /api/* { reverse_proxy api:3100 { flush_interval -1 } }`). Setting `flush_interval -1` is critical for SSE (`/api/events`) because default reverse-proxy buffering holds small `data:` chunks in memory and makes the live UI appear frozen.

**Follow-up soundbite:** *"Mirror your dev proxy in Caddy and set `flush_interval -1` so SSE events flush immediately instead of stalling in proxy buffers."*

---

## Phase 11: Test Pyramid, Chaos Testing & Isolation

### Q25: How is your test pyramid structured, and what real bug did parallel test execution catch?

**Strong Answer:**  
FlowForge runs a 3-layer Vitest pyramid with **V8 coverage** (`86.45%` lines/statements across backend services, `98.75%` in `shared/src/queue`):
1. **Unit (`npm run test:unit`)**: Fast, zero-infra tests for backoff math, cron parsing/descriptions, Zod config validation, DAG cycle detection, `RedisQueue` lock helpers (mock Redis), and `http_webhook` HMAC/SSRF rules.
2. **Integration (`npm run test:integration`)**: Real PostgreSQL + Redis suites covering schema constraints, advisory-lock migrations, idempotency, retries/DLQ, priority starvation, multi-tenancy isolation, double-scheduler safety, reaper recovery, and DAG execution.
3. **Chaos (`npm run test:chaos`)**: Spawns real `worker` and `reaper` OS child processes, submits jobs, sends `SIGKILL` mid-run, and asserts `100%` completion with `0` dead-lettered jobs.

**Real bug caught:** Both `workflows.int.test.js` and `worker-kill.chaos.test.js` initially shared the default `ff:*` Redis keyspace (and the chaos test pointed at the dev Postgres DB containing `50,491` old unpublished outbox rows), causing parallel test runs to wipe each other's queue/lease keys. Fix: isolate every test file with its own `createTestDatabase()` Postgres DB and unique `redisPrefix` (`ff-wf-<uuid>`).

**Follow-up soundbite:** *"Every integration and chaos test must own its own isolated Postgres database and Redis key prefix, or parallel CI runs will flake."*

---

## Phase 12: k6 Load Testing & Outbox Relay Optimization

### Q26: How did you find and fix a real performance bottleneck with k6 benchmarks?

**Strong Answer:**  
We wrote 3 k6 scenarios (`steady.js` at `100 req/s`, `spike-5000.js` bursting 5,000 jobs across 40 VUs, and `mixed.js` combining immediate jobs, delayed jobs, and cron schedules) and ran them against 1, 3, and 6 real workers.
- **Evidence:** On 1-worker `spike-5000`, HTTP ingestion hit `425.2 req/s` (`p50 91ms`, `p95 127ms`), **but `avgOutboxLagMs` spiked to `962ms`**.
- **Root cause:** `OutboxRelay.tick()` fetched `batchSize = 50` rows and looped sequentially inside one open Postgres transaction — doing 1 sequential Redis `enqueue()` + 2 sequential SQL `UPDATE`s per row (`~150` sequential RTTs per batch).
- **Fix:** Increased `batchSize` to `200`, pipelined Redis `enqueue()` calls via `Promise.all()`, and replaced `2 * N` per-row SQL updates with **2 set-based `ANY($1)` array updates**.
- **Measured result:** 1-worker `spike-5000` average outbox lag dropped **8.3×** (`962ms → 116ms`); 3-worker `spike-5000` E2E throughput jumped from `124.2 → 320.4 jobs/s` (`40.3s → 15.6s` drain).

**Follow-up soundbite:** *"Never loop sequential SQL/Redis calls inside an open transaction; pipeline Redis commands and batch Postgres updates with `ANY($1)`."*

---

### Q27: What remaining bottleneck did your k6 benchmarks honestly uncover?

**Strong Answer:**  
Even after batching, occasional runs still showed `~5.8s` `maxOutboxLagMs` outliers and `~25–33s` drain tails on Windows Docker Desktop. The evidence points to WSL2 Postgres fsync/checkpoint pauses plus multi-process outbox polling contention (every worker runs its own `OutboxRelay`). The next architectural step would be running a dedicated single-leader (or fewer-replica) outbox relay process and pooling Postgres via PgBouncer.

**Follow-up soundbite:** *"Always report tail outliers honestly and separate code bottlenecks from infrastructure/polling contention."*

---

## Phase 13: Production Docker, CI/CD & Backups

### Q28: How did you harden FlowForge's Docker containers and production Compose stack?

**Strong Answer:**  
- **Multi-stage, non-root images:** Backend uses 2-stage `node:20-alpine` (`npm ci --omit=dev --ignore-scripts`, `USER node`); frontend builds via Vite and serves static files via `nginxinc/nginx-unprivileged:1.27-alpine` (`USER nginx`, port `8080`).
- **Least privilege at runtime:** App containers run with `read_only: true`, `tmpfs: [/tmp]`, and `no-new-privileges:true`.
- **Internal-only backing stores:** Postgres (`5432`) and Redis (`6379`) are NOT published to host ports; Redis runs `--appendonly yes --maxmemory-policy noeviction --requirepass`. Only Caddy exposes `80/443`.
- **One-shot migrations:** `migrate` runs `migrate-cli.js up` before `api`, `worker`, `scheduler`, and `reaper` start (`condition: service_completed_successfully`).
- **Zero-downtime drain:** Workers set `stop_grace_period: 30s` and drain in-flight jobs cleanly on `SIGTERM`.

**Follow-up soundbite:** *"Non-root multi-stage images, read-only root filesystems, internal-only DB/Redis networks, and `noeviction` Redis protect production from both security and data-loss bugs."*

---

### Q29: How do you back up and verify PostgreSQL in production?

**Strong Answer:**  
Postgres is the source of truth, so we follow the **3-2-1 rule**:
1. Automated daily `pg_dump -Fc -Z 6` (custom compressed format) via cron with 14-day local retention.
2. Off-site sync (`rclone`) to object storage (Cloudflare R2 / Backblaze B2 / S3) so a VM disk loss never loses backups.
3. Quarterly **restore drills** using `pg_restore --clean --if-exists` — an untested backup isn't a backup.
4. At higher scale, enable continuous WAL archiving (`pgBackRest` / `WAL-G`) for Point-in-Time Recovery (PITR).

**Follow-up soundbite:** *"Daily `pg_dump` alone isn't enough — you need off-site replication, tested restores, and WAL archiving once RPO matters."*

---

## Phase 14: Workflows as DAGs (Dependencies & Failure Cascade)

### Q30: How do you prevent cycles when creating a DAG workflow?

**Strong Answer:**  
Before inserting anything into Postgres, `validateWorkflowDag(steps)` runs a **3-color DFS** (`0 = unvisited`, `1 = visiting on current stack`, `2 = visited`). If we traverse an edge to a node with state `1`, we have found a cycle (self-loop `A → A`, 2-node `A ↔ B`, or multi-hop `A → B → C → A`) and immediately reject the request with `400 VALIDATION_ERROR` and the exact cycle path. It also validates unique step keys and rejects unknown `depends_on` references.

**Follow-up soundbite:** *"Detect cycles with 3-color DFS before writing a single row — a node seen while still on the recursion stack guarantees a cycle."*

---

### Q31: How do you avoid a race condition when two parent jobs of a fan-in node finish at the exact same millisecond?

**Strong Answer:**  
Consider a diamond DAG: `extract → [t1, t2] → load`. Dependent jobs start as `PENDING` with `waiting_for_parents = true` and **no outbox event yet**, so workers cannot pick them up early.
Inside the **same Postgres transaction** that marks a parent `COMPLETED`, `advanceWorkflowOnParentOutcome()`:
1. Locks all candidate child rows with `ORDER BY id ASC FOR UPDATE` (deterministic lock ordering prevents deadlocks!).
2. Re-checks `waiting_for_parents = true AND NOT EXISTS (parent.status <> 'COMPLETED')`.
3. Only the worker whose commit sees **all** parents `COMPLETED` flips `waiting_for_parents = false` and inserts the single `outbox_events` row (`JOB_ENQUEUE`).

If a parent dies (`DEAD_LETTER`) or is cancelled, a `WITH RECURSIVE` CTE finds all downstream descendants and cancels every non-terminal one atomically, marking the workflow `FAILED` / `CANCELLED`.

**Follow-up soundbite:** *"Serialize fan-in joins with ordered `SELECT ... FOR UPDATE` on the child row, and cancel downstream subgraphs atomically with `WITH RECURSIVE`."*

---

## Phase 15: Generic `http_webhook` Handler, HMAC Signing & SSRF

### Q32: How can any external app integrate with FlowForge securely using `http_webhook`?

**Strong Answer:**  
Instead of building app-specific SDKs or registries, FlowForge registers one generic `http_webhook` handler (`{ url, body, headers? }`). Every outgoing `POST` includes:
1. **`Idempotency-Key: <jobId>`** so receivers can safely deduplicate at-least-once retries.
2. **`X-FlowForge-Timestamp`** + **`X-FlowForge-Signature: sha256=<HMAC-SHA256(timestamp + "." + rawBody)>`** using a shared `WEBHOOK_SECRET`, verified with `crypto.timingSafeEqual()` to prevent timing attacks and tampering.
3. **Smart retry policy:** Succeeds on `2xx`; retries on `5xx`, `429`, timeouts, and network errors; fails immediately **without retry** on other `4xx` (`WEBHOOK_CLIENT_ERROR`).
4. **Observability:** Stores a trimmed response (`status` + first `1 KB` UTF-8 bytes) in `job_attempts.response` (jsonb) on both succeeded and failed attempts.

**Follow-up soundbite:** *"Combine HMAC-SHA256 signatures, `timingSafeEqual`, `Idempotency-Key`, and 4xx-no-retry to make webhooks secure and debuggable."*

---

### Q33: What is SSRF, and how does FlowForge block it in `http_webhook`?

**Strong Answer:**  
**SSRF (Server-Side Request Forgery)** occurs when a caller tricks your worker into making HTTP requests to internal services attackers can't reach directly — such as cloud metadata (`169.254.169.254`), internal Redis (`127.0.0.1:6379`), or Postgres (`postgres:5432`).
FlowForge applies defense in depth:
1. **Protocol restriction:** Only `http:` and `https:` allowed; `redirect: 'manual'` stops redirect-to-internal bypasses.
2. **Strict host allowlist (`ALLOWED_WEBHOOK_HOSTS`):** Rejects any unapproved domain before opening a socket.
3. **Private-IP blocking + DNS lookup:** In production, blocks loopback/RFC1918/link-local/ULA IPv4 & IPv6 ranges (including IPv4-mapped `::ffff:127.0.0.1`) **and** checks DNS-resolved IPs so an allowed domain pointing to an internal IP is still blocked.
4. **Explicit local dev escape hatch:** `DEV_ALLOW_PRIVATE_URLS=true` works only when `NODE_ENV !== 'production'`.

**Follow-up soundbite:** *"Check host allowlists, disable redirects, and validate DNS-resolved IPs against private/metadata ranges to prevent SSRF."*

---

## Quick Interview Cheat Sheet (Real Measured Numbers)

- **Stack:** Node.js ES Modules (JSDoc + Zod, zero BullMQ/Agenda), Express, PostgreSQL 16 (source of truth), Redis 7 (queues, Lua locks, heartbeats, token-bucket rate limits), React + Vite + Tailwind + TanStack Query, Prometheus + Grafana, Caddy HTTPS, GitHub Actions.
- **Test Pyramid:** **25/25** test files, **117/117** tests passing (`unit` + `integration` + `chaos` SIGKILL); **86.45%** overall V8 coverage (`98.75%` in `shared/src/queue`).
- **k6 Optimization Proof (`spike-5000`, 1 worker):** Outbox lag **`962ms → 116ms`** (**8.3× faster**); 3-worker spike E2E throughput **`124.2 → 320.4 jobs/s`**.
- **Production Acceptance (`docker-compose.prod.yml`):** **8/8** scenarios passed — 10 concurrent jobs split across 2 workers (`6`/`4`), idempotency (`row_count = 1`), retries + DLQ (`max_attempts = 2`), real `SIGKILL` recovery (`~34s` lease expiry + reaper + surviving worker completion), clean `SIGTERM` drain on attempt 1, and authenticated SSE streaming (`401` unauth → `200` + `event: snapshot`).
