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
