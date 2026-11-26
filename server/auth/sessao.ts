import { createHash, randomBytes } from 'node:crypto';
import type { Pool } from '../db/pool.js';

export type Usuario = { id: number; nome: string; login: string; papel: 'gestor' | 'sdr'; unidadeId: number | null };

export const COOKIE_SESSAO = 'ligar_sessao';
export const DURACAO_SESSAO_S = 30 * 24 * 60 * 60;

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Cria a sessão e devolve o token (32 bytes base64url); no banco fica só o sha256. */
export async function criarSessao(pool: Pool, usuarioId: number, agora: Date = new Date()): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  const expira = new Date(agora.getTime() + DURACAO_SESSAO_S * 1000);
  await pool.query('insert into sessoes (token_hash, usuario_id, criada_em, expira_em) values ($1,$2,$3,$4)',
    [hashToken(token), usuarioId, agora, expira]);
  return token;
}

/** Sessão deslizante: usada com menos que isto restando, volta a valer `DURACAO_SESSAO_S`. */
export const RENOVAR_ABAIXO_S = 15 * 24 * 60 * 60;

/** Sessão válida pelo hash do token (existe, não expirou, usuário ativo): o usuário e quando ela expira. */
export async function sessaoPorHash(pool: Pool, tokenHash: string, agora: Date = new Date()): Promise<{ usuario: Usuario; expiraEm: Date } | null> {
  const { rows } = await pool.query(
    `select u.id, u.nome, u.login, u.papel, u.unidade_id, s.expira_em
       from sessoes s join usuarios u on u.id = s.usuario_id
      where s.token_hash = $1 and s.expira_em > $2 and u.ativo`,
    [tokenHash, agora]);
  if (rows.length === 0) return null;
  const r = rows[0];
  return { usuario: { id: r.id, nome: r.nome, login: r.login, papel: r.papel, unidadeId: r.unidade_id }, expiraEm: r.expira_em };
}

/** Usuário dono da sessão, se ela existe, não expirou e o usuário está ativo. */
export async function usuarioDaSessao(pool: Pool, token: string, agora: Date = new Date()): Promise<Usuario | null> {
  if (!token || token.length > 100) return null;
  return (await sessaoPorHash(pool, hashToken(token), agora))?.usuario ?? null;
}

/**
 * Sessão em uso com menos de 15 dias restantes passa a expirar em agora + 30 dias. Devolve true se renovou
 * (quem chama renova também o Max-Age do cookie).
 */
export async function renovarSessao(pool: Pool, tokenHash: string, expiraEm: Date, agora: Date = new Date()): Promise<boolean> {
  if (expiraEm.getTime() - agora.getTime() >= RENOVAR_ABAIXO_S * 1000) return false;
  const r = await pool.query('update sessoes set expira_em = $2 where token_hash = $1 and expira_em > $3',
    [tokenHash, new Date(agora.getTime() + DURACAO_SESSAO_S * 1000), agora]);
  return (r.rowCount ?? 0) > 0;
}

/** Opções do cookie de sessão (as mesmas no login e na renovação). */
export const OPCOES_COOKIE = { httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: DURACAO_SESSAO_S } as const;

export async function encerrarSessao(pool: Pool, token: string): Promise<void> {
  await pool.query('delete from sessoes where token_hash = $1', [hashToken(token)]);
}

/** Remove as outras sessões do usuário (ex.: após troca de senha), mantendo a atual. */
export async function encerrarOutrasSessoes(pool: Pool, usuarioId: number, tokenAtual: string): Promise<void> {
  await pool.query('delete from sessoes where usuario_id = $1 and token_hash <> $2', [usuarioId, hashToken(tokenAtual)]);
}
