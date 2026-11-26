import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AstraFalso, EmissorFalso, appDeTeste, criarUsuario } from './ajuda/falsos.js';
import { ate } from './ajuda/esperar.js';
import type { Pool } from '../server/db/pool.js';
import { criarSessao } from '../server/auth/sessao.js';
import { LIMITE_VIGIA_MS, MOTOR_DETECTA_ATENDIMENTO_NO_CELULAR, VALIDADE_OFERTA_MS, atendidaNoCelular } from '../server/ligacoes/recebidas.js';
import { processarMensagem, type DadosMensagem } from '../server/leads/entrada.js';
import { unidadePorSlug } from '../server/leads/repo.js';

// Quarta 25/11/2026, 12:00 em São Paulo. O motor não diz se o celular atendeu (Ruling da Task 4):
// a chamada perdida vira retorno liberado 5 minutos depois.
const z = (hm: string, dia = '25') => new Date(`2026-11-${dia}T${hm}:00Z`);
const iso = (hm: string, dia = '25') => z(hm, dia).toISOString();

let app: FastifyInstance;
let pool: Pool;
let fechar: () => Promise<void>;
let astra: AstraFalso;
let eventos: EmissorFalso;
let agora = z('15:00');
let naoAtendeu: number;
const publicados: { alvo: { usuarioId?: number; unidadeId?: number; papel?: string }; evento: { tipo: string; [k: string]: any } }[] = [];

const JSON_CT = { 'content-type': 'application/json' };
const em = (d: Date) => { agora = new Date(d); };
let seq = 0;

type Unidade = { id: number; sessao: string };
type Sdr = { id: number; cookie: string };
type Lead = { id: number; telefone: string; nome: string };

/** Cada teste tem a sua unidade (a fila automática é da unidade inteira), com o WhatsApp conectado. */
async function unidade(): Promise<Unidade> {
  const n = ++seq;
  const sessao = `sess-perdida-${n}`;
  const { rows } = await pool.query(
    `insert into unidades (nome, slug, sessao_wa, horario, webhook_segredo, wa_conectado)
     select $1, $2, $3, horario, 'segredo', true from unidades where slug = 'sbc' returning id`,
    [`Unidade P${n}`, `perdida-${n}`, sessao]);
  return { id: rows[0].id, sessao };
}

/** Lead em contato, 5 tentativas (acima do limite de 3), próximo contato às 17:00; `extra` muda o que precisar. */
async function lead(un: Unidade, extra: Record<string, unknown> = {}): Promise<Lead> {
  const t = `55119${String(50000000 + ++seq).padStart(8, '0')}`;
  const nome = `Pessoa ${t.slice(-4)}`;
  const campos = { unidade_id: un.id, telefone: t, telefone_chave: t.slice(0, 4) + t.slice(-8), nome, origem: 'formulario',
    entrada_em: iso('10:00'), ultima_mensagem_em: iso('10:00'), estado: 'em_contato', tentativas: 5, proximo_contato: iso('17:00'), ...extra };
  const ks = Object.keys(campos);
  const { rows } = await pool.query(
    `insert into leads (${ks.join(',')}) values (${ks.map((_, i) => `$${i + 1}`).join(',')}) returning id`, Object.values(campos));
  return { id: rows[0].id, telefone: t, nome };
}

async function sdr(un: Unidade): Promise<Sdr> {
  const id = await criarUsuario(pool, { login: `sdr-perdida-${++seq}`, senha: 'x', unidadeId: un.id });
  return { id, cookie: `ligar_sessao=${await criarSessao(pool, id, agora)}` };
}

const post = (url: string, cookie: string, payload: object = {}) =>
  app.inject({ method: 'POST', url, headers: { ...JSON_CT, cookie }, payload });
async function sdrAtendendo(un: Unidade): Promise<Sdr> {
  const s = await sdr(un);
  expect((await post('/api/atendimento/comecar', s.cookie)).statusCode).toBe(200);
  return s;
}
const situacao = async (s: Sdr) => (await app.inject({ method: 'GET', url: '/api/automatica', headers: { cookie: s.cookie } })).json();

