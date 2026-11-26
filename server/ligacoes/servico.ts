import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { Pool } from '../db/pool.js';
import type { AstraPorta, EmissorAstra } from '../astra/porta.js';
import type { Relogio } from '../relogio.js';
import type { TempoReal } from '../tempoReal.js';
import type { Usuario } from '../auth/sessao.js';
import { ErroHttp } from '../auth/guarda.js';
import { chaveTelefone, formatarTelefone, normalizarTelefone } from '../dominio/telefone.js';
import { criarOuReaproveitarAvulso, emTransacao } from '../leads/entrada.js';
import { leadParaAtualizar, marcarDuplicado, nomeUnidade, registrarHistorico } from '../leads/repo.js';
import { decidirResultado, type EstadoLead, type Motivo } from '../dominio/resultado.js';
import type { Horario } from '../dominio/horario.js';
import { enfileirarPlanilha } from '../planilha/fila.js';
import type { GuardaAutomatica } from '../automatica/servico.js';

type Consultor = Pool | pg.PoolClient;

export type DepsLigacoes = { pool: Pool; astra: AstraPorta; relogio: Relogio; tempoReal: TempoReal };

/** Erro HTTP com campos além de `erro` no corpo (ex.: `{ pendente }`, `{ semWhatsapp }`). */
export class ErroComCorpo extends Error {
  constructor(public statusCode: number, message: string, public extra: Record<string, unknown>) {
    super(message);
  }
}

/** `X-Client-Id` fixo do usuário no motor. */
export const clienteDoUsuario = (usuarioId: number) => `ligar-sdr-${usuarioId}`;

export type EstadoLigacao = 'chamando' | 'em_ligacao' | 'encerrada';

export type VisaoLigacao = {
  id: number;
  direcao: 'saida' | 'entrada';
  callId: string | null;
  lead: { id: number; nome: string | null; telefoneFormatado: string | null };
  estado: EstadoLigacao;
  iniciadaEm: string;
  atendidaEm: string | null;
  encerradaEm: string | null;
  fimMotivo: string | null;
  atendida: boolean;
};

/** Linha de `ligacoes` + nome/telefone do lead (aliases `lead_nome`, `lead_telefone`). */
export type LinhaVisao = {
  id: number; direcao: 'saida' | 'entrada'; call_id: string | null; lead_id: number; sdr_id: number;
  iniciada_em: Date; atendida_em: Date | null; encerrada_em: Date | null; fim_motivo: string | null;
  lead_nome: string | null; lead_telefone: string | null;
};

export const COM_LEAD = `select g.*, l.nome as lead_nome, l.telefone as lead_telefone from g join leads l on l.id = g.lead_id`;

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function visaoLigacao(r: LinhaVisao): VisaoLigacao {
  return {
    id: r.id,
    direcao: r.direcao,
    callId: r.call_id,
    lead: { id: r.lead_id, nome: r.lead_nome, telefoneFormatado: r.lead_telefone ? formatarTelefone(r.lead_telefone) : null },
    estado: r.encerrada_em ? 'encerrada' : r.atendida_em ? 'em_ligacao' : 'chamando',
    iniciadaEm: r.iniciada_em.toISOString(),
    atendidaEm: iso(r.atendida_em),
    encerradaEm: iso(r.encerrada_em),
    fimMotivo: r.fim_motivo,
    atendida: r.atendida_em !== null,
  };
}

export function publicarLigacao(deps: DepsLigacoes, r: LinhaVisao): void {
  deps.tempoReal.publicar({ usuarioId: r.sdr_id }, { tipo: 'ligacao', ligacao: visaoLigacao(r) });
}

export function publicarFila(deps: DepsLigacoes, unidadeId: number, leadId: number): void {
  deps.tempoReal.publicar({ unidadeId, papel: 'gestor' }, { tipo: 'fila', unidadeId, leadId });
}

function idPositivo(v: unknown): number | null {
  if (typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 2_147_483_647) return v;
  if (typeof v === 'string' && /^\d{1,9}$/.test(v) && Number(v) > 0) return Number(v);
  return null;
}

export async function pendenteDe(db: Consultor, sdrId: number): Promise<number | null> {
  const { rows } = await db.query('select id from ligacoes where sdr_id = $1 and resultado_em is null', [sdrId]);
  return rows[0]?.id ?? null;
}

/**
 * Trava a linha do usuário (até o fim da transação). Serializa o início de ligação e a pausa do mesmo SDR.
 * Ordem de travas: lead → usuário → ligação. Quem trava o usuário nunca trava um lead depois.
 * `for no key update` não bloqueia as chaves estrangeiras (inserir ligação, pausa ou histórico do usuário).
 */
export async function travarUsuario(c: pg.PoolClient, usuarioId: number): Promise<void> {
  await c.query('select id from usuarios where id = $1 for no key update', [usuarioId]);
}

export function erroPendente(id: number): ErroComCorpo {
  return new ErroComCorpo(409, 'Salve o resultado da ligação anterior antes de ligar de novo', { pendente: id });
}

/** A regra "um pendente por SDR" é do banco: 23505 no índice parcial vira 409 `{pendente}`. */
export async function traduzirPendente(deps: DepsLigacoes, sdrId: number, e: unknown): Promise<never> {
  const pg = e as { code?: string; constraint?: string };
  if (pg?.code === '23505' && pg.constraint === 'ligacoes_um_pendente_por_sdr') {
    const p = await pendenteDe(deps.pool, sdrId);
    if (p !== null) throw erroPendente(p);
    throw new ErroHttp(409, 'Ligação anterior em andamento; tente de novo');
  }
  throw e;
}

export type LeadDaLigacao = { id: number; unidade_id: number; telefone: string | null; lid: string | null; estado: string; travado_por: number | null };

/** Trava e estado. Pela fila, MARCOU/PERDIDO não liga; pelo discar avulso (explícito), liga. */
export function conferirLead(l: LeadDaLigacao, usuarioId: number, avulso: boolean): void {
  if (l.travado_por !== null && l.travado_por !== usuarioId) throw new ErroHttp(409, 'Lead em ligação com outro SDR');
  if (!avulso && l.estado === 'marcou') throw new ErroHttp(409, 'Lead já marcou avaliação');
  if (!avulso && l.estado === 'perdido') throw new ErroHttp(409, 'Lead perdido; use o discar avulso');
}

