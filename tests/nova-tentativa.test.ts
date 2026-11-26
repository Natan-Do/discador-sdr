import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AstraFalso, EmissorFalso, appDeTeste, criarUsuario } from './ajuda/falsos.js';
import type { Pool } from '../server/db/pool.js';
import { criarSessao } from '../server/auth/sessao.js';
import { MAX_NAO_ATENDIDAS, liberacao } from '../server/dominio/automatica.js';
import { HORARIO_PADRAO } from '../server/dominio/horario.js';
import { itemAutomatica, registrarRecebidaPerdida } from '../server/automatica/servico.js';
import type { DepsLigacoes } from '../server/ligacoes/servico.js';

let app: FastifyInstance;
let pool: Pool;
let fechar: () => Promise<void>;
let astra: AstraFalso;
let agora = new Date('2026-11-23T13:00:00Z'); // segunda, 10:00 em São Paulo
let sbc: number;
let gestor: string;
const motivo: Record<string, number> = {};

const JSON_CT = { 'content-type': 'application/json' };
let seq = 0;
const em = (iso: string) => { agora = new Date(iso); };

async function lead(): Promise<number> {
  const t = `55119${String(60000000 + ++seq)}`;
  const { rows } = await pool.query(
    `insert into leads (unidade_id, telefone, telefone_chave, nome, origem, entrada_em, estado)
     values ($1,$2,$3,$4,'formulario',$5,'em_contato') returning id`,
    [sbc, t, t.slice(0, 4) + t.slice(-8), `Pessoa ${seq}`, agora]);
  return rows[0].id;
}

async function sdr(): Promise<string> {
  const id = await criarUsuario(pool, { login: `sdr-nt-${++seq}`, senha: 'x', unidadeId: sbc });
  return `ligar_sessao=${await criarSessao(pool, id, agora)}`;
}

const req = (method: 'POST' | 'PUT' | 'GET', url: string, cookie: string, payload?: object) =>
  app.inject({ method, url, headers: payload ? { ...JSON_CT, cookie } : { cookie }, payload });

/** Liga em `inicio`, encerra (atendida ou não) e salva o resultado `minutosDepois` depois, com o motivo dado. */
async function ligacaoCom(cookie: string, leadId: number, inicio: string, nomeMotivo: string, o: { atendida?: boolean } = {}): Promise<number> {
  em(inicio);
  const r = await req('POST', '/api/ligacoes', cookie, { leadId });
  expect(r.statusCode).toBe(200);
  const id: number = r.json().ligacaoId;
  if (o.atendida) await pool.query('update ligacoes set atendida_em = $2 where id = $1', [id, agora]);
  await pool.query(`update ligacoes set encerrada_em = $2, fim_motivo = 'hangup' where id = $1`, [id, agora]);
  // O resultado sai alguns minutos depois da ligação: o intervalo conta do início da ligação.
  em(new Date(agora.getTime() + 4 * 60_000).toISOString());
  const corpo: Record<string, unknown> = { motivoId: motivo[nomeMotivo] };
  if (nomeMotivo === 'Retornar depois') corpo.retornoEm = '2026-11-25T15:00:00Z';
  const s = await req('POST', `/api/ligacoes/${id}/resultado`, cookie, corpo);
  expect(s.statusCode, s.body).toBe(200);
  return id;
}

const leadDb = async (id: number) => (await pool.query('select * from leads where id = $1', [id])).rows[0];
const automatico = async (id: number) => liberacao(itemAutomatica(await leadDb(id)), MAX_NAO_ATENDIDAS, HORARIO_PADRAO);

beforeAll(async () => {
  astra = new AstraFalso();
  ({ app, pool, fechar } = await appDeTeste({ astra, eventos: new EmissorFalso(), relogio: () => new Date(agora) }));
  sbc = (await pool.query(`select id from unidades where slug = 'sbc'`)).rows[0].id;
  await pool.query(`update unidades set sessao_wa = 'sess-sbc' where id = $1`, [sbc]);
  for (const m of (await pool.query('select id, nome from motivos')).rows) motivo[m.nome] = m.id;
  const g = await criarUsuario(pool, { login: 'chefe-nt', senha: 'x', papel: 'gestor' });
  gestor = `ligar_sessao=${await criarSessao(pool, g, agora)}`;
});
afterAll(async () => { await fechar(); });

