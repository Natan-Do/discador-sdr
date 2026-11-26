import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AstraFalso, EmissorFalso, appDeTeste, criarUsuario } from './ajuda/falsos.js';
import { ate } from './ajuda/esperar.js';
import type pg from 'pg';
import type { Pool } from '../server/db/pool.js';
import { criarSessao } from '../server/auth/sessao.js';
import { ErroAstra } from '../server/astra/porta.js';
import { ErroHttp } from '../server/auth/guarda.js';

// Quarta 25/11/2026, 12:00 em São Paulo.
const z = (hm: string, dia = '25') => new Date(`2026-11-${dia}T${hm}:00Z`);
const iso = (hm: string, dia = '25') => z(hm, dia).toISOString();

let app: FastifyInstance;
let pool: Pool;
let fechar: () => Promise<void>;
let astra: AstraFalso;
let eventos: EmissorFalso;
let agora = z('15:00');
let gestor: { id: number; cookie: string };
let naoAtendeu: number;
const publicados: { alvo: { usuarioId?: number; unidadeId?: number; papel?: string }; evento: { tipo: string; [k: string]: any } }[] = [];

const JSON_CT = { 'content-type': 'application/json' };
const em = (d: Date) => { agora = new Date(d); };
let seq = 0;

type Unidade = { id: number; sessao: string; nome: string };
type Sdr = { id: number; cookie: string; cookie2: string };

/** Cada teste tem a sua unidade: a fila automática é da unidade inteira. */
async function unidade(): Promise<Unidade> {
  const n = ++seq;
  const sessao = `sess-auto-${n}`;
  const nome = `Unidade ${n}`;
  const { rows } = await pool.query(
    `insert into unidades (nome, slug, sessao_wa, horario, webhook_segredo, wa_conectado)
     select $1, $2, $3, horario, 'segredo', true from unidades where slug = 'sbc' returning id`,
    [nome, `auto-${n}`, sessao]);
  return { id: rows[0].id, sessao, nome };
}

const tel = () => `55119${String(30000000 + ++seq).padStart(8, '0')}`;

/** Lead novo que mandou mensagem às 14:57 (liberado às 15:02), salvo o que `extra` mudar. */
async function lead(un: Unidade, extra: Record<string, unknown> = {}): Promise<number> {
  const t = tel();
  const campos = { unidade_id: un.id, telefone: t, telefone_chave: t.slice(0, 4) + t.slice(-8), nome: `Pessoa ${t.slice(-4)}`,
    origem: 'formulario', entrada_em: iso('14:57'), ultima_mensagem_em: iso('14:57'), ...extra };
  const ks = Object.keys(campos);
  const { rows } = await pool.query(
    `insert into leads (${ks.join(',')}) values (${ks.map((_, i) => `$${i + 1}`).join(',')}) returning id`, Object.values(campos));
  return rows[0].id;
}

async function sdr(un: Unidade): Promise<Sdr> {
  const id = await criarUsuario(pool, { login: `sdr-auto-${++seq}`, senha: 'x', unidadeId: un.id });
  return {
    id,
    cookie: `ligar_sessao=${await criarSessao(pool, id, agora)}`,
    cookie2: `ligar_sessao=${await criarSessao(pool, id, agora)}`,
  };
}

const post = (url: string, cookie: string, payload: object = {}) =>
  app.inject({ method: 'POST', url, headers: { ...JSON_CT, cookie }, payload });
const comecar = (s: Sdr) => post('/api/atendimento/comecar', s.cookie);
/** SDR que já clicou em "Começar atendimento". */
async function sdrAtendendo(un: Unidade): Promise<Sdr> {
  const s = await sdr(un);
  expect((await comecar(s)).statusCode).toBe(200);
  return s;
}
const situacao = (cookie: string) => app.inject({ method: 'GET', url: '/api/automatica', headers: { cookie } });
const ligar = (cookie: string, corpo: Record<string, unknown>) => post('/api/ligacoes', cookie, corpo);
const ligarAuto = (cookie: string, leadId: number) => ligar(cookie, { leadId, automatica: true });
const resultado = (cookie: string, ligacaoId: number, corpo: object) => post(`/api/ligacoes/${ligacaoId}/resultado`, cookie, corpo);

const leadDb = async (id: number) => (await pool.query('select * from leads where id = $1', [id])).rows[0];
const ligacoesDo = async (leadId: number) => (await pool.query('select * from ligacoes where lead_id = $1 order by id', [leadId])).rows;
const avisosGestor = async (trecho: string) =>
  (await pool.query(`select * from avisos where papel = 'gestor' and texto like '%' || $1 || '%'`, [trecho])).rows;

/** Atrasa o `checarNumero` (as requisições passam da conferência inicial antes de qualquer transação). */
function atrasarChecagem(ms = 80): () => void {
  const checar = astra.checarNumero.bind(astra);
  astra.checarNumero = async (...a) => { await new Promise((r) => setTimeout(r, ms)); return checar(...a); };
  return () => { delete (astra as { checarNumero?: unknown }).checarNumero; };
}

