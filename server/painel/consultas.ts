import type { Pool } from '../db/pool.js';
import { ErroHttp } from '../auth/guarda.js';
import type { Usuario } from '../auth/sessao.js';
import { contarParados, limiteParadoMin } from '../leads/parados.js';
import { formatarTelefone } from '../dominio/telefone.js';
import { MOTIVOS_PAUSA, type Atendimento, type MotivoPausa } from '../atendimento/estado.js';
import { saldosPausa } from '../atendimento/limite.js';

const FUSO = 'America/Sao_Paulo';
const MAX_DIAS = 366;
const POR_PAGINA = 50;

export type Numeros = {
  ligacoes: number; atendidas: number; taxaAtendimento: number; segundosFalados: number;
  mediaSegundosAtendida: number; marcadas: number; conversao: number; leadsNovos: number; naFilaAgora: number;
  /** Leads novos sem nenhuma ligação esperando além do limite (retrato de agora, fora do filtro de período). */
  leadsParados: number;
  /** Tempo em pausa dentro do período (a pausa aberta conta até agora). */
  segundosPausado: number;
};

export type Periodo = { de: string; ate: string };
/** Filtros efetivos: `unidade`/`sdr` restringem as ligações; `unidadeFila` restringe leads novos e fila. */
export type Filtros = { unidade: number | null; sdr: number | null; unidadeFila: number | null };

const DATA = /^\d{4}-\d{2}-\d{2}$/;

