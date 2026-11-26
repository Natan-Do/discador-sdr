import type { FastifyInstance } from 'fastify';
import type { Pool } from '../db/pool.js';
import type { Relogio } from '../relogio.js';
import { ErroHttp, exigirGestor, exigirUsuario } from '../auth/guarda.js';
import { usuariosAtendendo, type Atendimento } from '../atendimento/estado.js';
import { gerarCodigoPausa } from '../atendimento/liberacao.js';
import type { TempoReal } from '../tempoReal.js';
import {
  diaSaoPaulo, idOpcional, lerFiltros, lerPagina, lerPeriodo, listarLigacoes, montarPainel, situacaoSdrs,
} from './consultas.js';

const consulta = (q: unknown): Record<string, unknown> => (q && typeof q === 'object' ? (q as Record<string, unknown>) : {});

export function registrarRotasPainel(
  app: FastifyInstance, deps: { pool: Pool; relogio: Relogio; tempoReal: TempoReal; atendimento: Atendimento },
): void {
  /**
   * Situação agora de cada SDR (gestor). `pausa.segundos` (há quanto tempo) e `pausa.restante` (quanto falta até o
   * limite) pelo relógio do servidor, não o do navegador.
   */
  app.get('/api/painel/sdrs', async (req) => {
    exigirGestor(req);
    const unidade = idOpcional(consulta(req.query).unidade, 'unidade');
    const atendendo = usuariosAtendendo(deps.tempoReal, deps.atendimento);
    const agora = deps.relogio();
    const t = agora.getTime();
    const lista = await situacaoSdrs(deps.pool, deps.atendimento, atendendo, unidade, agora);
    return lista.map((s) => ({
      ...s,
      pausa: s.pausa && {
        ...s.pausa,
        segundos: Math.max(0, Math.round((t - Date.parse(s.pausa.desde)) / 1000)),
        restante: s.pausa.limiteEm === null ? null : Math.max(0, Math.ceil((Date.parse(s.pausa.limiteEm) - t) / 1000)),
      },
    }));
  });

  /** "Liberar pausa": código de 6 dígitos para o SDR, mostrado só nesta resposta (nunca guardado em texto). */
  app.post('/api/painel/sdrs/:id/liberar-pausa', async (req, reply) => {
    const g = exigirGestor(req);
    const bruto = (req.params as { id: string }).id;
    if (!/^\d{1,9}$/.test(bruto)) throw new ErroHttp(404, 'SDR não encontrado');
    const r = await gerarCodigoPausa(deps.pool, g.id, g.unidadeId, Number(bruto), deps.relogio());
    reply.header('cache-control', 'no-store');
    return { codigo: r.codigo, expiraEm: r.expiraEm.toISOString(), sdr: r.sdr };
  });

  app.get('/api/painel', async (req) => {
    const u = exigirUsuario(req);
    const q = consulta(req.query);
    const periodo = lerPeriodo(q, diaSaoPaulo(deps.relogio()))!;
    return montarPainel(deps.pool, periodo, lerFiltros(u, q), deps.relogio());
  });

  app.get('/api/ligacoes', async (req) => {
    const u = exigirUsuario(req);
    const q = consulta(req.query);
    return listarLigacoes(deps.pool, lerPeriodo(q, null), lerFiltros(u, q), lerPagina(q.pagina));
  });
}
