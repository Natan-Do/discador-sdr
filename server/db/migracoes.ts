import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { Pool } from './pool.js';

const PASTA_SQL = path.join(path.dirname(fileURLToPath(import.meta.url)), 'sql');

/** Aplica sql/*.sql em ordem de nome; registra cada um em `migracoes` (no schema corrente). Idempotente. */
export async function migrar(pool: Pool): Promise<void> {
  const arquivos = (await readdir(PASTA_SQL)).filter((f) => f.endsWith('.sql')).sort();
  const c = await pool.connect();
  try {
    await c.query('create table if not exists migracoes (nome text primary key, aplicada_em timestamptz not null default now())');
    for (const nome of arquivos) {
      const sql = await readFile(path.join(PASTA_SQL, nome), 'utf8');
      await c.query('begin');
      try {
        // Serializa migrações concorrentes no mesmo schema (liberado no fim da transação).
        await c.query("select pg_advisory_xact_lock(hashtext(current_schema() || ':migrar'))");
        const ja = await c.query('select 1 from migracoes where nome = $1', [nome]);
        if (ja.rowCount === 0) {
          await c.query(sql);
          await c.query('insert into migracoes (nome) values ($1)', [nome]);
        }
        await c.query('commit');
      } catch (e) {
        await c.query('rollback');
        throw e;
      }
    }
  } finally {
    c.release();
  }
}
