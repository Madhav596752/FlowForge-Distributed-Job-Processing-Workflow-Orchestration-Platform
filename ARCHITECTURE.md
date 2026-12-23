# FlowForge — System Architecture

> **Status:** Design Blueprint (Phase 0 — no application code yet).  
> **Goal:** A production-grade distributed job scheduling and execution platform built from first principles using **Node.js 20+ (Modern JavaScript ES Modules), Express, PostgreSQL, and Redis** — with **zero** queue frameworks (no BullMQ, Bull, Agenda, or Celery-style libraries).

---

## 1. Why FlowForge Exists (The Real-World Problem)

Imagine a busy **restaurant** where customers place orders at the counter (HTTP requests).  
If the cashier personally goes to the kitchen, cooks biryani, waits 20 minutes, and only *then* serves the next customer — the entire line freezes, timeouts happen, and if the cashier trips, the order is lost forever.

Instead, a real restaurant separates **taking orders** from **cooking food**:
- **Order Ledger (PostgreSQL):** A permanent, ink-written register. Once an order is written here, it is *never* forgotten even if the power cuts out.
- **Kitchen Rail / Order Slips (Redis):** Fast magnetic clips above the stove so chefs instantly grab the next ticket, check who is cooking what, and put a timer on each dish.
- **Chefs (Workers):** Multiple cooks working in parallel. They pull tickets when free (backpressure!), not forced when overwhelmed.
- **Floor Manager (Reaper):** Watches timers. If a chef fainted mid-dish, the manager puts the ticket back on the rail for another chef.
- **Reservation Book (Scheduler):** Writes recurring orders (e.g., "prep breakfast every day at 7 AM") onto the Order Ledger when their time arrives.

FlowForge brings this exact model to software systems for emails, PDF generation, webhooks, billing retries, report aggregation, and cron workflows.

---

## 2. Core Invariants (Non-Negotiable Rules)

1. **PostgreSQL = Single Source of Truth.** Every job, state transition, schedule, attempt record, and outbox event lives durably in Postgres. If Redis vanishes completely, zero committed jobs are lost.
2. **Redis = Fast Coordination Layer.** Redis holds ready queues, delayed/retry sorted sets, in-flight lease trackers, distributed locks, and worker heartbeats. Everything in Redis is *reconstructible* from Postgres.
3. **At-Least-Once Delivery + Idempotency.** A job may occasionally run more than once (e.g., worker crashed right after sending an email, before saving `COMPLETED`). We guarantee it will **not** be silently dropped, and handlers/APIs use idempotency keys to make duplicate execution safe.
4. **No Dual-Write Bugs.** The API never writes to Postgres *and* pushes to Redis in two unrelated steps. It uses the **Transactional Outbox** pattern inside a single Postgres transaction.
5. **Fencing Tokens Against Zombie Workers.** Every execution attempt carries a strictly increasing `lease_version` (fencing token). A slow/frozen worker whose lease expired can never overwrite a newer worker's state in Postgres or remove a newer worker's lock in Redis.
6. **Zero Queue Libraries.** Queueing, locking, delayed scheduling, retries, backoff, heartbeats, and crash recovery are written explicitly by us (small utilities like `cron-parser` are allowed).
7. **Server Time Only.** Scheduling, leases, and expiry checks use PostgreSQL (`NOW()`) and Redis (`TIME`) server clocks — never trust individual Node.js container wall clocks.

---

## 3. System Components

