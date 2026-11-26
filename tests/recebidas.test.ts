import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AstraFalso, EmissorFalso, appDeTeste, criarUsuario } from './ajuda/falsos.js';
import type { Pool } from '../server/db/pool.js';
import { criarSessao } from '../server/auth/sessao.js';
import { ErroAstra } from '../server/astra/porta.js';
import { VALIDADE_OFERTA_MS } from '../server/ligacoes/recebidas.js';

let app: FastifyInstance;
let pool: Pool;
let fechar: () => Promise<void>;
let astra: AstraFalso;
let eventos: EmissorFalso;
const agora = new Date('2026-11-23T15:00:00Z');
let sbc: number;
let sa: number;
let gestor: { id: number; cookie: string };
type Publicado = { alvo: { usuarioId?: number; unidadeId?: number; papel?: string }; evento: { tipo: string; [k: string]: any } };
const publicados: Publicado[] = [];

const JSON_CT = { 'content-type': 'application/json' };
let seqTel = 0;
let seqLogin = 0;
let seqCall = 0;

const tel = () => `55119${String(40000000 + ++seqTel).padStart(8, '0')}`;
const novaChamada = () => `in-${++seqCall}`;

async function lead(unidadeId: number, extra: Record<string, unknown> = {}): Promise<{ id: number; telefone: string }> {
  const t = tel();
  const campos = { unidade_id: unidadeId, telefone: t, telefone_chave: t.slice(0, 4) + t.slice(-8), nome: `Pessoa ${t.slice(-4)}`,
    origem: 'formulario', entrada_em: '2026-11-23T10:00:00Z', ...extra };
  const ks = Object.keys(campos);
  const { rows } = await pool.query(
    `insert into leads (${ks.join(',')}) values (${ks.map((_, i) => `$${i + 1}`).join(',')}) returning id`, Object.values(campos));
  return { id: rows[0].id, telefone: t };
}

async function sdr(unidadeId: number): Promise<{ id: number; cookie: string }> {
  const id = await criarUsuario(pool, { login: `sdr-rec-${++seqLogin}`, senha: 'x', unidadeId });
  return { id, cookie: `ligar_sessao=${await criarSessao(pool, id, agora)}` };
}

const tocar = (sessionId: string, id: string, peer: string) =>
  eventos.emit('incoming', { sessionId, id, peer, video: false, offeredAt: Date.now() });
const atender = (cookie: string, callId: string) =>
  app.inject({ method: 'POST', url: `/api/recebidas/${callId}/atender`, headers: { ...JSON_CT, cookie }, payload: {} });
const recusar = (cookie: string, callId: string) =>
  app.inject({ method: 'POST', url: `/api/recebidas/${callId}/recusar`, headers: { ...JSON_CT, cookie }, payload: {} });

const leadDb = async (id: number) => (await pool.query('select * from leads where id = $1', [id])).rows[0];
const historico = async (leadId: number, tipo = 'recebida_nao_atendida') =>
  (await pool.query('select * from lead_historico where lead_id = $1 and tipo = $2', [leadId, tipo])).rows;
const dessa = (callId: string, tipo: string) => publicados.filter((p) => p.evento.tipo === tipo && p.evento.callId === callId);

async function ate(cond: () => boolean | Promise<boolean>, ms = 3000): Promise<void> {
  const fim = Date.now() + ms;
  while (Date.now() < fim) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('condição não satisfeita a tempo');
}
const esperar = (ms = 150) => new Promise((r) => setTimeout(r, ms));

/** Faz o lead tocar e espera a oferta aparecer. */
async function ofertar(sessionId: string, peer: string): Promise<string> {
  const callId = novaChamada();
  tocar(sessionId, callId, peer);
  await ate(() => dessa(callId, 'recebida').length > 0);
  return callId;
}

beforeAll(async () => {
  astra = new AstraFalso();
  eventos = new EmissorFalso();
  ({ app, pool, fechar } = await appDeTeste({ astra, eventos, relogio: () => new Date(agora) }));
  const u = (await pool.query('select id, slug from unidades')).rows;
  sbc = u.find((x) => x.slug === 'sbc').id;
  sa = u.find((x) => x.slug === 'santo-andre').id;
  await pool.query(`update unidades set sessao_wa = 'sess-' || slug where slug in ('sbc','santo-andre')`);
  const gid = await criarUsuario(pool, { login: 'chefe-rec', senha: 'x', papel: 'gestor' });
  gestor = { id: gid, cookie: `ligar_sessao=${await criarSessao(pool, gid, agora)}` };
  const original = app.tempoReal.publicar;
  app.tempoReal.publicar = (alvo, evento) => {
    publicados.push({ alvo, evento });
    original(alvo, evento);
  };
});
afterAll(async () => { await fechar(); });

