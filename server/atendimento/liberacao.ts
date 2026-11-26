import { randomInt } from 'node:crypto';
import type pg from 'pg';
import type { Pool } from '../db/pool.js';
import { ErroHttp } from '../auth/guarda.js';
import { conferirSenha, hashSenha } from '../auth/senha.js';
import { emTransacao } from '../leads/entrada.js';
import { travarUsuario } from '../ligacoes/servico.js';

/** O código vale por 10 minutos. */
export const VALIDADE_CODIGO_MS = 10 * 60_000;
/** Tentativas erradas até o código deixar de valer. */
export const TENTATIVAS_CODIGO = 5;

export const MSG_CODIGO_INVALIDO = 'Código inválido ou vencido. Peça um novo ao gestor.';

/**
 * Gera o código de 6 dígitos para mais uma pausa do SDR (só o hash é guardado; o código sai uma vez, na resposta).
 * Anula o código ainda não usado desse SDR. Trava o usuário do SDR: serializa com o uso do código e a pausa.
 * `unidadeGestor`: gestor preso a uma unidade só libera SDR dela.
 */
export async function gerarCodigoPausa(
  pool: Pool, gestorId: number, unidadeGestor: number | null, sdrId: number, agora: Date,
): Promise<{ codigo: string; expiraEm: Date; sdr: { id: number; nome: string } }> {
  const { rows } = await pool.query(
    `select id, nome from usuarios where id = $1 and papel = 'sdr' and ativo and ($2::int is null or unidade_id = $2)`,
    [sdrId, unidadeGestor]);
  if (!rows[0]) throw new ErroHttp(404, 'SDR não encontrado');
  const codigo = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const hash = await hashSenha(codigo);
  const expiraEm = new Date(agora.getTime() + VALIDADE_CODIGO_MS);
  await emTransacao(pool, async (c) => {
    await travarUsuario(c, sdrId);
    await c.query(
      'update pausa_liberacoes set cancelado_em = $2 where usuario_id = $1 and usado_em is null and cancelado_em is null', [sdrId, agora]);
    await c.query(
      `insert into pausa_liberacoes (usuario_id, gestor_id, codigo_hash, criado_em, expira_em) values ($1,$2,$3,$4,$5)`,
      [sdrId, gestorId, hash, agora, expiraEm]);
  });
  return { codigo, expiraEm, sdr: { id: rows[0].id, nome: rows[0].nome } };
}

/**
 * Confere o código do SDR (com o usuário já travado por quem chama). Certo: marca como usado e devolve o id da
 * liberação. Errado: conta a tentativa e devolve a mensagem (a transação precisa ser gravada para a tentativa contar).
 */
export async function conferirCodigoPausa(
  c: pg.PoolClient, sdrId: number, codigo: string, agora: Date,
): Promise<{ liberacaoId: number } | { erro: string }> {
  const { rows } = await c.query(
    `select id, codigo_hash from pausa_liberacoes
      where usuario_id = $1 and usado_em is null and cancelado_em is null and expira_em > $2 and tentativas < $3
      order by id desc limit 1 for update`, [sdrId, agora, TENTATIVAS_CODIGO]);
  const lib = rows[0];
  if (!lib) return { erro: MSG_CODIGO_INVALIDO };
  if (await conferirSenha(codigo, lib.codigo_hash)) {
    await c.query('update pausa_liberacoes set usado_em = $2 where id = $1', [lib.id, agora]);
    return { liberacaoId: lib.id };
  }
  const t = (await c.query('update pausa_liberacoes set tentativas = tentativas + 1 where id = $1 returning tentativas', [lib.id])).rows[0].tentativas as number;
  const restam = TENTATIVAS_CODIGO - t;
  return {
    erro: restam > 0
      ? `Código incorreto. Restam ${restam} ${restam === 1 ? 'tentativa' : 'tentativas'}.`
      : 'Código incorreto. Tentativas esgotadas: peça um novo código ao gestor.',
  };
}