async function leadVisivel(deps: DepsLigacoes, u: Usuario, leadId: number): Promise<LeadDaLigacao> {
  const { rows } = await deps.pool.query(
    'select id, unidade_id, telefone, lid, estado, travado_por from leads where id = $1', [leadId]);
  const l = rows[0] as LeadDaLigacao | undefined;
  if (!l || (u.papel !== 'gestor' && l.unidade_id !== u.unidadeId)) throw new ErroHttp(404, 'Lead não encontrado');
  return l;
}

async function sessaoDaUnidade(deps: DepsLigacoes, unidadeId: number): Promise<string> {
  const { rows } = await deps.pool.query('select sessao_wa from unidades where id = $1', [unidadeId]);
  const s = rows[0]?.sessao_wa as string | null | undefined;
  if (!s) throw new ErroHttp(409, 'Número da unidade não conectado');
  return s;
}

/** Unidade do lead avulso: a do SDR; o gestor informa `unidadeId` (ou usa a sua, se tiver). */
async function unidadeDoAvulso(deps: DepsLigacoes, u: Usuario, bruto: unknown): Promise<number> {
  if (u.papel !== 'gestor') {
    if (u.unidadeId === null) throw new ErroHttp(403, 'Usuário sem unidade');
    return u.unidadeId;
  }
  const id = bruto === undefined || bruto === null ? u.unidadeId : idPositivo(bruto);
  if (id === null) throw new ErroHttp(400, 'Informe a unidade');
  if (!(await nomeUnidade(deps.pool, id))) throw new ErroHttp(404, 'Unidade não encontrada');
  return id;
}

/** Lead que só tem LID: pede o telefone ao motor e grava; sem telefone não há ligação. */
async function telefoneDoLead(deps: DepsLigacoes, l: LeadDaLigacao, sessao: string): Promise<string> {
  if (l.telefone) return l.telefone;
  let resolvido: string | null = null;
  if (l.lid) {
    try {
      resolvido = await deps.astra.resolverTelefone(sessao, l.lid);
    } catch {
      resolvido = null;
    }
  }
  const tel = resolvido ? normalizarTelefone(resolvido) : null;
  if (!tel) throw new ErroHttp(409, 'Telefone ainda não identificado');
  try {
    await deps.pool.query(
      'update leads set telefone = $1, telefone_chave = $2, atualizado_em = $3 where id = $4 and telefone is null',
      [tel, chaveTelefone(tel), deps.relogio(), l.id]);
  } catch (e) {
    if ((e as { code?: string }).code !== '23505') throw e;
    // O telefone já é de outro lead: liga os dois no histórico; o SDR encerra este como "Lead duplicado".
    const { rows } = await deps.pool.query(
      'select l.id, l.unidade_id, u.nome as unidade from leads l join unidades u on u.id = l.unidade_id where l.telefone_chave = $1',
      [chaveTelefone(tel)]);
    const dono = rows[0] as { id: number; unidade_id: number; unidade: string } | undefined;
    if (dono === undefined || dono.id === l.id) throw new ErroHttp(409, 'Este número já é de outro lead');
    if (await emTransacao(deps.pool, (c) => marcarDuplicado(c, l.id, dono.id, deps.relogio()))) publicarFila(deps, l.unidade_id, l.id);
    // O número de um lead de outra unidade não é mostrado: o SDR não o enxerga.
    throw new ErroHttp(409, dono.unidade_id === l.unidade_id ? `Este número já é do lead #${dono.id}` : `Este número já é lead da unidade ${dono.unidade}`);
  }
  return tel;
}

/**
 * Apaga a ligação recém-criada e destrava o lead (o motor não ligou, ou o call_id não foi gravado).
 * `falha` (ligação automática): conta a falha técnica na mesma transação, com o lead ainda travado, para outra
 * tela não discar o lead entre a liberação e a falha; se contar der erro, desfaz assim mesmo (savepoint).
 * Nunca lança: quem chama relança o erro original, que é o que o SDR precisa ver.
 */
async function desfazerLigacao(
  deps: DepsLigacoes, leadId: number, ligacaoId: number, sdrId: number, log?: FastifyBaseLogger,
  falha?: (c: pg.PoolClient) => Promise<(() => void) | null>,
): Promise<void> {
  try {
    // Ordem de travas sempre lead → ligação (como na transação de criação), senão uma segunda aba que
    // espera o índice de pendente entra em deadlock com esta transação.
    const publicar = await emTransacao(deps.pool, async (c) => {
      await c.query('select id from leads where id = $1 for update', [leadId]);
      await c.query('update leads set travado_por = null where id = $1 and travado_por = $2', [leadId, sdrId]);
      await c.query('delete from ligacoes where id = $1', [ligacaoId]);
      if (!falha) return null;
      await c.query('savepoint falha_automatica');
      try {
        const p = await falha(c);
        await c.query('release savepoint falha_automatica');
        return p;
      } catch (err) {
        await c.query('rollback to savepoint falha_automatica');
        log?.error({ err, lead: leadId }, 'falha ao registrar falha da ligação automática');
        return null;
      }
    });
    publicar?.();
  } catch (err) {
    log?.error({ err, ligacao: ligacaoId, lead: leadId }, 'falha ao desfazer ligação');
  }
}

/**
 * `POST /api/ligacoes {leadId} | {telefone}` (spec §6.5). Valida tudo, trava o lead e grava a ligação
 * pendente (o índice `ligacoes_um_pendente_por_sdr` é a garantia real), e só então pede ao motor.
 * Se o motor recusar, desfaz a ligação e a trava: nunca fica pendente sem chamada de verdade.
 * Com `auto` (ligação automática): confere a liberação antes e de novo com o lead travado; falha técnica
 * conta para a automática (ao checar o número: `auto.aoFalhar`; depois da 1ª transação: na transação que
 * desfaz a ligação); número sem WhatsApp grava a ligação "sem WhatsApp" e responde 422.
 */