describe('oferta da ligação recebida', () => {
  it('número que não é lead: nada é publicado, nada é gravado e o fim da chamada não deixa histórico', async () => {
    const callId = novaChamada();
    tocar('sess-sbc', callId, `${tel()}@s.whatsapp.net`);
    const controle = await lead(sbc);
    const callCtl = await ofertar('sess-sbc', `${controle.telefone}@s.whatsapp.net`);
    eventos.emit('call-ended', { sessionId: 'sess-sbc', id: callId, owner: null, reason: 'timeout', endedAt: Date.now() });
    await esperar();
    expect(dessa(callId, 'recebida')).toHaveLength(0);
    expect(dessa(callId, 'recebida-encerrada')).toHaveLength(0);
    expect(dessa(callCtl, 'recebida')).toHaveLength(1);
    expect(Number((await pool.query(`select count(*) from lead_historico where tipo = 'recebida_nao_atendida'`)).rows[0].count)).toBe(0);
    expect(Number((await pool.query('select count(*) from ligacoes')).rows[0].count)).toBe(0);
  });

  it('lead de SBC liga para SBC: aviso vai para a unidade SBC e o gestor, com os dados do lead; não para Santo André', async () => {
    const l = await lead(sbc, { nome: 'Maria Souza' });
    const callId = await ofertar('sess-sbc', `${l.telefone}@s.whatsapp.net`);
    const [p] = dessa(callId, 'recebida');
    expect(p!.alvo).toEqual({ unidadeId: sbc, papel: 'gestor' });
    expect(p!.evento).toMatchObject({
      tipo: 'recebida', callId, unidadeId: sbc,
      lead: { id: l.id, nome: 'Maria Souza', telefoneFormatado: expect.stringMatching(/^\(11\) 9/) },
    });
    expect(dessa(callId, 'recebida')).toHaveLength(1);
  });

  it('só casa o lead da unidade da sessão: lead de SBC ligando para o número de Santo André não toca', async () => {
    const l = await lead(sbc);
    const callId = novaChamada();
    tocar('sess-santo-andre', callId, `${l.telefone}@s.whatsapp.net`);
    await esperar();
    expect(dessa(callId, 'recebida')).toHaveLength(0);
  });

  it('sessão desconhecida não toca', async () => {
    const l = await lead(sbc);
    const callId = novaChamada();
    tocar('sess-que-nao-existe', callId, `${l.telefone}@s.whatsapp.net`);
    await esperar();
    expect(dessa(callId, 'recebida')).toHaveLength(0);
  });

  it('peer @lid casa pelo lid do lead; os dígitos do LID nunca viram telefone', async () => {
    const l = await lead(sbc, { telefone: null, telefone_chave: null, lid: '2000111222333@lid' });
    const callId = await ofertar('sess-sbc', '2000111222333:7@lid');
    expect(dessa(callId, 'recebida')[0]!.evento.lead).toMatchObject({ id: l.id, telefoneFormatado: null });
    // Um lead cujo telefone coincide com os dígitos do LID não casa por telefone.
    const outro = await lead(sbc);
    const lidFalso = novaChamada();
    tocar('sess-sbc', lidFalso, `${outro.telefone}@lid`);
    await esperar();
    expect(dessa(lidFalso, 'recebida')).toHaveLength(0);
  });

  it('casa o celular com e sem o nono dígito', async () => {
    const l = await lead(sbc, { telefone: '5511987654321', telefone_chave: '551187654321' });
    const callId = await ofertar('sess-sbc', '551187654321@s.whatsapp.net');
    expect(dessa(callId, 'recebida')[0]!.evento.lead.id).toBe(l.id);
  });

  it.each(['novo', 'em_contato', 'aguardando_retorno', 'marcou', 'perdido'])('lead %s também toca', async (estado) => {
    const l = await lead(sbc, { estado });
    const callId = await ofertar('sess-sbc', `${l.telefone}@s.whatsapp.net`);
    expect(dessa(callId, 'recebida')).toHaveLength(1);
  });
});