```mermaid
flowchart LR
    Client["Client / Dashboard (React + Vite)"] -->|"REST API + Idempotency-Key"| API["API Service (Express + Zod)"]

    subgraph Durable["Durable Layer (Source of Truth)"]
        PG[("PostgreSQL")]
    end

    subgraph Fast["Coordination Layer (Ephemeral Speed)"]
        Redis[("Redis (Queues + Locks + Heartbeats)")]
    end

    API -->|"Single Txn: jobs + outbox_events"| PG
    API -->|"Read status / metrics / replay"| PG

    Relay["Outbox Relay"] -->|"Poll unpublished (SKIP LOCKED)"| PG
    Relay -->|"Atomic Lua enqueue (deduped)"| Redis
    Relay -->|"Mark published"| PG

    Scheduler["Scheduler Service"] -->|"Claim due schedules (SKIP LOCKED)"| PG
    Scheduler -->|"Single Txn: job + outbox + next_run_at"| PG

    Worker1["Worker Node 1"] -->|"Atomic Lua pop + lease"| Redis
    Worker2["Worker Node N"] -->|"Atomic Lua pop + lease"| Redis
    Worker1 -->|"Verify lease_version & save state"| PG
    Worker2 -->|"Verify lease_version & save state"| PG
    Worker1 -->|"Heartbeat + renew lease"| Redis
    Worker2 -->|"Heartbeat + renew lease"| Redis

    Reaper["Reaper & Reconciler"] -->|"Scan expired processing leases"| Redis
    Reaper -->|"Reconcile missing/stale jobs"| PG
    Reaper -->|"Re-enqueue or route to DLQ"| Redis

    Prom["Prometheus"] -->|"Scrape /metrics"| API
    Prom -->|"Scrape /metrics"| Relay
    Prom -->|"Scrape /metrics"| Scheduler
    Prom -->|"Scrape /metrics"| Worker1
    Prom -->|"Scrape /metrics"| Reaper
    Grafana["Grafana"] --> Prom
```

### Component Responsibilities

| Component | Purpose | Stateless / Scalable? | Key Tech / Pattern |
|---|---|---|---|
| **API Service** (`apps/api`) | Accepts jobs, validates payloads, enforces `Idempotency-Key`, manages cron schedules, exposes job status/attempts/DLQ replay/cancel, serves `/health`, `/ready`, `/metrics`. | Yes (horizontal) | Express, `zod`, `pino`, `prom-client` |
| **PostgreSQL** (`pg`) | Permanent record of `jobs`, `job_attempts`, `schedules`, `outbox_events`. Enforces legal state transitions and fencing tokens. | Primary + replicas later | Transactions, unique constraints, `FOR UPDATE SKIP LOCKED`, partial indexes |
| **Redis** (`ioredis`) | Fast ready queues (priority tiers), delayed/retry ZSET, in-flight processing ZSET, worker heartbeats, optional per-queue rate/concurrency counters. | Reconstructible cache/coord | Lua scripts for atomic multi-key transitions, `ZSET`, `LIST`, `HASH` |
| **Outbox Relay** (`apps/relay`) | Reads unpublished `outbox_events` from Postgres using `FOR UPDATE SKIP LOCKED`, pushes job IDs into Redis via atomic Lua script, marks events published. | Yes (safe to run multiple) | Transactional Outbox pattern, polling + backoff |
| **Scheduler** (`apps/scheduler`) | Claims due cron/one-off schedules from Postgres (`SKIP LOCKED`), computes `next_run_at` with `cron-parser`, creates job + outbox row atomically with deterministic `idempotency_key`. | Yes (safe to run multiple) | `SKIP LOCKED`, deterministic idempotency key (`schedule:<id>:<scheduled_for>`) |
| **Worker Pool** (`apps/worker`) | Pulls ready jobs via atomic Lua script (moving to `processing` ZSET with lease), runs handler with timeout & `AbortController`, renews lease + sends heartbeat, writes result to Postgres guarded by `lease_version`, acks in Redis. | Yes (horizontal) | Pull-based concurrency, graceful `SIGTERM` drain, exponential backoff + full jitter |
| **Reaper & Reconciler** (`apps/reaper`) | Two jobs: (1) Moves expired in-flight leases from Redis `processing` back to retry/ready queue or DLQ. (2) Periodically checks Postgres for stuck `QUEUED`/`RUNNING` jobs missing from Redis (e.g., after Redis flush/restart). | Yes (leader lease optional / `SKIP LOCKED` in PG) | Lease expiry sweep + DB-to-Redis reconciliation |
| **Web Dashboard** (`apps/web`) | Live visibility into queues, jobs, attempts, schedules, DLQ replay/cancel, worker health, latency charts. | Static SPA | React, Vite, TS, Tailwind, shadcn/ui, TanStack Query, Recharts, React Router |
| **Observability** | Metrics scraping, alerting dashboards, load testing, CI checks. | Infra | Docker Compose, Prometheus, Grafana, k6, GitHub Actions |

