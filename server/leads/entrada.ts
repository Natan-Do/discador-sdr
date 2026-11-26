import type pg from 'pg';
import type { Pool } from '../db/pool.js';
import type { AstraPorta } from '../astra/porta.js';
import type { Relogio } from '../relogio.js';
import type { AlvoEvento, EventoTempoReal, TempoReal } from '../tempoReal.js';
import { ErroHttp } from '../auth/guarda.js';
import { bateComFrase } from '../dominio/frase.js';
import { chaveTelefone, formatarTelefone, normalizarTelefone } from '../dominio/telefone.js';
import { leadParaAtualizar, marcarDuplicado, nomeUnidade, registrarHistorico, type LeadLinha, type UnidadeEntrada } from './repo.js';

export type DepsLeads = { pool: Pool; astra: AstraPorta; relogio: Relogio; tempoReal: TempoReal };

/** `data` do evento `message` do motor (só o que o discador usa). */
export type DadosMensagem = {
  id: string;
  chat: string;
  sender: string;
  fromMe: boolean;
  isGroup: boolean;
  pushName?: string;
  timestamp?: number;
  type?: string;
  text?: string;
  referral?: unknown;
  raw?: unknown;
};

export type ResultadoEntrada = 'novo' | 'subiu' | 'reaberto' | 'em_ligacao' | 'ja_marcou' | 'outra_unidade' | 'ignorada';

const MAX_TEXTO = 1000;
const MAX_NOME = 120;

/**
 * Roda `fn` numa transação. Enquanto o cliente está emprestado o pool não escuta o 'error' dele: sem este
 * ouvinte, a queda da conexão no meio (Postgres reiniciou) derrubaria o processo; a consulta em curso
 * falha por conta própria e a transação desfaz.
 */
export async function emTransacao<T>(pool: Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  const aoErro = (err: Error) => console.error('Erro na conexão com o banco durante uma transação:', err.message);
  c.on('error', aoErro);
  try {
    await c.query('begin');
    const r = await fn(c);
    await c.query('commit');
    return r;
  } catch (e) {
    await c.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    c.off('error', aoErro);
    c.release();
  }
}

function texto(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t ? t.slice(0, max) : null;
}

/**
 * Telefone (com DDI) e LID do contato. JID `...@s.whatsapp.net`/`@c.us` dá o telefone; `...@lid` é
 * identificador opaco (nunca usado como telefone) e o telefone é pedido ao motor.
 */
const DOMINIOS_CONTATO = new Set(['s.whatsapp.net', 'c.us', 'lid']);

async function identificarContato(
  deps: DepsLeads, unidade: UnidadeEntrada, data: DadosMensagem,
): Promise<{ telefone: string | null; lid: string | null } | null> {
  // Só conversa individual: status@broadcast, newsletter, grupo etc. nunca viram lead (mesmo com sender de telefone).
  if (typeof data.chat !== 'string' || !DOMINIOS_CONTATO.has(data.chat.split('@')[1] ?? '')) return null;
  let telefone: string | null = null;
  let lid: string | null = null;
  for (const jid of [data.chat, data.sender]) {
    if (typeof jid !== 'string' || !jid.includes('@')) continue;
    const [usuario, dominio] = jid.split('@');
    if (dominio === 'lid') lid ??= `${usuario.split(':')[0]}@lid`;
    else if (dominio === 's.whatsapp.net' || dominio === 'c.us') telefone ??= normalizarTelefone(jid);
  }
  if (!telefone && lid && unidade.sessaoWa) {
    try {
      const r = await deps.astra.resolverTelefone(unidade.sessaoWa, lid);
      telefone = r ? normalizarTelefone(r) : null;
    } catch {
      telefone = null; // entra como "telefone pendente"; resolvido antes da ligação
    }
  }
  return telefone || lid ? { telefone, lid } : null;
}

const alvoFila = (unidadeId: number): AlvoEvento => ({ unidadeId, papel: 'gestor' });

/**
 * Mensagem recebida na sessão da unidade → lead (spec §6.4). Idempotente por `data.id`.
 * Um lead por telefone em toda a clínica (chave única + `insert … on conflict`, sem corrida).
 */