export async function iniciarLigacao(
  deps: DepsLigacoes, u: Usuario, corpo: { leadId?: unknown; telefone?: unknown; unidadeId?: unknown }, log?: FastifyBaseLogger,
  auto?: GuardaAutomatica,
): Promise<{ ligacaoId: number; callId: string }> {
  const pendente = await pendenteDe(deps.pool, u.id);
  if (pendente !== null) throw erroPendente(pendente);

  let leadId: number;
  let avulso = false;
  if (corpo.telefone !== undefined) {
    const tel = typeof corpo.telefone === 'string' ? normalizarTelefone(corpo.telefone) : null;
    if (!tel) throw new ErroHttp(422, 'Telefone inválido');
    const unidadeId = await unidadeDoAvulso(deps, u, corpo.unidadeId);
    const r = await criarOuReaproveitarAvulso(deps, unidadeId, tel, u.id);
    if (r.outraUnidade) {
      const { rows } = await deps.pool.query(
        'select un.nome from leads l join unidades un on un.id = l.unidade_id where l.id = $1', [r.leadId]);
      throw new ErroHttp(409, `Este número é lead da unidade ${rows[0]?.nome ?? 'outra unidade'}`);
    }
    leadId = r.leadId;
    avulso = true;
  } else {
    const id = idPositivo(corpo.leadId);
    if (id === null) throw new ErroHttp(400, 'Informe o lead ou o telefone');
    leadId = id;
  }

  const lead = await leadVisivel(deps, u, leadId);
  if (auto) await auto.antes(leadId);
  conferirLead(lead, u.id, avulso);
  const sessao = await sessaoDaUnidade(deps, lead.unidade_id);
  const telefone = await telefoneDoLead(deps, lead, sessao);
  let checado: { existe: boolean; telefone: string | null };
  try {
    checado = await deps.astra.checarNumero(sessao, telefone);
  } catch (e) {
    // Falha técnica da automática: registra sem esconder o erro original, que é o que a tela mostra.
    if (auto) await auto.aoFalhar(leadId, e).catch((err) => log?.error({ err, lead: leadId }, 'falha ao registrar falha da ligação automática'));
    throw e;
  }
  if (!checado.existe) {
    // Automática: grava já a ligação "sem WhatsApp" (resultado pendente), senão a contagem voltaria a este lead.
    if (auto) {
      const { ligacaoId } = await registrarSemWhatsapp(deps, u, { leadId }, auto);
      throw new ErroComCorpo(422, 'Número sem WhatsApp', { semWhatsapp: true, leadId, ligacaoId });
    }
    throw new ErroComCorpo(422, 'Número sem WhatsApp', { semWhatsapp: true, leadId });
  }
  // O número do motor pode vir como JID ou com máscara; inválido → usa o do lead.
  const discar = (checado.telefone ? normalizarTelefone(checado.telefone) : null) ?? telefone;

  const agora = deps.relogio();
  const ligacaoId = await emTransacao(deps.pool, async (c) => {
    // Travas: lead → usuário → ligação.
    const l = await leadParaAtualizar(c, 'id', leadId);
    if (!l || l.unidade_id !== lead.unidade_id) throw new ErroHttp(409, 'Lead alterado; tente de novo');
    await travarUsuario(c, u.id);
    // Antes de conferirLead: na corrida entre duas telas, quem chega depois recebe o 409 da automática.
    if (auto) await auto.naTransacao(c, l, agora);
    conferirLead(l, u.id, avulso);
    const trava = await c.query(
      'update leads set travado_por = $1, alerta_parado_em = null where id = $2 and (travado_por is null or travado_por = $1)', [u.id, leadId]);
    if (trava.rowCount === 0) throw new ErroHttp(409, 'Lead em ligação com outro SDR');
    const ins = await c.query(
      `insert into ligacoes (lead_id, unidade_id, sdr_id, direcao, iniciada_em, automatica) values ($1,$2,$3,'saida',$4,$5) returning id`,
      [leadId, lead.unidade_id, u.id, agora, auto !== undefined]);
    return ins.rows[0].id as number;
  }).catch((e) => traduzirPendente(deps, u.id, e));

  const cliente = clienteDoUsuario(u.id);
  /** Automática: a falha técnica é contada na transação que desfaz a ligação. */
  const contarFalha = (e: unknown) => auto && ((c: pg.PoolClient) => auto.falhaNaTransacao(c, leadId, e));
  let callId: string;
  try {
    ({ callId } = await deps.astra.ligar(sessao, discar, cliente));
  } catch (e) {
    await desfazerLigacao(deps, leadId, ligacaoId, u.id, log, contarFalha(e));
    throw e;
  }

  let encerradaAntes: Date | null;
  try {
    encerradaAntes = await emTransacao(deps.pool, async (c) => {
      // A ligação iniciou: o lead volta inteiro à discagem automática e a chamada perdida foi respondida.
      await c.query(
        `update leads set tentativas = tentativas + 1, atualizado_em = $2,
                          estado = case when estado in ('novo','em_contato','aguardando_retorno','perdido')
                                        then 'em_contato' else estado end,
                          auto_falhas = 0, auto_adiado_ate = null, auto_desligado = false, retorno_recebida_em = null
          where id = $1`, [leadId, agora]);
      const g = await c.query('update ligacoes set call_id = $1 where id = $2 returning encerrada_em', [callId, ligacaoId]);
      await registrarHistorico(c, leadId, 'ligacao', avulso ? 'Ligação avulsa iniciada' : 'Ligação iniciada', agora, u.id);
      return (g.rows[0]?.encerrada_em as Date | null | undefined) ?? null;
    });
  } catch (e) {
    await deps.astra.desligar(sessao, callId, cliente).catch((err) => log?.warn({ err, ligacao: ligacaoId }, 'falha ao desligar no motor'));
    // Conta como falha técnica: senão o lead volta liberado e é discado de novo a cada contagem.
    await desfazerLigacao(deps, leadId, ligacaoId, u.id, log, contarFalha(e));
    throw e;
  }
  // O SDR desligou enquanto o motor discava: encerra a chamada que acabou de nascer.
  if (encerradaAntes) await deps.astra.desligar(sessao, callId, cliente).catch(() => undefined);

  publicarFila(deps, lead.unidade_id, leadId);
  const { rows } = await deps.pool.query(`with g as (select * from ligacoes where id = $1) ${COM_LEAD}`, [ligacaoId]);
  if (rows[0]) publicarLigacao(deps, rows[0]);
  return { ligacaoId, callId };
}