const leadDb = async (id: number) => (await pool.query('select * from leads where id = $1', [id])).rows[0];
const historico = async (leadId: number) =>
  (await pool.query(`select * from lead_historico where lead_id = $1 and tipo = 'recebida_nao_atendida'`, [leadId])).rows;
const avisosSdr = async (unidadeId: number) =>
  (await pool.query(`select * from avisos where unidade_id = $1 and papel = 'sdr'`, [unidadeId])).rows;
const dessa = (callId: string, tipo: string) => publicados.filter((p) => p.evento.tipo === tipo && p.evento.callId === callId);
/** Publicações que encerram o tratamento da chamada perdida (fila do lead ou aviso dele). */
const sinais = (leadId: number) => publicados.filter((p) => (p.evento.tipo === 'fila' || p.evento.tipo === 'aviso') && p.evento.leadId === leadId).length;
const esperar = (ms = 150) => new Promise((r) => setTimeout(r, ms));

/** O lead liga para a unidade e a oferta aparece no discador. */
async function ofertar(un: Unidade, l: Lead): Promise<string> {
  const callId = `perd-${++seq}`;
  eventos.emit('incoming', { sessionId: un.sessao, id: callId, peer: `${l.telefone}@s.whatsapp.net`, video: false, offeredAt: Date.now() });
  await ate(() => dessa(callId, 'recebida').length > 0);
  return callId;
}

/** Espera o histórico da não atendida e, por até 1 s, o fim do tratamento (as asserções dizem o que faltou). */
async function aposPerder(l: Lead, historicoAntes: number, sinaisAntes: number): Promise<void> {
  await ate(async () => (await historico(l.id)).length === historicoAntes + 1);
  await ate(() => sinais(l.id) > sinaisAntes, 1000).catch(() => undefined);
}

/** Chamada do lead que toca e acaba sem ninguém atender no discador (`call-ended` com a oferta aberta). */
async function perder(un: Unidade, l: Lead, reason = 'user_ended'): Promise<void> {
  const h = (await historico(l.id)).length;
  const s = sinais(l.id);
  const callId = await ofertar(un, l);
  eventos.emit('call-ended', { sessionId: un.sessao, id: callId, owner: null, reason, endedAt: Date.now() });
  await aposPerder(l, h, s);
}

beforeAll(async () => {
  astra = new AstraFalso();
  eventos = new EmissorFalso();
  ({ app, pool, fechar } = await appDeTeste({ astra, eventos, relogio: () => new Date(agora) }));
  naoAtendeu = (await pool.query(`select id from motivos where nome = 'Não atendeu'`)).rows[0].id;
  const original = app.tempoReal.publicar;
  app.tempoReal.publicar = (alvo, evento) => {
    publicados.push({ alvo, evento });
    original(alvo, evento);
  };
});
afterAll(async () => { await fechar(); });
beforeEach(() => {
  em(z('15:00'));
  astra.erros = {};
  astra.retornos = {};
});

describe('sinal de "atendida no celular" do motor (AstraCalls v1.1.6)', () => {
  it('não há sinal confiável: nenhum evento conta como atendida no celular', () => {
    expect(MOTOR_DETECTA_ATENDIMENTO_NO_CELULAR).toBe(false);
    for (const ev of [{ owner: null, reason: 'accepted_elsewhere' }, { owner: null, reason: 'user_ended' }, { owner: 'sip:201' }, {}]) {
      expect(atendidaNoCelular(ev)).toBe(false);
    }
  });

  it('fim com reason "accepted_elsewhere" também vira retorno (o motor nem sempre manda esse motivo)', async () => {
    const un = await unidade();
    const l = await lead(un);
    await perder(un, l, 'accepted_elsewhere');
    expect((await leadDb(l.id)).retorno_recebida_em?.toISOString()).toBe(iso('15:05'));
  });
});

