import type { FastifyInstance } from 'fastify';
import type { Pool } from '../db/pool.js';
import type { Relogio } from '../relogio.js';
import type { TempoReal } from '../tempoReal.js';
import { lerAba } from '../tempoReal.js';
import { ErroHttp, exigirGestor, exigirUsuario } from '../auth/guarda.js';
import { diaSaoPaulo, idOpcional, lerPeriodo } from '../painel/consultas.js';
import { alertaDaLinha, type Presenca } from './servico.js';

/** Alertas mais velhos que isto não abrem mais sozinhos (como o sino). */
const JANELA_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_HISTORICO = 500;
const FUSO = 'America/Sao_Paulo';

const consulta = (q: unknown): Record<string, unknown> => (q && typeof q === 'object' ? (q as Record<string, unknown>) : {});

/**
 * `POST /api/presenca/pulso {aba}`: a aba do SDR responde ao pulso (204; o gestor não tem pulso e nada acontece).
 * `GET /api/presenca/alertas` (gestor): alertas que ele ainda não marcou como ciente, de SDRs que não voltaram
 * (ainda fora, ou não voltaram até o fim do expediente); o gestor ligado a uma unidade só vê a dele.
 * `POST /api/presenca/alertas/:id/ciente` (gestor): fecha o alerta na tela dele; os outros gestores veem quem já está.
 * `GET /api/painel/ausencias` (gestor): histórico por SDR no período (início, fim, duração, motivo).
 */
export function registrarRotasPresenca(
  app: FastifyInstance, deps: { pool: Pool; relogio: Relogio; tempoReal: TempoReal; presenca: Presenca },
): void {
  app.post('/api/presenca/pulso', async (req, reply) => {
    const u = exigirUsuario(req);
    if (u.papel === 'sdr') {
      deps.tempoReal.pulsou(u.id, lerAba((req.body as { aba?: unknown } | null)?.aba));
      deps.presenca.sinal(u.id);
    }
    return reply.code(204).send();
  });

  app.get('/api/presenca/alertas', async (req) => {
    const g = exigirGestor(req);
    const { rows } = await deps.pool.query(
      `select a.*, u.nome, un.nome as unidade,
              coalesce((select array_agg(gu.nome order by c.em, c.usuario_id) from ausencia_cientes c
                         join usuarios gu on gu.id = c.usuario_id where c.ausencia_id = a.id), '{}') as cientes
         from ausencias a join usuarios u on u.id = a.usuario_id join unidades un on un.id = a.unidade_id
        where a.motivo = 'fechou' and a.fim_por is distinct from 'voltou' and a.alerta_em > $3
          and ($2::int is null or a.unidade_id = $2)
          and not exists (select 1 from ausencia_cientes c where c.ausencia_id = a.id and c.usuario_id = $1)
        order by a.inicio, a.id`, [g.id, g.unidadeId, new Date(deps.relogio().getTime() - JANELA_MS)]);
    return rows.map(alertaDaLinha);
  });

  app.post('/api/presenca/alertas/:id/ciente', async (req) => {
    const g = exigirGestor(req);
    const bruto = (req.params as { id: string }).id;
    if (!/^\d{1,9}$/.test(bruto)) throw new ErroHttp(404, 'Alerta não encontrado');
    const { rows } = await deps.pool.query(
      `select id, unidade_id from ausencias where id = $1 and motivo = 'fechou' and ($2::int is null or unidade_id = $2)`,
      [Number(bruto), g.unidadeId]);
    const a = rows[0];
    if (!a) throw new ErroHttp(404, 'Alerta não encontrado');
    const r = await deps.pool.query(
      'insert into ausencia_cientes (ausencia_id, usuario_id, em) values ($1, $2, $3) on conflict do nothing', [a.id, g.id, deps.relogio()]);
    if (r.rowCount) {
      deps.tempoReal.publicar({ papel: 'gestor', soUnidade: a.unidade_id },
        { tipo: 'ausencia', acao: 'ciente', id: a.id, gestorId: g.id, gestorNome: g.nome });
    }
    return { ok: true };
  });

  app.get('/api/painel/ausencias', async (req) => {
    const g = exigirGestor(req);
    const q = consulta(req.query);
    const agora = deps.relogio();
    const p = lerPeriodo(q, diaSaoPaulo(agora))!;
    const unidade = g.unidadeId ?? idOpcional(q.unidade, 'unidade');
    const sdr = idOpcional(q.sdr, 'sdr');
    const { rows } = await deps.pool.query(
      `select a.id, a.usuario_id, u.nome, un.nome as unidade, a.motivo, a.inicio, a.fim, a.fim_por, a.situacao,
              greatest(extract(epoch from coalesce(a.fim, $5::timestamptz) - a.inicio), 0)::float8 as segundos
         from ausencias a join usuarios u on u.id = a.usuario_id join unidades un on un.id = a.unidade_id
        where a.inicio >= ($1::date)::timestamp at time zone '${FUSO}'
          and a.inicio < (($2::date) + 1)::timestamp at time zone '${FUSO}'
          and ($3::int is null or a.unidade_id = $3) and ($4::int is null or a.usuario_id = $4)
        order by u.nome, u.id, a.inicio desc, a.id desc
        limit ${MAX_HISTORICO}`, [p.de, p.ate, unidade, sdr, agora]);
    return rows.map((r) => ({
      id: r.id as number, sdrId: r.usuario_id as number, sdrNome: r.nome as string, unidade: r.unidade as string,
      motivo: r.motivo as string, inicio: (r.inicio as Date).toISOString(), fim: r.fim ? (r.fim as Date).toISOString() : null,
      fimPor: (r.fim_por as string | null) ?? null, segundos: Math.round(r.segundos), situacao: r.situacao as string,
    }));
  });
}
