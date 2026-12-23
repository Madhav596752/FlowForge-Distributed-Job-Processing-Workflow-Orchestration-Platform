import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

/** Repo-root /migrations — the real schema. */
export const repoMigrationsDir = fileURLToPath(new URL('../../../migrations', import.meta.url));

/** @returns {string} */
export function adminDatabaseUrl() {
  return (
    process.env.TEST_DATABASE_URL ??
    process.env.DATABASE_URL ??
    'postgres://flowforge:flowforge@localhost:5432/flowforge'
  );
}

/**
 * @typedef {Object} TestDatabase
 * @property {string} name
 * @property {string} url
 * @property {() => Promise<void>} drop
 */

/**
 * @template T
 * @param {(client: pg.Client) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withAdmin(fn) {
  const client = new pg.Client({ connectionString: adminDatabaseUrl() });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/**
 * A brand-new empty database per test file: tests never share state or step on dev data.
 * @returns {Promise<TestDatabase>}
 */
export async function createTestDatabase() {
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

/**
 * @template T
 * @param {string} url
 * @param {(client: pg.Client) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withClient(url, fn) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/**
 * Await a promise that must fail with a Postgres error; return its SQLSTATE code + constraint.
 * @param {Promise<unknown>} promise
 * @returns {Promise<{ code: string, constraint?: string }>}
 */
export async function pgError(promise) {
  try {
    await promise;
  } catch (err) {
    const e = err;
    if (!e?.code) throw err;
    return { code: e.code, ...(e.constraint ? { constraint: e.constraint } : {}) };
  }
  throw new Error('expected the query to fail, but it succeeded');
}
