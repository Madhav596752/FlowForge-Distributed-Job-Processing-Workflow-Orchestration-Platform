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
