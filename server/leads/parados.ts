import type { Pool } from '../db/pool.js';
import { HORARIO_PADRAO, minutosUteisEntre, type Horario } from '../dominio/horario.js';

export const PARADO_PADRAO_MIN = 60;

/** Limite (min úteis) de espera de um lead novo: `config.alerta_lead_parado_min`, ou 60. */
export async function limiteParadoMin(pool: Pool): Promise<number> {
  const cfg = await pool.query(`select valor from config where chave = 'alerta_lead_parado_min'`);
  const n = Number(cfg.rows[0]?.valor);
  return Number.isFinite(n) && n > 0 ? n : PARADO_PADRAO_MIN;
}

export type LeadEsperando = { id: number; unidade_id: number; nome: string | null; telefone: string | null; unidade: string; horario: unknown; espera_desde: Date };

/**
 * Leads `novo` de unidades ativas com a espera desde (entrada ou último "reaberto") e o horário da unidade.
 * `semLigacao`: só os que nunca receberam ligação. `semAlerta`: só os ainda não avisados. `unidadeId`: uma unidade.
 */
export async function leadsNovosEsperando(
  pool: Pool, agora: Date, o: { semLigacao?: boolean; semAlerta?: boolean; unidadeId?: number | null } = {},
): Promise<LeadEsperando[]> {
  const { rows } = await pool.query(
    `select l.id, l.unidade_id, l.nome, l.telefone, u.nome as unidade, u.horario,
            greatest(l.entrada_em, coalesce((select max(h.quando) from lead_historico h where h.lead_id = l.id and h.tipo = 'reaberto'), l.entrada_em)) as espera_desde
       from leads l join unidades u on u.id = l.unidade_id
      where l.estado = 'novo' and l.entrada_em < $1 and u.ativo
        and ($2::boolean is not true or l.alerta_parado_em is null)
        and ($3::boolean is not true or not exists (select 1 from ligacoes g where g.lead_id = l.id))
        and ($4::int is null or l.unidade_id = $4)`,
    [agora, o.semAlerta ?? false, o.semLigacao ?? false, o.unidadeId ?? null]);
  return rows as LeadEsperando[];
}

export const passouDoLimite = (l: LeadEsperando, agora: Date, limite: number): boolean =>
  minutosUteisEntre(l.espera_desde, agora, (l.horario ?? HORARIO_PADRAO) as Horario) > limite;

/** Quantos leads novos sem nenhuma ligação esperam além do limite, por unidade (retrato de agora). */
export async function contarParados(pool: Pool, agora: Date, unidadeId: number | null): Promise<Map<number, number>> {
  const limite = await limiteParadoMin(pool);
  const mapa = new Map<number, number>();
  for (const l of await leadsNovosEsperando(pool, agora, { semLigacao: true, unidadeId })) {
    if (passouDoLimite(l, agora, limite)) mapa.set(l.unidade_id, (mapa.get(l.unidade_id) ?? 0) + 1);
  }
  return mapa;
}
