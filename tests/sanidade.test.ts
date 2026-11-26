import { describe, expect, it } from 'vitest';
import pg from 'pg';

describe('sanidade', () => {
  it('soma', () => {
    expect(1 + 1).toBe(2);
  });

  it('conecta no Postgres de teste', async () => {
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL_TESTE });
    await client.connect();
    try {
      const r = await client.query('select 1 as n');
      expect(r.rows[0].n).toBe(1);
    } finally {
      await client.end();
    }
  });
});
