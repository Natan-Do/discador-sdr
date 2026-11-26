import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AstraFalso, EmissorFalso, appDeTeste, criarUsuario } from './ajuda/falsos.js';
import type { Pool } from '../server/db/pool.js';
import { criarSessao } from '../server/auth/sessao.js';
import { ErroAstra } from '../server/astra/porta.js';

let app: FastifyInstance;
let pool: Pool;
let fechar: () => Promise<void>;
let astra: AstraFalso;
let eventos: EmissorFalso;
let agora = new Date('2026-11-23T15:00:00Z');
let sbc: number;
let sa: number;
let semSessao: number;
let gestor: { id: number; cookie: string };
const publicados: { alvo: { usuarioId?: number; unidadeId?: number }; evento: { tipo: string; [k: string]: any } }[] = [];

const JSON_CT = { 'content-type': 'application/json' };
let seqTel = 0;
let seqLogin = 0;

/** Telefone celular válido e único por chamada. */
const tel = () => `55119${String(20000000 + ++seqTel).padStart(8, '0')}`;

async function lead(unidadeId: number, extra: Record<string, unknown> = {}): Promise<number> {
  const t = tel();
  const campos = { unidade_id: unidadeId, telefone: t, telefone_chave: t.slice(0, 4) + t.slice(-8), nome: `Pessoa ${t.slice(-4)}`,
    origem: 'formulario', entrada_em: '2026-11-23T10:00:00Z', ...extra };
  const ks = Object.keys(campos);
  const { rows } = await pool.query(
    `insert into leads (${ks.join(',')}) values (${ks.map((_, i) => `$${i + 1}`).join(',')}) returning id`, Object.values(campos));
  return rows[0].id;
}

async function sdr(unidadeId: number): Promise<{ id: number; cookie: string; cookie2: string }> {
  const id = await criarUsuario(pool, { login: `sdr-${++seqLogin}`, senha: 'x', unidadeId });
  return {
    id,
    cookie: `ligar_sessao=${await criarSessao(pool, id, agora)}`,
    cookie2: `ligar_sessao=${await criarSessao(pool, id, agora)}`,
  };
}

const ligar = (cookie: string, corpo: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: '/api/ligacoes', headers: { ...JSON_CT, cookie }, payload: corpo });
const atual = (cookie: string) => app.inject({ method: 'GET', url: '/api/ligacoes/atual', headers: { cookie } });
const desligar = (cookie: string, id: number) =>
  app.inject({ method: 'DELETE', url: `/api/ligacoes/${id}`, headers: { ...JSON_CT, cookie }, payload: {} });
const audio = (cookie: string, id: number, sdpOferta = 'v=0 oferta') =>
  app.inject({ method: 'POST', url: `/api/ligacoes/${id}/audio`, headers: { ...JSON_CT, cookie }, payload: { sdpOferta } });

const ligacao = async (id: number) => (await pool.query('select * from ligacoes where id = $1', [id])).rows[0];
const leadDb = async (id: number) => (await pool.query('select * from leads where id = $1', [id])).rows[0];

/** Espera a condição (eventos são assíncronos). */
async function ate(cond: () => Promise<boolean>, ms = 3000): Promise<void> {
  const fim = Date.now() + ms;
  while (Date.now() < fim) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('condição não satisfeita a tempo');
}

beforeAll(async () => {
  astra = new AstraFalso();
  eventos = new EmissorFalso();
  ({ app, pool, fechar } = await appDeTeste({ astra, eventos, relogio: () => new Date(agora) }));
  const u = (await pool.query('select id, slug from unidades')).rows;
  sbc = u.find((x) => x.slug === 'sbc').id;
  sa = u.find((x) => x.slug === 'santo-andre').id;
  semSessao = u.find((x) => x.slug === 'sao-caetano').id;
  await pool.query(`update unidades set sessao_wa = 'sess-' || slug where slug in ('sbc','santo-andre')`);
  const gid = await criarUsuario(pool, { login: 'chefe', senha: 'x', papel: 'gestor' });
  gestor = { id: gid, cookie: `ligar_sessao=${await criarSessao(pool, gid, agora)}` };
  const original = app.tempoReal.publicar;
  app.tempoReal.publicar = (alvo, evento) => {
    publicados.push({ alvo, evento });
    original(alvo, evento);
  };
});
afterAll(async () => { await fechar(); });

