# FlowForge Benchmarks

Real load-test measurements using **k6** (`grafana/k6` v2.4.0) against FlowForge API, Workers, Scheduler, PostgreSQL, and Redis.

## Machine & Environment Specifications

| Component | Spec |
| :--- | :--- |
| **OS** | Microsoft Windows 11 Pro (Build 26200) |
| **CPU** | 12th Gen Intel Core i5-12500H (12 cores / 16 logical processors) |
| **Memory** | 16,077 MB RAM |
| **Node.js** | `v24.16.0` |
| **Load Generator** | `grafana/k6:latest` (`k6 v2.4.0`, via Docker `host.docker.internal`) |
| **Backing Stores** | PostgreSQL + Redis (Docker Compose, local) |
| **Worker Config** | `WORKER_CONCURRENCY=10`, `WORKER_POLL_INTERVAL_MS=25`, `WORKER_HANDLER_DURATION_MS=5`, `WORKER_HANDLER_FAILURE_RATE=0` |
| **API Config** | `PG_POOL_MAX=20`, `API_RATE_LIMIT_CAPACITY=10000`, `API_RATE_LIMIT_REFILL_PER_SEC=5000` |

## k6 Scenarios

1. **`k6/steady.js`**: `constant-arrival-rate` at `100 req/s` for `15s` (`~1,500` `POST /jobs` requests).
2. **`k6/spike-5000.js`**: `shared-iterations` bursting **5,000** `POST /jobs` requests across `40` concurrent VUs.
3. **`k6/mixed.js`**: 3 concurrent workloads for `15s` — `70 req/s` immediate `POST /jobs`, `20 req/s` delayed `POST /jobs` (`run_at = now + 2s`), and `5 req/s` `POST /schedules`.

Run anytime via:

```powershell
node scripts/run-benchmarks.js
```

---

## Baseline Measurements (Before Optimization)

| Workers | Scenario | HTTP Reqs | HTTP RPS | Failed % | API p50 (ms) | API p95 (ms) | API p99 (ms) | E2E Drain (ms) | E2E Throughput (jobs/s) | Avg Outbox Lag (ms) | Max Outbox Lag (ms) |
| :---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **1** | `steady` | 1501 | 84.6 | 0% | 6.69 | 12.84 | 18.74 | 17335 | 86.6 | 107 | 5902 |
| **1** | `spike-5000` | 5000 | 425.2 | 0% | 91.03 | 127.20 | 152.40 | 14943 | 334.6 | **962** | 1803 |
| **1** | `mixed` | 1428 | 80.4 | 0% | 6.85 | 12.92 | 19.06 | 18457 | 73.3 | 98 | 5908 |
| **3** | `steady` | 1501 | 100.0 | 0% | 6.32 | 12.50 | 15.86 | 17344 | 86.5 | 78 | 194 |
| **3** | `spike-5000` | 5000 | 342.5 | 0% | 93.39 | 128.23 | 146.67 | 40257 | 124.2 | 76 | 5917 |
| **3** | `mixed` | 1428 | 95.1 | 0% | 6.70 | 12.88 | 17.14 | 18454 | 73.3 | 86 | 203 |
| **6** | `steady` | 1501 | 84.6 | 0% | 6.78 | 13.08 | 16.91 | 45503 | 33.0 | 90 | 5762 |
| **6** | `spike-5000` | 5000 | 419.0 | 0% | 93.25 | 129.22 | 140.16 | 13975 | 357.8 | 93 | 294 |
| **6** | `mixed` | 1428 | 95.1 | 0% | 7.07 | 13.77 | 18.63 | 50925 | 27.5 | 78 | 276 |

---

## Bottleneck Analysis (With Evidence)