describe('POST /api/recebidas/:callId/atender', () => {
  it('SDR atende: motor com o cliente dele; ligação de entrada atendida; lead travado, sem tentativa nem mudança de estado', async () => {
    const s = await sdr(sbc);
    const l = await lead(sbc, { estado: 'marcou' });
    const callId = await ofertar('sess-sbc', `${l.telefone}@s.whatsapp.net`);
    const r = await atender(s.cookie, callId);
    expect(r.statusCode).toBe(200);
    const { ligacaoId } = r.json();
    expect(astra.de('atender').at(-1)).toEqual(['sess-sbc', callId, `ligar-sdr-${s.id}`]);
    const g = (await pool.query('select * from ligacoes where id = $1', [ligacaoId])).rows[0];
    expect(g).toMatchObject({ lead_id: l.id, unidade_id: sbc, sdr_id: s.id, direcao: 'entrada', call_id: callId,
      encerrada_em: null, resultado_em: null });
    expect(g.iniciada_em.toISOString()).toBe(agora.toISOString());
    expect(g.atendida_em.toISOString()).toBe(agora.toISOString());
    expect(await leadDb(l.id)).toMatchObject({ estado: 'marcou', tentativas: 0, travado_por: s.id });
    expect(dessa(callId, 'recebida-encerrada')).toHaveLength(1);
    expect(dessa(callId, 'recebida-encerrada')[0]!.alvo).toEqual({ unidadeId: sbc, papel: 'gestor' });
    expect(publicados.some((p) => p.alvo.usuarioId === s.id && p.evento.tipo === 'ligacao'
      && p.evento.ligacao.id === ligacaoId && p.evento.ligacao.direcao === 'entrada' && p.evento.ligacao.atendida === true)).toBe(true);
    // Segue o fluxo das ligações: áudio com o mesmo cliente do motor e fim pelo evento do motor.
    const a = await app.inject({ method: 'POST', url: `/api/ligacoes/${ligacaoId}/audio`, headers: { ...JSON_CT, cookie: s.cookie }, payload: { sdpOferta: 'v=0' } });
    expect(a.statusCode).toBe(200);
    expect(astra.de('enviarSdp').at(-1)).toEqual(['sess-sbc', callId, 'v=0', `ligar-sdr-${s.id}`]);
    eventos.emit('call-ended', { sessionId: 'sess-sbc', id: callId, owner: `ligar-sdr-${s.id}`, reason: 'remote', endedAt: Date.now() });
    await ate(async () => (await pool.query('select encerrada_em from ligacoes where id = $1', [ligacaoId])).rows[0].encerrada_em !== null);
    expect(await historico(l.id)).toHaveLength(0);
  });

  it('dois SDRs atendem ao mesmo tempo: 1×200, 1×409 "Outra pessoa já atendeu"; motor chamado uma vez', async () => {
    const s1 = await sdr(sbc);
    const s2 = await sdr(sbc);
    const l = await lead(sbc);
    const callId = await ofertar('sess-sbc', `${l.telefone}@s.whatsapp.net`);
    const antes = astra.de('atender').length;
    const [r1, r2] = await Promise.all([atender(s1.cookie, callId), atender(s2.cookie, callId)]);
    expect([r1.statusCode, r2.statusCode].sort()).toEqual([200, 409]);
    expect([r1, r2].find((r) => r.statusCode === 409)!.json().erro).toBe('Outra pessoa já atendeu');
    expect(astra.de('atender').length).toBe(antes + 1);
    expect(Number((await pool.query('select count(*) from ligacoes where call_id = $1', [callId])).rows[0].count)).toBe(1);
    // Depois de atendida, uma terceira tentativa também recebe 409.
    expect((await atender(s2.cookie, callId)).statusCode).toBe(409);
  });

  it('ligação inexistente ou já encerrada → 409', async () => {
    const s = await sdr(sbc);
    expect((await atender(s.cookie, 'nao-existe')).statusCode).toBe(409);
  });

  it('SDR de outra unidade não atende (404 e a oferta continua); gestor atende qualquer unidade', async () => {
    const outro = await sdr(sa);
    const l = await lead(sbc);
    const callId = await ofertar('sess-sbc', `${l.telefone}@s.whatsapp.net`);
    const antes = astra.de('atender').length;
    expect((await atender(outro.cookie, callId)).statusCode).toBe(404);
    expect(astra.de('atender').length).toBe(antes);
    const r = await atender(gestor.cookie, callId);
    expect(r.statusCode).toBe(200);
    expect(astra.de('atender').at(-1)).toEqual(['sess-sbc', callId, `ligar-sdr-${gestor.id}`]);
    // Encerra a ligação do gestor para ele não ficar com pendente nos próximos testes.
    await pool.query(`update ligacoes set resultado_em = now() where id = $1`, [r.json().ligacaoId]);
  });

  it('sem login → 401', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/recebidas/x/atender', headers: JSON_CT, payload: {} });
    expect(r.statusCode).toBe(401);
  });

  it('SDR com resultado pendente → 409 {pendente}; o motor não é chamado e a oferta continua para os outros', async () => {
    const ocupado = await sdr(sbc);
    const livre = await sdr(sbc);
    const l0 = await lead(sbc);
    const c0 = await ofertar('sess-sbc', `${l0.telefone}@s.whatsapp.net`);
    const { ligacaoId } = (await atender(ocupado.cookie, c0)).json();
    const l = await lead(sbc);
    const callId = await ofertar('sess-sbc', `${l.telefone}@s.whatsapp.net`);
    const antes = astra.de('atender').length;
    const r = await atender(ocupado.cookie, callId);
    expect(r.statusCode).toBe(409);
    expect(r.json().pendente).toBe(ligacaoId);
    expect(astra.de('atender').length).toBe(antes);
    expect((await atender(livre.cookie, callId)).statusCode).toBe(200);
  });

  it('o mesmo SDR atendendo duas chamadas em paralelo: o índice garante uma só; a outra volta 409 {pendente} e é desligada', async () => {
    const s = await sdr(sbc);
    const l1 = await lead(sbc);
    const l2 = await lead(sbc);
    const c1 = await ofertar('sess-sbc', `${l1.telefone}@s.whatsapp.net`);
    const c2 = await ofertar('sess-sbc', `${l2.telefone}@s.whatsapp.net`);
    const desligarAntes = astra.de('desligar').length;
    const rs = await Promise.all([atender(s.cookie, c1), atender(s.cookie, c2)]);
    expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const ok = rs.find((r) => r.statusCode === 200)!.json();
    expect(rs.find((r) => r.statusCode === 409)!.json().pendente).toBe(ok.ligacaoId);
    expect(Number((await pool.query('select count(*) from ligacoes where sdr_id = $1', [s.id])).rows[0].count)).toBe(1);
    expect(astra.de('desligar').length).toBe(desligarAntes + 1);
    expect((await pool.query('select id from leads where travado_por = $1', [s.id])).rows).toHaveLength(1);
  });

  it('lead em ligação com outro SDR → 409 e a oferta continua', async () => {
    const dono = await sdr(sbc);
    const s = await sdr(sbc);
    const l = await lead(sbc, { travado_por: dono.id });
    const callId = await ofertar('sess-sbc', `${l.telefone}@s.whatsapp.net`);
    const antes = astra.de('atender').length;
    const r = await atender(s.cookie, callId);
    expect(r.statusCode).toBe(409);
    expect(r.json().erro).toBe('Lead em ligação com outro SDR');
    expect(astra.de('atender').length).toBe(antes);
  });

  it('o motor recusa o atendimento: devolve o erro do motor e não grava nada', async () => {
    const s = await sdr(sbc);
    const l = await lead(sbc);
    const callId = await ofertar('sess-sbc', `${l.telefone}@s.whatsapp.net`);
    astra.erros.atender = new ErroAstra(503, 'Número desconectado');
    try {
      const r = await atender(s.cookie, callId);
      expect(r.statusCode).toBe(503);
      expect(r.json().erro).toBe('Número desconectado');
    } finally {
      delete astra.erros.atender;
    }
    expect(Number((await pool.query('select count(*) from ligacoes where sdr_id = $1', [s.id])).rows[0].count)).toBe(0);
    expect(await leadDb(l.id)).toMatchObject({ travado_por: null });
  });
});