function dataValida(s: string): boolean {
  if (!DATA.test(s)) return false;
  const [a, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(a, m - 1, d));
  return dt.getUTCFullYear() === a && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Dia (YYYY-MM-DD) de São Paulo do instante dado. */
export function diaSaoPaulo(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: FUSO, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

export function idOpcional(v: unknown, nome: string): number | null {
  if (v === undefined || v === '') return null;
  if (typeof v !== 'string' || !/^\d{1,9}$/.test(v) || Number(v) < 1) throw new ErroHttp(400, `Parâmetro "${nome}" inválido`);
  return Number(v);
}

/** Período do pedido; sem datas usa `padrao` (ou null se `padrao` for null). `ate` é inclusivo. */
export function lerPeriodo(q: Record<string, unknown>, padrao: string | null): Periodo | null {
  const de = q.de === undefined || q.de === '' ? null : q.de;
  const ate = q.ate === undefined || q.ate === '' ? null : q.ate;
  if (de === null && ate === null) return padrao === null ? null : { de: padrao, ate: padrao };
  const d = (de ?? ate) as unknown;
  const a = (ate ?? de) as unknown;
  if (typeof d !== 'string' || typeof a !== 'string' || !dataValida(d) || !dataValida(a)) {
    throw new ErroHttp(400, 'Datas devem estar no formato AAAA-MM-DD');
  }
  if (d > a) throw new ErroHttp(400, 'A data inicial deve ser anterior ou igual à final');
  if ((Date.parse(a) - Date.parse(d)) / 86_400_000 >= MAX_DIAS) throw new ErroHttp(400, 'Período longo demais (máximo de 366 dias)');
  return { de: d, ate: a };
}

/** Gestor: filtros do pedido. SDR: só ele mesmo (filtros ignorados), fila da própria unidade. */
export function lerFiltros(u: Usuario, q: Record<string, unknown>): Filtros {
  if (u.papel !== 'gestor') return { unidade: null, sdr: u.id, unidadeFila: u.unidadeId };
  const unidade = idOpcional(q.unidade, 'unidade');
  return { unidade, sdr: idOpcional(q.sdr, 'sdr'), unidadeFila: unidade };
}

/** Condições de ligação (alias `g`): $1/$2 = período (se houver), depois os filtros. */
function condicoesLigacao(p: Periodo | null, f: Filtros): { sql: string; params: unknown[] } {
  const c: string[] = [];
  const params: unknown[] = [];
  if (p) {
    params.push(p.de, p.ate);
    c.push(`g.iniciada_em >= ($1::date)::timestamp at time zone '${FUSO}'`,
      `g.iniciada_em < (($2::date) + 1)::timestamp at time zone '${FUSO}'`);
  }
  if (f.unidade !== null) { params.push(f.unidade); c.push(`g.unidade_id = $${params.length}`); }
  if (f.sdr !== null) { params.push(f.sdr); c.push(`g.sdr_id = $${params.length}`); }
  return { sql: c.length ? c.join(' and ') : 'true', params };
}

const AGREGADOS = `
  count(*)::int as ligacoes,
  count(g.atendida_em)::int as atendidas,
  coalesce(sum(extract(epoch from g.encerrada_em - g.atendida_em))
    filter (where g.atendida_em is not null and g.encerrada_em is not null), 0)::float8 as segundos,
  (count(*) filter (where g.marcou is true))::int as marcadas,
  count(distinct g.lead_id)::int as leads`;

type Agregado = { ligacoes: number; atendidas: number; segundos: number; marcadas: number; leads: number };

function numeros(
  a: Agregado | undefined, leadsNovos: number, naFilaAgora: number, leadsParados: number, segundosPausado: number,
): Numeros {
  const x = a ?? { ligacoes: 0, atendidas: 0, segundos: 0, marcadas: 0, leads: 0 };
  const seg = Math.round(x.segundos);
  return {
    ligacoes: x.ligacoes,
    atendidas: x.atendidas,
    taxaAtendimento: x.ligacoes ? x.atendidas / x.ligacoes : 0,
    segundosFalados: seg,
    mediaSegundosAtendida: x.atendidas ? seg / x.atendidas : 0,
    marcadas: x.marcadas,
    conversao: x.leads ? x.marcadas / x.leads : 0,
    leadsNovos,
    naFilaAgora,
    leadsParados,
    segundosPausado,
  };
}

type PausaSomada = { usuarioId: number; unidadeId: number | null; segundos: number };

/**
 * Tempo em pausa de cada usuário dentro do período: só o pedaço de cada pausa que cai entre o começo de `de`
 * e o fim de `ate` (dias de São Paulo); a pausa aberta vai até `agora`. Filtra pelo usuário e pela unidade dele.
 */
async function pausadoPorUsuario(pool: Pool, p: Periodo, f: Filtros, agora: Date): Promise<PausaSomada[]> {
  const inicio = `($1::date)::timestamp at time zone '${FUSO}'`;
  const fim = `(($2::date) + 1)::timestamp at time zone '${FUSO}'`;
  const { rows } = await pool.query(
    `select pa.usuario_id, u.unidade_id,
            sum(greatest(extract(epoch from
              least(coalesce(pa.fim, $3::timestamptz), coalesce(pa.limite_em, 'infinity'::timestamptz), ${fim}) - greatest(pa.inicio, ${inicio})), 0))::float8 as segundos
       from pausas pa join usuarios u on u.id = pa.usuario_id
      where pa.inicio < ${fim} and least(coalesce(pa.fim, $3::timestamptz), coalesce(pa.limite_em, 'infinity'::timestamptz)) > ${inicio}
        and ($4::int is null or pa.usuario_id = $4) and ($5::int is null or u.unidade_id = $5)
      group by pa.usuario_id, u.unidade_id`, [p.de, p.ate, agora, f.sdr, f.unidade]);
  return rows.map((r) => ({ usuarioId: r.usuario_id, unidadeId: r.unidade_id, segundos: Math.round(r.segundos) }));
}

const somaPausas = (l: PausaSomada[]) => l.reduce((s, x) => s + x.segundos, 0);

/** Leads novos no período e leads abertos agora, por unidade. */
async function leadsPorUnidade(pool: Pool, p: Periodo, unidadeFila: number | null): Promise<Map<number, { novos: number; fila: number }>> {
  const { rows } = await pool.query(
    `select unidade_id,
            (count(*) filter (where entrada_em >= ($1::date)::timestamp at time zone '${FUSO}'
                                and entrada_em < (($2::date) + 1)::timestamp at time zone '${FUSO}'))::int as novos,
            (count(*) filter (where estado in ('novo','em_contato','aguardando_retorno')))::int as fila
       from leads where ($3::int is null or unidade_id = $3) group by unidade_id`, [p.de, p.ate, unidadeFila]);
  return new Map(rows.map((r) => [r.unidade_id as number, { novos: r.novos as number, fila: r.fila as number }]));
}

export type Painel = {
  totais: Numeros;
  porSdr: (Numeros & { id: number; nome: string; unidadeId: number | null; unidade: string | null })[];
  porUnidade: (Numeros & { id: number; nome: string })[];
  motivosPerda: { motivo: string; qtd: number }[];
  porDia: { dia: string; ligacoes: number; marcadas: number }[];
  /** Limite em minutos úteis do alerta de lead novo parado. */
  alertaParadoMin: number;
};

export async function montarPainel(pool: Pool, p: Periodo, f: Filtros, agora: Date = new Date()): Promise<Painel> {
  const cond = condicoesLigacao(p, f);
  const doBanco = (sql: string) => pool.query(sql, cond.params);
  const [total, sdrAgg, uniAgg, perdas, dias, leads, pausas] = await Promise.all([
    doBanco(`select ${AGREGADOS} from ligacoes g where ${cond.sql}`),
    doBanco(`select g.sdr_id as id, ${AGREGADOS} from ligacoes g where ${cond.sql} group by g.sdr_id`),
    doBanco(`select g.unidade_id as id, ${AGREGADOS} from ligacoes g where ${cond.sql} group by g.unidade_id`),
    doBanco(`select m.nome as motivo, count(*)::int as qtd
               from ligacoes g join motivos m on m.id = g.motivo_id
              where m.efeito = 'perder' and ${cond.sql} group by m.id, m.nome order by qtd desc, m.nome`),
    doBanco(`select to_char((g.iniciada_em at time zone '${FUSO}')::date, 'YYYY-MM-DD') as dia,
                    count(*)::int as ligacoes, (count(*) filter (where g.marcou is true))::int as marcadas
               from ligacoes g where ${cond.sql} group by 1`),
    leadsPorUnidade(pool, p, f.unidadeFila),
    pausadoPorUsuario(pool, p, f, agora),
  ]);

  const somaLeads = (campo: 'novos' | 'fila') => [...leads.values()].reduce((s, v) => s + v[campo], 0);
  const parados = await contarParados(pool, agora, f.unidadeFila);
  const totais = numeros(total.rows[0], somaLeads('novos'), somaLeads('fila'), [...parados.values()].reduce((s, n) => s + n, 0),
    somaPausas(pausas));
  const pausadoDe = new Map(pausas.map((x) => [x.usuarioId, x.segundos]));

  // SDRs: os ativos que cabem nos filtros, mais quem ligou ou pausou no período. Leads novos/fila são da unidade do SDR.
  const sdrs = await pool.query(
    `select u.id, u.nome, u.ativo, u.unidade_id, un.nome as unidade
       from usuarios u left join unidades un on un.id = u.unidade_id
      where u.papel = 'sdr' and ($1::int is null or u.id = $1) and ($2::int is null or u.unidade_id = $2)
      order by u.nome, u.id`, [f.sdr, f.unidade]);
  const porSdrId = new Map<number, Agregado>(sdrAgg.rows.map((r) => [r.id as number, r as Agregado]));
  const porSdr = sdrs.rows
    .filter((s) => s.ativo || porSdrId.has(s.id) || pausadoDe.has(s.id))
    .map((s) => {
      const l = leads.get(s.unidade_id);
      return { id: s.id as number, nome: s.nome as string, unidadeId: s.unidade_id as number | null, unidade: s.unidade as string | null,
        ...numeros(porSdrId.get(s.id), l?.novos ?? 0, l?.fila ?? 0, parados.get(s.unidade_id) ?? 0, pausadoDe.get(s.id) ?? 0) };
    });

  const unidades = await pool.query(
    'select id, nome from unidades where ($1::int is null or id = $1) order by nome, id', [f.unidade ?? f.unidadeFila]);
  const porUniId = new Map<number, Agregado>(uniAgg.rows.map((r) => [r.id as number, r as Agregado]));
  const porUnidade = unidades.rows
    .filter((un) => f.sdr === null || porUniId.has(un.id) || pausas.some((x) => x.unidadeId === un.id))
    .map((un) => {
      const l = leads.get(un.id);
      const pausado = somaPausas(pausas.filter((x) => x.unidadeId === un.id));
      return { id: un.id as number, nome: un.nome as string,
        ...numeros(porUniId.get(un.id), l?.novos ?? 0, l?.fila ?? 0, parados.get(un.id) ?? 0, pausado) };
    });

  const porDiaMapa = new Map<string, { ligacoes: number; marcadas: number }>(
    dias.rows.map((r) => [r.dia as string, { ligacoes: r.ligacoes as number, marcadas: r.marcadas as number }]));
  const porDia: Painel['porDia'] = [];
  for (let t = Date.parse(p.de); t <= Date.parse(p.ate); t += 86_400_000) {
    const dia = new Date(t).toISOString().slice(0, 10);
    porDia.push({ dia, ligacoes: porDiaMapa.get(dia)?.ligacoes ?? 0, marcadas: porDiaMapa.get(dia)?.marcadas ?? 0 });
  }

  return { totais, porSdr, porUnidade, motivosPerda: perdas.rows as Painel['motivosPerda'], porDia, alertaParadoMin: await limiteParadoMin(pool) };
}

export type Situacao = 'disponivel' | 'em_ligacao' | 'resultado' | 'pausado' | 'fora';
export type SituacaoSdr = {
  id: number; nome: string; unidade: string | null; situacao: Situacao;
  pausa: { motivoTexto: string; desde: string; limiteEm: string | null } | null;
  /** Segundos de pausa que restam hoje a cada motivo (dia de São Paulo). */
  saldoPausa: { almoco: number; banheiro: number };
  /** Ausência aberta: fechou o discador sem sair (alerta) ou saiu pelo botão, desde quando. */
  ausente: { motivo: string; desde: string } | null;
};

/**
 * Situação agora de cada SDR ativo (da unidade, se dada), nesta prioridade: ligação sem resultado e sem fim
 * (`em_ligacao`); sem resultado e encerrada (`resultado`); pausa aberta (até o limite); sem atendimento iniciado ou
 * fora de `conectados` (`fora`); senão `disponivel`. `conectados`: quem tem aberta uma aba onde começou o
 * atendimento (`usuariosAtendendo`).
 */
export async function situacaoSdrs(
  pool: Pool, atendimento: Atendimento, conectados: Set<number>, unidade: number | null, agora: Date,
): Promise<SituacaoSdr[]> {
  const { rows } = await pool.query(
    `select u.id, u.nome, un.nome as unidade, g.id as ligacao_id, g.encerrada_em, pa.motivo, pa.inicio, pa.limite_em,
            au.motivo as ausente_motivo, au.inicio as ausente_desde
       from usuarios u
       left join unidades un on un.id = u.unidade_id
       left join ligacoes g on g.sdr_id = u.id and g.resultado_em is null
       left join pausas pa on pa.usuario_id = u.id and pa.fim is null and (pa.limite_em is null or pa.limite_em > $2)
       left join ausencias au on au.usuario_id = u.id and au.fim is null
      where u.papel = 'sdr' and u.ativo and ($1::int is null or u.unidade_id = $1)
      order by u.nome, u.id`, [unidade, agora]);
  const saldos = await saldosPausa(pool, rows.map((r) => r.id as number), agora);
  return rows.map((r): SituacaoSdr => {
    let situacao: Situacao;
    if (r.ligacao_id !== null) situacao = r.encerrada_em === null ? 'em_ligacao' : 'resultado';
    else if (r.motivo !== null) situacao = 'pausado';
    else if (!conectados.has(r.id) || atendimento.iniciadoEm(r.id) === null) situacao = 'fora';
    else situacao = 'disponivel';
    const pausa = situacao === 'pausado'
      ? {
        motivoTexto: MOTIVOS_PAUSA[r.motivo as MotivoPausa], desde: (r.inicio as Date).toISOString(),
        limiteEm: (r.limite_em as Date | null)?.toISOString() ?? null,
      } : null;
    const s = saldos.get(r.id)!;
    return { id: r.id, nome: r.nome, unidade: r.unidade, situacao, pausa, saldoPausa: { almoco: s.almoco, banheiro: s.banheiro },
      ausente: r.ausente_motivo ? { motivo: r.ausente_motivo, desde: (r.ausente_desde as Date).toISOString() } : null,
    };
  });
}

export type ItemLigacao = {
  id: number; leadId: number; leadNome: string | null; telefone: string | null; sdrId: number; sdrNome: string;
  unidadeId: number; unidade: string; direcao: string; iniciadaEm: string; atendidaEm: string | null;
  duracaoSegundos: number | null; motivo: string | null; marcou: boolean | null; observacao: string | null;
  /** Sem resultado salvo ainda (o gestor pode salvar no lugar do SDR, depois que a ligação terminar). */
  pendente: boolean; telefoneFormatado: string | null; corrigidoEm: string | null;
  /** Ainda não terminou (chamando ou em conversa). */
  emAndamento: boolean; encerradaEm: string | null; fimMotivo: string | null;
  /** Resultado salvo, para o formulário de correção vir preenchido. */
  motivoId: number | null; retornoEm: string | null;
};

export async function listarLigacoes(pool: Pool, p: Periodo | null, f: Filtros, pagina: number):
  Promise<{ itens: ItemLigacao[]; pagina: number; porPagina: number; total: number }> {
  const cond = condicoesLigacao(p, f);
  const total = (await pool.query(`select count(*)::int as n from ligacoes g where ${cond.sql}`, cond.params)).rows[0].n as number;
  const { rows } = await pool.query(
    `select g.id, g.lead_id, l.nome as lead_nome, l.telefone, g.sdr_id, s.nome as sdr_nome, g.unidade_id, un.nome as unidade,
            g.direcao, g.iniciada_em, g.atendida_em, g.encerrada_em, g.marcou, g.observacao, m.nome as motivo,
            g.resultado_em, g.corrigido_em, g.fim_motivo, g.motivo_id, g.retorno_em
       from ligacoes g
       join leads l on l.id = g.lead_id join usuarios s on s.id = g.sdr_id join unidades un on un.id = g.unidade_id
       left join motivos m on m.id = g.motivo_id
      where ${cond.sql} order by g.iniciada_em desc, g.id desc
      limit ${POR_PAGINA} offset ${(pagina - 1) * POR_PAGINA}`, cond.params);
  const itens = rows.map((r): ItemLigacao => ({
    id: r.id, leadId: r.lead_id, leadNome: r.lead_nome, telefone: r.telefone, sdrId: r.sdr_id, sdrNome: r.sdr_nome,
    unidadeId: r.unidade_id, unidade: r.unidade, direcao: r.direcao,
    iniciadaEm: r.iniciada_em.toISOString(), atendidaEm: r.atendida_em ? r.atendida_em.toISOString() : null,
    duracaoSegundos: r.atendida_em && r.encerrada_em ? Math.round((r.encerrada_em.getTime() - r.atendida_em.getTime()) / 1000) : null,
    motivo: r.motivo, marcou: r.marcou, observacao: r.observacao,
    pendente: r.resultado_em === null, telefoneFormatado: r.telefone ? formatarTelefone(r.telefone) : null,
    corrigidoEm: r.corrigido_em ? r.corrigido_em.toISOString() : null,
    emAndamento: r.encerrada_em === null, encerradaEm: r.encerrada_em ? r.encerrada_em.toISOString() : null, fimMotivo: r.fim_motivo,
    motivoId: r.motivo_id, retornoEm: r.retorno_em ? r.retorno_em.toISOString() : null,
  }));
  return { itens, pagina, porPagina: POR_PAGINA, total };
}

export function lerPagina(v: unknown): number {
  if (v === undefined || v === '') return 1;
  if (typeof v !== 'string' || !/^\d{1,6}$/.test(v) || Number(v) < 1) throw new ErroHttp(400, 'Página inválida');
  return Number(v);
}
