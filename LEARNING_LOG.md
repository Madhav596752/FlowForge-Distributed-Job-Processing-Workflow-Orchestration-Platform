# FlowForge — Learning Log

> Short notes after each step: what we learned, the sneakiest bug risk, and the engineering trade-off.

---

## Phase 0 — Architecture Blueprint (`ARCHITECTURE.md`)

- **Concept:** Separating the **Source of Truth** (PostgreSQL) from the **Fast Coordination Layer** (Redis) using the **Transactional Outbox** pattern, **at-least-once delivery + idempotency**, and **fencing tokens (`lease_version`)** for crash-safe distributed execution.
- **Bug Risk:** **Dual-write & Zombie Worker** — pushing to Redis outside a DB transaction silently drops jobs on crash; letting an expired worker overwrite DB state or delete another worker's Redis lock corrupts job history.
- **Trade-off:** Accepting **at-least-once** delivery and a few milliseconds of **outbox relay latency** (instead of chasing impossible cross-system "exactly-once" delivery or doing risky dual-writes) in exchange for zero lost jobs and full crash recovery even if Redis is wiped.


---

## Phase 1 — Monorepo, Config, Migration Runner & PostgreSQL Schema

- **Concept:** Fail-fast `zod` env validation, LIFO graceful shutdown (`ShutdownManager`), forward-only SQL migrations with `pg_advisory_lock` + SHA-256 checksums, and a constraint-enforced PostgreSQL schema (`tenants`, `api_keys`, `schedules`, `jobs`, `job_attempts`, `outbox_events`) with partial & keyset indexes.
- **Bug Risk:** Silent `z.coerce.boolean()` turning `"false"` into `true`, `DELETE` cascades without FK indexes causing table locks, and `CREATE INDEX CONCURRENTLY` failing inside a transaction block.
- **Trade-off:** Enforcing strict `CHECK` and partial `UNIQUE` constraints in PostgreSQL (e.g., `jobs_running_has_lease`, `job_attempts_one_running_per_job`) adds minor write overhead and requires careful state-update ordering, in exchange for turning silent concurrency bugs into loud, catchable errors at the storage layer.


---

## Phase 2 — REST API, Auth, Idempotency & Cursor Pagination

- **Concept:** Building a tenant-isolated Express 5 REST API with `zod` request validation, `AppError` centralized error mapping, `ff_<prefix>_<secret>` API key authentication (`timingSafeEqual` on SHA-256), atomic `Idempotency-Key` deduplication (`ON CONFLICT DO NOTHING` + `outbox_events` in one transaction), and O(log N) keyset cursor pagination.
- **Bug Risk:** Check-then-insert idempotency races under concurrent retries, `LIKE` wildcard injection in search (`q`), and leaking another tenant's job IDs via un-scoped `WHERE id = $1` queries.
- **Trade-off:** Returning `202 Accepted` on new jobs + `200 OK` on idempotent replays (with `409` if `type`/`queue` differs) and using opaque cursor pagination instead of `OFFSET` + `total_count` — trading random page-number jumps ("go to page 47") for constant-time queries and zero duplicate rows on live feeds.


---

## Phase 3 — Redis Queue, Outbox Relay & Worker Pool

- **Concept:** Implementing a custom Redis queue with 5 atomic Lua scripts (`enqueue`, `dequeue`, `renew_lease`, `ack`, `promote_delayed`), an `OutboxRelay` (`FOR UPDATE SKIP LOCKED`) bridging PostgreSQL -> Redis, a `HandlerRegistry` (`send_email`, `generate_report`, `resize_image`), and a pull-based `Worker` pool with bounded concurrency, lease heartbeats, `lease_version` fencing, and LIFO `SIGTERM` draining.
- **Bug Risk:** Non-atomic `LPOP` + `ZADD` losing jobs on crash, zombie workers deleting another worker's Redis lease via unguarded `DEL`, and closing Postgres/Redis pools before in-flight jobs finish draining on `SIGTERM`.
- **Trade-off:** Using Redis `LIST` + `ZSET` + custom Lua scripts instead of Redis Streams (`XREADGROUP`) — slightly more explicit Lua code to maintain, in exchange for native support for priority queues, arbitrary delayed `run_at` scheduling, and crystal-clear visibility-timeout fencing.


---

## Phase 3.5 — Concurrency Lab (Race Conditions, Redis Locks vs `SKIP LOCKED`)

- **Concept:** Reproducing the TOCTOU check-then-act race condition across 3 concurrent workers, fixing it with (1) Redis `SET NX PX` + unique token + Lua compare-and-delete release, and (2) PostgreSQL `SELECT ... FOR UPDATE SKIP LOCKED`, plus demonstrating mid-job TTL expiry.
- **Bug Risk:** Plain `DEL lockKey` deleting another worker's fresh lock after a GC pause, and assuming a Redis lock TTL guarantees single execution without heartbeats + Postgres `lease_version` fencing.
- **Trade-off:** `SKIP LOCKED` is simpler and 100% transactional in Postgres (ideal for cron schedules), whereas Redis atomic `LPOP` + Lua leases avoid DB polling bloat at high worker counts at the cost of managing Redis lease renewal and reconciliation.


---

## Phase 4 — Exponential Backoff + Jitter, Delay Queue & DLQ

