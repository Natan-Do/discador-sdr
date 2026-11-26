import type { FastifyInstance } from 'fastify';
import type { Pool } from '../db/pool.js';
import type { Relogio } from '../relogio.js';
import { ErroHttp, exigirUsuario } from '../auth/guarda.js';

/** Avisos mais velhos que isto não aparecem mais no sino. */
const JANELA_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_LISTA = 100;
const MAX_IDS = 500;

/**
 * Quem vê o aviso `a` ($1 = usuário, $2 = papel, $3 = unidade), do jeito que os avisos são gravados:
 * endereçado ao usuário; de papel 'gestor' (todos os gestores; o gestor ligado a uma unidade só vê os gerais e os
 * da unidade dele); ou de papel 'sdr' da unidade do SDR.
 */
const VISIVEL = `(a.usuario_id = $1
  or (a.usuario_id is null and a.papel = 'gestor' and $2 = 'gestor'
      and ($3::int is null or a.unidade_id is null or a.unidade_id = $3::int))
  or (a.usuario_id is null and a.papel = 'sdr' and $2 = 'sdr' and a.unidade_id = $3::int))`;

/**
 * `GET /api/avisos`: avisos não lidos do usuário (últimos 30 dias), mais novos primeiro.
 * `POST /api/avisos/lidos {ids}`: marca como lidos para este usuário (avisos de papel/unidade são
 * compartilhados: cada um tem a sua leitura em `avisos_lidos`). Ids que o usuário não vê são ignorados.
 */
export function registrarRotasAvisos(app: FastifyInstance, deps: { pool: Pool; relogio: Relogio }): void {
  app.get('/api/avisos', async (req) => {
    const u = exigirUsuario(req);
    const { rows } = await deps.pool.query(
      `select a.id, a.texto, a.criado_em from avisos a
        where ${VISIVEL} and a.criado_em > $4
          and not exists (select 1 from avisos_lidos l where l.aviso_id = a.id and l.usuario_id = $1)
        order by a.criado_em desc, a.id desc limit ${MAX_LISTA}`,
      [u.id, u.papel, u.unidadeId, new Date(deps.relogio().getTime() - JANELA_MS)]);
    return rows.map((r) => ({ id: r.id as number, texto: r.texto as string, criadoEm: (r.criado_em as Date).toISOString() }));
  });

  app.post('/api/avisos/lidos', async (req) => {
    const u = exigirUsuario(req);
    const ids = (req.body as { ids?: unknown } | null)?.ids;
    if (!Array.isArray(ids) || ids.length > MAX_IDS
      || !ids.every((x) => typeof x === 'number' && Number.isInteger(x) && x > 0 && x <= 2_147_483_647)) {
      throw new ErroHttp(400, 'Envie a lista de avisos (ids)');
    }
    const r = await deps.pool.query(
      `insert into avisos_lidos (aviso_id, usuario_id, lido_em)
       select a.id, $1, $5 from avisos a where a.id = any($4::int[]) and ${VISIVEL}
       on conflict do nothing`,
      [u.id, u.papel, u.unidadeId, ids, deps.relogio()]);
    return { ok: true, marcados: r.rowCount ?? 0 };
  });
}