/**
 * `POST /api/ligacoes/sem-whatsapp {leadId}`: o motor confirmou que o número não tem WhatsApp; grava
 * uma ligação já encerrada e não atendida, que vira o resultado pendente do SDR ("Número sem WhatsApp").
 * O lead sai da discagem automática (não soma tentativa: sem isso, salvo como "Não atendeu", voltaria
 * para sempre); volta quando uma ligação para ele inicia ou quando ele faz uma chamada perdida.
 */
export async function registrarSemWhatsapp(
  deps: DepsLigacoes, u: Usuario, corpo: { leadId?: unknown },
  /**
   * Ligação automática: o servidor acabou de conferir no motor (não pergunta de novo); confere pausa e
   * liberação com o lead e o usuário travados, e a ligação fica marcada como automática.
   */
  auto?: GuardaAutomatica,
): Promise<{ ligacaoId: number }> {
  const pendente = await pendenteDe(deps.pool, u.id);
  if (pendente !== null) throw erroPendente(pendente);
  const leadId = idPositivo(corpo.leadId);
  if (leadId === null) throw new ErroHttp(400, 'Informe o lead');
  const lead = await leadVisivel(deps, u, leadId);
  conferirLead(lead, u.id, true);
  const sessao = await sessaoDaUnidade(deps, lead.unidade_id);
  if (!lead.telefone) throw new ErroHttp(409, 'Telefone ainda não identificado');
  // O servidor confere de novo: o navegador não decide que o número não tem WhatsApp.
  if (!auto && (await deps.astra.checarNumero(sessao, lead.telefone)).existe) {
    throw new ErroHttp(409, 'O número tem WhatsApp; faça a ligação');
  }

  const agora = deps.relogio();
  const ligacaoId = await emTransacao(deps.pool, async (c) => {
    // Travas: lead → usuário → ligação.
    const l = await leadParaAtualizar(c, 'id', leadId);
    if (!l || l.unidade_id !== lead.unidade_id) throw new ErroHttp(409, 'Lead alterado; tente de novo');
    await travarUsuario(c, u.id);
    // Como em iniciarLigacao: alguém pode ter trabalhado o lead (ou o SDR pausado) desde a conferência inicial.
    if (auto) await auto.naTransacao(c, l, agora);
    conferirLead(l, u.id, true);
    await c.query(
      `update leads set travado_por = $1, alerta_parado_em = null, auto_desligado = true, auto_adiado_ate = null,
                        retorno_recebida_em = null, atualizado_em = $3
        where id = $2`, [u.id, leadId, agora]);
    const ins = await c.query(
      `insert into ligacoes (lead_id, unidade_id, sdr_id, direcao, iniciada_em, encerrada_em, fim_motivo, automatica)
       values ($1,$2,$3,'saida',$4,$4,'sem_whatsapp',$5) returning id`, [leadId, lead.unidade_id, u.id, agora, auto !== undefined]);
    await registrarHistorico(c, leadId, 'ligacao', 'Número sem WhatsApp', agora, u.id);
    if (!l.auto_desligado || l.retorno_recebida_em) {
      await registrarHistorico(c, leadId, 'automatica', 'Número sem WhatsApp; o lead saiu da discagem automática', agora, u.id);
    }
    return ins.rows[0].id as number;
  }).catch((e) => traduzirPendente(deps, u.id, e));

  publicarFila(deps, lead.unidade_id, leadId);
  const { rows } = await deps.pool.query(`with g as (select * from ligacoes where id = $1) ${COM_LEAD}`, [ligacaoId]);
  if (rows[0]) publicarLigacao(deps, rows[0]);
  return { ligacaoId };
}

/** `GET /api/ligacoes/atual`: a ligação sem resultado do usuário, ou `null`. */
export async function ligacaoAtual(deps: DepsLigacoes, u: Usuario): Promise<VisaoLigacao | null> {
  const { rows } = await deps.pool.query(
    `with g as (select * from ligacoes where sdr_id = $1 and resultado_em is null) ${COM_LEAD}`, [u.id]);
  return rows[0] ? visaoLigacao(rows[0]) : null;
}

type LigacaoDoDono = { id: number; call_id: string | null; encerrada_em: Date | null; sessao_wa: string | null };

/** Só o SDR dono enxerga a ligação; para qualquer outro usuário ela não existe (404). */
async function ligacaoDoDono(deps: DepsLigacoes, u: Usuario, idBruto: unknown): Promise<LigacaoDoDono> {
  const id = idPositivo(idBruto);
  if (id === null) throw new ErroHttp(404, 'Ligação não encontrada');
  const { rows } = await deps.pool.query(
    `select g.id, g.call_id, g.encerrada_em, un.sessao_wa
       from ligacoes g join unidades un on un.id = g.unidade_id
      where g.id = $1 and g.sdr_id = $2`, [id, u.id]);
  if (!rows[0]) throw new ErroHttp(404, 'Ligação não encontrada');
  return rows[0];
}

const MAX_SDP = 64 * 1024;

/** `POST /api/ligacoes/:id/audio {sdpOferta}` → `{sdpResposta}` (WebRTC do navegador com o motor). */
export async function enviarAudio(deps: DepsLigacoes, u: Usuario, idBruto: unknown, corpo: { sdpOferta?: unknown }): Promise<{ sdpResposta: string }> {
  const g = await ligacaoDoDono(deps, u, idBruto);
  const sdp = corpo.sdpOferta;
  if (typeof sdp !== 'string' || !sdp.trim()) throw new ErroHttp(400, 'Oferta de áudio ausente');
  if (sdp.length > MAX_SDP) throw new ErroHttp(400, 'Oferta de áudio grande demais');
  if (g.encerrada_em) throw new ErroHttp(409, 'Ligação já encerrada');
  if (!g.call_id) throw new ErroHttp(409, 'Ligação ainda iniciando; tente de novo');
  if (!g.sessao_wa) throw new ErroHttp(409, 'Número da unidade não conectado');
  return { sdpResposta: await deps.astra.enviarSdp(g.sessao_wa, g.call_id, sdp, clienteDoUsuario(u.id)) };
}

