import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { appDeTeste, criarUsuario } from './ajuda/falsos.js';
import type { Pool } from '../server/db/pool.js';
import { criarSessao } from '../server/auth/sessao.js';

let app: FastifyInstance;
let pool: Pool;
let fechar: () => Promise<void>;
const agora = new Date('2026-11-21T18:00:00Z');
let sbc: number;
let sa: number;
let gestorCookie: string;
let sdrA: { id: number; cookie: string };
let sdrB: { id: number; cookie: string };
let seq = 0;
const motivo: Record<string, number> = {};

async function lead(unidadeId: number, estado = 'novo', entrada = '2026-11-20T12:00:00Z'): Promise<number> {
  const n = ++seq;
  const { rows } = await pool.query(
    `insert into leads (unidade_id, telefone, telefone_chave, nome, origem, entrada_em, estado)
     values ($1,$2,$3,$4,'formulario',$5,$6) returning id`,
    [unidadeId, `5511900000${String(n).padStart(3, '0')}`, `5511${String(n).padStart(8, '0')}`, `Lead ${n}`, entrada, estado]);
  return rows[0].id;
}

type Lig = { sdr: number; unidade: number; lead: number; ini: string; atendeu?: number; falou?: number; motivo: string; marcou?: boolean };
async function ligacao(l: Lig): Promise<void> {
  const ini = new Date(l.ini);
  const atendida = l.atendeu !== undefined ? new Date(ini.getTime() + l.atendeu * 1000) : null;
  const fim = atendida ? new Date(atendida.getTime() + (l.falou ?? 0) * 1000) : new Date(ini.getTime() + 20_000);
  await pool.query(
    `insert into ligacoes (lead_id, unidade_id, sdr_id, direcao, call_id, iniciada_em, atendida_em, encerrada_em, motivo_id, marcou, resultado_em)
     values ($1,$2,$3,'saida',$4,$5,$6,$7,$8,$9,$7)`,
    [l.lead, l.unidade, l.sdr, `c-${++seq}`, ini, atendida, fim, motivo[l.motivo], l.marcou ?? false]);
}

const get = (url: string, cookie = gestorCookie) => app.inject({ method: 'GET', url, headers: { cookie } });

