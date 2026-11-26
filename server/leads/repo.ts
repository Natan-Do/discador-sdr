import type pg from 'pg';
import type { Pool } from '../db/pool.js';
import type { EstadoLead } from '../dominio/fila.js';

type Consultor = Pool | pg.PoolClient;

/** O que a entrada de leads precisa da unidade. */
export type UnidadeEntrada = { id: number; nome: string; slug: string; frases: string[]; sessaoWa: string | null };

export async function unidadePorSlug(db: Consultor, slug: string): Promise<UnidadeEntrada | null> {
  const { rows } = await db.query('select id, nome, slug, frases, sessao_wa from unidades where slug = $1', [slug]);
  const r = rows[0];
  return r ? { id: r.id, nome: r.nome, slug: r.slug, frases: r.frases, sessaoWa: r.sessao_wa } : null;
}

export async function segredoWebhook(db: Consultor, slug: string): Promise<{ unidade: UnidadeEntrada; segredo: string } | null> {
  const { rows } = await db.query('select id, nome, slug, frases, sessao_wa, webhook_segredo from unidades where slug = $1', [slug]);
  const r = rows[0];
  return r ? { unidade: { id: r.id, nome: r.nome, slug: r.slug, frases: r.frases, sessaoWa: r.sessao_wa }, segredo: r.webhook_segredo } : null;
}

export async function nomeUnidade(db: Consultor, id: number): Promise<string | null> {
  const { rows } = await db.query('select nome from unidades where id = $1', [id]);
  return rows[0]?.nome ?? null;
}

/** Linha de `leads` com os campos que o domínio usa. */
export type LeadLinha = {
  id: number;
  unidade_id: number;
  telefone: string | null;
  telefone_chave: string | null;
  lid: string | null;
  nome: string | null;
  origem: string;
  primeira_mensagem: string | null;
  entrada_em: Date;
  ultima_mensagem_em: Date | null;
  estado: EstadoLead;
  tentativas: number;
  nao_atendidas: number;
  proximo_contato: Date | null;
  retorno_agendado: boolean;
  travado_por: number | null;
  data_avaliacao: Date | null;
  duplicado_de: number | null;
  auto_falhas: number;
  auto_adiado_ate: Date | null;
  auto_desligado: boolean;
  retorno_recebida_em: Date | null;
};

/** Lê o lead travando a linha (use dentro de transação). */
export async function leadParaAtualizar(db: Consultor, campo: 'id' | 'telefone_chave' | 'lid', valor: unknown): Promise<LeadLinha | null> {
  const { rows } = await db.query(`select * from leads where ${campo} = $1 for update`, [valor]);
  return rows[0] ?? null;
}

export async function registrarHistorico(
  db: Consultor, leadId: number, tipo: string, texto: string | null, quando: Date, usuarioId: number | null = null,
): Promise<void> {
  await db.query('insert into lead_historico (lead_id, quando, tipo, texto, usuario_id) values ($1,$2,$3,$4,$5)',
    [leadId, quando, tipo, texto, usuarioId]);
}

/** Limite do selo "3+ tentativas" (configurável pelo gestor; padrão 3). */
export async function limiteSelo(db: Consultor): Promise<number> {
  const { rows } = await db.query(`select valor from config where chave = 'selo_tentativas'`);
  const n = Number(rows[0]?.valor);
  return Number.isFinite(n) && n > 0 ? n : 3;
}

/**
 * Lead que só tinha LID e cujo telefone já é de outro lead: liga os dois (`duplicado_de`) e registra no
 * histórico de ambos, uma vez só. Nunca encerra nenhum dos dois: quem encerra é o SDR (Lead duplicado).
 * Leads de unidades diferentes: o histórico cita a unidade do outro, nunca o número (o SDR de uma unidade
 * não enxerga os leads da outra). Devolve true se marcou agora.
 */
export async function marcarDuplicado(db: Consultor, leadId: number, donoId: number, quando: Date): Promise<boolean> {
  if (leadId === donoId) return false;
  const r = await db.query('update leads set duplicado_de = $2, atualizado_em = $3 where id = $1 and duplicado_de is null', [leadId, donoId, quando]);
  if (!r.rowCount) return false;
  const { rows } = await db.query(
    'select l.id, l.unidade_id, u.nome from leads l join unidades u on u.id = l.unidade_id where l.id = any($1::int[])', [[leadId, donoId]]);
  const un = new Map(rows.map((x) => [x.id as number, { id: x.unidade_id as number, nome: x.nome as string }]));
  const mesma = un.get(leadId)?.id === un.get(donoId)?.id;
  const outro = (id: number) => (mesma ? `Mesmo contato do lead #${id}` : `Mesmo contato de um lead da unidade ${un.get(id)?.nome ?? 'outra unidade'}`);
  await registrarHistorico(db, donoId, 'duplicado', outro(leadId), quando);
  await registrarHistorico(db, leadId, 'duplicado', outro(donoId), quando);
  return true;
}

/**
 * Como o duplicado aparece para `u`: `duplicadoDe` (número do outro lead) só quando ele é da mesma unidade
 * ou `u` é gestor; `duplicadoUnidade` é o nome da unidade do outro lead quando ela é diferente.
 */
export function visaoDuplicado(
  u: { papel: string }, l: { unidade_id: number; duplicado_de: number | null; dup_unidade_id: number | null; dup_unidade: string | null },
): { duplicado: boolean; duplicadoDe: number | null; duplicadoUnidade: string | null } {
  if (l.duplicado_de === null) return { duplicado: false, duplicadoDe: null, duplicadoUnidade: null };
  const outra = l.dup_unidade_id !== null && l.dup_unidade_id !== l.unidade_id;
  return {
    duplicado: true,
    duplicadoDe: outra && u.papel !== 'gestor' ? null : l.duplicado_de,
    duplicadoUnidade: outra ? l.dup_unidade : null,
  };
}