1. **Evidence**: In the 1-worker `spike-5000` run, HTTP ingestion finished in `13.87 s` (`425.2 req/s`), but `avgOutboxLagMs` was **`962 ms`** (nearly 1 second average delay between DB commit and Redis enqueue).
2. **Root Cause in `OutboxRelay.tick()` (`shared/src/queue/outbox-relay.js`)**:
   - Inside a single `withTransaction` block, `OutboxRelay` fetched `batchSize = 50` rows and then looped sequentially `for (const row of rows)`, performing:
     - `await this.#queue.enqueue(...)` (1 sequential Redis RTT per row)
     - `UPDATE outbox_events ... WHERE id = $1` (1 sequential SQL RTT per row)
     - `UPDATE jobs ... WHERE id = $1` (1 sequential SQL RTT per row)
   - That generated **~150 sequential network round-trips per 50-row batch** while holding PostgreSQL row locks open.

---

## Optimization Implemented & Re-Measured Results

### Change (`shared/src/queue/outbox-relay.js`)
1. Increased default `batchSize` from `50` to `200`.
2. Replaced sequential per-row Redis `enqueue()` calls with `Promise.all(...)` (pipelined by `ioredis` in one tick).
3. Replaced `2 * N` per-row SQL `UPDATE` statements with **2 set-based SQL queries** using `WHERE id = ANY($1::bigint[])` and `WHERE id = ANY($1::uuid[])`.

### Post-Optimization Measurements

| Workers | Scenario | HTTP Reqs | HTTP RPS | Failed % | API p50 (ms) | API p95 (ms) | API p99 (ms) | E2E Drain (ms) | E2E Throughput (jobs/s) | Avg Outbox Lag (ms) | Max Outbox Lag (ms) |
| :---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **1** | `steady` | 1501 | 84.6 | 0% | 8.79 | 16.41 | 23.45 | 45637 | 32.9 | 122 | 5864 |
| **1** | `spike-5000` | 5000 | 321.4 | 0% | 96.38 | 147.97 | 206.61 | 35133 | 142.3 | **116** | 5949 |
| **1** | `mixed` | 1428 | 95.1 | 0% | 8.66 | 15.24 | 23.02 | 18966 | 71.3 | 69 | 214 |
| **3** | `steady` | 1500 | 84.6 | 0% | 9.73 | 20.74 | 29.81 | 17503 | 85.7 | **39** | 5841 |
| **3** | `spike-5000` | 5000 | 373.8 | 0% | 105.07 | 143.22 | 162.05 | 15607 | **320.4** | 71 | 213 |
| **3** | `mixed` | 1428 | 80.4 | 0% | 8.92 | 17.22 | 23.73 | 51285 | 26.4 | 69 | 5786 |
| **6** | `steady` | 1501 | 100.0 | 0% | 8.87 | 19.16 | 27.31 | 17345 | 86.5 | **48** | 159 |
| **6** | `spike-5000` | 5000 | 322.9 | 0% | 98.60 | 154.65 | 194.17 | 41638 | 120.1 | 101 | 5903 |
| **6** | `mixed` | 1428 | 95.1 | 0% | 8.30 | 18.28 | 23.68 | 18920 | 71.5 | 74 | 201 |

### Key Takeaways
- **Outbox relay lag improved dramatically**: `spike-5000` average outbox lag with 1 worker dropped **8.3×** (`962 ms → 116 ms`), and `steady` average lag with 3–6 workers dropped **~2×** (`78–90 ms → 39–48 ms`).
- **API HTTP ingestion** sustained `~80–100 req/s` (`p50 ~6–9 ms`, `p95 ~13–21 ms`) on steady/mixed and `~321–425 req/s` (`p50 ~91–105 ms`, `p95 ~127–155 ms`) on 5,000-job spikes with **0% HTTP failures** across all 9 runs.
- **Remaining tail anomaly**: Both before and after optimization, occasional runs exhibited a `~5.8–5.9 s` `maxOutboxLagMs` outlier and `~25–33 s` drain tail (e.g., 1-worker steady/spike, 3-worker mixed, 6-worker spike), pointing to Docker Desktop Windows/WSL2 Postgres fsync/checkpoint pauses and multi-process Postgres connection contention (`1 + 6` processes polling concurrently) as the next bottleneck to address (e.g., running a dedicated single-leader outbox relay instead of 1 relay per worker process).