beforeAll(async () => {
  ({ app, pool, fechar } = await appDeTeste({ relogio: () => new Date(agora) }));
  const u = (await pool.query('select id, slug from unidades')).rows;
  sbc = u.find((x) => x.slug === 'sbc').id;
  sa = u.find((x) => x.slug === 'santo-andre').id;
  for (const m of (await pool.query('select id, nome from motivos')).rows) motivo[m.nome] = m.id;
  const g = await criarUsuario(pool, { login: 'chefe', senha: 'x', papel: 'gestor' });
  gestorCookie = `ligar_sessao=${await criarSessao(pool, g, agora)}`;
  const a = await criarUsuario(pool, { login: 'ana', senha: 'x', nome: 'Ana', unidadeId: sbc });
  const b = await criarUsuario(pool, { login: 'bia', senha: 'x', nome: 'Bia', unidadeId: sa });
  sdrA = { id: a, cookie: `ligar_sessao=${await criarSessao(pool, a, agora)}` };
  sdrB = { id: b, cookie: `ligar_sessao=${await criarSessao(pool, b, agora)}` };

  const l1 = await lead(sbc);
  const l2 = await lead(sbc, 'marcou');
  const l3 = await lead(sa);
  const l4 = await lead(sa);
  const l5 = await lead(sbc, 'perdido');
  const l6 = await lead(sa);
  const l7 = await lead(sa, 'perdido');
  const l8 = await lead(sbc);
  const l9 = await lead(sa);
  const antigo = await lead(sbc, 'novo', '2026-11-10T12:00:00Z');

  const A = (x: Omit<Lig, 'sdr' | 'unidade'>) => ligacao({ ...x, sdr: sdrA.id, unidade: sbc });
  const B = (x: Omit<Lig, 'sdr' | 'unidade'>) => ligacao({ ...x, sdr: sdrB.id, unidade: sa });
  // Dia 20 (São Paulo)
  await A({ lead: l1, ini: '2026-11-20T13:00:00Z', motivo: 'Não atendeu' });
  await A({ lead: l2, ini: '2026-11-20T14:00:00Z', atendeu: 10, falou: 60, motivo: 'Interesse no tratamento', marcou: true });
  await B({ lead: l3, ini: '2026-11-20T15:00:00Z', motivo: 'Número errado' });
  await B({ lead: l4, ini: '2026-11-21T02:30:00Z', motivo: 'Número errado' }); // 23:30 de 20/11 em SP
  // Dia 21 (São Paulo)
  await A({ lead: l1, ini: '2026-11-21T03:30:00Z', motivo: 'Não atendeu' }); // 00:30 de 21/11 em SP
  await A({ lead: l5, ini: '2026-11-21T13:00:00Z', atendeu: 5, falou: 120, motivo: 'Sem interesse' });
  await B({ lead: l6, ini: '2026-11-21T13:00:00Z', motivo: 'Não atendeu' });
  await B({ lead: l7, ini: '2026-11-21T14:00:00Z', atendeu: 3, falou: 30, motivo: 'Achou caro' });
  await A({ lead: l8, ini: '2026-11-21T15:00:00Z', motivo: 'Não atendeu' });
  await B({ lead: l9, ini: '2026-11-21T16:00:00Z', motivo: 'Caixa postal/ocupado' });
  // Fora do período: 19/11 23:59:59 SP e 22/11 00:00:00 SP
  await A({ lead: antigo, ini: '2026-11-20T02:59:59Z', atendeu: 1, falou: 999, motivo: 'Sem interesse' });
  await A({ lead: antigo, ini: '2026-11-22T03:00:00Z', motivo: 'Não atendeu' });
});
afterAll(async () => { await fechar(); });

