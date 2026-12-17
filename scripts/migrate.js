import 'dotenv/config';
import { closeDatabasePool, getDatabasePool } from '../src/database.js';
import { runMigrations } from '../src/migrations.js';

let exitCode = 0;
try {
  const pool = getDatabasePool();
  const result = await runMigrations(pool);
  if (!result.applied.length) {
    console.log('[migrations] Schema is up to date.');
  } else {
    console.log(`[migrations] ${result.applied.length} migration(s) applied.`);
  }
} catch (error) {
  console.error('[migrations] Failed:', error.message);
  exitCode = 1;
} finally {
  await closeDatabasePool().catch(() => {});
}
process.exitCode = exitCode;
