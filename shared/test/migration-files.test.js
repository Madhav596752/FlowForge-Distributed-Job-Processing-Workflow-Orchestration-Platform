import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checksumSql, loadMigrations, MigrationError } from '@flowforge/shared';

/** @type {string} */
let dir;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'ff-migrations-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('loadMigrations', () => {
  it('returns migrations sorted by version and ignores non-.sql files', async () => {
    await writeFile(path.join(dir, '0002_second.sql'), 'SELECT 2;');
    await writeFile(path.join(dir, '0001_first.sql'), 'SELECT 1;');
    await writeFile(path.join(dir, 'README.md'), 'notes');

    const files = await loadMigrations(dir);
    expect(files.map((f) => f.filename)).toEqual(['0001_first.sql', '0002_second.sql']);
    expect(files[0]).toMatchObject({ version: '0001', name: 'first', useTransaction: true });
  });

  it('rejects badly named files instead of silently skipping them', async () => {
    await writeFile(path.join(dir, '1_create-jobs.sql'), 'SELECT 1;');
    await expect(loadMigrations(dir)).rejects.toThrow(MigrationError);
  });

  it('rejects two files with the same version number', async () => {
    await writeFile(path.join(dir, '0001_a.sql'), 'SELECT 1;');
    await writeFile(path.join(dir, '0001_b.sql'), 'SELECT 1;');
    await expect(loadMigrations(dir)).rejects.toThrow(/Duplicate migration version 0001/);
  });

  it('detects the no-transaction marker', async () => {
    await writeFile(
      path.join(dir, '0001_concurrent_index.sql'),
      '-- flowforge:no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS x ON t (c);\n',
    );
    const [file] = await loadMigrations(dir);
    expect(file?.useTransaction).toBe(false);
  });
});

describe('checksumSql', () => {
  it('gives the same checksum for CRLF (Windows) and LF (Linux) checkouts', () => {
    expect(checksumSql('SELECT 1;\r\nSELECT 2;\r\n')).toBe(checksumSql('SELECT 1;\nSELECT 2;\n'));
  });

  it('changes when the SQL changes', () => {
    expect(checksumSql('SELECT 1;')).not.toBe(checksumSql('SELECT 2;'));
  });
});