export async function processarMensagem(deps: DepsLeads, unidade: UnidadeEntrada, data: DadosMensagem): Promise<ResultadoEntrada> {
  if (!data || data.fromMe || data.isGroup) return 'ignorada';
  const corpo = typeof data.text === 'string' ? data.text : '';
  const anuncio = data.referral !== undefined && data.referral !== null && data.referral !== false;
  if (!anuncio && !bateComFrase(corpo, unidade.frases)) return 'ignorada';

  const contato = await identificarContato(deps, unidade, data);
  if (!contato) return 'ignorada';
  const { lid } = contato;
  let telefone = contato.telefone;
  const chave = telefone ? chaveTelefone(telefone) : null;
  const agora = deps.relogio();
  const pushName = texto(data.pushName, MAX_NOME);
  const eventos: [AlvoEvento, EventoTempoReal][] = [];

  const resultado = await emTransacao(deps.pool, async (c): Promise<ResultadoEntrada> => {
    if (data.id) {
      const v = await c.query('insert into mensagens_vistas (msg_id, recebida_em) values ($1,$2) on conflict do nothing',
        [String(data.id), agora]);
      if (v.rowCount === 0) return 'ignorada';
    }

    // 1) Lead já conhecido pelo LID (talvez ainda sem telefone).
    let lead: LeadLinha | null = lid ? await leadParaAtualizar(c, 'lid', lid) : null;
    if (lead && chave && lead.telefone_chave === null) {
      const dono = await leadParaAtualizar(c, 'telefone_chave', chave);
      if (dono) {
        // O telefone já é de outro lead: vale o existente; os dois ficam ligados (o SDR encerra o duplicado).
        if (await marcarDuplicado(c, lead.id, dono.id, agora)) eventos.push([alvoFila(lead.unidade_id), { tipo: 'fila', unidadeId: lead.unidade_id, leadId: lead.id }]);
        lead = dono;
      } else {
        await c.query('update leads set telefone = $1, telefone_chave = $2, atualizado_em = $3 where id = $4',
          [telefone, chave, agora, lead.id]);
        lead.telefone = telefone;
        lead.telefone_chave = chave;
      }
    }

    // 2) Senão, tenta criar; a chave única decide quem chegou primeiro.
    if (!lead) {
      const ins = await c.query(
        `insert into leads (unidade_id, telefone, telefone_chave, lid, nome, origem, primeira_mensagem,
                            entrada_em, ultima_mensagem_em, atualizado_em)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$8,$8)
         on conflict ${chave ? '(telefone_chave)' : '(lid)'} do nothing returning id`,
        [unidade.id, telefone, chave, lid, pushName, anuncio ? 'anuncio' : 'formulario', texto(corpo, MAX_TEXTO), agora]);
      if (ins.rowCount) {
        const id = ins.rows[0].id as number;
        await registrarHistorico(c, id, 'entrada',
          anuncio ? `Entrou por anúncio em ${unidade.nome}` : `Entrou pelo formulário em ${unidade.nome}`, agora);
        eventos.push([alvoFila(unidade.id), { tipo: 'fila', unidadeId: unidade.id, leadId: id }]);
        return 'novo';
      }
      lead = chave ? await leadParaAtualizar(c, 'telefone_chave', chave) : await leadParaAtualizar(c, 'lid', lid);
      if (!lead) throw new Error('Lead em conflito não encontrado');
      if (lid && lead.lid === null) {
        await c.query('update leads set lid = $1 where id = $2 and not exists (select 1 from leads where lid = $1)', [lid, lead.id]);
      }
    }
    telefone = lead.telefone;

    // 3) Regras de duplicado (opção B).
    if (lead.unidade_id !== unidade.id) {
      const dono = (await nomeUnidade(c, lead.unidade_id)) ?? 'outra unidade';
      const quem = lead.nome ?? pushName ?? (telefone ? formatarTelefone(telefone) : 'Contato');
      const aviso = `${quem} também procurou ${unidade.nome} (lead de ${dono})`;
      await registrarHistorico(c, lead.id, 'outra_unidade', `Também procurou ${unidade.nome}`, agora);
      await c.query(
        `insert into avisos (unidade_id, papel, texto, criado_em) values (null, 'gestor', $1, $3), ($2, 'sdr', $1, $3)`,
        [aviso, lead.unidade_id, agora]);
      eventos.push([{ papel: 'gestor', unidadeId: lead.unidade_id }, { tipo: 'aviso', texto: aviso, leadId: lead.id }]);
      return 'outra_unidade';
    }

    if (lead.estado === 'marcou') {
      await c.query('update leads set ultima_mensagem_em = $1, atualizado_em = $1 where id = $2', [agora, lead.id]);
      await registrarHistorico(c, lead.id, 'ja_marcou', 'Mandou nova mensagem, mas já marcou avaliação (não reaberto)', agora);
      return 'ja_marcou';
    }

    if (lead.estado === 'perdido' && lead.travado_por !== null) {
      // Ligação em andamento (ou resultado pendente): o resultado decide o destino do lead; aqui só registra.
      await registrarHistorico(c, lead.id, 'nova_mensagem', 'Mandou nova mensagem durante uma ligação; não reaberto', agora);
      return 'em_ligacao';
    }

    if (lead.estado === 'perdido') {
      await c.query(
        `update leads set estado = 'novo', tentativas = 0, nao_atendidas = 0, proximo_contato = null, retorno_agendado = false,
                          travado_por = null, motivo_final_id = null, sdr_final_id = null, alerta_parado_em = null,
                          retorno_recebida_em = null, ultima_mensagem_em = $1, atualizado_em = $1
          where id = $2`, [agora, lead.id]);
      await registrarHistorico(c, lead.id, 'reaberto', 'Voltou a mandar mensagem; reaberto como novo', agora);
      eventos.push([alvoFila(unidade.id), { tipo: 'fila', unidadeId: unidade.id, leadId: lead.id }]);
      return 'reaberto';
    }

    // Aberto: sobe na fila. Um próximo contato no futuro passa a valer agora (o lead voltou a procurar).
    await c.query(
      `update leads set ultima_mensagem_em = $1, atualizado_em = $1,
                        proximo_contato = case when proximo_contato > $1 then $1 else proximo_contato end
        where id = $2`, [agora, lead.id]);
    await registrarHistorico(c, lead.id, 'nova_mensagem', 'Mandou nova mensagem; subiu na fila', agora);
    eventos.push([alvoFila(unidade.id), { tipo: 'fila', unidadeId: unidade.id, leadId: lead.id }]);
    return 'subiu';
  });

  for (const [alvo, evento] of eventos) deps.tempoReal.publicar(alvo, evento);
  return resultado;
}