describe('POST /api/ligacoes (fila)', () => {
  it('liga: motor chamado com a sessão da unidade e o clienteId do SDR; grava a ligação; lead em_contato', async () => {
    const s = await sdr(sbc);
    const l = await lead(sbc);
    const telefone = (await leadDb(l)).telefone;
    const antes = astra.de('ligar').length;
    const r = await ligar(s.cookie, { leadId: l });
    expect(r.statusCode).toBe(200);
    const { ligacaoId, callId } = r.json();
    expect(typeof ligacaoId).toBe('number');
    expect(callId).toMatch(/^call-/);
    expect(astra.de('ligar').length).toBe(antes + 1);
    expect(astra.de('ligar').at(-1)).toEqual(['sess-sbc', telefone, `ligar-sdr-${s.id}`]);
    expect(astra.de('checarNumero').at(-1)).toEqual(['sess-sbc', telefone]);
    const lg = await ligacao(ligacaoId);
    expect(lg).toMatchObject({ lead_id: l, unidade_id: sbc, sdr_id: s.id, direcao: 'saida', call_id: callId,
      atendida_em: null, encerrada_em: null, resultado_em: null });
    expect(lg.iniciada_em.toISOString()).toBe(agora.toISOString());
    expect(await leadDb(l)).toMatchObject({ estado: 'em_contato', tentativas: 1, travado_por: s.id });
    const atu = (await atual(s.cookie)).json();
    expect(atu).toMatchObject({ id: ligacaoId, estado: 'chamando', atendida: false, iniciadaEm: agora.toISOString(), atendidaEm: null });
    expect(atu.lead).toMatchObject({ id: l, nome: expect.any(String), telefoneFormatado: expect.stringMatching(/^\(11\) 9/) });
  });

  it('segunda ligação sem resultado da primeira → 409 {pendente}; idem em outra aba (outro cookie)', async () => {
    const s = await sdr(sbc);
    const l1 = await lead(sbc);
    const l2 = await lead(sbc);
    const { ligacaoId } = (await ligar(s.cookie, { leadId: l1 })).json();
    const antes = astra.de('ligar').length;
    const r = await ligar(s.cookie, { leadId: l2 });
    expect(r.statusCode).toBe(409);
    expect(r.json().pendente).toBe(ligacaoId);
    const r2 = await ligar(s.cookie2, { leadId: l2 });
    expect(r2.statusCode).toBe(409);
    expect(r2.json().pendente).toBe(ligacaoId);
    const r3 = await ligar(s.cookie2, { telefone: tel() });
    expect(r3.statusCode).toBe(409);
    expect(astra.de('ligar').length).toBe(antes);
    expect(await leadDb(l2)).toMatchObject({ travado_por: null, tentativas: 0, estado: 'novo' });
  });

  it('duas abas em paralelo (leads diferentes): o índice garante uma só ligação', async () => {
    const s = await sdr(sbc);
    const l1 = await lead(sbc);
    const l2 = await lead(sbc);
    // Atrasa o checarNumero: as duas requisições passam da conferência inicial antes de qualquer insert.
    const checar = astra.checarNumero.bind(astra);
    astra.checarNumero = async (...a) => { await new Promise((r) => setTimeout(r, 80)); return checar(...a); };
    const antes = astra.de('ligar').length;
    try {
      const rs = await Promise.all([ligar(s.cookie, { leadId: l1 }), ligar(s.cookie2, { leadId: l2 })]);
      expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      const ok = rs.find((r) => r.statusCode === 200)!.json();
      expect(rs.find((r) => r.statusCode === 409)!.json().pendente).toBe(ok.ligacaoId);
    } finally {
      astra.checarNumero = checar;
    }
    expect(astra.de('ligar').length).toBe(antes + 1);
    expect(Number((await pool.query('select count(*) from ligacoes where sdr_id = $1', [s.id])).rows[0].count)).toBe(1);
    const travados = (await pool.query('select id from leads where travado_por = $1', [s.id])).rows;
    expect(travados).toHaveLength(1);
  });

  it('duas abas em paralelo no mesmo lead → uma 200, uma 409', async () => {
    const s = await sdr(sbc);
    const l = await lead(sbc);
    const checar = astra.checarNumero.bind(astra);
    astra.checarNumero = async (...a) => { await new Promise((r) => setTimeout(r, 80)); return checar(...a); };
    const antes = astra.de('ligar').length;
    try {
      const rs = await Promise.all([ligar(s.cookie, { leadId: l }), ligar(s.cookie2, { leadId: l })]);
      expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    } finally {
      astra.checarNumero = checar;
    }
    expect(astra.de('ligar').length).toBe(antes + 1);
    expect(await leadDb(l)).toMatchObject({ tentativas: 1, travado_por: s.id });
  });

  it('número sem WhatsApp → 422 {semWhatsapp}; não liga nem trava', async () => {
    const s = await sdr(sbc);
    const l = await lead(sbc);
    astra.retornos.checarNumero = { existe: false, telefone: null };
    const antes = astra.de('ligar').length;
    try {
      const r = await ligar(s.cookie, { leadId: l });
      expect(r.statusCode).toBe(422);
      expect(r.json()).toMatchObject({ semWhatsapp: true, leadId: l });
    } finally {
      delete astra.retornos.checarNumero;
    }
    expect(astra.de('ligar').length).toBe(antes);
    expect(await leadDb(l)).toMatchObject({ travado_por: null, tentativas: 0, estado: 'novo' });
    expect((await atual(s.cookie)).json()).toBeNull();
  });

  it('unidade sem número conectado → 409', async () => {
    const s = await sdr(semSessao);
    const l = await lead(semSessao);
    const r = await ligar(s.cookie, { leadId: l });
    expect(r.statusCode).toBe(409);
    expect(r.json().erro).toBe('Número da unidade não conectado');
  });

  it('lead de outra unidade → 404; lead inexistente → 404', async () => {
    const s = await sdr(sbc);
    const l = await lead(sa);
    expect((await ligar(s.cookie, { leadId: l })).statusCode).toBe(404);
    expect((await ligar(s.cookie, { leadId: 999999 })).statusCode).toBe(404);
    expect((await ligar(s.cookie, {})).statusCode).toBe(400);
  });

  it('lead marcou/perdido pela fila → 409', async () => {
    const s = await sdr(sbc);
    expect((await ligar(s.cookie, { leadId: await lead(sbc, { estado: 'marcou' }) })).statusCode).toBe(409);
    expect((await ligar(s.cookie, { leadId: await lead(sbc, { estado: 'perdido' }) })).statusCode).toBe(409);
  });

  it('lead travado por outro SDR → 409', async () => {
    const outro = await sdr(sbc);
    const s = await sdr(sbc);
    const l = await lead(sbc, { travado_por: outro.id });
    const r = await ligar(s.cookie, { leadId: l });
    expect(r.statusCode).toBe(409);
    expect(r.json().erro).toBe('Lead em ligação com outro SDR');
  });

  it('motor recusa (503) → erro do motor, sem ligação pendente e lead destravado', async () => {
    const s = await sdr(sbc);
    const l = await lead(sbc);
    astra.erros.ligar = new ErroAstra(503, 'Número da unidade desconectado');
    try {
      const r = await ligar(s.cookie, { leadId: l });
      expect(r.statusCode).toBe(503);
      expect(r.json().erro).toBe('Número da unidade desconectado');
      astra.erros.ligar = new ErroAstra(429, 'Limite de ligações simultâneas');
      const r2 = await ligar(s.cookie, { leadId: l });
      expect(r2.statusCode).toBe(429);
      expect(r2.json().erro).toBe('Limite de ligações simultâneas');
    } finally {
      delete astra.erros.ligar;
    }
    expect(Number((await pool.query('select count(*) from ligacoes where sdr_id = $1', [s.id])).rows[0].count)).toBe(0);
    expect(await leadDb(l)).toMatchObject({ travado_por: null, tentativas: 0, estado: 'novo' });
    expect((await ligar(s.cookie, { leadId: l })).statusCode).toBe(200);
  });

  it('lead só com LID: resolve o telefone antes de ligar; sem resolver → 409', async () => {
    const s = await sdr(sbc);
    const semTel = await lead(sbc, { telefone: null, telefone_chave: null, lid: `999${seqTel}@lid` });
    const r = await ligar(s.cookie, { leadId: semTel });
    expect(r.statusCode).toBe(409);
    expect(r.json().erro).toBe('Telefone ainda não identificado');
    const real = tel();
    astra.retornos.resolverTelefone = real;
    try {
      const r2 = await ligar(s.cookie, { leadId: semTel });
      expect(r2.statusCode).toBe(200);
    } finally {
      delete astra.retornos.resolverTelefone;
    }
    expect(astra.de('ligar').at(-1)![1]).toBe(real);
    expect(await leadDb(semTel)).toMatchObject({ telefone: real, telefone_chave: real.slice(0, 4) + real.slice(-8) });
  });

  it('gestor liga para lead de qualquer unidade, pela sessão da unidade do lead', async () => {
    const l = await lead(sa);
    const r = await ligar(gestor.cookie, { leadId: l });
    expect(r.statusCode).toBe(200);
    expect(astra.de('ligar').at(-1)).toEqual(['sess-santo-andre', (await leadDb(l)).telefone, `ligar-sdr-${gestor.id}`]);
    await pool.query('update ligacoes set resultado_em = now() where sdr_id = $1', [gestor.id]);
  });
});

