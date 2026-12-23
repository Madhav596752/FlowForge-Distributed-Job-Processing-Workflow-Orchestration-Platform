import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import type { Logger } from '../logger.js';

/**
 * Forward-only SQL migration runner.
 *
 * Analogy: a building's renovation logbook. Each numbered page is one change
 * ("0003: add a floor"). The logbook (schema_migrations table) records which pages
 * were already done, so nobody builds the same floor twice, and a fingerprint (checksum)
 * of every page proves nobody secretly rewrote a page after it was built.
 */

export const MIGRATION_FILENAME = /^(\d{4})_([a-z0-9_]+)\.sql$/;
const NO_TRANSACTION_MARKER = /^--\s*flowforge:no-transaction\s*$/m;
/** Arbitrary constant key for pg_advisory_lock: "only one migrator at a time, cluster-wide". */
export const MIGRATION_LOCK_KEY = 727_274_001;

export class MigrationError extends Error {
  override readonly name = 'MigrationError';
}

export interface MigrationFile {
  version: string;
  name: string;
  filename: string;
  sql: string;
  checksum: string;
  useTransaction: boolean;
}

export interface AppliedMigration {
  version: string;
  name: string;
  checksum: string;
  appliedAt: Date;
  executionMs: number;
}

export interface MigrationStatus {
  applied: AppliedMigration[];
  pending: MigrationFile[];
}

/**
 * Checksums are computed over LF-normalised content: the same file checked out on Windows
 * (CRLF) and Linux (LF) must produce the same fingerprint, or deploys would falsely fail.
 */
export function checksumSql(sql: string): string {
  return createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');
}

export async function loadMigrations(dir: string): Promise<MigrationFile[]> {
  const entries = await readdir(dir);
  const files: MigrationFile[] = [];
  const seenVersions = new Map<string, string>();

  for (const filename of entries.filter((f) => f.endsWith('.sql')).sort()) {
    const match = MIGRATION_FILENAME.exec(filename);
    if (!match) {
      throw new MigrationError(
        `Invalid migration filename "${filename}". Expected NNNN_snake_case_name.sql, e.g. 0001_create_jobs.sql`,
      );
    }
    const [, version, name] = match as unknown as [string, string, string];
    const clash = seenVersions.get(version);
    if (clash) {
      throw new MigrationError(`Duplicate migration version ${version}: "${clash}" and "${filename}"`);
    }
    seenVersions.set(version, filename);

    const sql = await readFile(path.join(dir, filename), 'utf8');
    files.push({
      version,
      name,
      filename,
      sql,
      checksum: checksumSql(sql),
      useTransaction: !NO_TRANSACTION_MARKER.test(sql),
    });
  }
  return files;
}

export interface MigratorOptions {
  connectionString: string;
  migrationsDir: string;
  logger: Logger;
  /** How long to wait for another migrator holding the lock before giving up. */
  lockTimeoutMs?: number;
}

export class Migrator {
  constructor(private readonly options: MigratorOptions) {}

  async status(): Promise<MigrationStatus> {
    return this.withLockedClient(async (client) => {
      const files = await loadMigrations(this.options.migrationsDir);
      const applied = await this.readApplied(client);
      this.verify(files, applied);
      const appliedVersions = new Set(applied.map((a) => a.version));
      return { applied, pending: files.filter((f) => !appliedVersions.has(f.version)) };
    });
  }

  /** Apply every pending migration in order. Returns the filenames that were applied. */
  async up(): Promise<string[]> {
    return this.withLockedClient(async (client) => {
      const files = await loadMigrations(this.options.migrationsDir);
      const applied = await this.readApplied(client);
      this.verify(files, applied);

      const appliedVersions = new Set(applied.map((a) => a.version));
      const pending = files.filter((f) => !appliedVersions.has(f.version));
      const done: string[] = [];
      for (const file of pending) {
        await this.apply(client, file);
        done.push(file.filename);
      }
      if (done.length === 0) this.options.logger.info('database schema is up to date');
      return done;
    });
  }

