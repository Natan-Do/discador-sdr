import pg from 'pg';

export type Pool = pg.Pool;

export function criarPool(url: string): Pool {
  const pool = new pg.Pool({ connectionString: url });
  // Cliente ocioso que perde a conexão (Postgres reiniciou, rede caiu) emite 'error' no pool; sem ouvinte,
  // o EventEmitter derruba o processo. O pool descarta esse cliente e abre outro no próximo uso.
  pool.on('error', (err) => {
    try {
      console.error('banco: cliente ocioso perdeu a conexão:', err instanceof Error ? err.message : err);
    } catch { /* nunca lança */ }
  });
  return pool;
}