describe('GET /api/painel', () => {
  it('totais exatos do gestor no período 20 a 21/11 (borda da meia-noite de São Paulo)', async () => {
    const r = await get('/api/painel?de=2026-11-20&ate=2026-11-21');
    expect(r.statusCode).toBe(200);
    const p = r.json();
    expect(p.totais).toEqual({
      ligacoes: 10, atendidas: 3, taxaAtendimento: 0.3, segundosFalados: 210, mediaSegundosAtendida: 70,
      marcadas: 1, conversao: 1 / 9, leadsNovos: 9, naFilaAgora: 7, leadsParados: 0, segundosPausado: 0,
    });
  });

  it('porDia usa o dia de São Paulo (23:30 e 00:30 caem em dias diferentes)', async () => {
    const p = (await get('/api/painel?de=2026-11-20&ate=2026-11-21')).json();
    expect(p.porDia).toEqual([
      { dia: '2026-11-20', ligacoes: 4, marcadas: 1 },
      { dia: '2026-11-21', ligacoes: 6, marcadas: 0 },
    ]);
  });

  it('motivosPerda conta só efeito perder, do maior para o menor', async () => {
    const p = (await get('/api/painel?de=2026-11-20&ate=2026-11-21')).json();
    expect(p.motivosPerda).toEqual([
      { motivo: 'Número errado', qtd: 2 }, { motivo: 'Achou caro', qtd: 1 }, { motivo: 'Sem interesse', qtd: 1 },
    ]);
  });

  it('porSdr e porUnidade batem com os totais', async () => {
    const p = (await get('/api/painel?de=2026-11-20&ate=2026-11-21')).json();
    const ana = p.porSdr.find((s: any) => s.id === sdrA.id);
    expect(ana).toMatchObject({ nome: 'Ana', unidade: 'São Bernardo do Campo', ligacoes: 5, atendidas: 2, segundosFalados: 180,
      mediaSegundosAtendida: 90, marcadas: 1, conversao: 0.25, taxaAtendimento: 0.4 });
    const bia = p.porSdr.find((s: any) => s.id === sdrB.id);
    expect(bia).toMatchObject({ ligacoes: 5, atendidas: 1, segundosFalados: 30, marcadas: 0, conversao: 0 });
    expect(p.porSdr.reduce((s: number, x: any) => s + x.ligacoes, 0)).toBe(10);
    const un = p.porUnidade.find((x: any) => x.id === sbc);
    expect(un).toMatchObject({ ligacoes: 5, atendidas: 2, leadsNovos: 4, naFilaAgora: 3 });
    expect(p.porUnidade.find((x: any) => x.id === sa)).toMatchObject({ ligacoes: 5, leadsNovos: 5, naFilaAgora: 4 });
  });

  it('filtro de unidade restringe tudo à unidade', async () => {
    const p = (await get(`/api/painel?de=2026-11-20&ate=2026-11-21&unidade=${sbc}`)).json();
    expect(p.totais).toEqual({
      ligacoes: 5, atendidas: 2, taxaAtendimento: 0.4, segundosFalados: 180, mediaSegundosAtendida: 90,
      marcadas: 1, conversao: 0.25, leadsNovos: 4, naFilaAgora: 3, leadsParados: 0, segundosPausado: 0,
    });
    expect(p.porUnidade.map((x: any) => x.id)).toEqual([sbc]);
    expect(p.porSdr.map((x: any) => x.id)).toEqual([sdrA.id]);
  });

  it('filtro de SDR restringe as ligações', async () => {
    const p = (await get(`/api/painel?de=2026-11-20&ate=2026-11-21&sdr=${sdrB.id}`)).json();
    expect(p.totais).toMatchObject({ ligacoes: 5, atendidas: 1, segundosFalados: 30, marcadas: 0 });
  });

  it('período de um dia só e dia sem ligações', async () => {
    const p = (await get('/api/painel?de=2026-11-20&ate=2026-11-20')).json();
    expect(p.totais).toMatchObject({ ligacoes: 4, atendidas: 1, segundosFalados: 60, marcadas: 1, conversao: 0.25 });
    const vazio = (await get('/api/painel?de=2026-11-01&ate=2026-11-02')).json();
    expect(vazio.totais).toMatchObject({ ligacoes: 0, taxaAtendimento: 0, mediaSegundosAtendida: 0, conversao: 0 });
    expect(vazio.porDia).toHaveLength(2);
  });

  it('sem datas usa hoje (dia de São Paulo do relógio)', async () => {
    const p = (await get('/api/painel')).json();
    expect(p.porDia).toEqual([{ dia: '2026-11-21', ligacoes: 6, marcadas: 0 }]);
  });

  it('datas inválidas → 400', async () => {
    expect((await get('/api/painel?de=2026-13-01&ate=2026-13-02')).statusCode).toBe(400);
    expect((await get('/api/painel?de=2026-11-21&ate=2026-11-20')).statusCode).toBe(400);
    expect((await get('/api/painel?de=abc')).statusCode).toBe(400);
    expect((await get('/api/painel?unidade=x')).statusCode).toBe(400);
  });

  it('SDR vê só os próprios números e ignora filtros (sdr=<outro>, unidade=<outra>)', async () => {
    const r = await get(`/api/painel?de=2026-11-20&ate=2026-11-21&sdr=${sdrB.id}&unidade=${sa}`, sdrA.cookie);
    expect(r.statusCode).toBe(200);
    const p = r.json();
    expect(p.totais).toEqual({
      ligacoes: 5, atendidas: 2, taxaAtendimento: 0.4, segundosFalados: 180, mediaSegundosAtendida: 90,
      marcadas: 1, conversao: 0.25, leadsNovos: 4, naFilaAgora: 3, leadsParados: 0, segundosPausado: 0,
    });
    expect(p.porSdr.map((x: any) => x.id)).toEqual([sdrA.id]);
  });

  it('sem sessão → 401', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/painel' })).statusCode).toBe(401);
  });
});