describe('POST /api/ligacoes (avulso)', () => {
  it('telefone inválido → 422', async () => {
    const s = await sdr(sbc);
    expect((await ligar(s.cookie, { telefone: '123' })).statusCode).toBe(422);
  });

  it('número novo vira lead avulso da unidade e liga', async () => {
    const s = await sdr(sbc);
    const t = tel();
    const r = await ligar(s.cookie, { telefone: `(${t.slice(2, 4)}) ${t.slice(4, 9)}-${t.slice(9)}` });
    expect(r.statusCode).toBe(200);
    const l = (await pool.query('select * from leads where telefone = $1', [t])).rows[0];
    expect(l).toMatchObject({ unidade_id: sbc, origem: 'avulso', estado: 'em_contato', tentativas: 1, travado_por: s.id });
    expect((await ligacao(r.json().ligacaoId)).lead_id).toBe(l.id);
  });

  it('número que é lead de outra unidade → 409 com o nome da unidade', async () => {
    const s = await sdr(sbc);
    const l = await lead(sa);
    const r = await ligar(s.cookie, { telefone: (await leadDb(l)).telefone });
    expect(r.statusCode).toBe(409);
    expect(r.json().erro).toBe('Este número é lead da unidade Santo André');
  });

  it('avulso de lead perdido volta a em_contato; de lead que marcou continua marcou', async () => {
    const s = await sdr(sbc);
    const perdido = await lead(sbc, { estado: 'perdido', tentativas: 2 });
    expect((await ligar(s.cookie, { telefone: (await leadDb(perdido)).telefone })).statusCode).toBe(200);
    expect(await leadDb(perdido)).toMatchObject({ estado: 'em_contato', tentativas: 3 });
    const s2 = await sdr(sbc);
    const marcou = await lead(sbc, { estado: 'marcou', tentativas: 1 });
    expect((await ligar(s2.cookie, { telefone: (await leadDb(marcou)).telefone })).statusCode).toBe(200);
    expect(await leadDb(marcou)).toMatchObject({ estado: 'marcou', tentativas: 2 });
  });
});