- **Concept:** Implementing `calculateBackoffDelay` (exponential backoff + full jitter), `SCHEDULE_RETRY_LUA` (atomic lease release + `ff:queue:delayed` ZSET insertion using Redis `TIME`), `DEAD_LETTER` routing + `ff:queue:dlq`, and `GET /dlq` + `POST /dlq/:id/requeue` (`JOB_REPLAY` outbox event).
- **Bug Risk:** Resetting `lease_version` on DLQ requeue (collides with `job_attempts_job_lease_key`), or forgetting to remove `ff:dedupe:{jobId}` / `ff:queue:dlq` on requeue.
- **Trade-off:** Using a single `ff:queue:delayed` ZSET with encoded `<queue>:<priority>:<jobId>` members instead of one delayed ZSET per queue — simpler promotion loop (`PROMOTE_DELAYED_LUA`) at the cost of forbidding `:` in queue names (already enforced by Postgres `CHECK` constraints).


---

## Phase 5 — Worker Heartbeats, Reaper Crash Recovery & Chaos Lab

- **Concept:** Extending leases via periodic heartbeats (`RENEW_LEASE_LUA` + Postgres `lease_expires_at`), recovering crashed (`SIGKILL`) workers via the `Reaper` (`jobs_running_lease_idx` + `FOR UPDATE SKIP LOCKED` -> `LEASE_EXPIRED` attempt -> re-queue or `DEAD_LETTER`), and proving zero job loss with a 3-worker, 100-job `SIGKILL` chaos script.
- **Bug Risk:** Shared Redis `ff:*` keyspace causing parallel integration tests to delete each other's keys (fixed via per-instance `keyPrefix` isolation in `RedisQueue`), and forgetting to clear `ff:dedupe:{jobId}` when the Reaper reclaims an expired job.
- **Trade-off:** Accepting **at-least-once** delivery (a `SIGKILL` right after a side effect but before DB commit will re-run the job) instead of pretending "exactly-once" is possible, requiring handlers to be **idempotent**.


---

## Phase 6 — Distributed Cron Scheduler, Misfire Policies & `/schedules` API

- **Concept:** Building timezone-aware cron evaluation (`cron-parser` in UTC + IANA timezones), active-active multi-scheduler safety (`FOR UPDATE SKIP LOCKED` + `jobs_schedule_occurrence_key`), downtime misfire policies (`skip` vs `run_once`), delayed ZSET promotion, and `/schedules` CRUD + `pause`/`resume`/`run-now` endpoints.
- **Bug Risk:** Mixing host `Date.now()` with Redis `TIME` in delayed promotion checks, and naive downtime catch-up loops firing 100s of missed cron jobs simultaneously on restart.
- **Trade-off:** Using Postgres `FOR UPDATE SKIP LOCKED` across active-active schedulers instead of a Redis leader-election lock — avoids split-brain leader edge cases and keeps schedule state + job creation + outbox insertion in one atomic Postgres transaction.


---

## Phase 7 — Priority Queues, Per-Type Concurrency & Token-Bucket Rate Limiter

- **Concept:** Starvation-free weighted priority polling (`5:3:2` rotation across `high`/`normal`/`low` Redis lists), self-healing per-job-type concurrency limits (TTL-scored Redis ZSET + Lua), and per-tenant Redis Token-Bucket API rate limiting (`429` + `Retry-After`).
- **Bug Risk:** Plain `INCR`/`DECR` semaphores leaking forever on `SIGKILL`, strict priority (`high` always first) starving `low` jobs indefinitely, and fixed-window rate limiters allowing 2x boundary bursts.
- **Trade-off:** When a job hits its per-type concurrency limit after `DEQUEUE_LUA`, we defer it briefly (`75ms`) to `ff:queue:delayed` rather than burning `attempts` in `job_attempts` — keeping attempt history clean at the cost of a small Redis round-trip.


---

## Phase 8 — Multi-Tenancy, Security Hardening, Quotas & Audit Logging

- **Concept:** Full tenant isolation (`tenant_id` scoped queries returning `404` on cross-tenant access), `ff_<prefix>_<secret>` API key lifecycle (`/api-keys` create/list/revoke with `SHA-256` + `timingSafeEqual`), immutable `audit_logs` (`API_KEY_CREATED`, `API_KEY_REVOKED`), per-tenant queued-job quotas (`max_queued_jobs`) & rate-limit overrides, `helmet()` headers, and `256kb` body limits (`413`).
- **Bug Risk:** Returning `403 Forbidden` instead of `404 Not Found` on cross-tenant resource IDs (leaks existence of another tenant's UUIDs), or letting idempotent retries fail `max_queued_jobs` quota checks.
- **Trade-off:** Checking `count(*)` against `max_queued_jobs` in Postgres on `POST /jobs` adds one fast index-backed query per new job in exchange for hard protection against a single tenant exhausting queue storage.


---

## Phase 9 — Observability (Prometheus, Grafana & Correlation IDs)

- **Concept:** Instrumenting `prom-client` counters, gauges, and histograms (`flowforge_jobs_*`, `flowforge_job_duration_seconds`, `flowforge_queue_depth`, `flowforge_active_workers`, `flowforge_lock_failures_total`), propagating `x-request-id` -> `jobs.correlation_id` across all services, and provisioning Prometheus + Grafana in `docker-compose.yml`.
- **Bug Risk:** Using `prom-client`'s global default registry in parallel tests (causes `metric already registered` errors), and putting Grafana on host port `3000` (hits Windows Hyper-V excluded port range `EACCES`, fixed by mapping `3200:3000`).
- **Trade-off:** Refreshing `queue_depth` and `active_workers` gauges on `/metrics` scrape (every 5s) instead of maintaining distributed in-memory gauges — guarantees exact accuracy with zero drift across replicas at the cost of one tiny `GROUP BY` query per scrape.