beforeAll(async () => {
  astra = new AstraFalso();
  eventos = new EmissorFalso();
  ({ app, pool, fechar } = await appDeTeste({ astra, eventos, relogio: () => new Date(agora) }));
  const gid = await criarUsuario(pool, { login: 'chefe-auto', senha: 'x', papel: 'gestor' });
  gestor = { id: gid, cookie: `ligar_sessao=${await criarSessao(pool, gid, agora)}` };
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

describe('GET /api/automatica', () => {
  it('sem começar atendimento: bloqueado, com a próxima e o relógio do servidor; depois de começar, livre; só consulta', async () => {
    const un = await unidade();
    const s = await sdr(un);
    const l = await lead(un);
    const r = await situacao(s.cookie);
    expect(r.statusCode).toBe(200);
    const nome = (await leadDb(l)).nome;
    expect(r.json()).toEqual({
      agora: '2026-11-25T15:00:00.000Z',
      bloqueio: 'sem_atendimento',
      proxima: { leadId: l, nome, telefoneFormatado: expect.stringMatching(/^\(11\) 9/), tipo: 'novo', liberadoEm: '2026-11-25T15:02:00.000Z' },
    });
    await comecar(s);
    const antes = await leadDb(l);
    expect((await situacao(s.cookie)).json()).toMatchObject({ bloqueio: null, proxima: { leadId: l } });
    expect((await situacao(s.cookie2)).json()).toMatchObject({ bloqueio: null, proxima: { leadId: l } });
    expect(await leadDb(l)).toEqual(antes);
    expect(antes.travado_por).toBeNull();
  });

  it('sem nenhum lead elegível: proxima null', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    await lead(un, { ultima_mensagem_em: null, origem: 'avulso' });
    expect((await situacao(s.cookie)).json()).toEqual({ agora: '2026-11-25T15:00:00.000Z', bloqueio: null, proxima: null });
  });

  it('pausado', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    await lead(un);
    expect((await post('/api/pausa', s.cookie, { motivo: 'almoco' })).statusCode).toBe(200);
    expect((await situacao(s.cookie)).json().bloqueio).toBe('pausado');
    await post('/api/pausa/voltar', s.cookie);
    expect((await situacao(s.cookie)).json().bloqueio).toBeNull();
  });

  it('em ligação e depois resultado pendente', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const outro = await lead(un, { ultima_mensagem_em: null });
    await lead(un);
    const { rows } = await pool.query(
      `insert into ligacoes (lead_id, unidade_id, sdr_id, direcao, iniciada_em) values ($1,$2,$3,'saida',$4) returning id`,
      [outro, un.id, s.id, agora]);
    expect((await situacao(s.cookie)).json().bloqueio).toBe('em_ligacao');
    await pool.query('update ligacoes set encerrada_em = $2 where id = $1', [rows[0].id, agora]);
    expect((await situacao(s.cookie)).json().bloqueio).toBe('resultado_pendente');
  });

  it('ligação recebida de lead da unidade tocando; ao terminar, livre', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    await lead(un);
    const quem = await leadDb(await lead(un, { ultima_mensagem_em: null }));
    eventos.emit('incoming', { sessionId: un.sessao, id: `in-auto-${un.id}`, peer: `${quem.telefone}@s.whatsapp.net` });
    await ate(async () => (await situacao(s.cookie)).json().bloqueio === 'tocando');
    eventos.emit('call-ended', { id: `in-auto-${un.id}`, reason: 'x' });
    await ate(async () => (await situacao(s.cookie)).json().bloqueio === null);
  });

  it('WhatsApp da unidade desconectado (ou desconhecido)', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    await lead(un);
    await pool.query('update unidades set wa_conectado = false where id = $1', [un.id]);
    expect((await situacao(s.cookie)).json().bloqueio).toBe('whatsapp');
    await pool.query('update unidades set wa_conectado = null where id = $1', [un.id]);
    expect((await situacao(s.cookie)).json().bloqueio).toBe('whatsapp');
  });

  it('marcado como conectado mas sem sessão do motor: bloqueado por WhatsApp (o POST daria 409 sempre)', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const l = await lead(un);
    await pool.query('update unidades set sessao_wa = null where id = $1', [un.id]);
    expect((await situacao(s.cookie)).json().bloqueio).toBe('whatsapp');
    em(z('15:02'));
    const r = await ligarAuto(s.cookie, l);
    expect(r.statusCode).toBe(409);
    expect(r.json().automatica).toBe('whatsapp');
  });

  it('fora do horário (domingo)', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    await lead(un);
    em(z('15:00', '29'));
    expect((await situacao(s.cookie)).json()).toMatchObject({ bloqueio: 'fora_do_horario', agora: iso('15:00', '29') });
  });

  it('vale o primeiro bloqueio da ordem', async () => {
    const un = await unidade();
    const s = await sdr(un);
    await pool.query('update unidades set wa_conectado = false where id = $1', [un.id]);
    em(z('15:00', '29'));
    expect((await situacao(s.cookie)).json().bloqueio).toBe('sem_atendimento');
    await comecar(s);
    await post('/api/pausa', s.cookie, { motivo: 'banheiro' });
    expect((await situacao(s.cookie)).json().bloqueio).toBe('pausado');
  });

  it('gestor → 403', async () => {
    expect((await situacao(gestor.cookie)).statusCode).toBe(403);
  });
});