describe('eventos do motor', () => {
  it('call-status connected e call-ended → atendida/encerrada; atual = encerrada, atendida; publica ao SDR', async () => {
    const s = await sdr(sbc);
    const l = await lead(sbc);
    const { ligacaoId, callId } = (await ligar(s.cookie, { leadId: l })).json();
    const atendeu = new Date('2026-11-23T15:00:10Z');
    agora = atendeu;
    eventos.emit('call-status', { type: 'call-status', sessionId: 'sess-sbc', id: callId, owner: `ligar-sdr-${s.id}`, status: 'connected', peer: 'x' });
    await ate(async () => (await ligacao(ligacaoId)).atendida_em !== null);
    expect((await ligacao(ligacaoId)).atendida_em.toISOString()).toBe(atendeu.toISOString());
    expect((await atual(s.cookie)).json()).toMatchObject({ estado: 'em_ligacao', atendida: true });
    const fim = Date.parse('2026-11-23T15:01:00Z');
    eventos.emit('call-ended', { type: 'call-ended', sessionId: 'sess-sbc', id: callId, owner: `ligar-sdr-${s.id}`, reason: 'hangup', endedAt: fim });
    await ate(async () => (await ligacao(ligacaoId)).encerrada_em !== null);
    const lg = await ligacao(ligacaoId);
    expect(lg.encerrada_em.getTime()).toBe(fim);
    expect(lg.fim_motivo).toBe('hangup');
    expect((await atual(s.cookie)).json()).toMatchObject({ id: ligacaoId, estado: 'encerrada', atendida: true });
    const meus = publicados.filter((p) => p.alvo.usuarioId === s.id && p.evento.tipo === 'ligacao');
    expect(meus.map((p) => p.evento.ligacao.estado)).toEqual(expect.arrayContaining(['em_ligacao', 'encerrada']));
    agora = new Date('2026-11-23T15:00:00Z');
  });

  it('DELETE antes do evento → encerrada agora; call-ended depois não sobrescreve', async () => {
    const s = await sdr(sbc);
    const l = await lead(sbc);
    const { ligacaoId, callId } = (await ligar(s.cookie, { leadId: l })).json();
    agora = new Date('2026-11-23T15:00:05Z');
    const r = await desligar(s.cookie, ligacaoId);
    expect(r.statusCode).toBe(200);
    expect(astra.de('desligar').at(-1)).toEqual(['sess-sbc', callId, `ligar-sdr-${s.id}`]);
    let lg = await ligacao(ligacaoId);
    expect(lg.encerrada_em.toISOString()).toBe('2026-11-23T15:00:05.000Z');
    expect(lg.fim_motivo).toBe('sdr_desligou');
    eventos.emit('call-ended', { type: 'call-ended', sessionId: 'sess-sbc', id: callId, reason: 'hangup', endedAt: Date.parse('2026-11-23T15:00:09Z') });
    await new Promise((res) => setTimeout(res, 150));
    lg = await ligacao(ligacaoId);
    expect(lg.encerrada_em.toISOString()).toBe('2026-11-23T15:00:05.000Z');
    expect(lg.fim_motivo).toBe('sdr_desligou');
    expect((await atual(s.cookie)).json()).toMatchObject({ estado: 'encerrada', atendida: false });
    agora = new Date('2026-11-23T15:00:00Z');
  });

  it('evento que chega antes do call_id ser gravado é aplicado (nova tentativa)', async () => {
    const s = await sdr(sbc);
    const l = await lead(sbc);
    astra.retornos.ligar = () => {
      eventos.emit('call-status', { type: 'call-status', sessionId: 'sess-sbc', id: 'call-corrida', status: 'connected' });
      return { callId: 'call-corrida' };
    };
    const ligacaoId: number = (await ligar(s.cookie, { leadId: l })).json().ligacaoId;
    delete astra.retornos.ligar;
    await ate(async () => (await ligacao(ligacaoId)).atendida_em !== null);
  });

  it('evento com id desconhecido é ignorado', async () => {
    const antes = publicados.length;
    eventos.emit('call-ended', { type: 'call-ended', id: 'nao-existe', reason: 'x', endedAt: 1 });
    eventos.emit('call-status', { type: 'call-status', id: 'nao-existe', status: 'connected' });
    eventos.emit('call-status', { type: 'call-status' });
    await new Promise((res) => setTimeout(res, 700));
    expect(publicados.length).toBe(antes);
  });
});

