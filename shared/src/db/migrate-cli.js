import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { baseEnvSchema, ConfigError, loadConfig } from '../config.js';
import { createLogger } from '../logger.js';
import { MIGRATION_FILENAME, MigrationError, Migrator } from './migrator.js';

/**
 * Usage:
 *   npm run migrate                 apply pending migrations
 *   npm run migrate:status          show applied / pending
 *   npm run migrate:create -- name  create migrations/NNNN_name.sql
 */

const cliEnvSchema = baseEnvSchema
  .pick({ NODE_ENV: true, LOG_LEVEL: true, LOG_PRETTY: true, DATABASE_URL: true })
  .extend({ MIGRATIONS_DIR: z.string().optional() });

// shared/src/db -> repo root /migrations
const defaultMigrationsDir = fileURLToPath(new URL('../../../migrations', import.meta.url));

/**
 * @param {string} dir
 * @param {string | undefined} rawName
 * @returns {Promise<string>}
 */
async function createMigrationFile(dir, rawName) {
  const name = (rawName ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  if (!name) throw new MigrationError('Usage: npm run migrate:create -- <name>');
  const versions = (await readdir(dir))
    .map((f) => MIGRATION_FILENAME.exec(f)?.[1])
    .filter((v) => v !== undefined)
    .map(Number);
  const next = String(Math.max(0, ...versions) + 1).padStart(4, '0');
  const filename = `${next}_${name}.sql`;
  await writeFile(path.join(dir, filename), `-- ${filename}\n-- Describe WHY this change exists.\n\n`, { flag: 'wx' });
  return filename;
}

/** @returns {Promise<number>} */
async function main() {
  const [command = 'up', arg] = process.argv.slice(2);

  if (command === 'create') {
    const filename = await createMigrationFile(process.env.MIGRATIONS_DIR ?? defaultMigrationsDir, arg);
    process.stdout.write(`created migrations/${filename}\n`);
    return 0;
  }

  const config = loadConfig(cliEnvSchema);
  const logger = createLogger({ service: 'migrator', level: config.LOG_LEVEL, pretty: config.LOG_PRETTY });
  const migrator = new Migrator({
    connectionString: config.DATABASE_URL,
    migrationsDir: config.MIGRATIONS_DIR ?? defaultMigrationsDir,
    logger,
  });

  switch (command) {
    case 'up': {
      const applied = await migrator.up();
      logger.info({ applied, count: applied.length }, 'migrations complete');
      return 0;
    }
    case 'status': {
      const { applied, pending } = await migrator.status();
      const lines = [
        ...applied.map((m) => `  [applied] ${m.version}_${m.name}  (${m.appliedAt.toISOString()}, ${m.executionMs}ms)`),
        ...pending.map((m) => `  [pending] ${m.filename}`),
      ];
      process.stdout.write(`${lines.join('\n') || '  (no migrations)'}\n`);
      return 0;
    }
    default:
      process.stderr.write(`Unknown command "${command}". Use: up | status | create <name>\n`);
      return 2;
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    const known = err instanceof ConfigError || err instanceof MigrationError;
    process.stderr.write(`${known ? err.message : String(err?.stack ?? err)}\n`);
    process.exit(1);
  },
);