/** `DELETE /api/ligacoes/:id`: desliga no motor (melhor esforço) e grava o fim; nunca sobrescreve um fim já gravado. */
export async function encerrarLigacao(deps: DepsLigacoes, u: Usuario, idBruto: unknown, log?: FastifyBaseLogger): Promise<VisaoLigacao> {
  const g = await ligacaoDoDono(deps, u, idBruto);
  if (g.call_id && !g.encerrada_em && g.sessao_wa) {
    try {
      await deps.astra.desligar(g.sessao_wa, g.call_id, clienteDoUsuario(u.id));
    } catch (e) {
      // O SDR precisa conseguir encerrar mesmo com o motor fora; o navegador fecha o áudio.
      log?.warn({ err: e, ligacao: g.id }, 'falha ao desligar no motor');
    }
  }
  const { rows } = await deps.pool.query(
    `with g as (
       update ligacoes set encerrada_em = coalesce(encerrada_em, greatest(iniciada_em, atendida_em, $2::timestamptz)),
                           fim_motivo = coalesce(fim_motivo, $3)
        where id = $1 returning *)
     ${COM_LEAD}`, [g.id, deps.relogio(), 'sdr_desligou']);
  publicarLigacao(deps, rows[0]);
  return visaoLigacao(rows[0]);
}

/** Espera antes de procurar de novo um `call_id` ainda não gravado (corrida ligar × evento). */
export const ESPERA_EVENTO_MS = 500;

/**
 * Eventos do motor → ligação (horários do servidor/motor, nunca do navegador):
 * `call-status` connected grava o atendimento; `call-ended` grava o fim e o motivo técnico.
 * Nada sobrescreve um horário já gravado. Devolve a função que cancela a assinatura.
 */
export function assinarEventosLigacao(deps: DepsLigacoes & { eventos: EmissorAstra }, log: FastifyBaseLogger): () => void {
  const pendentes = new Set<NodeJS.Timeout>();
  let fechado = false;

  async function aplicar(sql: string, params: unknown[]): Promise<boolean> {
    if (fechado) return true;
    const { rows } = await deps.pool.query(sql, params);
    if (!rows[0]) return false;
    publicarLigacao(deps, rows[0]);
    return true;
  }

  /** Aplica; se o `call_id` ainda não existe, tenta uma vez mais depois de `ESPERA_EVENTO_MS`; depois ignora. */
  function comNovaTentativa(sql: string, params: unknown[]): void {
    const falhou = (e: unknown) => log.error({ err: e }, 'falha ao aplicar evento de ligação');
    aplicar(sql, params).then((achou) => {
      if (achou || fechado) return;
      const t = setTimeout(() => {
        pendentes.delete(t);
        aplicar(sql, params).catch(falhou);
      }, ESPERA_EVENTO_MS);
      pendentes.add(t);
    }, falhou);
  }

  const aoStatus = (d: { id?: unknown; status?: unknown } | null) => {
    if (!d || typeof d.id !== 'string' || !d.id || d.status !== 'connected') return;
    // Atendimento depois de um fim já gravado (ex.: SDR desligou) não vale.
    comNovaTentativa(
      `with g as (
         update ligacoes set atendida_em = case when encerrada_em is null then coalesce(atendida_em, $2) else atendida_em end
          where call_id = $1 returning *)
       ${COM_LEAD}`, [d.id, deps.relogio()]);
  };

  const aoFim = (d: { id?: unknown; reason?: unknown; endedAt?: unknown } | null) => {
    if (!d || typeof d.id !== 'string' || !d.id) return;
    const fim = typeof d.endedAt === 'number' && Number.isFinite(d.endedAt) && d.endedAt > 0 ? new Date(d.endedAt) : deps.relogio();
    const motivo = typeof d.reason === 'string' && d.reason ? d.reason.slice(0, 100) : null;
    comNovaTentativa(
      `with g as (
         update ligacoes set encerrada_em = coalesce(encerrada_em, greatest(iniciada_em, atendida_em, $2::timestamptz)),
                             fim_motivo = coalesce(fim_motivo, $3)
          where call_id = $1 returning *)
       ${COM_LEAD}`, [d.id, fim, motivo]);
  };

  deps.eventos.on('call-status', aoStatus);
  deps.eventos.on('call-ended', aoFim);
  return () => {
    fechado = true;
    deps.eventos.off('call-status', aoStatus);
    deps.eventos.off('call-ended', aoFim);
    for (const t of pendentes) clearTimeout(t);
    pendentes.clear();
  };
}

// ---------------------------------------------------------------------------------------------
// Resultado obrigatório (spec §6.6)
// ---------------------------------------------------------------------------------------------

const ERRO_JA_MARCOU = 'Lead já marcou avaliação: escolha Avaliação mantida ou Avaliação cancelada/remarcar';
const ERRO_EM_ANDAMENTO = 'Ligação em andamento: o resultado só pode ser salvo depois que ela terminar';
const MAX_NOME = 120;
const MAX_OBSERVACAO = 1000;

type LinhaMotivo = { id: number; nome: string; marcou: boolean; efeito: Motivo['efeito']; exige_atendida: boolean; ativo: boolean };

const motivoDe = (r: LinhaMotivo): Motivo =>
  ({ id: r.id, nome: r.nome, marcou: r.marcou, efeito: r.efeito, exigeAtendida: r.exige_atendida, ativo: r.ativo });

export type VisaoMotivo = { id: number; nome: string; marcou: boolean; efeito: Motivo['efeito']; exigeAtendida: boolean };