describe('GET /api/ligacoes', () => {
  it('lista com lead, SDR, duração e motivo; período e filtros', async () => {
    const r = await get(`/api/ligacoes?de=2026-11-20&ate=2026-11-21&unidade=${sbc}`);
    expect(r.statusCode).toBe(200);
    const j = r.json();
    expect(j.total).toBe(5);
    expect(j.itens).toHaveLength(5);
    const marcada = j.itens.find((x: any) => x.marcou === true);
    expect(marcada).toMatchObject({ sdrNome: 'Ana', unidade: 'São Bernardo do Campo', duracaoSegundos: 60, motivo: 'Interesse no tratamento',
      leadNome: expect.stringMatching(/^Lead /), pendente: false, telefoneFormatado: expect.stringMatching(/^\(\d\d\) /), corrigidoEm: null });
    expect(j.itens.map((x: any) => x.iniciadaEm)).toEqual([...j.itens.map((x: any) => x.iniciadaEm)].sort().reverse());
  });

  it('sem período lista tudo; SDR só as próprias', async () => {
    expect((await get('/api/ligacoes')).json().total).toBe(12);
    const r = (await get(`/api/ligacoes?sdr=${sdrB.id}`, sdrA.cookie)).json();
    expect(r.total).toBe(7);
    expect(r.itens.every((x: any) => x.sdrId === sdrA.id)).toBe(true);
  });

  it('página fora do intervalo vem vazia; página inválida → 400', async () => {
    expect((await get('/api/ligacoes?pagina=2')).json().itens).toEqual([]);
    expect((await get('/api/ligacoes?pagina=0')).statusCode).toBe(400);
  });
});

describe('leads parados (retrato de agora)', () => {
  let parado: number;
  beforeAll(async () => {
    // agora = sáb 15:00 em SP. Parado: entrou sex 09:00 (muito mais de 60 min úteis). Recente: sáb 12:45 (15 min úteis).
    parado = await lead(sbc, 'novo', '2026-11-20T12:00:00Z');
    await lead(sbc, 'novo', '2026-11-21T15:45:00Z');
    // Parado em Santo André, mas já ligaram para ele: não conta.
    const comLigacao = await lead(sa, 'novo', '2026-11-20T12:00:00Z');
    await ligacao({ sdr: sdrB.id, unidade: sa, lead: comLigacao, ini: '2026-11-21T16:00:00Z', motivo: 'Não atendeu' });
  });

  it('conta só o parado sem ligação; por unidade, com o filtro e para o SDR', async () => {
    const p = (await get('/api/painel?de=2026-11-21&ate=2026-11-21')).json();
    expect(p.totais.leadsParados).toBe(1);
    expect(p.porUnidade.find((x: any) => x.id === sbc).leadsParados).toBe(1);
    expect(p.porUnidade.find((x: any) => x.id === sa).leadsParados).toBe(0);
    expect(p.alertaParadoMin).toBe(60);
    // independe do período
    expect((await get('/api/painel?de=2026-01-01&ate=2026-01-02')).json().totais.leadsParados).toBe(1);
    expect((await get(`/api/painel?de=2026-11-21&ate=2026-11-21&unidade=${sa}`)).json().totais.leadsParados).toBe(0);
    expect((await get(`/api/painel?de=2026-11-21&ate=2026-11-21&unidade=${sbc}`)).json().totais.leadsParados).toBe(1);
    expect((await get('/api/painel', sdrA.cookie)).json().totais.leadsParados).toBe(1);
    expect((await get('/api/painel', sdrB.cookie)).json().totais.leadsParados).toBe(0);
  });

  it('lead reaberto recentemente não conta; depois disso volta a zerar', async () => {
    await pool.query(`insert into lead_historico (lead_id, tipo, texto, quando) values ($1, 'reaberto', 'x', $2)`, [parado, '2026-11-21T15:50:00Z']);
    expect((await get('/api/painel?de=2026-11-21&ate=2026-11-21')).json().totais.leadsParados).toBe(0);
  });
});