  /**
   * One dedicated connection + a session-level advisory lock. If two API replicas start at the
   * same time and both run migrations, the second one WAITS here, then sees nothing pending.
   * If this process dies, Postgres closes the session and releases the lock automatically.
   */
  private async withLockedClient<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({
      connectionString: this.options.connectionString,
      application_name: 'flowforge-migrator',
    });
    await client.connect();
    try {
      await client.query(`SET lock_timeout = ${Math.trunc(this.options.lockTimeoutMs ?? 60_000)}`);
      await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
      try {
        await client.query(`
          CREATE TABLE IF NOT EXISTS schema_migrations (
            version      text PRIMARY KEY,
            name         text NOT NULL,
            checksum     text NOT NULL,
            execution_ms integer NOT NULL,
            applied_at   timestamptz NOT NULL DEFAULT now()
          )`);
        return await fn(client);
      } finally {
        await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
      }
    } finally {
      await client.end();
    }
  }

  private async readApplied(client: pg.Client): Promise<AppliedMigration[]> {
    const { rows } = await client.query<{
      version: string;
      name: string;
      checksum: string;
      applied_at: Date;
      execution_ms: number;
    }>('SELECT version, name, checksum, applied_at, execution_ms FROM schema_migrations ORDER BY version');
    return rows.map((r) => ({
      version: r.version,
      name: r.name,
      checksum: r.checksum,
      appliedAt: r.applied_at,
      executionMs: r.execution_ms,
    }));
  }

  /** Refuse to run if history on disk and history in the DB disagree. */
  private verify(files: MigrationFile[], applied: AppliedMigration[]): void {
    const byVersion = new Map(files.map((f) => [f.version, f]));
    for (const row of applied) {
      const file = byVersion.get(row.version);
      if (!file) {
        throw new MigrationError(
          `Migration ${row.version}_${row.name} is recorded as applied but its file is missing. Never delete applied migrations.`,
        );
      }
      if (file.checksum !== row.checksum) {
        throw new MigrationError(
          `Checksum mismatch for ${file.filename}: it was edited after being applied. ` +
            `Never edit an applied migration — add a new migration instead.`,
        );
      }
    }

    const latestApplied = applied.at(-1)?.version;
    if (latestApplied) {
      const appliedVersions = new Set(applied.map((a) => a.version));
      const outOfOrder = files.filter((f) => !appliedVersions.has(f.version) && f.version < latestApplied);
      if (outOfOrder.length > 0) {
        throw new MigrationError(
          `Pending migration(s) ${outOfOrder.map((f) => f.filename).join(', ')} are older than the latest applied ` +
            `version ${latestApplied}. Renumber them after ${latestApplied} (usually caused by merging two branches).`,
        );
      }
    }
  }

  private async apply(client: pg.Client, file: MigrationFile): Promise<void> {
    const log = this.options.logger.child({ migration: file.filename });
    const startedAt = performance.now();
    const record = async (): Promise<void> => {
      await client.query(
        'INSERT INTO schema_migrations (version, name, checksum, execution_ms) VALUES ($1, $2, $3, $4)',
        [file.version, file.name, file.checksum, Math.round(performance.now() - startedAt)],
      );
    };

    try {
      if (file.useTransaction) {
        // Schema change + bookkeeping row commit together, or neither does.
        await client.query('BEGIN');
        try {
          await client.query(file.sql);
          await record();
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        }
      } else {
        // e.g. CREATE INDEX CONCURRENTLY, which Postgres forbids inside a transaction.
        // Must be a single, re-runnable statement (use IF NOT EXISTS): if we crash between
        // the statement and the bookkeeping insert, it will run again next time.
        await client.query(file.sql);
        await record();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new MigrationError(`Migration ${file.filename} failed: ${message}`, { cause: err });
    }
    log.info({ durationMs: Math.round(performance.now() - startedAt) }, 'migration applied');
  }
}
