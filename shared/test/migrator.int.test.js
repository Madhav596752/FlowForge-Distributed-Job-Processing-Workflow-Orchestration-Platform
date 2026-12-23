import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLogger, Migrator } from '@flowforge/shared';
import { createTestDatabase, withClient } from './helpers/test-db.js';

const logger = createLogger({ service: 'migrator-test', level: 'silent' });

/** @type {import('./helpers/test-db.js').TestDatabase} */
let db;
/** @type {string} */
let dir;

beforeEach(async () => {
  db = await createTestDatabase();
  dir = await mkdtemp(path.join(tmpdir(), 'ff-migrator-'));
});
afterEach(async () => {
  await db.drop();
  await rm(dir, { recursive: true, force: true });
});

const migrator = () => new Migrator({ connectionString: db.url, migrationsDir: dir, logger, lockTimeoutMs: 10_000 });
/**
 * @param {string} filename
 * @param {string} sql
 */
const write = (filename, sql) => writeFile(path.join(dir, filename), sql);
/** @param {string} table */
const tableExists = (table) =>
  withClient(db.url, async (c) => {
    const { rows } = await c.query('SELECT to_regclass($1) IS NOT NULL AS exists', [table]);
    return rows[0]?.exists ?? false;
  });
const recordedVersions = () =>
  withClient(db.url, async (c) => {
    const { rows } = await c.query('SELECT version FROM schema_migrations ORDER BY version');
    return rows.map((r) => r.version);
  });

describe('Migrator.up', () => {
  it('applies pending migrations in order and records each one', async () => {
    await write('0001_create_a.sql', 'CREATE TABLE a (id int PRIMARY KEY);');
    await write('0002_create_b.sql', 'CREATE TABLE b (a_id int REFERENCES a (id));');

    await expect(migrator().up()).resolves.toEqual(['0001_create_a.sql', '0002_create_b.sql']);
    expect(await recordedVersions()).toEqual(['0001', '0002']);

    const status = await migrator().status();
    expect(status.pending).toHaveLength(0);
    expect(status.applied.map((m) => m.name)).toEqual(['create_a', 'create_b']);
  });

  it('is a no-op when re-run, and applies only migrations added later', async () => {
    await write('0001_create_a.sql', 'CREATE TABLE a (id int);');
    await migrator().up();
    await expect(migrator().up()).resolves.toEqual([]);

    await write('0002_create_b.sql', 'CREATE TABLE b (id int);');
    await expect(migrator().up()).resolves.toEqual(['0002_create_b.sql']);
  });

  it('rolls back a failing migration completely and keeps the earlier ones', async () => {
    await write('0001_ok.sql', 'CREATE TABLE ok_table (id int);');
    await write('0002_broken.sql', 'CREATE TABLE half_done (id int);\nSELECT 1 / 0;');

    await expect(migrator().up()).rejects.toThrow(/0002_broken\.sql failed: division by zero/);
    expect(await tableExists('ok_table')).toBe(true);
    expect(await tableExists('half_done')).toBe(false); // CREATE TABLE was rolled back too
    expect(await recordedVersions()).toEqual(['0001']);
  });

  it('refuses to run when an already-applied migration was edited', async () => {
    await write('0001_create_a.sql', 'CREATE TABLE a (id int);');
    await migrator().up();
    await write('0001_create_a.sql', 'CREATE TABLE a (id bigint);');

    await expect(migrator().up()).rejects.toThrow(/Checksum mismatch for 0001_create_a\.sql/);
  });

  it('refuses to run when an already-applied migration file was deleted', async () => {
    await write('0001_create_a.sql', 'CREATE TABLE a (id int);');
    await migrator().up();
    await unlink(path.join(dir, '0001_create_a.sql'));

    await expect(migrator().up()).rejects.toThrow(/recorded as applied but its file is missing/);
  });

  it('refuses a pending migration numbered below the latest applied one (branch merge)', async () => {
    await write('0001_a.sql', 'CREATE TABLE a (id int);');
    await write('0003_c.sql', 'CREATE TABLE c (id int);');
    await migrator().up();
    await write('0002_b.sql', 'CREATE TABLE b (id int);');

    await expect(migrator().up()).rejects.toThrow(/0002_b\.sql are older than the latest applied version 0003/);
  });

  it('applies each migration exactly once when several runners start simultaneously', async () => {
    // No IF NOT EXISTS + a sleep: if two runners ever applied this concurrently, one would crash.
    await write('0001_slow.sql', 'CREATE TABLE once_only (id int);\nSELECT pg_sleep(0.3);');

    const results = await Promise.all([migrator().up(), migrator().up(), migrator().up()]);

    expect(results.flat()).toEqual(['0001_slow.sql']);
    expect(await recordedVersions()).toEqual(['0001']);
  });

  it('supports CREATE INDEX CONCURRENTLY via the no-transaction marker', async () => {
    await write('0001_table.sql', 'CREATE TABLE t (c int);');
    await write(
      '0002_concurrent_index.sql',
      '-- flowforge:no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS t_c_idx ON t (c);\n',
    );

    await expect(migrator().up()).resolves.toHaveLength(2);
    expect(await tableExists('t_c_idx')).toBe(true);
  });

  it('fails clearly if CREATE INDEX CONCURRENTLY is used WITHOUT the marker', async () => {
    await write('0001_table.sql', 'CREATE TABLE t (c int);');
    await write('0002_concurrent_index.sql', 'CREATE INDEX CONCURRENTLY t_c_idx ON t (c);');

    await expect(migrator().up()).rejects.toThrow(/cannot run inside a transaction block/);
    expect(await recordedVersions()).toEqual(['0001']);
  });
});