/**
 * `GET /api/motivos?atendida=true|false&ligacaoId=&correcao=true`: motivos ativos aplicáveis. Não atendida →
 * só os que não exigem atendimento. Lead que já marcou → só "Avaliação mantida"/"cancelada" e os de não
 * atendimento (os únicos que o servidor aceita); senão, sem manter/reabrir. `atendida` omitido vem da ligação.
 * `correcao` (só gestor, com `ligacaoId`): o que o PUT aceita — todos os motivos; "mantida" só para lead que
 * marcou; "cancelada" para lead que marcou ou quando o resultado salvo já era mantida/cancelada.
 */
export async function listarMotivos(
  deps: DepsLigacoes, u: Usuario, q: { atendida?: unknown; ligacaoId?: unknown; correcao?: unknown },
): Promise<VisaoMotivo[]> {
  let atendida: boolean | null = q.atendida === 'true' ? true : q.atendida === 'false' ? false : null;
  let marcou = false;
  let correcao = false;
  let salvoNaAvaliacao = false;
  if (q.ligacaoId !== undefined && q.ligacaoId !== '') {
    const id = idPositivo(q.ligacaoId);
    const { rows } = id === null ? { rows: [] } : await deps.pool.query(
      `select g.atendida_em, g.sdr_id, l.estado, m.efeito as efeito_salvo
         from ligacoes g join leads l on l.id = g.lead_id left join motivos m on m.id = g.motivo_id where g.id = $1`, [id]);
    const g = rows[0] as { atendida_em: Date | null; sdr_id: number; estado: EstadoLead; efeito_salvo: string | null } | undefined;
    if (!g || (g.sdr_id !== u.id && u.papel !== 'gestor')) throw new ErroHttp(404, 'Ligação não encontrada');
    marcou = g.estado === 'marcou';
    if (atendida === null) atendida = g.atendida_em !== null;
    correcao = u.papel === 'gestor' && q.correcao === 'true';
    salvoNaAvaliacao = g.efeito_salvo === 'manter' || g.efeito_salvo === 'reabrir';
  }
  // Motivos com `codigo` (encerrar lead sem ligação) não são resultado de ligação.
  const { rows } = await deps.pool.query<LinhaMotivo>('select * from motivos where ativo and codigo is null order by ordem, id');
  return rows
    .filter((m) => atendida !== false || !m.exige_atendida)
    .filter((m) => {
      if (m.efeito === 'manter') return marcou;
      if (m.efeito === 'reabrir') return marcou || (correcao && salvoNaAvaliacao);
      return !marcou || correcao || !m.exige_atendida;
    })
    .map((m) => ({ id: m.id, nome: m.nome, marcou: m.marcou, efeito: m.efeito, exigeAtendida: m.exige_atendida }));
}

type EntradaResultado = { motivo: Motivo; nome: string | null; observacao: string | null; retornoEm: Date | null; dataAvaliacao: Date | null };

function textoOpcional(v: unknown, max: number, campo: string): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw new ErroHttp(422, `${campo} inválido`);
  const t = v.trim();
  return t ? t.slice(0, max) : null;
}

function dataOpcional(v: unknown, erro: string): Date | null {
  if (v === undefined || v === null || v === '') return null;
  const d = typeof v === 'string' ? new Date(v) : null;
  if (!d || Number.isNaN(d.getTime())) throw new ErroHttp(422, erro);
  return d;
}

/** Valida o corpo `{motivoId, nome?, observacao?, retornoEm?, dataAvaliacao?}` (motivo precisa estar ativo). */
async function lerEntradaResultado(deps: DepsLigacoes, corpo: Record<string, unknown>, agora: Date): Promise<EntradaResultado> {
  const motivoId = idPositivo(corpo.motivoId);
  if (motivoId === null) throw new ErroHttp(422, 'Escolha o motivo');
  const { rows } = await deps.pool.query<LinhaMotivo>('select * from motivos where id = $1 and ativo and codigo is null', [motivoId]);
  if (!rows[0]) throw new ErroHttp(422, 'Motivo inválido');
  const motivo = motivoDe(rows[0]);
  const retornoEm = motivo.efeito === 'pedir_retorno' ? dataOpcional(corpo.retornoEm, 'Data de retorno inválida') : null;
  if (retornoEm && retornoEm <= agora) throw new ErroHttp(422, 'A data de retorno precisa ser no futuro');
  return {
    motivo,
    nome: textoOpcional(corpo.nome, MAX_NOME, 'Nome'),
    observacao: textoOpcional(corpo.observacao, MAX_OBSERVACAO, 'Observação'),
    retornoEm,
    dataAvaliacao: motivo.efeito === 'marcou' ? dataOpcional(corpo.dataAvaliacao, 'Data da avaliação inválida') : null,
  };
}

/** Intervalos padrão (min) entre tentativas seguidas de quem não atende: T+30 min, T+2 h, T+4 h. */
export const INTERVALOS_PADRAO = [30, 90, 120];
export const CHAVES_INTERVALO = ['nova_tentativa_1_min', 'nova_tentativa_2_min', 'nova_tentativa_3_min'] as const;

type Regras = { horario: Horario; intervalosMin: number[] };

/** Horário da unidade (chaves "0".."6" no JSON) e os intervalos das novas tentativas (config, com padrão). */
async function regrasDaUnidade(db: Consultor, unidadeId: number): Promise<Regras> {
  const { rows } = await db.query(
    `select (select horario from unidades where id = $1) as horario,
            (select json_object_agg(chave, valor) from config where chave = any($2)) as intervalos`, [unidadeId, CHAVES_INTERVALO]);
  const cfg = (rows[0]?.intervalos ?? {}) as Record<string, unknown>;
  const intervalosMin = CHAVES_INTERVALO.map((k, i) => {
    const n = Number(cfg[k]);
    return Number.isInteger(n) && n > 0 ? n : INTERVALOS_PADRAO[i];
  });
  return { horario: (rows[0]?.horario ?? {}) as Horario, intervalosMin };
}

/** O que o resultado faz com o lead: nada (a ligação só fica registrada) ou novo estado/próximo contato/sequência. */
type Mudanca = { muda: false } | { muda: true; estado: EstadoLead; proximoContato: Date | null; naoAtendidas: number };

