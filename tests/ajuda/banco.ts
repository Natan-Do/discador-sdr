import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { migrar } from '../../server/db/migracoes.js';
import type { Pool } from '../../server/db/pool.js';

/** Recusa rodar fora de um banco de teste: o nome do banco na URL tem de terminar em `_teste`. */
export function exigirBancoDeTeste(url: string): void {
  let nome = '';
  try {
    nome = decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
  } catch {
    nome = '';
  }
  if (!nome.endsWith('_teste')) throw new Error('DATABASE_URL_TESTE precisa apontar para um banco cujo nome termina em _teste');
}

/** Banco isolado por arquivo de teste: schema aleatório, search_path fixo, migrado. */
export async function bancoDeTeste(): Promise<{ pool: Pool; fechar(): Promise<void> }> {
  const url = process.env.DATABASE_URL_TESTE;
  if (!url) throw new Error('DATABASE_URL_TESTE não definida');
  exigirBancoDeTeste(url);
  const schema = `t_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Pool({ connectionString: url, max: 1 });
  await admin.query(`create schema "${schema}"`);
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  try {
    await migrar(pool);
  } catch (e) {
    await pool.end();
    await admin.query(`drop schema "${schema}" cascade`);
    await admin.end();
    throw e;
  }
  return {
    pool,
    async fechar() {
      await pool.end();
      await admin.query(`drop schema "${schema}" cascade`);
      await admin.end();
    },
  };
}
