import { Injectable, OnApplicationShutdown, ServiceUnavailableException } from '@nestjs/common';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

@Injectable()
export class Database implements OnApplicationShutdown {
  private readonly pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10,
    connectionTimeoutMillis: 3000 });
  private readonly client = drizzle(this.pool, { casing: 'snake_case' });

  constructor() {
    // pg evicts broken idle connections. During a DB restart there is no
    // in-flight query to catch these errors, so handle them on the pool.
    this.pool.on('error', () => {
      console.warn('Idle PostgreSQL connection lost. The pool will reconnect on demand.');
    });
  }

  get db() {
    if (!process.env.DATABASE_URL) throw new ServiceUnavailableException();
    return this.client;
  }

  async onApplicationShutdown() {
    await this.pool.end();
  }
}

export const evaluationEnabled = () => process.env.ENABLE_EVAL === 'true';