/** `anteriores`: ligações seguidas sem resposta antes desta; `base`: início desta ligação (o intervalo conta dela). */
function decidir(
  e: EntradaResultado, estadoAtual: EstadoLead, atendida: boolean, agora: Date, regras: Regras,
  seq: { anteriores: number; base: Date },
): Mudanca {
  const { motivo } = e;
  // MARCOU é final: só "mantida"/"cancelada" mexem; os de não atendimento só registram a ligação.
  if (estadoAtual === 'marcou' && motivo.efeito !== 'manter' && motivo.efeito !== 'reabrir') {
    if (motivo.exigeAtendida) throw new ErroHttp(422, ERRO_JA_MARCOU);
    return { muda: false };
  }
  const d = decidirResultado({
    estadoAtual, atendida, motivo, retornoEm: e.retornoEm ?? undefined, agora, horario: regras.horario,
    novaTentativa: { intervalosMin: regras.intervalosMin, anteriores: seq.anteriores, base: seq.base },
  });
  if (!d.ok) throw new ErroHttp(422, d.erro);
  return { muda: true, estado: d.estado, proximoContato: d.proximoContato, naoAtendidas: d.naoAtendidas };
}

/** Aplica o resultado no lead (já travado com `for update`). `liberarDe`: destrava se o lead está preso a esse SDR. */
async function aplicarNoLead(
  c: pg.PoolClient, l: { id: number; estado: EstadoLead }, e: EntradaResultado, m: Mudanca, sdrId: number, agora: Date,
  liberarDe: number | null,
): Promise<void> {
  const efeito = e.motivo.efeito;
  // Motivo/SDR final: gravados ao marcar/perder; mantidos em "Avaliação mantida"; limpos ao voltar à fila.
  const final = !m.muda || efeito === 'manter' ? 'manter' : efeito === 'marcou' || efeito === 'perder' ? 'gravar' : 'limpar';
  // Data da avaliação: gravada ao marcar; limpa sempre que o lead sai de MARCOU (cancelada, correção para perda...).
  const avaliacao = !m.muda ? 'manter' : efeito === 'marcou' ? 'gravar' : l.estado === 'marcou' && m.estado !== 'marcou' ? 'limpar' : 'manter';
  // Discagem automática: a reabertura (avaliação cancelada) volta à fila com próximo contato "agora", mas não é
  // discada sozinha (senão a ligação sairia segundos depois de salvar); volta com uma ligação que inicia, uma
  // chamada perdida ou um retorno agendado, que sempre é automático.
  const automatica = !m.muda ? 'manter' : efeito === 'reabrir' ? 'desligar' : efeito === 'pedir_retorno' ? 'religar' : 'manter';
  await c.query(
    `update leads set
        estado = case when $2 then $3 else estado end,
        proximo_contato = case when $2 then $4::timestamptz else proximo_contato end,
        retorno_agendado = case when $2 then $5 else retorno_agendado end,
        nao_atendidas = case when $2 then $15::integer else nao_atendidas end,
        retorno_recebida_em = case when ($2 and $3 = 'perdido') or $14 = 'desligar' then null else retorno_recebida_em end,
        auto_desligado = case $14 when 'desligar' then true when 'religar' then false else auto_desligado end,
        auto_adiado_ate = case when $14 = 'desligar' then null else auto_adiado_ate end,
        travado_por = case when travado_por = $6 then null else travado_por end,
        nome = coalesce($7, nome),
        data_avaliacao = case $8 when 'gravar' then coalesce($9::timestamptz, data_avaliacao) when 'limpar' then null else data_avaliacao end,
        motivo_final_id = case $10 when 'gravar' then $11::integer when 'limpar' then null else motivo_final_id end,
        sdr_final_id = case $10 when 'gravar' then $12::integer when 'limpar' then null else sdr_final_id end,
        atualizado_em = $13
      where id = $1`,
    [l.id, m.muda, m.muda ? m.estado : null, m.muda ? m.proximoContato : null, efeito === 'pedir_retorno',
      liberarDe, e.nome, avaliacao, e.dataAvaliacao, final, e.motivo.id, sdrId, agora, automatica, m.muda ? m.naoAtendidas : null]);
}

const textoResultado = (e: EntradaResultado) => (e.observacao ? `${e.motivo.nome}: ${e.observacao}` : e.motivo.nome);

/**
 * `POST /api/ligacoes/:id/resultado`: o SDR dono salva o resultado; o gestor pode salvar o pendente de
 * qualquer SDR (ex.: SDR desativado), com a mesma validação, em nome dele: destrava o lead do SDR dono e o
 * histórico diz quem salvou. Ligação ainda aberta: o dono desliga e encerra ao salvar; o gestor recebe 409
 * (não derruba uma conversa em curso; a reconciliação encerra a chamada que morreu). Grava a ligação, move
 * o lead, destrava (único lugar que destrava), põe a planilha na fila e publica. Segunda vez → 409.
 */