describe('novas tentativas de quem não atende', () => {
  it('T+30 min, T+2 h e T+4 h; depois da 4ª sem resposta sai da automática, fica na fila manual e nunca vira perdido', async () => {
    const c = await sdr();
    const l = await lead();
    await ligacaoCom(c, l, '2026-11-23T13:00:00Z', 'Não atendeu'); // 10:00
    expect(await leadDb(l)).toMatchObject({ nao_atendidas: 1, proximo_contato: new Date('2026-11-23T13:30:00Z') });
    expect(await automatico(l)).toEqual({ tipo: 'tentativa', liberadoEm: new Date('2026-11-23T13:30:00Z') });

    await ligacaoCom(c, l, '2026-11-23T13:30:00Z', 'Caixa postal/ocupado');
    expect(await leadDb(l)).toMatchObject({ nao_atendidas: 2, proximo_contato: new Date('2026-11-23T15:00:00Z') });

    await ligacaoCom(c, l, '2026-11-23T15:00:00Z', 'Não atendeu');
    expect(await leadDb(l)).toMatchObject({ nao_atendidas: 3, proximo_contato: new Date('2026-11-23T17:00:00Z') });
    expect(await automatico(l)).toEqual({ tipo: 'tentativa', liberadoEm: new Date('2026-11-23T17:00:00Z') });

    await ligacaoCom(c, l, '2026-11-23T17:00:00Z', 'Não atendeu'); // a última
    const ld = await leadDb(l);
    expect(ld).toMatchObject({ nao_atendidas: 4, tentativas: 4, estado: 'em_contato', motivo_final_id: null });
    expect(ld.proximo_contato).toEqual(new Date('2026-11-23T19:00:00Z'));
    expect(await automatico(l)).toBeNull();
  });

  it('tentativa que sai atrasada conta o intervalo a partir dela', async () => {
    const c = await sdr();
    const l = await lead();
    await ligacaoCom(c, l, '2026-11-23T13:00:00Z', 'Não atendeu');
    await ligacaoCom(c, l, '2026-11-23T14:10:00Z', 'Não atendeu'); // 40 min atrasada
    expect((await leadDb(l)).proximo_contato).toEqual(new Date('2026-11-23T15:40:00Z'));
  });

  it('conversa ("Retornar depois") zera a sequência; o retorno agendado segue automático', async () => {
    const c = await sdr();
    const l = await lead();
    await ligacaoCom(c, l, '2026-11-23T13:00:00Z', 'Não atendeu');
    await ligacaoCom(c, l, '2026-11-23T13:30:00Z', 'Não atendeu');
    await ligacaoCom(c, l, '2026-11-23T15:00:00Z', 'Retornar depois', { atendida: true });
    expect(await leadDb(l)).toMatchObject({ nao_atendidas: 0, estado: 'aguardando_retorno' });
    expect(await automatico(l)).toEqual({ tipo: 'retorno', liberadoEm: new Date('2026-11-25T15:00:00Z') });
    await ligacaoCom(c, l, '2026-11-25T15:00:00Z', 'Não atendeu');
    expect(await leadDb(l)).toMatchObject({ nao_atendidas: 1, proximo_contato: new Date('2026-11-25T15:30:00Z') });
  });

  it('chamada perdida do lead zera a sequência (e vira retorno automático, como hoje)', async () => {
    const c = await sdr();
    const l = await lead();
    for (const h of ['13:00', '13:30', '15:00', '17:00']) await ligacaoCom(c, l, `2026-11-23T${h}:00Z`, 'Não atendeu');
    expect(await automatico(l)).toBeNull();
    em('2026-11-23T18:00:00Z');
    const deps = { pool, astra, relogio: () => new Date(agora), tempoReal: app.tempoReal } as DepsLigacoes;
    expect(await registrarRecebidaPerdida(deps, l, agora, new Date('2026-11-23T17:59:30Z'))).toBe('retorno');
    expect(await leadDb(l)).toMatchObject({ nao_atendidas: 0 });
    expect((await automatico(l))?.tipo).toBe('recebida');
  });

  it('correção do gestor mantém a contagem coerente', async () => {
    const c = await sdr();
    const l = await lead();
    await ligacaoCom(c, l, '2026-11-23T13:00:00Z', 'Não atendeu');
    const ultima = await ligacaoCom(c, l, '2026-11-23T13:30:00Z', 'Não atendeu');
    expect((await leadDb(l)).nao_atendidas).toBe(2);
    const corrigir = (nome: string) => req('PUT', `/api/ligacoes/${ultima}/resultado`, gestor, { motivoId: motivo[nome] });

    em('2026-11-23T16:00:00Z');
    expect((await corrigir('Caixa postal/ocupado')).statusCode).toBe(200);
    expect(await leadDb(l)).toMatchObject({ nao_atendidas: 2, proximo_contato: new Date('2026-11-23T15:00:00Z') });

    expect((await corrigir('Número errado')).statusCode).toBe(200);
    expect(await leadDb(l)).toMatchObject({ nao_atendidas: 0, estado: 'perdido' });

    // De volta para "Não atendeu": a contagem é a de antes desta ligação + 1, e o prazo conta da ligação.
    expect((await corrigir('Não atendeu')).statusCode).toBe(200);
    expect(await leadDb(l)).toMatchObject({ nao_atendidas: 2, estado: 'em_contato', proximo_contato: new Date('2026-11-23T15:00:00Z') });
  });

  it('os três intervalos são configuráveis e substituem o prazo único', async () => {
    const cfg = (await req('GET', '/api/gestor/config', gestor)).json();
    expect(cfg).toMatchObject({ nova_tentativa_1_min: 30, nova_tentativa_2_min: 90, nova_tentativa_3_min: 120 });
    expect(cfg).not.toHaveProperty('reagendar_min');
    expect((await req('PUT', '/api/gestor/config', gestor, { nova_tentativa_1_min: 0 })).statusCode).toBe(400);
    expect((await req('PUT', '/api/gestor/config', gestor, { nova_tentativa_1_min: 10, nova_tentativa_2_min: 20 })).statusCode).toBe(200);
    try {
      const c = await sdr();
      const l = await lead();
      await ligacaoCom(c, l, '2026-11-23T13:00:00Z', 'Não atendeu');
      await ligacaoCom(c, l, '2026-11-23T13:10:00Z', 'Não atendeu');
      expect((await leadDb(l)).proximo_contato).toEqual(new Date('2026-11-23T13:30:00Z'));
    } finally {
      await req('PUT', '/api/gestor/config', gestor, { nova_tentativa_1_min: 30, nova_tentativa_2_min: 90 });
    }
  });
});
