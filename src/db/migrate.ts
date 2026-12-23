import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

export async function applyMigrations(pool: Pool) {
  await migrate(drizzle(pool, { casing: 'snake_case' }), { migrationsFolder: 'migrations' });
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL before migrating');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  try {
    await applyMigrations(pool);
  } finally {
    await pool.end();
  }
}

if (require.main === module) void main();
