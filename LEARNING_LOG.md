# FlowForge — Learning Log

> Short notes after each step: what we learned, the sneakiest bug risk, and the engineering trade-off.

---

## Phase 0 — Architecture Blueprint (`ARCHITECTURE.md`)

- **Concept:** Separating the **Source of Truth** (PostgreSQL) from the **Fast Coordination Layer** (Redis) using the **Transactional Outbox** pattern, **at-least-once delivery + idempotency**, and **fencing tokens (`lease_version`)** for crash-safe distributed execution.
- **Bug Risk:** **Dual-write & Zombie Worker** — pushing to Redis outside a DB transaction silently drops jobs on crash; letting an expired worker overwrite DB state or delete another worker's Redis lock corrupts job history.
- **Trade-off:** Accepting **at-least-once** delivery and a few milliseconds of **outbox relay latency** (instead of chasing impossible cross-system "exactly-once" delivery or doing risky dual-writes) in exchange for zero lost jobs and full crash recovery even if Redis is wiped.
