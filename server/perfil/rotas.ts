import type { FastifyInstance } from 'fastify';
import type { Pool } from '../db/pool.js';
import type { Relogio } from '../relogio.js';
import { ErroHttp, exigirUsuario } from '../auth/guarda.js';
import { MOTIVOS_PAUSA, type MotivoPausa } from '../atendimento/estado.js';
import { saldoPausa } from '../atendimento/limite.js';
import { diaSaoPaulo } from '../painel/consultas.js';
import { formatarTelefone } from '../dominio/telefone.js';
import { lerFoto } from './foto.js';

const FUSO = 'America/Sao_Paulo';
const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** Números do perfil (só do próprio usuário). */
export type NumerosPerfil = { ligacoes: number; atendidas: number; segundosFalados: number; marcadas: number };

/** Quando a foto do usuário mudou pela última vez (versão da URL), ou null sem foto. */
export async function fotoEm(pool: Pool, usuarioId: number): Promise<string | null> {
  const { rows } = await pool.query('select atualizada_em from usuario_fotos where usuario_id = $1', [usuarioId]);
  return iso(rows[0]?.atualizada_em ?? null);
}

/** Ligações do usuário hoje e nos últimos 7 dias (hoje e os 6 anteriores), em dias de São Paulo. */
async function numerosDoUsuario(pool: Pool, usuarioId: number, agora: Date): Promise<{ hoje: NumerosPerfil; semana: NumerosPerfil }> {
  const inicioHoje = `($2::date)::timestamp at time zone '${FUSO}'`;
  const fim = `(($2::date) + 1)::timestamp at time zone '${FUSO}'`;
  const inicioSemana = `(($2::date) - 6)::timestamp at time zone '${FUSO}'`;
  const falado = (filtro: string) => `coalesce(sum(extract(epoch from g.encerrada_em - g.atendida_em))
      filter (where g.atendida_em is not null and g.encerrada_em is not null${filtro}), 0)::float8`;
  const hoje = ` and g.iniciada_em >= ${inicioHoje}`;
  const { rows } = await pool.query(
    `select count(*)::int as l7, count(g.atendida_em)::int as a7, ${falado('')} as s7,
            (count(*) filter (where g.marcou is true))::int as m7,
            (count(*) filter (where true${hoje}))::int as l1,
            (count(g.atendida_em) filter (where true${hoje}))::int as a1, ${falado(hoje)} as s1,
            (count(*) filter (where g.marcou is true${hoje}))::int as m1
       from ligacoes g
      where g.sdr_id = $1 and g.iniciada_em >= ${inicioSemana} and g.iniciada_em < ${fim}`,
    [usuarioId, diaSaoPaulo(agora)]);
  const r = rows[0];
  return {
    hoje: { ligacoes: r.l1, atendidas: r.a1, segundosFalados: Math.round(r.s1), marcadas: r.m1 },
    semana: { ligacoes: r.l7, atendidas: r.a7, segundosFalados: Math.round(r.s7), marcadas: r.m7 },
  };
}

/** Pausas que começaram hoje (dia de São Paulo); a aberta conta até agora e nenhuma passa do próprio limite. */
async function pausasDeHoje(pool: Pool, usuarioId: number, agora: Date) {
  const { rows } = await pool.query(
    `select id, motivo, inicio, fim, limite_em, liberacao_id from pausas
      where usuario_id = $1
        and inicio >= ($2::date)::timestamp at time zone '${FUSO}'
        and inicio < (($2::date) + 1)::timestamp at time zone '${FUSO}'
      order by inicio, id`, [usuarioId, diaSaoPaulo(agora)]);
  return rows.map((p) => {
    const limite = p.limite_em as Date | null;
    const vencida = limite !== null && limite <= agora;
    const aberta = p.fim === null && !vencida;
    const fimReal = Math.min(((p.fim as Date | null) ?? agora).getTime(), limite?.getTime() ?? Infinity);
    return {
      id: p.id as number,
      motivoTexto: MOTIVOS_PAUSA[p.motivo as MotivoPausa] ?? p.motivo,
      inicio: (p.inicio as Date).toISOString(),
      fim: aberta ? null : new Date(fimReal).toISOString(),
      segundos: Math.max(0, Math.round((fimReal - (p.inicio as Date).getTime()) / 1000)),
      aberta,
      liberada: p.liberacao_id !== null,
    };
  });
}