describe('POST /api/recebidas/:callId/recusar', () => {
  it('só some da tela de quem recusou: não chama o motor, avisa só esse usuário e os outros ainda atendem', async () => {
    const s1 = await sdr(sbc);
    const s2 = await sdr(sbc);
    const l = await lead(sbc);
    const callId = await ofertar('sess-sbc', `${l.telefone}@s.whatsapp.net`);
    const antesRecusar = astra.de('recusar').length;
    const antesAtender = astra.de('atender').length;
    const r = await recusar(s1.cookie, callId);
    expect(r.statusCode).toBe(200);
    expect(astra.de('recusar').length).toBe(antesRecusar);
    expect(astra.de('atender').length).toBe(antesAtender);
    const enc = dessa(callId, 'recebida-encerrada');
    expect(enc).toHaveLength(1);
    expect(enc[0]!.alvo).toEqual({ usuarioId: s1.id });
    expect(await historico(l.id)).toHaveLength(0);
    expect((await atender(s2.cookie, callId)).statusCode).toBe(200);
  });
});

describe('ligação recebida não atendida no discador', () => {
  it('call-ended com a oferta ainda aberta → histórico "recebida_nao_atendida" e recebida-encerrada', async () => {
    const l = await lead(sbc);
    const callId = await ofertar('sess-sbc', `${l.telefone}@s.whatsapp.net`);
    eventos.emit('call-ended', { sessionId: 'sess-sbc', id: callId, owner: null, reason: 'timeout', endedAt: Date.now() });
    await ate(async () => (await historico(l.id)).length === 1);
    const h = (await historico(l.id))[0];
    expect(h.texto).toBe('Ligação recebida, não atendida no discador');
    expect(h.usuario_id).toBeNull();
    expect(dessa(callId, 'recebida-encerrada')).toHaveLength(1);
    expect(dessa(callId, 'recebida-encerrada')[0]!.alvo).toEqual({ unidadeId: sbc, papel: 'gestor' });
    // Não atende mais: a oferta sumiu.
    const s = await sdr(sbc);
    expect((await atender(s.cookie, callId)).statusCode).toBe(409);
    // Um segundo fim da mesma chamada não duplica o histórico.
    eventos.emit('call-ended', { sessionId: 'sess-sbc', id: callId, owner: null, reason: 'timeout', endedAt: Date.now() });
    await esperar();
    expect(await historico(l.id)).toHaveLength(1);
  });

  it('oferta que expira pelo temporizador de 90 s → para de tocar; o fim depois deixa o histórico uma vez só (Ruling 25)', async () => {
    const l = await lead(sbc);
    const callId = novaChamada();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      tocar('sess-sbc', callId, `${l.telefone}@s.whatsapp.net`);
      const espera = async (cond: () => boolean | Promise<boolean>) => {
        const fim = Date.now() + 3000;
        while (Date.now() < fim && !(await cond())) await new Promise((r) => setImmediate(r));
        expect(await cond()).toBe(true);
      };
      await espera(() => dessa(callId, 'recebida').length > 0);
      vi.advanceTimersByTime(VALIDADE_OFERTA_MS + 1);
      await espera(() => dessa(callId, 'recebida-encerrada').length === 1);
      expect(await historico(l.id)).toHaveLength(0);
      // O fim real da chamada chegando depois grava o histórico; um segundo fim não duplica.
      eventos.emit('call-ended', { sessionId: 'sess-sbc', id: callId, owner: null, reason: 'timeout', endedAt: Date.now() });
      await espera(async () => (await historico(l.id)).length === 1);
      eventos.emit('call-ended', { sessionId: 'sess-sbc', id: callId, owner: null, reason: 'timeout', endedAt: Date.now() });
    } finally {
      vi.useRealTimers();
    }
    await esperar();
    expect(await historico(l.id)).toHaveLength(1);
    expect(dessa(callId, 'recebida-encerrada')).toHaveLength(1);
  });

  it('incoming-claimed por quem não é do discador (celular) → histórico e recebida-encerrada', async () => {
    const l = await lead(sbc);
    const callId = await ofertar('sess-sbc', `${l.telefone}@s.whatsapp.net`);
    eventos.emit('incoming-claimed', { sessionId: 'sess-sbc', id: callId, owner: 'phone' });
    await ate(async () => (await historico(l.id)).length === 1);
    expect(dessa(callId, 'recebida-encerrada')).toHaveLength(1);
  });

  it('incoming-claimed por um cliente do discador → some a oferta, sem histórico', async () => {
    const l = await lead(sbc);
    const callId = await ofertar('sess-sbc', `${l.telefone}@s.whatsapp.net`);
    eventos.emit('incoming-claimed', { sessionId: 'sess-sbc', id: callId, owner: 'ligar-sdr-99999' });
    await ate(() => dessa(callId, 'recebida-encerrada').length === 1);
    await esperar();
    expect(await historico(l.id)).toHaveLength(0);
  });

  it('atendida no discador e depois encerrada: sem histórico de não atendida', async () => {
    const s = await sdr(sbc);
    const l = await lead(sbc);
    const callId = await ofertar('sess-sbc', `${l.telefone}@s.whatsapp.net`);
    expect((await atender(s.cookie, callId)).statusCode).toBe(200);
    eventos.emit('incoming-claimed', { sessionId: 'sess-sbc', id: callId, owner: `ligar-sdr-${s.id}` });
    eventos.emit('call-ended', { sessionId: 'sess-sbc', id: callId, owner: `ligar-sdr-${s.id}`, reason: 'remote', endedAt: Date.now() });
    await esperar(300);
    expect(await historico(l.id)).toHaveLength(0);
    expect(dessa(callId, 'recebida-encerrada')).toHaveLength(1);
  });
});
