import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

/** Repo-root /migrations — the real schema. */
export const repoMigrationsDir = fileURLToPath(new URL('../../../migrations', import.meta.url));

export function adminDatabaseUrl(): string {
  return (
    process.env.TEST_DATABASE_URL ??
    process.env.DATABASE_URL ??
    'postgres://flowforge:flowforge@localhost:5432/flowforge'
  );
}

export interface TestDatabase {
  name: string;
  url: string;
  drop: () => Promise<void>;
}

async function withAdmin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: adminDatabaseUrl() });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** A brand-new empty database per test file: tests never share state or step on dev data. */
export async function createTestDatabase(): Promise<TestDatabase> {
  const name = `ff_test_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  await withAdmin((c) => c.query(`CREATE DATABASE ${name}`));
  const url = new URL(adminDatabaseUrl());
  url.pathname = `/${name}`;
  return {
    name,
    url: url.toString(),
    drop: async () => {
      await withAdmin((c) => c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
    },
  };
}

export async function withClient<T>(url: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** Await a promise that must fail with a Postgres error; return its SQLSTATE code + constraint. */
export async function pgError(promise: Promise<unknown>): Promise<{ code: string; constraint?: string }> {
  try {
    await promise;
  } catch (err) {
    const e = err as { code?: string; constraint?: string };
    if (!e.code) throw err;
    return { code: e.code, ...(e.constraint ? { constraint: e.constraint } : {}) };
  }
  throw new Error('expected the query to fail, but it succeeded');
}