export async function salvarResultado(
  deps: DepsLigacoes, u: Usuario, idBruto: unknown, corpo: Record<string, unknown>, log?: FastifyBaseLogger,
): Promise<{ ligacaoId: number; leadId: number; estado: EstadoLead }> {
  const id = idPositivo(idBruto);
  const { rows } = id === null ? { rows: [] } : await deps.pool.query(
    'select id, lead_id, sdr_id, encerrada_em, resultado_em from ligacoes where id = $1 and (sdr_id = $2 or $3)',
    [id, u.id, u.papel === 'gestor']);
  const g = rows[0] as { id: number; lead_id: number; sdr_id: number; encerrada_em: Date | null; resultado_em: Date | null } | undefined;
  if (!g) throw new ErroHttp(404, 'Ligação não encontrada');
  if (g.resultado_em) throw new ErroHttp(409, 'Resultado já salvo');
  const sdrId = g.sdr_id;
  const peloGestor = sdrId !== u.id;
  if (peloGestor && !g.encerrada_em) throw new ErroHttp(409, ERRO_EM_ANDAMENTO);

  const agora = deps.relogio();
  const entrada = await lerEntradaResultado(deps, corpo, agora);
  if (!g.encerrada_em) await encerrarLigacao(deps, u, g.id, log);

  const lead = await emTransacao(deps.pool, async (c) => {
    // Ordem de travas: lead → ligação (como em iniciarLigacao), senão deadlock.
    const l = await leadParaAtualizar(c, 'id', g.lead_id);
    if (!l) throw new ErroHttp(404, 'Lead não encontrado');
    const lg = (await c.query('select * from ligacoes where id = $1 for update', [g.id])).rows[0];
    if (lg.resultado_em) throw new ErroHttp(409, 'Resultado já salvo');
    const m = decidir(entrada, l.estado, lg.atendida_em !== null, agora, await regrasDaUnidade(c, l.unidade_id),
      { anteriores: l.nao_atendidas, base: lg.iniciada_em });
    await c.query(
      `update ligacoes set motivo_id = $2, marcou = $3, observacao = $4, retorno_em = $5, resultado_em = $6, nao_atendidas_antes = $7
        where id = $1`,
      [g.id, entrada.motivo.id, entrada.motivo.marcou, entrada.observacao, entrada.retornoEm, agora, l.nao_atendidas]);
    // O SDR final é quem fez a ligação; a trava liberada é a dele.
    await aplicarNoLead(c, l, entrada, m, sdrId, agora, sdrId);
    const texto = peloGestor ? `${textoResultado(entrada)} (salvo pelo gestor ${u.nome})` : textoResultado(entrada);
    await registrarHistorico(c, l.id, 'resultado', texto, agora, u.id);
    await enfileirarPlanilha(c, l.id, agora);
    return { id: l.id, unidadeId: l.unidade_id, estado: m.muda ? m.estado : l.estado };
  });

  publicarFila(deps, lead.unidadeId, lead.id);
  deps.tempoReal.publicar({ usuarioId: sdrId }, { tipo: 'ligacao', ligacao: null });
  return { ligacaoId: g.id, leadId: lead.id, estado: lead.estado };
}

/**
 * `PUT /api/ligacoes/:id/resultado` (gestor): corrige um resultado salvo, grava quem/quando e só
 * recalcula o lead se esta é a última ligação dele. O estado anterior à ligação não é guardado: a
 * correção decide como se o lead estivesse em contato, com duas exceções sobre o lead que está MARCOU:
 * motivos de não atendimento não o tiram de MARCOU (como no POST) e "Avaliação mantida" só vale para
 * ele. Uma perda de verdade (motivo que exige atendimento) ainda leva MARCOU a PERDIDO.
 */
export async function corrigirResultado(
  deps: DepsLigacoes, u: Usuario, idBruto: unknown, corpo: Record<string, unknown>,
): Promise<{ ligacaoId: number; leadRecalculado: boolean }> {
  const id = idPositivo(idBruto);
  const { rows } = id === null ? { rows: [] } : await deps.pool.query('select id, lead_id from ligacoes where id = $1', [id]);
  const g = rows[0] as { id: number; lead_id: number } | undefined;
  if (!g) throw new ErroHttp(404, 'Ligação não encontrada');
  const agora = deps.relogio();
  const lida = await lerEntradaResultado(deps, corpo, agora);

  const r = await emTransacao(deps.pool, async (c) => {
    const l = await leadParaAtualizar(c, 'id', g.lead_id);
    if (!l) throw new ErroHttp(404, 'Lead não encontrado');
    const lg = (await c.query('select * from ligacoes where id = $1 for update', [g.id])).rows[0];
    if (!lg.resultado_em) throw new ErroHttp(409, 'Ligação ainda sem resultado');
    // Sem o campo `observacao`, a observação salva fica; só `observacao` vazia (ou null) a apaga.
    const entrada: EntradaResultado = corpo.observacao === undefined ? { ...lida, observacao: lg.observacao } : lida;
    const antigo = (await c.query('select nome, efeito from motivos where id = $1', [lg.motivo_id])).rows[0];
    const anterior = antigo?.nome ?? '-';
    const ultima = (await c.query('select max(id) as id from ligacoes where lead_id = $1', [l.id])).rows[0].id === g.id;
    const efeito = entrada.motivo.efeito;
    if (efeito === 'manter' && l.estado !== 'marcou') {
      throw new ErroHttp(422, 'Avaliação mantida só vale para lead que já marcou avaliação');
    }
    const semAtendimento = !entrada.motivo.exigeAtendida && efeito !== 'manter' && efeito !== 'reabrir';
    const estadoBase: EstadoLead =
      efeito === 'manter' || efeito === 'reabrir' || (l.estado === 'marcou' && semAtendimento) ? 'marcou' : 'em_contato';
    // Sequência sem resposta antes desta ligação (gravada no resultado; ligações de antes dela: deduzida do lead).
    const anteriores: number = lg.nao_atendidas_antes
      ?? (antigo?.efeito === 'reagendar' ? Math.max(l.nao_atendidas - 1, 0) : 0);
    const m = decidir(entrada, estadoBase, lg.atendida_em !== null, agora, await regrasDaUnidade(c, l.unidade_id),
      { anteriores, base: lg.iniciada_em });
    await c.query(
      `update ligacoes set motivo_id = $2, marcou = $3, observacao = $4, retorno_em = $5, corrigido_por = $6, corrigido_em = $7
        where id = $1`,
      [g.id, entrada.motivo.id, entrada.motivo.marcou, entrada.observacao, entrada.retornoEm, u.id, agora]);
    if (ultima) {
      await aplicarNoLead(c, l, entrada, m, lg.sdr_id, agora, null);
      await enfileirarPlanilha(c, l.id, agora);
    }
    await registrarHistorico(c, l.id, 'correcao', `Resultado corrigido: ${anterior} → ${textoResultado(entrada)}`, agora, u.id);
    return { ultima, unidadeId: l.unidade_id, leadId: l.id };
  });

  if (r.ultima) publicarFila(deps, r.unidadeId, r.leadId);
  return { ligacaoId: g.id, leadRecalculado: r.ultima };
}