/**
 * Perfil do próprio usuário (gaveta do nome no topo) e a foto. Nada de outro usuário sai daqui, salvo a foto,
 * que o gestor vê de qualquer um.
 */
export function registrarRotasPerfil(app: FastifyInstance, deps: { pool: Pool; relogio: Relogio }): void {
  const { pool } = deps;

  app.get('/api/eu/perfil', async (req, reply) => {
    const u = exigirUsuario(req);
    const agora = deps.relogio();
    let unidade = null;
    if (u.unidadeId !== null) {
      const { rows } = await pool.query('select id, nome, wa_conectado, wa_numero, horario from unidades where id = $1', [u.unidadeId]);
      const un = rows[0];
      if (un) {
        unidade = {
          id: un.id as number, nome: un.nome as string, waConectado: un.wa_conectado === true,
          waNumero: un.wa_numero ? formatarTelefone(un.wa_numero) : null, horario: un.horario ?? {},
        };
      }
    }
    const [foto, ligacoes, pausas] = await Promise.all([
      fotoEm(pool, u.id),
      numerosDoUsuario(pool, u.id, agora),
      u.papel === 'sdr'
        ? Promise.all([saldoPausa(pool, u.id, agora), pausasDeHoje(pool, u.id, agora)]).then(([saldo, hoje]) => ({ saldo, hoje }))
        : Promise.resolve(null),
    ]);
    reply.header('cache-control', 'private, no-store');
    return { id: u.id, nome: u.nome, login: u.login, papel: u.papel, fotoEm: foto, unidade, ligacoes, pausas };
  });

  app.put('/api/eu/foto', async (req) => {
    const u = exigirUsuario(req);
    const { tipo, dados } = lerFoto((req.body as { imagem?: unknown } | null)?.imagem);
    const agora = deps.relogio();
    await pool.query(
      `insert into usuario_fotos (usuario_id, tipo, dados, atualizada_em) values ($1, $2, $3, $4)
       on conflict (usuario_id) do update set tipo = excluded.tipo, dados = excluded.dados, atualizada_em = excluded.atualizada_em`,
      [u.id, tipo, dados, agora]);
    return { fotoEm: agora.toISOString() };
  });

  app.delete('/api/eu/foto', async (req) => {
    const u = exigirUsuario(req);
    await pool.query('delete from usuario_fotos where usuario_id = $1', [u.id]);
    return { fotoEm: null };
  });

  /** A própria foto; o gestor vê a de qualquer usuário. Outro caso → 404 (não diz se existe). */
  app.get('/api/usuarios/:id/foto', async (req, reply) => {
    const u = exigirUsuario(req);
    const bruto = (req.params as { id: string }).id;
    if (!/^\d{1,9}$/.test(bruto)) throw new ErroHttp(404, 'Foto não encontrada');
    const id = Number(bruto);
    if (id !== u.id && u.papel !== 'gestor') throw new ErroHttp(404, 'Foto não encontrada');
    const { rows } = await pool.query('select tipo, dados from usuario_fotos where usuario_id = $1', [id]);
    const f = rows[0] as { tipo: string; dados: Buffer } | undefined;
    if (!f) throw new ErroHttp(404, 'Foto não encontrada');
    // O tipo gravado já veio da assinatura; mesmo assim o navegador não adivinha, não executa e não guarda.
    return reply
      .header('content-type', f.tipo)
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('cross-origin-resource-policy', 'same-origin')
      .header('content-disposition', `inline; filename="foto.${f.tipo.slice(6)}"`)
      .header('cache-control', 'private, no-store')
      .send(f.dados);
  });
}