describe('áudio, desligar e atual', () => {
  it('áudio: dono recebe a resposta SDP; outro SDR → 404; encerrada → 409', async () => {
    const s = await sdr(sbc);
    const outro = await sdr(sbc);
    const l = await lead(sbc);
    const { ligacaoId, callId } = (await ligar(s.cookie, { leadId: l })).json();
    expect((await audio(outro.cookie, ligacaoId)).statusCode).toBe(404);
    expect((await audio(gestor.cookie, ligacaoId)).statusCode).toBe(404);
    expect((await desligar(outro.cookie, ligacaoId)).statusCode).toBe(404);
    const r = await audio(s.cookie, ligacaoId);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ sdpResposta: 'sdp-resposta' });
    expect(astra.de('enviarSdp').at(-1)).toEqual(['sess-sbc', callId, 'v=0 oferta', `ligar-sdr-${s.id}`]);
    expect((await audio(s.cookie, ligacaoId, '')).statusCode).toBe(400);
    await desligar(s.cookie, ligacaoId);
    expect((await audio(s.cookie, ligacaoId)).statusCode).toBe(409);
  });

  it('atual sem ligação pendente → null', async () => {
    const s = await sdr(sbc);
    const r = await atual(s.cookie);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toBeNull();
  });
});

describe('POST /api/ligacoes/sem-whatsapp', () => {
  it('registra ligação já encerrada, não atendida, e passa a ser a pendente', async () => {
    const s = await sdr(sbc);
    const l = await lead(sbc);
    astra.retornos.checarNumero = { existe: false, telefone: null };
    expect((await ligar(s.cookie, { leadId: l })).statusCode).toBe(422);
    const r = await app.inject({ method: 'POST', url: '/api/ligacoes/sem-whatsapp', headers: { ...JSON_CT, cookie: s.cookie }, payload: { leadId: l } });
    delete astra.retornos.checarNumero;
    expect(r.statusCode).toBe(200);
    const lg = await ligacao(r.json().ligacaoId);
    expect(lg).toMatchObject({ sdr_id: s.id, lead_id: l, call_id: null, atendida_em: null, fim_motivo: 'sem_whatsapp' });
    expect(lg.encerrada_em).not.toBeNull();
    expect((await atual(s.cookie)).json()).toMatchObject({ estado: 'encerrada', atendida: false });
    const r2 = await ligar(s.cookie, { leadId: await lead(sbc) });
    expect(r2.statusCode).toBe(409);
    expect(r2.json().pendente).toBe(r.json().ligacaoId);
  });

  it('número que tem WhatsApp → 409', async () => {
    const s = await sdr(sbc);
    const l = await lead(sbc);
    const r = await app.inject({ method: 'POST', url: '/api/ligacoes/sem-whatsapp', headers: { ...JSON_CT, cookie: s.cookie }, payload: { leadId: l } });
    expect(r.statusCode).toBe(409);
  });
});

