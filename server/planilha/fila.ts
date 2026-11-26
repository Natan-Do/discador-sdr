import type pg from 'pg';
import type { Pool } from '../db/pool.js';
import type { Relogio } from '../relogio.js';
import type { PlanilhaPorta } from './google.js';
import { montarLinha, type LinhaLead } from './linha.js';
import { emTransacao } from '../leads/entrada.js';

/*
 * Concorrência da fila: "lease + versão" (nenhum lock de linha fica preso durante o HTTP).
 *  - Quem processa reserva o item numa transação curta: `for update skip locked`, lê `versao`, grava
 *    `lease_ate` = agora + 3 min e lê os dados do lead; só então commita e conversa com o Google.
 *    Só são reservados itens com `proxima_em <= agora` E sem lease ativo.
 *  - O lease fica numa coluna própria, que `enfileirarPlanilha` nunca toca: se o lead mudar durante o
 *    envio, `enfileirar` deixa o item vencido (proxima_em) mas o lease continua valendo, então outro
 *    processador não lê a coluna A antes do `acrescentar` do primeiro e não duplica a linha.
 *  - `enfileirarPlanilha` soma 1 em `versao` e nunca espera um envio em andamento (a ligação não pode
 *    esperar a planilha). Ao terminar, o processador só apaga/atualiza o item se a versão ainda for a
 *    que ele leu; se mudou, o item fica na fila para reenviar com dados novos. Para soltar o lease ele
 *    compara com o valor exato que gravou, para nunca desfazer o lease de outro processador.
 *  - Se um lease expirar no meio de um envio muito lento, outro processador pode reenviar o mesmo lead;
 *    é inofensivo porque o envio é idempotente (acha a linha pelo ID na coluna A antes de acrescentar).
 */
/**
 * Põe o lead na fila de atualização da planilha (um registro por lead). Se já está na fila, só
 * antecipa a próxima tentativa, limpa o erro e sobe a versão. Use na mesma transação que mudou o lead.
 */
export async function enfileirarPlanilha(db: Pool | pg.PoolClient, leadId: number, quando: Date = new Date()): Promise<void> {
  await db.query(
    `insert into planilha_fila (lead_id, desde, tentativas, proxima_em) values ($1, $2, 0, $2)
     on conflict (lead_id) do update set proxima_em = $2, erro = null, versao = planilha_fila.versao + 1`, [leadId, quando]);
}

const LOTE = 20;
const LEASE_MIN = 3;
const ESPERA_SEM_PLANILHA_MIN = 5;
const MIN = 60_000;

export interface DepsFilaPlanilha {
  pool: Pool;
  /** Fábrica: a configuração da planilha vem do banco e pode faltar (null). */
  planilha: () => Promise<PlanilhaPorta | null>;
  relogio: Relogio;
}

/** Lê o lead e suas ligações e devolve os dados da linha; null se o lead não existe mais. */
export async function carregarLinhaLead(db: Pool | pg.PoolClient, leadId: number): Promise<LinhaLead | null> {
  const { rows: [l] } = await db.query(
    `select l.id, l.telefone, l.nome, l.origem, l.entrada_em, l.estado, l.tentativas, l.data_avaliacao, l.atualizado_em,
            u.nome as unidade, mf.nome as motivo_final, sf.nome as sdr_final
       from leads l
       join unidades u on u.id = l.unidade_id
       left join motivos mf on mf.id = l.motivo_final_id
       left join usuarios sf on sf.id = l.sdr_final_id
      where l.id = $1`, [leadId]);
  if (!l) return null;
  const { rows: [ultima] } = await db.query(
    `select g.iniciada_em, us.nome as sdr from ligacoes g join usuarios us on us.id = g.sdr_id
      where g.lead_id = $1 order by g.iniciada_em desc, g.id desc limit 1`, [leadId]);
  const { rows: [resultado] } = await db.query(
    `select m.nome as motivo, g.observacao from ligacoes g left join motivos m on m.id = g.motivo_id
      where g.lead_id = $1 and g.resultado_em is not null order by g.resultado_em desc, g.id desc limit 1`, [leadId]);
  const { rows: [tempo] } = await db.query(
    `select coalesce(sum(greatest(extract(epoch from (encerrada_em - atendida_em)), 0)), 0)::float8 as seg
       from ligacoes where lead_id = $1 and atendida_em is not null and encerrada_em is not null`, [leadId]);

  const final = l.estado === 'marcou' || l.estado === 'perdido';
  return {
    id: l.id,
    unidade: l.unidade,
    telefone: l.telefone,
    nome: l.nome,
    origem: l.origem,
    entradaEm: l.entrada_em,
    estado: l.estado,
    motivo: (final ? l.motivo_final : null) ?? resultado?.motivo ?? null,
    observacao: resultado?.observacao ?? null,
    tentativas: l.tentativas,
    ultimaLigacaoEm: ultima?.iniciada_em ?? null,
    tempoFaladoSeg: tempo.seg,
    sdr: l.sdr_final ?? ultima?.sdr ?? null,
    dataAvaliacao: l.data_avaliacao,
    atualizadoEm: l.atualizado_em,
  };
}

/**
 * Envia um lead para a planilha. A linha é achada sempre pelo `ID lead` na coluna A (a posição
 * guardada em `leads.planilha_linha` é só informativa: linhas podem ser reordenadas ou apagadas).
 * Devolve o número da linha escrita.
 */
async function enviarLead(porta: PlanilhaPorta, valores: string[]): Promise<number> {
  const colunaA = await porta.lerColunaA();
  const idx = colunaA.indexOf(valores[0]!, 1); // a linha 1 é o cabeçalho
  if (idx >= 0) {
    await porta.escreverLinha(idx + 1, valores);
    return idx + 1;
  }
  // Aba vazia: o cabeçalho precisa vir antes da primeira linha de dados.
  if (colunaA.every((c) => c.trim() === '')) await porta.garantirCabecalho();
  return porta.acrescentar(valores);
}

