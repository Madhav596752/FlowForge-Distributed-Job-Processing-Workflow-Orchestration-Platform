# FlowForge Production Deployment Guide

Deploy FlowForge on a single Linux VM (such as **Oracle Cloud Always Free** 2–4 OCPU VM, **Hetzner CX22** ~€4/mo, or **DigitalOcean Droplet** $6–12/mo) using Docker Compose and automatic HTTPS via **Caddy**.

---

## 1. Prerequisites & DNS

1. Provision an **Ubuntu 24.04 LTS** VM (at least **2 vCPU / 2 GB RAM** recommended for Postgres + Redis + API + 2 workers + Caddy).
2. Point an `A` DNS record (e.g., `flowforge.yourdomain.com`) to the VM's public IPv4 address.
3. Open only SSH (`22`), HTTP (`80`), and HTTPS (`443`) in your cloud firewall / security group. Do **not** expose `5432` (Postgres) or `6379` (Redis) publicly.

---

## 2. Server Setup (One-Time)

SSH into the VM and install Docker Engine + Compose plugin + UFW firewall:

```bash
sudo apt-get update && sudo apt-get upgrade -y
sudo apt-get install -y ca-certificates curl git ufw

# Install Docker
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"
newgrp docker

# Configure firewall
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 443/udp   # HTTP/3 (QUIC) for Caddy
sudo ufw --force enable
```

---

## 3. Clone & Configure Production Secrets

```bash
git clone https://github.com/<your-org>/FlowForge.git
cd FlowForge

cat << 'EOF' > .env
DOMAIN=flowforge.yourdomain.com
POSTGRES_PASSWORD=$(openssl rand -hex 24)
REDIS_PASSWORD=$(openssl rand -hex 24)
LOG_LEVEL=info
EOF
```

> **Important:** Make sure `$(openssl rand -hex 24)` evaluates in your shell (do not wrap in single-quoted `'EOF'` if you want subshell expansion—or generate values first and paste them into `.env`, and `chmod 600 .env`).

Verify `.env` contains strong random values (no quotes needed):

```bash
chmod 600 .env
cat .env
```

---

## 4. Build & Start Production Stack

Validate the Compose file and bring up all services (`postgres`, `redis`, one-shot `migrate`, `api`, `2x worker`, `scheduler`, `reaper`, `web`, and `caddy`):

```bash
docker compose -f docker-compose.prod.yml up -d --build
```

Check container status and logs:

```bash
docker compose -f docker-compose.prod.yml ps
docker compose -f docker-compose.prod.yml logs -f caddy api
```

Caddy automatically obtains and renews a **Let's Encrypt TLS certificate** for `DOMAIN`, terminates HTTPS on `:443`, proxies `/api/*` (with SSE streaming `flush_interval -1`) to `api:3100`, and serves the React dashboard from `web:8080`.

Verify over HTTPS:

```bash
curl -fsS https://flowforge.yourdomain.com/api/health
# Expected: {"status":"ok"}
```

---

## 5. Mint Your First Production API Key

Run the key generator inside the `api` container (raw key is printed **once** and stored as SHA-256 in Postgres):

```bash
docker compose -f docker-compose.prod.yml exec api node shared/src/db/seed-cli.js --new
```

Paste the `ff_...` key into the **Tenant & API Key** switcher in the top bar of `https://flowforge.yourdomain.com`.

---

## 6. Updating / Deploying New Releases

```bash
cd ~/FlowForge
git pull origin main
docker compose -f docker-compose.prod.yml up -d --build
docker image prune -f
```

`migrate` runs automatically before `api`, `worker`, `scheduler`, and `reaper` start, and workers honor `stop_grace_period: 30s` to drain in-flight jobs on `SIGTERM`.

---

## 7. PostgreSQL Backup & Recovery Strategy

PostgreSQL is FlowForge's **source of truth** (`jobs`, `job_attempts`, `schedules`, `api_keys`, `audit_logs`). Follow the **3-2-1 backup rule** and test restores regularly.

### A. Automated Daily `pg_dump` (Custom Compressed Format)

Create `/usr/local/bin/backup-flowforge-pg.sh`:

```bash
#!/usr/bin/env bash
set -euo pipefail

BACKUP_DIR="/var/backups/flowforge"
RETENTION_DAYS=14
STAMP=$(date -u +"%Y%m%dT%H%M%SZ")
FILE="${BACKUP_DIR}/flowforge_${STAMP}.dump"

mkdir -p "$BACKUP_DIR"

docker compose -f /home/$USER/FlowForge/docker-compose.prod.yml exec -T postgres \
  pg_dump -U flowforge -d flowforge -Fc -Z 6 > "$FILE"

# Remove local backups older than 14 days
find "$BACKUP_DIR" -name "flowforge_*.dump" -mtime +${RETENTION_DAYS} -delete
```

Make it executable and schedule via `crontab -e` (daily at 02:15 UTC):

```cron
15 2 * * * /usr/local/bin/backup-flowforge-pg.sh >> /var/log/flowforge-backup.log 2>&1
```

### B. Off-Site Replication (Required for Real Durability)

A backup on the same VM disk does not survive VM/volume loss. Sync `/var/backups/flowforge/` to **Cloudflare R2** (free 10 GB/mo), **Backblaze B2**, or **AWS S3** using `rclone`:

```bash
rclone sync /var/backups/flowforge remote:flowforge-pg-backups/
```

### C. Restore Drill (Test Quarterly)

Verify your backups actually restore into a fresh database:

```bash
cat /var/backups/flowforge/flowforge_20261225T021500Z.dump | \
  docker compose -f docker-compose.prod.yml exec -T postgres \
  pg_restore -U flowforge -d flowforge --clean --if-exists --no-owner
```

### D. Point-in-Time Recovery (PITR) at Scale

When job volume grows and you cannot afford losing up to 24 hours between `pg_dump` snapshots:
- Enable `archive_mode = on` + `pgBackRest` or `WAL-G` shipping continuous WAL segments to S3/R2, **or**
- Move Postgres to a managed service (e.g., Neon, Supabase, RDS, or Hetzner/DigitalOcean Managed Postgres) with automated WAL archiving and PITR.