describe('chamada recebida e não atendida no discador', () => {
  it('lead aberto acima do limite: retorno 5 min depois, próximo da automática, histórico, e entra na fila manual agora', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const l = await lead(un);
    await perder(un, l);
    const d = await leadDb(l.id);
    expect(d.retorno_recebida_em?.toISOString()).toBe(iso('15:05'));
    expect(d.proximo_contato.toISOString()).toBe(iso('15:00'));
    expect(d.tentativas).toBe(5);
    expect(await historico(l.id)).toHaveLength(1);
    expect(await situacao(s)).toMatchObject({ bloqueio: null, proxima: { leadId: l.id, tipo: 'recebida', liberadoEm: iso('15:05') } });
    expect(publicados.some((p) => p.evento.tipo === 'fila' && p.evento.leadId === l.id && p.alvo.unidadeId === un.id)).toBe(true);
  });

  it('três chamadas perdidas seguidas geram um único retorno, liberado 5 min depois da primeira', async () => {
    const un = await unidade();
    const l = await lead(un);
    await perder(un, l);
    em(z('15:01'));
    await perder(un, l);
    em(z('15:03'));
    await perder(un, l);
    expect((await leadDb(l.id)).retorno_recebida_em?.toISOString()).toBe(iso('15:05'));
    expect(await historico(l.id)).toHaveLength(3);
  });

  it('às 15:05 a chamada perdida passa à frente de um retorno vencido às 14:00', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const ret = await lead(un, { estado: 'aguardando_retorno', retorno_agendado: true, tentativas: 1, proximo_contato: iso('14:00') });
    const l = await lead(un);
    await perder(un, l);
    em(z('15:04'));
    expect((await situacao(s)).proxima).toMatchObject({ leadId: ret.id, tipo: 'retorno' });
    em(z('15:05'));
    expect((await situacao(s)).proxima).toMatchObject({ leadId: l.id, tipo: 'recebida', liberadoEm: iso('15:05') });
    // O retorno vencido não muda de hora por causa da chamada de outro lead.
    expect((await leadDb(ret.id)).proximo_contato.toISOString()).toBe(iso('14:00'));
  });

  it('ligação automática do retorno: apaga a chamada perdida; "Não atendeu" começa uma sequência nova (nova tentativa em 30 min)', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const l = await lead(un);
    await perder(un, l);
    em(z('15:05'));
    const r = await post('/api/ligacoes', s.cookie, { leadId: l.id, automatica: true });
    expect(r.statusCode).toBe(200);
    expect((await leadDb(l.id)).retorno_recebida_em).toBeNull();
    expect((await post(`/api/ligacoes/${r.json().ligacaoId}/resultado`, s.cookie, { motivoId: naoAtendeu })).statusCode).toBe(200);
    expect(await leadDb(l.id)).toMatchObject({ tentativas: 6, nao_atendidas: 1 });
    expect((await situacao(s)).proxima).toMatchObject({ leadId: l.id, tipo: 'tentativa', liberadoEm: iso('15:35') });
  });

  it('lead que saiu da automática por falha técnica volta a ela com a chamada perdida', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const l = await lead(un, { auto_falhas: 2, auto_desligado: true, proximo_contato: iso('14:00') });
    await perder(un, l);
    const d = await leadDb(l.id);
    expect(d).toMatchObject({ auto_falhas: 0, auto_desligado: false, auto_adiado_ate: null });
    expect(d.retorno_recebida_em?.toISOString()).toBe(iso('15:05'));
    // Próximo contato já vencido não é empurrado para frente.
    expect(d.proximo_contato.toISOString()).toBe(iso('14:00'));
    em(z('15:05'));
    expect((await situacao(s)).proxima).toMatchObject({ leadId: l.id, tipo: 'recebida' });
  });

  it('adiamento por falha técnica pendente é limpo pela chamada perdida', async () => {
    const un = await unidade();
    const l = await lead(un, { auto_falhas: 1, auto_adiado_ate: iso('15:30') });
    await perder(un, l);
    expect(await leadDb(l.id)).toMatchObject({ auto_falhas: 0, auto_adiado_ate: null, auto_desligado: false });
  });

  it.each(['marcou', 'perdido'])('lead %s: sem retorno, só o histórico e um aviso aos SDRs da unidade', async (estado) => {
    const un = await unidade();
    const l = await lead(un, { estado, proximo_contato: null });
    await perder(un, l);
    const d = await leadDb(l.id);
    expect(d.retorno_recebida_em).toBeNull();
    expect(d.estado).toBe(estado);
    expect(await historico(l.id)).toHaveLength(1);
    const avisos = await avisosSdr(un.id);
    expect(avisos).toHaveLength(1);
    expect(avisos[0].texto).toBe(`${l.nome} ligou e não foi atendido no discador`);
    expect(avisos[0].criado_em.toISOString()).toBe(iso('15:00'));
    const pub = publicados.filter((p) => p.evento.tipo === 'aviso' && p.evento.leadId === l.id);
    expect(pub).toHaveLength(1);
    expect(pub[0]!.alvo).toEqual({ unidadeId: un.id });
    expect(pub[0]!.evento).toMatchObject({ texto: `${l.nome} ligou e não foi atendido no discador`, unidadeId: un.id });
  });

});