---

## 4. Job Lifecycle & State Machine

Every job follows a strict state machine enforced in **PostgreSQL SQL `WHERE` clauses** (never just in-memory `if` checks):

```mermaid
stateDiagram-v2
    [*] --> PENDING: API / Scheduler creates job
    PENDING --> QUEUED: Outbox Relay enqueues to Redis
    QUEUED --> RUNNING: Worker acquires lease (lease_version++)
    RUNNING --> COMPLETED: Handler succeeds (lease_version matches)
    RUNNING --> RETRY_WAIT: Handler fails & attempts < max_attempts
    RUNNING --> DEAD_LETTER: Handler fails & attempts >= max_attempts
    RUNNING --> QUEUED: Lease expired / Worker crashed (reaper recovers)
    RETRY_WAIT --> QUEUED: Delay timer elapsed (promoter / relay moves to ready)
    PENDING --> CANCELLED: User cancels
    QUEUED --> CANCELLED: User cancels
    RETRY_WAIT --> CANCELLED: User cancels
    DEAD_LETTER --> PENDING: Manual DLQ replay (resets attempts / new cycle)
    COMPLETED --> [*]
    CANCELLED --> [*]
```

**Important nuance on Cancellation:**  
If a job is already `RUNNING`, cancellation sets a `cancel_requested = true` flag (or transitions to `CANCEL_REQUESTED`). The worker checks this on heartbeat / `AbortSignal` so cooperative handlers stop cleanly instead of silently ignoring cancellation.

---

## 5. End-to-End Data Flows

### Flow A: Submitting & Executing an Immediate Job

```mermaid
sequenceDiagram
    actor Client
    participant API as API Service
    participant PG as PostgreSQL
    participant Relay as Outbox Relay
    participant Redis as Redis
    participant Worker as Worker Node

    Client->>API: POST /jobs (payload + Idempotency-Key)
    API->>API: Validate input (zod)
    API->>PG: BEGIN -> INSERT jobs (PENDING) + INSERT outbox_events -> COMMIT
    Note over API,PG: Single transaction = zero dual-write bug
    API-->>Client: 202 Accepted (job_id, status: PENDING)

    Relay->>PG: SELECT outbox_events WHERE published_at IS NULL FOR UPDATE SKIP LOCKED
    Relay->>Redis: Lua enqueue (dedupe via SET/HASH, push job_id to ready queue)
    Relay->>PG: UPDATE outbox_events SET published_at = NOW(), UPDATE jobs SET status = QUEUED

    Worker->>Redis: Lua dequeue (atomic move ready -> processing ZSET w/ lease_expires_at)
    Worker->>PG: UPDATE jobs SET status = RUNNING, lease_version = lease_version + 1, attempts = attempts + 1
    Note over Worker,PG: Returns new fencing token (lease_version)
    Worker->>Worker: Execute handler (timeout + AbortController)
    par While running
        Worker->>Redis: Heartbeat + extend lease_expires_at (Lua checks token)
    end
    Worker->>PG: UPDATE jobs SET status = COMPLETED WHERE id = $1 AND lease_version = $2
    Worker->>PG: INSERT job_attempts (SUCCEEDED, duration_ms)
    Worker->>Redis: Lua ack (ZREM processing only if lease token matches)
```

### Flow B: Cron / Recurring Schedule (Safe with Multiple Schedulers)

1. Two scheduler replicas wake up on a tick (e.g., every 1 second).
2. Both run:
   ```sql
   SELECT * FROM schedules
   WHERE enabled = true AND next_run_at <= NOW()
   ORDER BY next_run_at ASC
   LIMIT 50
   FOR UPDATE SKIP LOCKED;
   ```