describe('POST /api/ligacoes: falhas depois de gravar a ligação', () => {
  it('limpeza que falha não mascara o erro do motor (503 preservado)', async () => {
    const s = await sdr(sbc);
    const l = await lead(sbc);
    await pool.query(`create function barra_delete() returns trigger language plpgsql as $$ begin raise exception 'limpeza falhou'; end $$`);
    await pool.query('create trigger barra_delete before delete on ligacoes for each row execute function barra_delete()');
    astra.erros.ligar = new ErroAstra(503, 'Número da unidade desconectado');
    try {
      const r = await ligar(s.cookie, { leadId: l });
      expect(r.statusCode).toBe(503);
      expect(r.json().erro).toBe('Número da unidade desconectado');
    } finally {
      delete astra.erros.ligar;
      await pool.query('drop trigger barra_delete on ligacoes');
      await pool.query('drop function barra_delete()');
    }
    await pool.query('update leads set travado_por = null where id = $1', [l]);
    await pool.query('delete from ligacoes where sdr_id = $1', [s.id]);
  });

  it('falha ao gravar o call_id → desliga no motor, apaga a ligação e destrava o lead', async () => {
    const s = await sdr(sbc);
    const l = await lead(sbc);
    await pool.query(`create function barra_call() returns trigger language plpgsql as $$
      begin if old.call_id is null and new.call_id is not null then raise exception 'sem call_id'; end if; return new; end $$`);
    await pool.query('create trigger barra_call before update on ligacoes for each row execute function barra_call()');
    const antes = astra.de('desligar').length;
    try {
      const r = await ligar(s.cookie, { leadId: l });
      expect(r.statusCode).toBe(500);
    } finally {
      await pool.query('drop trigger barra_call on ligacoes');
      await pool.query('drop function barra_call()');
    }
    expect(astra.de('desligar').length).toBe(antes + 1);
    expect(Number((await pool.query('select count(*) from ligacoes where sdr_id = $1', [s.id])).rows[0].count)).toBe(0);
    expect(await leadDb(l)).toMatchObject({ travado_por: null, tentativas: 0, estado: 'novo' });
    expect((await ligar(s.cookie, { leadId: l })).statusCode).toBe(200);
  });

  it('número devolvido pelo motor é normalizado antes de discar; inválido → usa o do lead', async () => {
    const s = await sdr(sbc);
    const l = await lead(sbc);
    const t = (await leadDb(l)).telefone as string;
    astra.retornos.checarNumero = { existe: true, telefone: `${t}@s.whatsapp.net` };
    try {
      expect((await ligar(s.cookie, { leadId: l })).statusCode).toBe(200);
      expect(astra.de('ligar').at(-1)![1]).toBe(t);
      await pool.query('update ligacoes set resultado_em = now() where sdr_id = $1', [s.id]);
      astra.retornos.checarNumero = { existe: true, telefone: 'lixo' };
      const l2 = await lead(sbc);
      expect((await ligar(s.cookie, { leadId: l2 })).statusCode).toBe(200);
      expect(astra.de('ligar').at(-1)![1]).toBe((await leadDb(l2)).telefone);
    } finally {
      delete astra.retornos.checarNumero;
    }
  });
});