describe('POST /api/ligacoes com automatica', () => {
  it('antes da liberação → 409 nao_liberado sem chamar o motor; na hora → 200 e ligação marcada como automática', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const l = await lead(un);
    const antes = astra.de('ligar').length;
    em(z('15:01'));
    const r1 = await ligarAuto(s.cookie, l);
    expect(r1.statusCode).toBe(409);
    expect(r1.json()).toMatchObject({ automatica: 'nao_liberado' });
    expect(astra.de('ligar').length).toBe(antes);
    em(z('15:02'));
    const r2 = await ligarAuto(s.cookie, l);
    expect(r2.statusCode).toBe(200);
    const [lg] = await ligacoesDo(l);
    expect(lg).toMatchObject({ id: r2.json().ligacaoId, automatica: true, sdr_id: s.id });
    expect(await leadDb(l)).toMatchObject({ tentativas: 1, travado_por: s.id, estado: 'em_contato' });
  });

  it('bloqueado → 409 com o bloqueio', async () => {
    const un = await unidade();
    const s = await sdr(un);
    const l = await lead(un);
    em(z('15:02'));
    const r = await ligarAuto(s.cookie, l);
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ erro: 'Ligação automática bloqueada', automatica: 'sem_atendimento' });
    expect(await ligacoesDo(l)).toEqual([]);
  });

  it('ligação manual antes dos 5 minutos continua possível', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const l = await lead(un);
    const r = await ligar(s.cookie, { leadId: l });
    expect(r.statusCode).toBe(200);
    expect((await ligacoesDo(l))[0].automatica).toBe(false);
  });

  it('só o próximo da fila automática: o retorno vencido passa à frente do lead novo', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const novo = await lead(un);
    const ret = await lead(un, { estado: 'aguardando_retorno', retorno_agendado: true, proximo_contato: iso('14:00'), tentativas: 1 });
    em(z('15:02'));
    expect((await situacao(s.cookie)).json().proxima).toMatchObject({ leadId: ret, tipo: 'retorno', liberadoEm: iso('14:00') });
    const r = await ligarAuto(s.cookie, novo);
    expect(r.statusCode).toBe(409);
    expect(r.json().automatica).toBe('nao_liberado');
    expect((await ligarAuto(s.cookie, ret)).statusCode).toBe(200);
  });

  it('duas abas do mesmo SDR contando o mesmo lead: uma ligação só', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const l = await lead(un);
    em(z('15:02'));
    const antes = astra.de('ligar').length;
    const restaurar = atrasarChecagem();
    try {
      const rs = await Promise.all([ligarAuto(s.cookie, l), ligarAuto(s.cookie2, l)]);
      expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect(rs.find((r) => r.statusCode === 409)!.json().automatica).toBe('nao_liberado');
    } finally {
      restaurar();
    }
    expect(astra.de('ligar').length).toBe(antes + 1);
    expect(await ligacoesDo(l)).toHaveLength(1);
  });

  it('dois SDRs da unidade contando o mesmo lead: uma ligação só', async () => {
    const un = await unidade();
    const a = await sdrAtendendo(un);
    const b = await sdrAtendendo(un);
    const l = await lead(un);
    em(z('15:02'));
    const antes = astra.de('ligar').length;
    const restaurar = atrasarChecagem();
    try {
      const rs = await Promise.all([ligarAuto(a.cookie, l), ligarAuto(b.cookie, l)]);
      expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect(rs.find((r) => r.statusCode === 409)!.json().automatica).toBe('nao_liberado');
    } finally {
      restaurar();
    }
    expect(astra.de('ligar').length).toBe(antes + 1);
    expect(await ligacoesDo(l)).toHaveLength(1);
  });

  it('lead trabalhado por outro SDR depois da consulta → 409 e não disca de novo', async () => {
    const un = await unidade();
    const a = await sdrAtendendo(un);
    const b = await sdr(un);
    const x = await lead(un);
    em(z('15:02'));
    expect((await situacao(a.cookie)).json().proxima.leadId).toBe(x);
    const antes = astra.de('ligar').length;
    const rb = await ligar(b.cookie, { leadId: x });
    expect(rb.statusCode).toBe(200);
    expect((await resultado(b.cookie, rb.json().ligacaoId, { motivoId: naoAtendeu })).statusCode).toBe(200);
    const ra = await ligarAuto(a.cookie, x);
    expect(ra.statusCode).toBe(409);
    expect(ra.json().automatica).toBe('nao_liberado');
    expect(astra.de('ligar').length).toBe(antes + 1);
  });

  it('lead trabalhado por outro SDR durante o pedido (depois da conferência inicial) → 409 na transação', async () => {
    const un = await unidade();
    const a = await sdrAtendendo(un);
    const b = await sdr(un);
    const x = await lead(un);
    em(z('15:02'));
    // Prende o checarNumero do pedido de A até B ligar e salvar "Não atendeu".
    let soltar!: () => void;
    const preso = new Promise<void>((r) => { soltar = r; });
    const checar = astra.checarNumero.bind(astra);
    let primeira = true;
    astra.checarNumero = async (...args) => {
      const r = await checar(...args);
      if (primeira) { primeira = false; await preso; }
      return r;
    };
    const antes = astra.de('ligar').length;
    try {
      const pa = ligarAuto(a.cookie, x);
      await ate(() => !primeira);
      const rb = await ligar(b.cookie, { leadId: x });
      expect(rb.statusCode).toBe(200);
      expect((await resultado(b.cookie, rb.json().ligacaoId, { motivoId: naoAtendeu })).statusCode).toBe(200);
      soltar();
      const ra = await pa;
      expect(ra.statusCode).toBe(409);
      expect(ra.json().automatica).toBe('nao_liberado');
    } finally {
      soltar();
      delete (astra as { checarNumero?: unknown }).checarNumero;
    }
    expect(astra.de('ligar').length).toBe(antes + 1);
    expect(await ligacoesDo(x)).toHaveLength(1);
    expect(await leadDb(x)).toMatchObject({ travado_por: null, tentativas: 1, auto_falhas: 0 });
  });

  it('4 ligações seguidas sem resposta: a nova tentativa sai da automática (continua na fila); o total de ligações não conta; retorno agendado não tem limite', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const t = await lead(un, { estado: 'em_contato', tentativas: 4, nao_atendidas: 4, proximo_contato: iso('14:00') });
    expect((await situacao(s.cookie)).json().proxima).toBeNull();
    const fila = await app.inject({ method: 'GET', url: '/api/fila', headers: { cookie: s.cookie } });
    expect(fila.json().itens.map((i: { id: number }) => i.id)).toContain(t);
    const muitas = await lead(un, { estado: 'em_contato', tentativas: 9, nao_atendidas: 1, proximo_contato: iso('14:30') });
    expect((await situacao(s.cookie)).json().proxima).toMatchObject({ leadId: muitas, tipo: 'tentativa' });
    await pool.query('update leads set nao_atendidas = 4 where id = $1', [muitas]);
    const r = await lead(un, { estado: 'aguardando_retorno', retorno_agendado: true, tentativas: 5, nao_atendidas: 3, proximo_contato: iso('14:00') });
    expect((await situacao(s.cookie)).json().proxima).toMatchObject({ leadId: r, tipo: 'retorno' });
  });

  it('falha técnica: adia 5 min; na segunda, sai da automática e avisa o gestor; ligação que inicia zera tudo', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const x = await lead(un);
    // Nova tentativa liberada às 15:07, como o adiamento de X: empata e o lead novo vem antes.
    const y = await lead(un, { estado: 'em_contato', tentativas: 1, proximo_contato: iso('15:07') });
    const nome = (await leadDb(x)).nome;
    astra.erros.ligar = new ErroAstra(502, 'motor fora');
    em(z('15:02'));
    const r1 = await ligarAuto(s.cookie, x);
    expect(r1.statusCode).toBe(502);
    expect(await leadDb(x)).toMatchObject({ auto_falhas: 1, auto_desligado: false, tentativas: 0, travado_por: null });
    expect((await leadDb(x)).auto_adiado_ate.toISOString()).toBe(iso('15:07'));
    expect(await ligacoesDo(x)).toEqual([]);
    expect((await situacao(s.cookie)).json().proxima).toMatchObject({ leadId: x, liberadoEm: iso('15:07') });
    expect((await ligarAuto(s.cookie, x)).json().automatica).toBe('nao_liberado');

    em(z('15:07'));
    const r2 = await ligarAuto(s.cookie, x);
    expect(r2.statusCode).toBe(502);
    expect(await leadDb(x)).toMatchObject({ auto_falhas: 2, auto_desligado: true, auto_adiado_ate: null, tentativas: 0 });
    const avisos = await avisosGestor(nome);
    expect(avisos.map((a) => a.texto)).toEqual(
      [`Ligação automática para ${nome} falhou duas vezes; o lead saiu da discagem automática (${un.nome})`]);
    expect(avisos[0].unidade_id).toBeNull();
    expect(publicados.filter((p) => p.alvo.papel === 'gestor' && p.evento.tipo === 'aviso' && p.evento.texto === avisos[0].texto))
      .toHaveLength(1);
    const hist = (await pool.query(`select texto from lead_historico where lead_id = $1 and tipo = 'automatica' order by id`, [x])).rows;
    expect(hist).toHaveLength(2);
    expect((await situacao(s.cookie)).json().proxima).toMatchObject({ leadId: y, tipo: 'tentativa' });

    astra.erros = {};
    expect((await ligar(s.cookie, { leadId: x })).statusCode).toBe(200);
    expect(await leadDb(x)).toMatchObject({ auto_falhas: 0, auto_adiado_ate: null, auto_desligado: false, retorno_recebida_em: null, tentativas: 1 });
  });

  it('chamada perdida + duas falhas: sai da automática e a chamada perdida é apagada (Ruling 23)', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const x = await lead(un, { estado: 'em_contato', tentativas: 5, proximo_contato: iso('17:00'), retorno_recebida_em: iso('14:59') });
    expect((await situacao(s.cookie)).json().proxima).toMatchObject({ leadId: x, tipo: 'recebida', liberadoEm: iso('14:59') });
    astra.erros.ligar = new ErroAstra(502, 'motor fora');
    expect((await ligarAuto(s.cookie, x)).statusCode).toBe(502);
    expect(await leadDb(x)).toMatchObject({ auto_falhas: 1, auto_desligado: false });
    expect((await leadDb(x)).retorno_recebida_em.toISOString()).toBe(iso('14:59'));
    expect((await situacao(s.cookie)).json().proxima).toMatchObject({ leadId: x, tipo: 'recebida', liberadoEm: iso('15:05') });
    em(z('15:05'));
    expect((await ligarAuto(s.cookie, x)).statusCode).toBe(502);
    expect(await leadDb(x)).toMatchObject({ auto_falhas: 2, auto_desligado: true, retorno_recebida_em: null, auto_adiado_ate: null });
    expect((await situacao(s.cookie)).json().proxima).toBeNull();
  });

  it('falha do motor ao checar o número também conta; erro inesperado conta', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const x = await lead(un);
    em(z('15:02'));
    astra.erros.checarNumero = new ErroAstra(504, 'tempo esgotado');
    expect((await ligarAuto(s.cookie, x)).statusCode).toBe(504);
    expect(await leadDb(x)).toMatchObject({ auto_falhas: 1 });
    const y = await lead(un, { ultima_mensagem_em: iso('14:56') });
    astra.erros = { ligar: new Error('inesperado') };
    expect((await ligarAuto(s.cookie, y)).statusCode).toBe(500);
    expect(await leadDb(y)).toMatchObject({ auto_falhas: 1, travado_por: null });
    expect(await ligacoesDo(y)).toEqual([]);
  });

  it('409 de regra não conta como falha técnica', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const outro = await sdr(un);
    const travado = await lead(un, { travado_por: outro.id });
    em(z('15:02'));
    expect((await ligarAuto(s.cookie, travado)).statusCode).toBe(409);
    expect(await leadDb(travado)).toMatchObject({ auto_falhas: 0, auto_adiado_ate: null });
    const x = await lead(un);
    astra.erros.ligar = new ErroHttp(409, 'Ocupado');
    expect((await ligarAuto(s.cookie, x)).statusCode).toBe(409);
    expect(await leadDb(x)).toMatchObject({ auto_falhas: 0, auto_adiado_ate: null, travado_por: null });
  });

  it('número sem WhatsApp: 422 com a ligação já registrada (abre o resultado); não é falha técnica', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const x = await lead(un);
    em(z('15:02'));
    astra.retornos.checarNumero = { existe: false, telefone: null };
    const antes = astra.de('ligar').length;
    const r = await ligarAuto(s.cookie, x);
    expect(r.statusCode).toBe(422);
    const [lg] = await ligacoesDo(x);
    expect(r.json()).toEqual({ erro: 'Número sem WhatsApp', semWhatsapp: true, leadId: x, ligacaoId: lg.id });
    expect(lg).toMatchObject({ automatica: true, fim_motivo: 'sem_whatsapp' });
    const atual = (await app.inject({ method: 'GET', url: '/api/ligacoes/atual', headers: { cookie: s.cookie } })).json();
    expect(atual).toMatchObject({ id: lg.id, estado: 'encerrada' });
    expect(await leadDb(x)).toMatchObject({ auto_falhas: 0, travado_por: s.id });
    expect(astra.de('ligar').length).toBe(antes);
  });

  it('número sem WhatsApp salvo como "Não atendeu": o lead sai da discagem automática (continua na fila)', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const x = await lead(un);
    em(z('15:02'));
    astra.retornos.checarNumero = { existe: false, telefone: null };
    const r = await ligarAuto(s.cookie, x);
    expect(r.statusCode).toBe(422);
    expect((await resultado(s.cookie, r.json().ligacaoId, { motivoId: naoAtendeu })).statusCode).toBe(200);
    expect(await leadDb(x)).toMatchObject({ estado: 'em_contato', auto_desligado: true, travado_por: null });
    em(z('18:00'));
    expect((await situacao(s.cookie)).json().proxima).toBeNull();
    const fila = await app.inject({ method: 'GET', url: '/api/fila', headers: { cookie: s.cookie } });
    expect(fila.json().itens.map((i: { id: number }) => i.id)).toContain(x);
    // Uma ligação que inicia (manual) o traz de volta.
    astra.retornos = {};
    expect((await ligar(s.cookie, { leadId: x })).statusCode).toBe(200);
    expect(await leadDb(x)).toMatchObject({ auto_desligado: false });
  });

  it('número sem WhatsApp com o lead trabalhado por outro SDR durante o pedido → 409 na transação, nada gravado', async () => {
    const un = await unidade();
    const a = await sdrAtendendo(un);
    const b = await sdr(un);
    const x = await lead(un);
    em(z('15:02'));
    let soltar!: () => void;
    const preso = new Promise<void>((r) => { soltar = r; });
    let primeira = true;
    astra.checarNumero = async (...args) => {
      astra.chamadas.push({ metodo: 'checarNumero', args });
      if (primeira) { primeira = false; await preso; return { existe: false, telefone: null }; }
      return { existe: true, telefone: args[1] };
    };
    try {
      const pa = ligarAuto(a.cookie, x);
      await ate(() => !primeira);
      const rb = await ligar(b.cookie, { leadId: x });
      expect(rb.statusCode).toBe(200);
      expect((await resultado(b.cookie, rb.json().ligacaoId, { motivoId: naoAtendeu })).statusCode).toBe(200);
      soltar();
      const ra = await pa;
      expect(ra.statusCode).toBe(409);
      expect(ra.json().automatica).toBe('nao_liberado');
    } finally {
      soltar();
      delete (astra as { checarNumero?: unknown }).checarNumero;
    }
    expect(await ligacoesDo(x)).toHaveLength(1);
    expect(await leadDb(x)).toMatchObject({ travado_por: null, auto_desligado: false });
  });

  it('duas abas com o motor fora ao checar o número: uma falha só', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const x = await lead(un);
    em(z('15:02'));
    astra.erros.checarNumero = new ErroAstra(502, 'motor fora');
    const restaurar = atrasarChecagem();
    try {
      const rs = await Promise.all([ligarAuto(s.cookie, x), ligarAuto(s.cookie2, x)]);
      expect(rs.map((r) => r.statusCode)).toEqual([502, 502]);
    } finally {
      restaurar();
    }
    expect(await leadDb(x)).toMatchObject({ auto_falhas: 1, auto_desligado: false });
    expect((await leadDb(x)).auto_adiado_ate.toISOString()).toBe(iso('15:07'));
    const hist = (await pool.query(`select texto from lead_historico where lead_id = $1 and tipo = 'automatica'`, [x])).rows;
    expect(hist).toHaveLength(1);
  });

  it('duas abas com o motor fora ao ligar: uma chamada ao motor e uma falha só', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const x = await lead(un);
    em(z('15:02'));
    astra.erros.ligar = new ErroAstra(502, 'motor fora');
    const antes = astra.de('ligar').length;
    const restaurar = atrasarChecagem();
    try {
      const rs = await Promise.all([ligarAuto(s.cookie, x), ligarAuto(s.cookie2, x)]);
      expect(rs.map((r) => r.statusCode).sort()).toEqual([409, 502]);
    } finally {
      restaurar();
    }
    expect(astra.de('ligar').length).toBe(antes + 1);
    expect(await leadDb(x)).toMatchObject({ auto_falhas: 1, auto_desligado: false, travado_por: null });
    expect(await ligacoesDo(x)).toEqual([]);
  });

  it('falha ao gravar a ligação depois que o motor ligou também conta como falha técnica', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const outro = await sdr(un);
    const x = await lead(un);
    const y = await lead(un, { ultima_mensagem_em: null });
    const callId = `repetido-${un.id}`;
    await pool.query(
      `insert into ligacoes (lead_id, unidade_id, sdr_id, direcao, iniciada_em, encerrada_em, resultado_em, call_id)
       values ($1,$2,$3,'saida',$4,$4,$4,$5)`, [y, un.id, outro.id, agora, callId]);
    em(z('15:02'));
    astra.retornos.ligar = { callId };
    const r = await ligarAuto(s.cookie, x);
    expect(r.statusCode).toBe(500);
    expect(astra.de('desligar').some((a) => a[1] === callId)).toBe(true);
    expect(await leadDb(x)).toMatchObject({ auto_falhas: 1, travado_por: null, tentativas: 0 });
    expect((await leadDb(x)).auto_adiado_ate.toISOString()).toBe(iso('15:07'));
    expect(await ligacoesDo(x)).toEqual([]);
  });

  it('409 e 429 do motor não são falha técnica', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const x = await lead(un);
    em(z('15:02'));
    astra.erros.ligar = new ErroAstra(429, 'Limite de ligações simultâneas');
    expect((await ligarAuto(s.cookie, x)).statusCode).toBe(429);
    expect(await leadDb(x)).toMatchObject({ auto_falhas: 0, auto_adiado_ate: null, travado_por: null });
    astra.erros = { checarNumero: new ErroAstra(409, 'ocupado') };
    expect((await ligarAuto(s.cookie, x)).statusCode).toBe(409);
    expect(await leadDb(x)).toMatchObject({ auto_falhas: 0, auto_adiado_ate: null });
  });

  it('401/403 (configuração) e 503 (número da unidade desconectado) não contam contra o lead', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const x = await lead(un);
    em(z('15:02'));
    for (const status of [401, 403, 503]) {
      astra.erros = { ligar: new ErroAstra(status, 'x') };
      await ligarAuto(s.cookie, x);
      astra.erros = { checarNumero: new ErroAstra(status, 'x') };
      await ligarAuto(s.cookie, x);
    }
    expect(astra.de('ligar').length).toBeGreaterThan(0);
    expect(await leadDb(x)).toMatchObject({ auto_falhas: 0, auto_adiado_ate: null, auto_desligado: false, travado_por: null });
    expect(await avisosGestor((await leadDb(x)).nome)).toEqual([]);
  });

  it('4xx persistente do motor (400, 404, 422) conta como falha do lead: na segunda, sai da automática e a fila segue', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const x = await lead(un);
    const y = await lead(un, { ultima_mensagem_em: iso('14:56') });
    em(z('15:02'));
    expect((await situacao(s.cookie)).json().proxima).toMatchObject({ leadId: x });
    astra.erros = { ligar: new ErroAstra(404, 'sessão não encontrada') };
    await ligarAuto(s.cookie, x);
    expect(await leadDb(x)).toMatchObject({ auto_falhas: 1, travado_por: null, tentativas: 0 });
    expect((await leadDb(x)).auto_adiado_ate.toISOString()).toBe(iso('15:07'));
    expect((await situacao(s.cookie)).json().proxima).toMatchObject({ leadId: y });
    em(z('15:07'));
    astra.erros = { checarNumero: new ErroAstra(422, 'telefone inválido') };
    await ligarAuto(s.cookie, x);
    expect(await leadDb(x)).toMatchObject({ auto_falhas: 2, auto_desligado: true });
    expect(await avisosGestor((await leadDb(x)).nome)).toHaveLength(1);
    expect((await situacao(s.cookie)).json().proxima).toMatchObject({ leadId: y });

    const w = await lead(un);
    astra.erros = { ligar: new ErroAstra(400, 'pedido inválido') };
    await ligarAuto(s.cookie, w);
    expect(await leadDb(w)).toMatchObject({ auto_falhas: 1 });
  });

  it('falha ao checar o número não conta contra o lead que outra tela acabou de discar', async () => {
    const un = await unidade();
    const a = await sdrAtendendo(un);
    const b = await sdr(un);
    const x = await lead(un);
    em(z('15:02'));
    let soltar!: () => void;
    const preso = new Promise<void>((r) => { soltar = r; });
    let primeira = true;
    astra.checarNumero = async (...args) => {
      astra.chamadas.push({ metodo: 'checarNumero', args });
      if (primeira) { primeira = false; await preso; throw new ErroAstra(502, 'motor fora'); }
      return { existe: true, telefone: args[1] };
    };
    try {
      const pa = ligarAuto(a.cookie, x);
      await ate(() => !primeira);
      expect((await ligar(b.cookie, { leadId: x })).statusCode).toBe(200);
      soltar();
      expect((await pa).statusCode).toBe(502);
    } finally {
      soltar();
      delete (astra as { checarNumero?: unknown }).checarNumero;
    }
    expect(await leadDb(x)).toMatchObject({ travado_por: b.id, auto_falhas: 0, auto_adiado_ate: null, tentativas: 1 });
    const hist = (await pool.query(`select texto from lead_historico where lead_id = $1 and tipo = 'automatica'`, [x])).rows;
    expect(hist).toEqual([]);
  });

  it('gestor ou telefone avulso com automatica → 400', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const x = await lead(un);
    em(z('15:02'));
    const r1 = await ligar(gestor.cookie, { leadId: x, automatica: true });
    expect(r1.statusCode).toBe(400);
    expect(r1.json().erro).toBe('Ligação automática só para lead da fila');
    const r2 = await ligar(s.cookie, { telefone: tel(), automatica: true });
    expect(r2.statusCode).toBe(400);
    expect(r2.json().erro).toBe('Ligação automática só para lead da fila');
  });
});