describe('chamada que passa de 90 s (Ruling 25: atendida no celular da clínica)', () => {
  const espera = async (cond: () => boolean | Promise<boolean>) => {
    const fim = Date.now() + 3000;
    while (Date.now() < fim && !(await cond())) await new Promise((r) => setImmediate(r));
    return cond();
  };

  /** Toca e deixa passar os 90 s (relógios falsos só para setTimeout). */
  async function tocarAlem90s(un: Unidade, l: Lead, alem = 0): Promise<string> {
    const callId = `perd-${++seq}`;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      eventos.emit('incoming', { sessionId: un.sessao, id: callId, peer: `${l.telefone}@s.whatsapp.net`, video: false, offeredAt: Date.now() });
      expect(await espera(() => dessa(callId, 'recebida').length > 0)).toBe(true);
      vi.advanceTimersByTime(VALIDADE_OFERTA_MS + 1);
      expect(await espera(() => dessa(callId, 'recebida-encerrada').length > 0)).toBe(true);
      if (alem) vi.advanceTimersByTime(alem);
    } finally {
      vi.useRealTimers();
    }
    return callId;
  }

  it.each(['em_contato', 'marcou'])('lead %s: aos 90 s para de tocar sem retorno; o fim depois = atendida: só histórico', async (estado) => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const l = await lead(un, estado === 'marcou' ? { estado, proximo_contato: null } : {});
    const callId = await tocarAlem90s(un, l);
    expect((await situacao(s)).bloqueio).toBeNull();
    expect((await post(`/api/recebidas/${callId}/atender`, s.cookie)).statusCode).toBe(409);
    await esperar();
    expect(await historico(l.id)).toHaveLength(0);
    expect((await leadDb(l.id)).retorno_recebida_em).toBeNull();

    em(z('15:20'));
    eventos.emit('call-ended', { sessionId: un.sessao, id: callId, owner: null, reason: 'user_ended', endedAt: Date.now() });
    await ate(async () => (await historico(l.id)).length === 1);
    await esperar();
    expect((await historico(l.id))[0].texto).toBe('Ligação recebida, atendida fora do discador (passou de 90 s)');
    const d = await leadDb(l.id);
    expect(d.retorno_recebida_em).toBeNull();
    expect(d.proximo_contato?.toISOString() ?? null).toBe(estado === 'marcou' ? null : iso('17:00'));
    expect(await avisosSdr(un.id)).toHaveLength(0);
    expect(sinais(l.id)).toBe(0);
    expect(dessa(callId, 'recebida-encerrada')).toHaveLength(1);
  });

  it('sem fim do motor: depois do limite, só histórico e a chamada sai da memória', async () => {
    const un = await unidade();
    const l = await lead(un);
    const callId = await tocarAlem90s(un, l, LIMITE_VIGIA_MS);
    await ate(async () => (await historico(l.id)).length === 1);
    expect((await historico(l.id))[0].texto).toBe('Ligação recebida sem fim informado pelo motor; tratada como atendida fora do discador');
    eventos.emit('call-ended', { sessionId: un.sessao, id: callId, owner: null, reason: 'user_ended', endedAt: Date.now() });
    await esperar();
    expect(await historico(l.id)).toHaveLength(1);
    expect((await leadDb(l.id)).retorno_recebida_em).toBeNull();
  });
});