3. Postgres hands **disjoint rows** to each scheduler — zero overlap, zero wasted work.
4. For each schedule, the scheduler computes `scheduled_for = schedule.next_run_at` and `next_run_at = cronParser.next()` in **UTC** (using the schedule's configured timezone when evaluating cron expressions).
5. Inside a **single transaction**, it:
   - Inserts into `jobs` with deterministic `idempotency_key = "schedule:<schedule_id>:<scheduled_for_iso>"` (`ON CONFLICT DO NOTHING`).
   - Inserts into `outbox_events` *only if* the job row was actually inserted.
   - Updates `schedules.next_run_at`.
6. Even if a scheduler crashes mid-tick and another picks it up later, the unique constraint prevents duplicate cron jobs.

### Flow C: Failure, Retry (Exponential Backoff + Full Jitter), and DLQ

1. Worker catches handler error (or timeout via `AbortController`).
2. Checks `attempts < max_attempts` and whether the error is retryable (non-retryable validation errors skip retries and go straight to DLQ).
3. If retryable:
   - Computes delay using **Exponential Backoff with Full Jitter**:  
     `cap = min(maxDelayMs, baseDelayMs * 2^(attempt - 1))`  
     `delay = random(0, cap)`  
     *(Why full jitter? If 1,000 jobs fail at the same moment because a downstream API blipped, fixed backoff slams it again at the exact same second — the **thundering herd** problem!)*
   - In Postgres (guarded by `lease_version`), updates job to `RETRY_WAIT`, `next_run_at = NOW() + delay`, records `job_attempts` row with error stack/message.
   - Pushes `job_id` to Redis `delayed` ZSET with score `next_run_at_ms` and removes from `processing` (Lua check token).
   - *(Note: Even if the Redis `ZADD` after Postgres commit fails, the Reaper/Reconciler detects `RETRY_WAIT` with `next_run_at <= NOW()` and re-enqueues it!)*
4. If exhausted (`attempts >= max_attempts`) or non-retryable:
   - Marks job `DEAD_LETTER` in Postgres with `last_error` and `dead_lettered_at`.
   - Removes from Redis `processing` (Lua check token).
   - Increments `flowforge_jobs_dead_letter_total` metric.

### Flow D: Worker Crash & Zombie Worker Prevention

1. **Worker 1** grabs `job_42`, gets `lease_version = 1`, `lease_expires_at = T + 30s`.
2. Worker 1 freezes (huge GC pause, CPU starvation, or network cut) at `T + 5s`.
3. At `T + 30s`, Redis `processing` ZSET shows `job_42` expired.
4. **Reaper** scans expired entries, re-queues `job_42` in Redis (and increments metric `flowforge_leases_expired_total`).
5. **Worker 2** grabs `job_42`, updates Postgres: `lease_version` becomes **`2`**, `worker_id = worker-2`.
6. Worker 1 suddenly wakes up at `T + 45s`, finishes the job, and runs:
   - Postgres: `UPDATE jobs SET status = 'COMPLETED' WHERE id = 'job_42' AND lease_version = 1;` -> **0 rows affected!** Worker 1 realizes it lost the lease, logs `stale_lease_rejected`, and discards its write.
   - Redis: Lua `ZREM` checks if current lease token == Worker 1's token -> **mismatch!** Worker 2's lease stays completely untouched.

### Flow E: Manual DLQ Replay & Cancellation

- **DLQ Replay (`POST /jobs/:id/replay`):** Operator clicks "Replay" in dashboard. API updates `jobs` inside a transaction (`WHERE status = 'DEAD_LETTER'`), resets status to `PENDING`, increments replay counter (keeping old `job_attempts` intact for full audit history!), and inserts a fresh `outbox_events` row.
- **Cancel (`POST /jobs/:id/cancel`):** If `PENDING`/`QUEUED`/`RETRY_WAIT`, transitions directly to `CANCELLED` in Postgres. When a worker later pops a cancelled ID from Redis (if still sitting in the queue), it sees `status = 'CANCELLED'` in Postgres, drops it from Redis, and moves on cleanly.

---

## 6. Concurrency Primitives & Redis Keyspace Design

### Planned Redis Keys

| Key Pattern | Type | TTL / Expiry | Purpose |
|---|---|---|---|
| `ff:queue:ready:{queue}:high` | `LIST` | None (persistent while queued) | High-priority ready job IDs |
| `ff:queue:ready:{queue}:normal` | `LIST` | None | Normal-priority ready job IDs |
| `ff:queue:ready:{queue}:low` | `LIST` | None | Low-priority ready job IDs |
| `ff:queue:delayed` | `ZSET` | Score = `run_at_ms` | Delayed jobs & retry backoff timers |
| `ff:queue:processing` | `ZSET` | Score = `lease_expires_at_ms` | In-flight jobs tracked for crash recovery |
| `ff:lease:{job_id}` | `HASH` / `STRING` | `PX lease_ttl_ms` | Holds `worker_id` + `lease_token` (ownership proof) |
| `ff:dedupe:{job_id}` | `STRING` | Short TTL (e.g., 24h) or removed on ack | Fast-path duplicate enqueue prevention in Redis |
| `ff:worker:hb:{worker_id}` | `STRING` | `EX 15` (renewed every 5s) | Worker liveness + JSON stats (active jobs, concurrency) |
| `ff:workers:active` | `ZSET` | Score = `last_heartbeat_ms` | Index of online workers for dashboard & health |
| `ff:metrics:snapshot` | *(optional)* | Short | Avoid overloading Postgres for dashboard polling |

*(Queue priority starvation rule: Workers poll in a weighted cycle — e.g., 5 high : 3 normal : 1 low — so low-priority jobs are never permanently starved under heavy high-priority traffic.)*

### Planned Redis Lua Scripts (Atomic Operations)

1. **`enqueue.lua`**: Only pushes `job_id` into `ff:queue:ready:{queue}:{prio}` if it isn't already marked active/queued in `ff:dedupe:{job_id}` (prevents duplicate queue entries during outbox relay retries).
2. **`dequeue.lua`**: Checks ready lists (in weighted priority order), pops one `job_id`, adds it to `ff:queue:processing` with `score = now + lease_ttl_ms`, and sets `ff:lease:{job_id}` to `token` — **all in one atomic step**. If Redis crashes *before* the script finishes, the job stays in ready; *after*, it is safely in processing.
3. **`renew_lease.lua`**: Reads `ff:lease:{job_id}`. Only if it matches `token`, extends `PX` TTL and updates `ff:queue:processing` score.
4. **`ack.lua`**: Reads `ff:lease:{job_id}`. Only if it matches `token`, deletes `ff:lease:{job_id}`, removes from `ff:queue:processing`, and clears `ff:dedupe:{job_id}`.
5. **`reclaim_expired.lua`**: Finds jobs in `ff:queue:processing` with `score <= now`, removes expired ones, pushes to ready queue (or returns IDs to Reaper to check Postgres state & retry limits).
6. **`promote_delayed.lua`**: Atomically moves due entries (`score <= now`) from `ff:queue:delayed` into their respective `ff:queue:ready:*` lists.

---

## 7. Conceptual PostgreSQL Schema (No Code Yet)

| Table | Purpose | Important Columns & Constraints |
|---|---|---|
| `jobs` | Master job record & current state | `id` (UUID PK), `queue`, `type`, `payload` (JSONB), `priority` (`high`/`normal`/`low`), `status` (enum/check), `idempotency_key` (`UNIQUE` per scope), `attempts`, `max_attempts`, `lease_version` (INT, starts at 0), `locked_by` (worker_id), `lease_expires_at`, `run_at`, `cancel_requested`, `last_error`, `trace_id`, `created_at`, `updated_at`, `completed_at`, `dead_lettered_at`. Partial indexes on `(status, run_at)` for fast recovery & promoter scans. |
| `job_attempts` | Immutable audit log of every try | `id` (UUID PK), `job_id` (FK -> jobs), `attempt_number`, `lease_version`, `worker_id`, `status` (`RUNNING`/`SUCCEEDED`/`FAILED`/`EXPIRED`), `error_code`, `error_message`, `error_stack`, `duration_ms`, `started_at`, `finished_at`. |
| `schedules` | Cron & recurring job definitions | `id` (UUID PK), `name` (UNIQUE), `queue`, `job_type`, `payload_template` (JSONB), `cron_expr`, `timezone`, `enabled`, `misfire_policy` (`skip` / `run_once`), `last_run_at`, `next_run_at`, `created_at`, `updated_at`. Index on `(enabled, next_run_at)`. |
| `outbox_events` | Guarantees Postgres -> Redis delivery | `id` (BIGSERIAL PK), `job_id` (FK -> jobs), `event_type` (`JOB_ENQUEUE`/`JOB_RETRY`/`JOB_REPLAY`), `payload` (JSONB), `published_at` (NULL until relayed), `attempts`, `last_error`, `created_at`. Partial index `WHERE published_at IS NULL`. |

---

## 8. Failure Scenarios Matrix

| # | Failure Scenario | What Breaks | How It's Detected | Recovery Mechanism | Data Loss? | Duplicate Execution Risk? | Mitigation |
|---|---|---|---|---|---|---|---|
| 1 | **API crashes right after Postgres commit, before Redis push** | Job exists in DB (`PENDING`) but isn't in Redis | Outbox row stays `published_at IS NULL` | Outbox Relay picks it up automatically on next poll | **No** | Possible only if relay crashes after Lua enqueue before DB mark | `enqueue.lua` dedupe key + worker checks DB state before executing |
| 2 | **Redis crashes, restarts, or gets `FLUSHALL`'d** | All in-memory queues, leases, and heartbeats vanish | Reaper/Reconciler detects `QUEUED`/`RUNNING` jobs in Postgres with no active Redis lease | Reconciler re-enqueues `QUEUED` and expired `RUNNING` jobs from Postgres back into Redis | **No** | Low (in-flight jobs re-run) | Postgres is source of truth; idempotent handlers |
| 3 | **Worker gets `SIGKILL` / OOM-killed mid-job** | Handler stops abruptly; Redis processing entry & DB `RUNNING` stay stuck | Lease expires in `ff:queue:processing` (`score <= now`) | Reaper moves expired job back to retry/ready queue (or DLQ if `attempts >= max_attempts`) | **No** | **Yes** (if side effect ran before kill) | Idempotency keys in handlers; track `attempts` |
| 4 | **Zombie Worker (GC pause / event loop freeze / network partition)** | Worker wakes up after lease expired and tries to save result / ack | SQL `WHERE lease_version = $2` returns 0 rows; Lua `ack.lua` token mismatch | Stale write is rejected; newer worker's state & lock stay untouched | **No** | **Yes** (both ran handler concurrently) | Monotonic `lease_version` fencing token |
| 5 | **2+ Scheduler replicas run simultaneously** | Both try to trigger the same cron schedule | Postgres row locks | `FOR UPDATE SKIP LOCKED` + unique `idempotency_key = schedule:<id>:<ts>` | **No** | **No** (DB unique constraint blocks duplicates) | Deterministic idempotency key |
| 6 | **Client retries `POST /jobs` after network timeout** | Same request hits API twice | Unique constraint on `idempotency_key` | Returns existing job (`200 OK` / `409 Conflict` with original `job_id`, per API contract) | **No** | **No** | `Idempotency-Key` header required/supported |
| 7 | **Downstream API succeeds (email sent), worker crashes before DB `COMPLETED`** | Postgres still thinks job is `RUNNING` | Lease expires | Reaper retries job | **No** | **Yes** (inherent to at-least-once) | Handlers pass job `idempotency_key` to downstream service where supported |
| 8 | **Poison-pill job (always crashes worker or hangs forever)** | Wastes worker slots in crash loop | `attempts` keeps climbing / `AbortController` timeout fires | Max attempts limit moves job to `DEAD_LETTER` | **No** | Bounded by `max_attempts` | Hard per-job timeout + `max_attempts` + non-retryable error class |
| 9 | **Postgres temporarily down / slow** | API writes fail; workers can't update state | Readiness probe `/ready` fails; query timeouts | API returns `503` (client retries); workers pause pulling & use backoff; existing Redis jobs wait safely | **No** (unaccepted requests explicitly fail) | Low | Connection pooling limits, health checks, fail-fast API |
| 10 | **Clock skew across Docker / VM nodes** | One node thinks lease expired while another thinks it has 10s left | Strange early reclaims or delayed cron runs | Use Postgres `NOW()` and Redis `TIME` inside Lua scripts instead of `Date.now()` | **No** | Eliminated | Single authoritative clock per layer |

---

## 9. Key Trade-Offs (And Why We Rejected Alternatives)

| Decision | Chosen Approach | Rejected Alternative(s) | Why We Chose This |
|---|---|---|---|
| **Storage Architecture** | **PostgreSQL + Redis Hybrid** | (a) Postgres-only (`SKIP LOCKED` queue)<br>(b) Redis-only<br>(c) Kafka / RabbitMQ | Postgres-only struggles with high-frequency polling & hot-row bloat at large scale. Redis-only risks losing jobs on crash/OOM/flush. Kafka adds heavy ops overhead and poor native support for delayed arbitrary retries & ad-hoc job inspection. The hybrid gives **durability + speed** and directly teaches distributed coordination! |
| **API -> Queue Handoff** | **Transactional Outbox** | Direct Dual-Write (`await db.insert(); await redis.lpush();`) | Dual-write silently loses jobs whenever Redis is unreachable or API crashes between the two calls. Outbox makes DB commit + intent to publish **atomic**. Slight latency trade-off (tens of ms polling) is negligible for async jobs and can later be reduced with Postgres `LISTEN/NOTIFY`. |
| **Delivery Guarantee** | **At-Least-Once + Idempotency** | Attempting "Exactly-Once" delivery | Across two separate systems (e.g., FlowForge + Stripe/SendGrid), true exactly-once delivery without distributed 2PC is impossible (Two Generals' Problem). At-least-once + idempotency is how Stripe, SQS, and Temporal solve it in production. |
| **Redis Queue Structure** | **`LIST` + `ZSET` + Custom Lua Scripts** | Redis Streams (`XREADGROUP`) | Redis Streams are great, *but* they don't natively handle arbitrary per-job delayed retries or priority queues without extra structures anyway. Building `LIST` + `ZSET` + explicit Lua scripts makes visibility timeouts, fencing, and atomic transitions 100% transparent and interview-ready. |
| **Worker Delivery Model** | **Pull-based workers** | Push-based (broker pushes to workers) | Pull gives natural **backpressure**: a busy worker simply stops popping new jobs until a concurrency slot opens. Push risks OOM-ing slow workers. |
| **Retry Strategy** | **Exponential Backoff + Full Jitter** | Fixed delay (e.g., always 5s) | Fixed delay creates thundering herds against recovering downstream APIs. Full jitter spreads retries smoothly over time. |
| **Multi-Scheduler Safety** | **`FOR UPDATE SKIP LOCKED` + Deterministic Idempotency Key** | Single scheduler replica / Redis-only leader lock | Single replica = Single Point of Failure (SPOF). Redis leader locks without fencing can still briefly split-brain. Postgres `SKIP LOCKED` + unique constraint gives active-active horizontal safety with zero extra moving parts. |
| **Monorepo Layout** | **Single repo (`shared/` + service workspaces)** | Separate repos per service | Shared JSDoc types, zod schemas, state enums, logger, and DB/Redis helpers stay in sync with zero publish overhead. |

---

## 10. Graceful Shutdown Strategy

Every backend process (`api`, `relay`, `scheduler`, `worker`, `reaper`) handles `SIGTERM` and `SIGINT`:
1. Mark process as **not ready** (`/ready` returns `503` so load balancers stop sending new traffic).
2. Stop accepting new work (API closes HTTP server; Worker stops calling `dequeue.lua`; Relay/Scheduler/Reaper stop new ticks).
3. Wait up to `SHUTDOWN_TIMEOUT_MS` (e.g., 25s, shorter than Docker/K8s kill grace period of 30s) for in-flight jobs/requests to finish cleanly.
4. For any worker job still running past timeout: trigger `AbortController`, leave lease to expire naturally (or release if safe) so Reaper recovers it immediately.
5. Close Redis (`quit`) and PostgreSQL (`pool.end()`) connections cleanly, flush `pino` logs, exit `0`.

---

## 11. Observability & Key Metrics

**Structured Logging (`pino`):** Every log line includes correlation fields where applicable:  
`service`, `trace_id`, `job_id`, `attempt_id`, `queue`, `worker_id`, `lease_version`, `event`.

**Prometheus Metrics (`prom-client`):**
- `flowforge_jobs_created_total{queue, priority}` (Counter)
- `flowforge_jobs_completed_total{queue, type}` (Counter)
- `flowforge_jobs_failed_total{queue, type, error_class}` (Counter)
- `flowforge_jobs_retried_total{queue}` (Counter)
- `flowforge_jobs_dead_letter_total{queue}` (Counter)
- `flowforge_job_wait_duration_seconds{queue, priority}` (Histogram: `created_at` -> worker start)
- `flowforge_job_execution_duration_seconds{queue, type}` (Histogram: handler duration)
- `flowforge_queue_depth{queue, state}` (Gauge: `pending`, `queued`, `running`, `retry_wait`, `dead_letter`)
- `flowforge_outbox_unpublished_count` (Gauge) & `flowforge_outbox_lag_seconds` (Histogram)
- `flowforge_leases_expired_total` (Counter — tracks worker crashes/stalls!)
- `flowforge_stale_lease_rejections_total` (Counter — tracks zombie workers caught by fencing!)
- `flowforge_active_workers` (Gauge)

---

## 12. Planned Repository Structure

```text
FlowForge/
├── ARCHITECTURE.md
├── INTERVIEW_NOTES.md
├── LEARNING_LOG.md
├── docker-compose.yml              # Postgres, Redis, Prometheus, Grafana (+ app services)
├── .github/workflows/ci.yml        # Lint, test, build
├── packages/
│   └── shared/                     # Config (zod), logger (pino), errors, types, state machine, DB/Redis clients, Lua scripts
├── apps/
│   ├── api/                        # Express HTTP API + routes + middleware + /metrics
│   ├── relay/                      # Transactional Outbox -> Redis Relay
│   ├── scheduler/                  # Cron & recurring schedule trigger (cron-parser + SKIP LOCKED)
│   ├── worker/                     # Pull-based job runner, heartbeats, retries, graceful shutdown
│   ├── reaper/                     # Expired lease recovery + Postgres-to-Redis reconciliation
│   └── web/                        # React + Vite + Tailwind + shadcn/ui + TanStack Query + Recharts
├── infra/
│   ├── migrations/                 # Numbered SQL migrations (jobs, job_attempts, schedules, outbox_events)
│   ├── prometheus/                 # prometheus.yml scrape config
│   ├── grafana/                    # Provisioned dashboard JSON
│   └── k6/                         # Load & spike test scripts
└── tests/
    ├── unit/                       # Backoff, state transitions, cron calculation, validation
    └── integration/                # Real Postgres + Redis crash/recovery/race-condition tests (vitest)
```

---

## 13. Phased Build Roadmap

| Phase | Milestone | Core Distributed Systems Concept |
|---|---|---|
| **0** | **`ARCHITECTURE.md` (Current)** | System boundaries, invariants, failure analysis, trade-offs |
| **1** | Monorepo skeleton, Docker Compose (PG + Redis), config, logger, migrations | Schema design, state machine, fail-fast config |
| **2** | API Service (`POST /jobs`, `GET /jobs/:id`, idempotency, health, `/metrics`) | Input validation, idempotency keys, transactional outbox writes |
| **3** | Redis Lua scripts + Outbox Relay | Solving dual-write, atomic multi-key transitions |
| **4** | Worker Pool (heartbeats, lease renewal, fencing token, graceful shutdown) | Concurrency control, pull-based backpressure, zombie prevention |
| **5** | Retries (exponential backoff + jitter), DLQ, Replay & Cancellation | Fault tolerance, thundering herd prevention, poison pills |
| **6** | Scheduler Service (cron + `SKIP LOCKED` + deterministic idempotency) | Distributed scheduling without SPOF |
| **7** | Reaper & Postgres-to-Redis Reconciler + Chaos Integration Tests | Crash recovery, `FLUSHALL` survival, network/freeze simulation |
| **8** | Observability (Prometheus + Grafana) + k6 Load Tests | Latency percentiles, bottleneck identification |
| **9** | React Dashboard (`apps/web`) + GitHub Actions CI + README polish | Operational UX, end-to-end interview demo |
