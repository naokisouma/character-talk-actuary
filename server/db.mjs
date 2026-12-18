import { readdir, readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';

const databaseUrl = process.env.DATABASE_URL?.trim() ?? '';
const published = (process.env.CURSOR_APP_ID?.trim() ?? '') !== '';
const cache = globalThis;

export async function sql(text, params = []) {
  if (databaseUrl !== '') {
    cache.gymPool ??= new pg.Pool({ connectionString: databaseUrl, max: 5 });
    return (await cache.gymPool.query(text, params)).rows;
  }
  const building = process.env.npm_lifecycle_event === 'build';
  if (published && !building) {
    throw new Error('DATABASE_URL がありません');
  }
  cache.gymLocal ??= startLocal().catch((error) => {
    cache.gymLocal = undefined;
    throw error;
  });
  return (await (await cache.gymLocal).query(text, params)).rows;
}

async function startLocal() {
  const db = new PGlite(process.env.NODE_ENV === 'production' ? undefined : '.pglite');
  try {
    await db.exec('create table if not exists schema_migrations (name text primary key)');
    const done = new Set((await db.query('select name from schema_migrations')).rows.map((r) => r.name));
    const files = (await readdir('migrations').catch(() => [])).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files.filter((f) => !done.has(f))) {
      const migration = await readFile(`migrations/${file}`, 'utf8');
      await db.transaction(async (tx) => {
        await tx.exec(migration);
        await tx.query('insert into schema_migrations (name) values ($1)', [file]);
      });
    }
    return db;
  } catch (error) {
    await db.close().catch(() => undefined);
    throw error;
  }
}