/**
 * Lead avulso (telefone digitado pelo SDR). Reaproveita o lead que já tem a mesma chave; se ele é de
 * outra unidade, devolve `outraUnidade: true` e não cria nada.
 */
export async function criarOuReaproveitarAvulso(
  deps: DepsLeads, unidadeId: number, telefone: string, usuarioId: number,
): Promise<{ leadId: number; outraUnidade: boolean }> {
  const tel = normalizarTelefone(telefone);
  if (!tel) throw new ErroHttp(400, 'Telefone inválido');
  const chave = chaveTelefone(tel);
  const agora = deps.relogio();
  const r = await emTransacao(deps.pool, async (c) => {
    const ins = await c.query(
      `insert into leads (unidade_id, telefone, telefone_chave, origem, entrada_em, atualizado_em)
       values ($1,$2,$3,'avulso',$4,$4) on conflict (telefone_chave) do nothing returning id`,
      [unidadeId, tel, chave, agora]);
    if (ins.rowCount) {
      const id = ins.rows[0].id as number;
      await registrarHistorico(c, id, 'entrada', 'Lead avulso criado pelo SDR', agora, usuarioId);
      return { leadId: id, outraUnidade: false, novo: true };
    }
    const { rows } = await c.query('select id, unidade_id from leads where telefone_chave = $1', [chave]);
    return { leadId: rows[0].id as number, outraUnidade: rows[0].unidade_id !== unidadeId, novo: false };
  });
  if (r.novo) deps.tempoReal.publicar(alvoFila(unidadeId), { tipo: 'fila', unidadeId, leadId: r.leadId });
  return { leadId: r.leadId, outraUnidade: r.outraUnidade };
}