describe('pausa x início de ligação (serializados pela linha do usuário)', () => {
  /** Segura a trava do usuário numa transação à parte; `liberar` roda `antes` nela e faz commit. */
  async function segurarUsuario(usuarioId: number) {
    const c = await pool.connect();
    await c.query('begin');
    await c.query('select id from usuarios where id = $1 for no key update', [usuarioId]);
    const pid = (await c.query('select pg_backend_pid() as pid')).rows[0].pid as number;
    return {
      /** Alguma conexão está esperando esta transação. */
      async esperando(): Promise<boolean> {
        const { rows } = await pool.query(
          'select count(*)::int as n from pg_stat_activity where $1 = any(pg_blocking_pids(pid))', [pid]);
        return rows[0].n > 0;
      },
      async liberar(antes: (cliente: typeof c) => Promise<unknown>) {
        try {
          await antes(c);
          await c.query('commit');
        } finally {
          c.release();
        }
      },
    };
  }

  it('pausa pedida enquanto uma ligação começa espera e recebe 409', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const x = await lead(un);
    const trava = await segurarUsuario(s.id);
    const pedido = post('/api/pausa', s.cookie, { motivo: 'almoco' });
    let respondeu = false;
    void pedido.then(() => { respondeu = true; });
    await ate(async () => respondeu || (await trava.esperando()));
    await trava.liberar((c) => c.query(
      `insert into ligacoes (lead_id, unidade_id, sdr_id, direcao, iniciada_em) values ($1,$2,$3,'saida',$4)`, [x, un.id, s.id, agora]));
    const r = await pedido;
    expect(r.statusCode).toBe(409);
    expect(r.json().erro).toBe('Termine a ligação e o resultado antes de pausar');
    expect((await pool.query('select * from pausas where usuario_id = $1', [s.id])).rows).toEqual([]);
  });

  it('ligação automática que começa enquanto a pausa é gravada → 409 pausado, sem chamar o motor', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const x = await lead(un);
    em(z('15:02'));
    const antes = astra.de('ligar').length;
    const trava = await segurarUsuario(s.id);
    const pedido = ligarAuto(s.cookie, x);
    let respondeu = false;
    void pedido.then(() => { respondeu = true; });
    await ate(async () => respondeu || (await trava.esperando()));
    await trava.liberar((c) => c.query(
      `insert into pausas (usuario_id, motivo, inicio) values ($1, 'almoco', $2)`, [s.id, agora]));
    const r = await pedido;
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ erro: 'Ligação automática bloqueada', automatica: 'pausado' });
    expect(astra.de('ligar').length).toBe(antes);
    expect(await ligacoesDo(x)).toEqual([]);
    expect(await leadDb(x)).toMatchObject({ travado_por: null, tentativas: 0 });
  });

  /** Pede a ligação automática, espera ela parar na trava do usuário, roda `mudar` e solta. */
  async function mudarDuranteOInicio(s: Sdr, x: number, mudar: (c: pg.PoolClient) => Promise<unknown>) {
    const trava = await segurarUsuario(s.id);
    const pedido = ligarAuto(s.cookie, x);
    let respondeu = false;
    void pedido.then(() => { respondeu = true; });
    await ate(async () => respondeu || (await trava.esperando()));
    await trava.liberar(mudar);
    return pedido;
  }

  for (const caso of [
    { nome: 'WhatsApp da unidade desconectado', bloqueio: 'whatsapp',
      sql: 'update unidades set wa_conectado = false where id = $1' },
    // Quarta, 12:02 em São Paulo; a unidade passa a fechar às 12:00 (o lead foi liberado às 11:55, dentro do horário).
    { nome: 'unidade fechou', bloqueio: 'fora_do_horario',
      sql: `update unidades set horario = jsonb_set(horario, '{3}', '{"abre":"08:00","fecha":"12:00"}') where id = $1` },
  ]) {
    it(`${caso.nome} enquanto a ligação automática começa → 409 ${caso.bloqueio}, sem chamar o motor`, async () => {
      const un = await unidade();
      const s = await sdrAtendendo(un);
      const x = await lead(un, { ultima_mensagem_em: iso('14:50') });
      em(z('15:02'));
      const antes = astra.de('ligar').length;
      const r = await mudarDuranteOInicio(s, x, (c) => c.query(caso.sql, [un.id]));
      expect(r.statusCode).toBe(409);
      expect(r.json()).toMatchObject({ erro: 'Ligação automática bloqueada', automatica: caso.bloqueio });
      expect(astra.de('ligar').length).toBe(antes);
      expect(await ligacoesDo(x)).toEqual([]);
      expect(await leadDb(x)).toMatchObject({ travado_por: null, tentativas: 0, auto_falhas: 0 });
    });
  }

  it('ligação recebida que começa a tocar enquanto a automática começa → 409 tocando, sem chamar o motor', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const x = await lead(un);
    const quem = await leadDb(await lead(un, { ultima_mensagem_em: null }));
    em(z('15:02'));
    const antes = astra.de('ligar').length;
    const callId = `in-durante-${un.id}`;
    try {
      const r = await mudarDuranteOInicio(s, x, async () => {
        eventos.emit('incoming', { sessionId: un.sessao, id: callId, peer: `${quem.telefone}@s.whatsapp.net` });
        await ate(async () => (await situacao(s.cookie2)).json().bloqueio === 'tocando');
      });
      expect(r.statusCode).toBe(409);
      expect(r.json()).toMatchObject({ automatica: 'tocando' });
      expect(astra.de('ligar').length).toBe(antes);
      expect(await ligacoesDo(x)).toEqual([]);
    } finally {
      eventos.emit('call-ended', { id: callId, reason: 'x' });
    }
  });
});