const mensagem = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 500);

type Resultado = 'vazio' | 'enviado' | 'erro' | 'servico';

/** Falha do Google em si (rede, tempo esgotado, 5xx, autenticação): insistir no lote só gasta tempo. */
function falhaDeServico(e: unknown): boolean {
  const x = e as { status?: number; rede?: boolean; message?: string };
  if (x?.rede) return true;
  if (typeof x?.status === 'number') return x.status >= 500 || x.status === 401 || x.status === 403 || (x.status === 400 && /autentica/.test(x.message ?? ''));
  return false;
}

/** Roda `fn` numa transação curta (nenhuma conversa com o Google dentro dela). */
const transacao: <T>(pool: Pool, fn: (cli: pg.PoolClient) => Promise<T>) => Promise<T> = emTransacao;

/**
 * Reserva um lead vencido e sem lease ativo: grava `lease_ate` (3 min) sem tocar em `proxima_em`, lê a
 * versão e os dados da linha. Null se não há nada disponível.
 */
async function reservar(deps: DepsFilaPlanilha, agora: Date) {
  const lease = new Date(agora.getTime() + LEASE_MIN * MIN);
  return transacao(deps.pool, async (cli) => {
    const { rows: [item] } = await cli.query(
      `update planilha_fila set lease_ate = $2
        where lead_id = (select lead_id from planilha_fila
                          where proxima_em <= $1 and (lease_ate is null or lease_ate <= $1)
                          order by proxima_em, lead_id limit 1 for update skip locked)
        returning lead_id, tentativas, versao`, [agora, lease]);
    if (!item) return null;
    const leadId: number = item.lead_id;
    return { leadId, lease, tentativas: item.tentativas as number, versao: item.versao as number, linha: await carregarLinhaLead(cli, leadId) };
  });
}

/** Solta o lease, mas só se ainda for o meu (um lease vencido pode já ter sido reassumido por outro). */
const soltar = (db: Pool | pg.PoolClient, leadId: number, lease: Date) =>
  db.query('update planilha_fila set lease_ate = null where lead_id = $1 and lease_ate = $2', [leadId, lease]);

/** Reserva um lead vencido, envia (sem lock) e dá baixa na fila conforme a versão ainda seja a mesma. */
async function processarUm(deps: DepsFilaPlanilha, porta: PlanilhaPorta): Promise<Resultado> {
  const agora = deps.relogio();
  const r = await reservar(deps, agora);
  if (!r) return 'vazio';
  const { leadId, versao, lease } = r;
  if (!r.linha) {
    await deps.pool.query('delete from planilha_fila where lead_id = $1', [leadId]);
    return 'enviado';
  }
  let numero: number;
  try {
    numero = await enviarLead(porta, montarLinha(r.linha));
  } catch (e) {
    const tentativas = r.tentativas + 1;
    const espera = Math.min(2 ** tentativas, 60) * MIN;
    const { rowCount } = await deps.pool.query(
      `update planilha_fila set erro = $4, tentativas = $5, proxima_em = $6, lease_ate = null
        where lead_id = $1 and versao = $2 and lease_ate = $3`,
      [leadId, versao, lease, mensagem(e), tentativas, new Date(agora.getTime() + espera)]);
    // Versão mudou (lead alterado durante o envio): só solta o lease; `enfileirar` já deixou o item vencido.
    if (!rowCount) await soltar(deps.pool, leadId, lease);
    return falhaDeServico(e) ? 'servico' : 'erro';
  }
  await transacao(deps.pool, async (cli) => {
    await cli.query('update leads set planilha_linha = $2 where id = $1 and planilha_linha is distinct from $2', [leadId, numero]);
    const { rowCount } = await cli.query('delete from planilha_fila where lead_id = $1 and versao = $2', [leadId, versao]);
    if (!rowCount) await soltar(cli, leadId, lease); // alterado durante o envio: continua na fila
  });
  return 'enviado';
}

/**
 * Esvazia (até 20 por chamada) a fila de envio para a planilha. Cada item é reservado por lease +
 * versão (veja o comentário no topo), então dois processadores não enviam o mesmo lead ao mesmo tempo
 * e a ligação nunca espera um envio.
 * Sem planilha configurada não tenta nada: marca o erro e adia as linhas vencidas em 5 min.
 */
export async function processarFilaPlanilha(deps: DepsFilaPlanilha): Promise<{ enviados: number; erros: number }> {
  let porta: PlanilhaPorta | null = null;
  let erroConfig = 'Planilha não configurada';
  try {
    porta = await deps.planilha();
  } catch (e) {
    erroConfig = `Planilha indisponível: ${mensagem(e)}`;
  }
  if (!porta) {
    const agora = deps.relogio();
    const r = await deps.pool.query(
      'update planilha_fila set erro = $1, proxima_em = $2 where proxima_em <= $3 and (lease_ate is null or lease_ate <= $3)',
      [erroConfig, new Date(agora.getTime() + ESPERA_SEM_PLANILHA_MIN * MIN), agora]);
    return { enviados: 0, erros: r.rowCount ?? 0 };
  }
  let enviados = 0;
  let erros = 0;
  for (let i = 0; i < LOTE; i++) {
    const r = await processarUm(deps, porta);
    if (r === 'vazio') break;
    if (r === 'enviado') { enviados++; continue; }
    erros++;
    if (r === 'servico') break; // Google fora do ar: uma tentativa por passada, não 20 × 15 s
  }
  return { enviados, erros };
}