describe('chamada perdida de quem já está falando com a clínica', () => {
  const ligacao = async (leadId: number, un: Unidade, s: Sdr, c: Record<string, unknown>) => {
    const campos = { lead_id: leadId, unidade_id: un.id, sdr_id: s.id, direcao: 'saida', ...c };
    const ks = Object.keys(campos);
    const { rows } = await pool.query(
      `insert into ligacoes (${ks.join(',')}) values (${ks.map((_, i) => `$${i + 1}`).join(',')}) returning id`, Object.values(campos));
    return rows[0].id as number;
  };

  it('ligação aberta que começou antes da oferta: sem retorno', async () => {
    const un = await unidade();
    const s = await sdr(un);
    const l = await lead(un);
    await ligacao(l.id, un, s, { iniciada_em: iso('14:58'), atendida_em: iso('14:58') });
    await perder(un, l);
    expect((await leadDb(l.id)).retorno_recebida_em).toBeNull();
    expect(await historico(l.id)).toHaveLength(1);
  });

  it('lead marcou com ligação aberta: sem aviso de "não foi atendido"', async () => {
    const un = await unidade();
    const s = await sdr(un);
    const l = await lead(un, { estado: 'marcou', proximo_contato: null });
    await ligacao(l.id, un, s, { iniciada_em: iso('14:58') });
    await perder(un, l);
    expect(await avisosSdr(un.id)).toHaveLength(0);
  });

  it('ligação atendida depois da oferta (a SDR ligou e o lead atendeu): sem retorno', async () => {
    const un = await unidade();
    const s = await sdr(un);
    const l = await lead(un);
    const h = (await historico(l.id)).length;
    const callId = await ofertar(un, l);
    em(z('15:01'));
    await ligacao(l.id, un, s, { iniciada_em: iso('15:00'), atendida_em: iso('15:01'), encerrada_em: iso('15:01') });
    eventos.emit('call-ended', { sessionId: un.sessao, id: callId, owner: null, reason: 'user_ended', endedAt: Date.now() });
    await aposPerder(l, h, 0);
    expect((await leadDb(l.id)).retorno_recebida_em).toBeNull();
  });

  it('ligação atendida antes da oferta e já encerrada, com resultado pendente: ainda vira retorno', async () => {
    const un = await unidade();
    const s = await sdr(un);
    const l = await lead(un);
    await ligacao(l.id, un, s, { iniciada_em: iso('14:50'), atendida_em: iso('14:50'), encerrada_em: iso('14:55') });
    await pool.query('update leads set travado_por = $2 where id = $1', [l.id, s.id]);
    await perder(un, l);
    expect((await leadDb(l.id)).retorno_recebida_em?.toISOString()).toBe(iso('15:05'));
  });
});