describe('avaliação cancelada/remarcar (reabertura) não disca sozinho', () => {
  const motivo = async (nome: string) => (await pool.query('select id from motivos where nome = $1', [nome])).rows[0].id as number;
  const corrigir = (ligacaoId: number, corpo: object) => app.inject({
    method: 'PUT', url: `/api/ligacoes/${ligacaoId}/resultado`, headers: { ...JSON_CT, cookie: gestor.cookie }, payload: corpo });
  /** Ligação atendida e encerrada do SDR para o lead (com o resultado já salvo, se `motivoId`). */
  async function ligacaoAtendida(un: Unidade, s: Sdr, leadId: number, motivoId: number | null = null): Promise<number> {
    const { rows } = await pool.query(
      `insert into ligacoes (lead_id, unidade_id, sdr_id, direcao, iniciada_em, atendida_em, encerrada_em, call_id, resultado_em, motivo_id)
       values ($1,$2,$3,'saida',$4,$4,$4,$5,$6,$7) returning id`,
      [leadId, un.id, s.id, agora, `reab-${++seq}`, motivoId === null ? null : agora, motivoId]);
    if (motivoId === null) await pool.query('update leads set travado_por = $2 where id = $1', [leadId, s.id]);
    return rows[0].id;
  }

  it('resultado do SDR: lead volta à fila manual, fora da automática; uma ligação manual o traz de volta', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const x = await lead(un, {
      estado: 'marcou', tentativas: 1, data_avaliacao: iso('12:00', '30'), retorno_recebida_em: iso('14:00'), auto_adiado_ate: iso('15:01'),
    });
    em(z('15:02'));
    const lg = await ligacaoAtendida(un, s, x);
    expect((await resultado(s.cookie, lg, { motivoId: await motivo('Avaliação cancelada/remarcar') })).statusCode).toBe(200);
    expect(await leadDb(x)).toMatchObject({
      estado: 'em_contato', travado_por: null, auto_desligado: true, auto_adiado_ate: null, retorno_recebida_em: null,
    });
    for (const h of ['15:02', '15:30', '18:00']) {
      em(z(h));
      expect((await situacao(s.cookie)).json().proxima).toBeNull();
    }
    const fila = await app.inject({ method: 'GET', url: '/api/fila', headers: { cookie: s.cookie } });
    expect(fila.json().itens.map((i: { id: number }) => i.id)).toContain(x);
    expect((await ligar(s.cookie, { leadId: x })).statusCode).toBe(200);
    expect(await leadDb(x)).toMatchObject({ auto_desligado: false });
  });

  it('correção do gestor para cancelada/remarcar também tira da automática; corrigir para um retorno agendado religa', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const x = await lead(un, { estado: 'marcou', tentativas: 1, data_avaliacao: iso('12:00', '30') });
    em(z('15:02'));
    const lg = await ligacaoAtendida(un, s, x, await motivo('Interesse no tratamento'));
    expect((await corrigir(lg, { motivoId: await motivo('Avaliação cancelada/remarcar') })).statusCode).toBe(200);
    expect(await leadDb(x)).toMatchObject({ estado: 'em_contato', auto_desligado: true, auto_adiado_ate: null, retorno_recebida_em: null });
    expect((await situacao(s.cookie)).json().proxima).toBeNull();

    expect((await corrigir(lg, { motivoId: await motivo('Retornar depois'), retornoEm: iso('16:00') })).statusCode).toBe(200);
    expect(await leadDb(x)).toMatchObject({ estado: 'aguardando_retorno', auto_desligado: false });
    expect((await situacao(s.cookie)).json().proxima).toMatchObject({ leadId: x, tipo: 'retorno', liberadoEm: iso('16:00') });
  });

  it('chamada perdida depois da reabertura religa a automática', async () => {
    const un = await unidade();
    const s = await sdrAtendendo(un);
    const x = await lead(un, { estado: 'marcou', tentativas: 1, data_avaliacao: iso('12:00', '30') });
    em(z('15:02'));
    const lg = await ligacaoAtendida(un, s, x);
    expect((await resultado(s.cookie, lg, { motivoId: await motivo('Avaliação cancelada/remarcar') })).statusCode).toBe(200);
    expect(await leadDb(x)).toMatchObject({ auto_desligado: true });
    const quem = await leadDb(x);
    em(z('15:10')); // a chamada perdida vem depois da conversa
    const callId = `in-reab-${un.id}`;
    eventos.emit('incoming', { sessionId: un.sessao, id: callId, peer: `${quem.telefone}@s.whatsapp.net` });
    await ate(async () => (await situacao(s.cookie)).json().bloqueio === 'tocando');
    eventos.emit('call-ended', { id: callId, reason: 'x' });
    await ate(async () => (await leadDb(x)).retorno_recebida_em !== null);
    expect(await leadDb(x)).toMatchObject({ auto_desligado: false });
  });
});
