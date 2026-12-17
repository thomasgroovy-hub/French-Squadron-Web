import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));
const MIGRATION_LOCK = 'site66_schema_migrations';

export function splitSqlStatements(sql) {
  return String(sql)
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter(Boolean);
}

/**
 * Applies every pending `migrations/*.sql` file once and records its filename
 * in `schema_migrations`. MariaDB DDL commits implicitly, so statements are
 * written idempotently and a failed migration can simply be run again.
 */
export async function runMigrations(pool, { migrationsDir = DEFAULT_MIGRATIONS_DIR, logger = console } = {}) {
  if (!pool) throw new Error('A database pool is required to run migrations.');

  const connection = await pool.getConnection();
  let locked = false;
  try {
    const [lockRows] = await connection.query('SELECT GET_LOCK(?, 30) AS acquired', [MIGRATION_LOCK]);
    locked = Number(lockRows?.[0]?.acquired) === 1;
    if (!locked) throw new Error('Another migration process is already running.');

    await connection.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version VARCHAR(191) NOT NULL PRIMARY KEY,
        applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    const directoryEntries = await readdir(migrationsDir, { withFileTypes: true });
    const files = directoryEntries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
      .map((entry) => entry.name)
      .sort();

    const [appliedRows] = await connection.query('SELECT version FROM schema_migrations');
    const applied = new Set(appliedRows.map((row) => row.version));
    const newlyApplied = [];

    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = await readFile(join(migrationsDir, file), 'utf8');
      for (const statement of splitSqlStatements(sql)) {
        await connection.query(statement);
      }
      await connection.query('INSERT INTO schema_migrations (version) VALUES (?)', [file]);
      newlyApplied.push(file);
      logger.log(`[migrations] Applied ${file}`);
    }

    return { applied: newlyApplied, total: files.length };
  } finally {
    if (locked) {
      await connection.query('SELECT RELEASE_LOCK(?)', [MIGRATION_LOCK]).catch(() => {});
    }
    connection.release();
  }
}