describe('a chamada perdida é apagada quando o lead muda de unidade, é perdido ou reaberto', () => {
  const comRetorno = (extra: Record<string, unknown> = {}) => ({ retorno_recebida_em: iso('15:05'), proximo_contato: iso('15:00'), ...extra });

  it('transferido para outra unidade', async () => {
    const un = await unidade();
    const outra = await unidade();
    const l = await lead(un, comRetorno());
    const gid = await criarUsuario(pool, { login: `gestor-perdida-${++seq}`, senha: 'x', papel: 'gestor' });
    const cookie = `ligar_sessao=${await criarSessao(pool, gid, agora)}`;
    expect((await post(`/api/leads/${l.id}/transferir`, cookie, { unidadeId: outra.id })).statusCode).toBe(200);
    expect(await leadDb(l.id)).toMatchObject({ unidade_id: outra.id, retorno_recebida_em: null });
  });

  it('encerrado sem ligação', async () => {
    const un = await unidade();
    const s = await sdr(un);
    const l = await lead(un, comRetorno({ telefone: null, telefone_chave: null, lid: `9${++seq}@lid` }));
    expect((await post(`/api/leads/${l.id}/encerrar-sem-ligacao`, s.cookie, { motivo: 'telefone_nao_identificado' })).statusCode).toBe(200);
    expect(await leadDb(l.id)).toMatchObject({ estado: 'perdido', retorno_recebida_em: null });
  });

  it('resultado que perde o lead (e a correção do gestor que o perde)', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const l = await lead(un);
    const semWa = (await pool.query(`select id from motivos where nome = 'Número sem WhatsApp'`)).rows[0].id;
    // Chamada perdida enquanto o resultado da ligação está pendente: o retorno fica.
    const r = await post('/api/ligacoes', s.cookie, { leadId: l.id });
    expect(r.statusCode).toBe(200);
    const fim = await app.inject({ method: 'DELETE', url: `/api/ligacoes/${r.json().ligacaoId}`, headers: { ...JSON_CT, cookie: s.cookie }, payload: {} });
    expect(fim.statusCode, fim.body).toBe(200);
    await perder(un, l);
    expect((await leadDb(l.id)).retorno_recebida_em).not.toBeNull();
    expect((await post(`/api/ligacoes/${r.json().ligacaoId}/resultado`, s.cookie, { motivoId: semWa })).statusCode).toBe(200);
    expect(await leadDb(l.id)).toMatchObject({ estado: 'perdido', retorno_recebida_em: null });

    // Correção: o gestor muda para "Não atendeu" (reabre), entra uma chamada perdida e ele corrige para a perda.
    const gid = await criarUsuario(pool, { login: `gestor-perdida-${++seq}`, senha: 'x', papel: 'gestor' });
    const cookie = `ligar_sessao=${await criarSessao(pool, gid, agora)}`;
    const corrigir = (motivoId: number) => app.inject({
      method: 'PUT', url: `/api/ligacoes/${r.json().ligacaoId}/resultado`, headers: { ...JSON_CT, cookie }, payload: { motivoId } });
    expect((await corrigir(naoAtendeu)).statusCode).toBe(200);
    await pool.query('update leads set retorno_recebida_em = $2 where id = $1', [l.id, iso('15:05')]);
    expect((await corrigir(semWa)).statusCode).toBe(200);
    expect(await leadDb(l.id)).toMatchObject({ estado: 'perdido', retorno_recebida_em: null });
  });

  it('lead perdido reaberto por mensagem nova', async () => {
    const un = await unidade();
    const l = await lead(un, comRetorno({ estado: 'perdido', proximo_contato: null }));
    const slug = (await pool.query('select slug from unidades where id = $1', [un.id])).rows[0].slug as string;
    const ue = (await unidadePorSlug(pool, slug))!;
    const r = await processarMensagem({ pool, astra, relogio: () => new Date(agora), tempoReal: app.tempoReal }, ue, {
      id: `MSG-perdida-${++seq}`, chat: `${l.telefone}@s.whatsapp.net`, sender: `${l.telefone}@s.whatsapp.net`, fromMe: false,
      isGroup: false, pushName: 'X', timestamp: 0, type: 'text', text: 'oi', referral: { source: 'anuncio' },
    } as DadosMensagem);
    expect(r).toBe('reaberto');
    expect(await leadDb(l.id)).toMatchObject({ estado: 'novo', retorno_recebida_em: null });
  });
});

describe('chamada atendida (no discador ou fora dele)', () => {
  it('incoming-claimed por quem não é do discador (ramal SIP): histórico, sem retorno', async () => {
    const un = await unidade();
    const l = await lead(un);
    const h = (await historico(l.id)).length;
    const callId = await ofertar(un, l);
    eventos.emit('incoming-claimed', { sessionId: un.sessao, id: callId, owner: 'sip:201' });
    await ate(async () => (await historico(l.id)).length === h + 1);
    eventos.emit('call-ended', { sessionId: un.sessao, id: callId, owner: 'sip:201', reason: 'user_ended', endedAt: Date.now() });
    await esperar();
    const d = await leadDb(l.id);
    expect(d.retorno_recebida_em).toBeNull();
    expect(d.proximo_contato.toISOString()).toBe(iso('17:00'));
    expect(await avisosSdr(un.id)).toHaveLength(0);
  });

  it('recebida atendida no discador apaga a chamada perdida que esperava retorno', async () => {
    const un = await unidade();
    const s = await sdr(un);
    const l = await lead(un);
    await perder(un, l);
    expect((await leadDb(l.id)).retorno_recebida_em).not.toBeNull();
    em(z('15:02'));
    const callId = await ofertar(un, l);
    expect((await post(`/api/recebidas/${callId}/atender`, s.cookie)).statusCode).toBe(200);
    expect((await leadDb(l.id)).retorno_recebida_em).toBeNull();
  });
});
