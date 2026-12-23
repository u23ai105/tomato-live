import { argon2id, hash } from 'argon2';
import { Database } from './database';
import { actors } from './schema';

// One-time operator command. A duplicate login fails without changing any existing account.
async function main() {
  const login = process.env.ADMIN_LOGIN?.trim();
  const password = process.env.ADMIN_PASSWORD;
  if (!login || login.length > 100 || !password || password.length < 16 || password.length > 256) {
    throw new Error('Provide ADMIN_LOGIN (1–100 characters) and ADMIN_PASSWORD (16–256 characters)');
  }
  const db = new Database();
  try {
    const passwordHash = await hash(password, { type: argon2id });
    await db.db.insert(actors).values({ login, passwordHash, role: 'admin' });
    console.log('Admin created');
  } finally {
    await db.onApplicationShutdown();
  }
}

void main().catch(() => {
  console.error('Admin creation failed. Check environment, database and login uniqueness.');
  process.exitCode = 1;
});
