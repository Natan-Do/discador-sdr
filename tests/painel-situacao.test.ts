import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { appDeTeste, criarUsuario } from './ajuda/falsos.js';
import { ate } from './ajuda/esperar.js';
import type { Pool } from '../server/db/pool.js';
import { criarSessao } from '../server/auth/sessao.js';
import { criarAtendimento } from '../server/atendimento/estado.js';
import { situacaoSdrs } from '../server/painel/consultas.js';

let app: FastifyInstance;
let pool: Pool;
let fechar: () => Promise<void>;
let porta: number;
const PADRAO = '2026-11-25T17:30:00Z'; // quarta 14:30 em São Paulo
let agora = new Date(PADRAO);
let sbc: number;
let sa: number;
let gestor: string;
let seq = 0;
const publicados: { alvo: { usuarioId?: number; papel?: string }; evento: { tipo: string; [k: string]: unknown } }[] = [];

const JSON_CT = { 'content-type': 'application/json' };
/** Pausas antigas (Reunião, Atendimento presencial) e sem limite não gastam o saldo de almoço nem de banheiro. */
const CHEIO = { almoco: 3600, banheiro: 1500 };

type Sdr = { id: number; cookie: string };

async function sdr(nome: string, unidadeId = sbc, ativo = true): Promise<Sdr> {
  const id = await criarUsuario(pool, { login: `sit-${++seq}`, senha: 'x', nome, unidadeId, ativo });
  return { id, cookie: `ligar_sessao=${await criarSessao(pool, id, agora)}` };
}

async function pausa(s: Sdr, inicio: string, fim: string | null, motivo = 'almoco'): Promise<void> {
  // Pausa já encerrada: com limite (gasta o saldo, como as de hoje); aberta: antiga, sem limite.
  await pool.query('insert into pausas (usuario_id, motivo, inicio, fim, limite_em) values ($1,$2,$3,$4,$4)', [s.id, motivo, inicio, fim]);
}

async function ligacaoSemResultado(s: Sdr, encerrada: boolean): Promise<void> {
  const t = `55119${String(80000000 + ++seq)}`;
  const leadId = (await pool.query(
    `insert into leads (unidade_id, telefone, telefone_chave, origem) values ($1,$2,$3,'avulso') returning id`,
    [sbc, t, t.slice(0, 4) + t.slice(-8)])).rows[0].id;
  await pool.query(
    `insert into ligacoes (lead_id, unidade_id, sdr_id, direcao, iniciada_em, encerrada_em) values ($1,$2,$3,'saida',$4,$5)`,
    [leadId, sbc, s.id, agora, encerrada ? agora : null]);
}

const get = (url: string, cookie = gestor) => app.inject({ method: 'GET', url, headers: { cookie } });
const comecar = (s: Sdr, aba: unknown) =>
  app.inject({ method: 'POST', url: '/api/atendimento/comecar', headers: { ...JSON_CT, cookie: s.cookie }, payload: { aba } });

/** Abre o fluxo SSE de uma aba e só devolve quando o servidor o registrou. */
async function abrirAba(s: Sdr, aba: string | null): Promise<{ fechar(): Promise<void> }> {
  const antes = app.tempoReal.conexoes();
  const req = await new Promise<http.ClientRequest>((ok, falha) => {
    const path = aba === null ? '/api/eventos' : `/api/eventos?aba=${aba}`;
    const r = http.get({ host: '127.0.0.1', port: porta, path, headers: { cookie: s.cookie } }, (res) => {
      res.resume();
      ok(r);
    });
    r.on('error', falha);
  });
  await ate(() => app.tempoReal.conexoes() === antes + 1);
  return {
    async fechar() {
      const n = app.tempoReal.conexoes();
      req.destroy();
      await ate(() => app.tempoReal.conexoes() === n - 1);
    },
  };
}

beforeAll(async () => {
  ({ app, pool, fechar } = await appDeTeste({ relogio: () => new Date(agora) }));
  const u = (await pool.query('select id, slug from unidades')).rows;
  sbc = u.find((x) => x.slug === 'sbc').id;
  sa = u.find((x) => x.slug === 'santo-andre').id;
  const g = await criarUsuario(pool, { login: 'sit-chefe', senha: 'x', papel: 'gestor' });
  gestor = `ligar_sessao=${await criarSessao(pool, g, agora)}`;
  const original = app.tempoReal.publicar;
  app.tempoReal.publicar = (alvo, evento) => {
    publicados.push({ alvo, evento });
    original(alvo, evento);
  };
  await app.listen({ port: 0, host: '127.0.0.1' });
  porta = (app.server.address() as AddressInfo).port;
});
afterAll(async () => { await fechar(); });
beforeEach(async () => {
  agora = new Date(PADRAO);
  publicados.length = 0;
  await pool.query('delete from pausas');
  await pool.query('delete from ligacoes');
  await pool.query(`update usuarios set ativo = false where papel = 'sdr'`);
});

describe('situacaoSdrs', () => {
  it('uma situação por SDR ativo, na ordem do nome', async () => {
    const ligando = await sdr('Ana');
    const resultado = await sdr('Bia');
    const pausado = await sdr('Caio');
    const livre = await sdr('Duda');
    const desconectado = await sdr('Eva');
    await sdr('Inativo', sbc, false);
    await ligacaoSemResultado(ligando, false);
    await ligacaoSemResultado(resultado, true);
    await pausa(pausado, '2026-11-25T17:18:00Z', null, 'reuniao');
    await pausa(livre, '2026-11-25T15:00:00Z', '2026-11-25T15:10:00Z'); // pausa já encerrada não conta
    const atendimento = criarAtendimento();
    for (const s of [ligando, resultado, pausado, livre, desconectado]) atendimento.iniciar(s.id, agora);
    const conectados = new Set([ligando.id, resultado.id, pausado.id, livre.id]);

    const linha = (s: Sdr, nome: string, situacao: string) =>
      ({ id: s.id, nome, unidade: 'São Bernardo do Campo', situacao, pausa: null, saldoPausa: CHEIO, ausente: null });
    expect(await situacaoSdrs(pool, atendimento, conectados, sbc, agora)).toEqual([
      linha(ligando, 'Ana', 'em_ligacao'),
      linha(resultado, 'Bia', 'resultado'),
      { ...linha(pausado, 'Caio', 'pausado'), pausa: { motivoTexto: 'Reunião', desde: '2026-11-25T17:18:00.000Z', limiteEm: null } },
      { ...linha(livre, 'Duda', 'disponivel'), saldoPausa: { almoco: 3000, banheiro: 1500 } }, // 10 min de almoço gastos
      linha(desconectado, 'Eva', 'fora'),
    ]);
  });

  it('conectado sem atendimento iniciado → fora', async () => {
    const s = await sdr('Ana');
    expect((await situacaoSdrs(pool, criarAtendimento(), new Set([s.id]), null, agora))[0].situacao).toBe('fora');
  });

  it('prioridade: ligação antes de resultado antes de pausa antes de fora', async () => {
    const a = await sdr('Ana');
    const b = await sdr('Bia');
    const c = await sdr('Caio');
    await ligacaoSemResultado(a, false);
    await pausa(a, '2026-11-25T17:00:00Z', null);
    await ligacaoSemResultado(b, true);
    await pausa(b, '2026-11-25T17:00:00Z', null);
    await pausa(c, '2026-11-25T17:00:00Z', null); // desconectado e em pausa: pausado
    const r = await situacaoSdrs(pool, criarAtendimento(), new Set(), null, agora);
    expect(r.map((x) => x.situacao)).toEqual(['em_ligacao', 'resultado', 'pausado']);
  });

  it('filtra pela unidade; sem filtro traz todas; gestor não aparece', async () => {
    const a = await sdr('Ana', sbc);
    const b = await sdr('Bia', sa);
    const at = criarAtendimento();
    expect((await situacaoSdrs(pool, at, new Set(), sa, agora)).map((x) => x.id)).toEqual([b.id]);
    expect((await situacaoSdrs(pool, at, new Set(), null, agora)).map((x) => x.id)).toEqual([a.id, b.id]);
  });
});

describe('GET /api/painel/sdrs', () => {
  const situacaoDe = async (s: Sdr) =>
    (await get('/api/painel/sdrs')).json().find((x: any) => x.id === s.id).situacao;

  it('SDR → 403; sem sessão → 401; unidade inválida → 400', async () => {
    const s = await sdr('Ana');
    expect((await get('/api/painel/sdrs', s.cookie)).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/painel/sdrs' })).statusCode).toBe(401);
    expect((await get('/api/painel/sdrs?unidade=x')).statusCode).toBe(400);
  });

  it('gestor recebe a lista da unidade, com há quanto tempo a pausa dura pelo relógio do servidor', async () => {
    const a = await sdr('Ana', sbc);
    await sdr('Bia', sa);
    await pausa(a, '2026-11-25T17:18:00Z', null, 'presencial');
    const r = await get(`/api/painel/sdrs?unidade=${sbc}`);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual([{
      id: a.id, nome: 'Ana', unidade: 'São Bernardo do Campo', situacao: 'pausado',
      pausa: { motivoTexto: 'Atendimento presencial', desde: '2026-11-25T17:18:00.000Z', limiteEm: null, segundos: 720, restante: null },
      saldoPausa: CHEIO, ausente: null,
    }]);
  });

  it('disponível só com uma aba conectada que clicou em Começar; recarregar volta a "fora" até novo clique', async () => {
    const s = await sdr('Ana');
    const aba1 = await abrirAba(s, 'aba-um');
    expect(await situacaoDe(s)).toBe('fora'); // conectado, sem clique
    await comecar(s, 'aba-um');
    expect(await situacaoDe(s)).toBe('disponivel');

    await aba1.fechar(); // recarregou: a aba nova tem outro id e ainda não clicou
    const aba2 = await abrirAba(s, 'aba-dois');
    expect(app.atendimento.iniciadoEm(s.id)).not.toBeNull(); // o servidor não encerra nada
    expect(await situacaoDe(s)).toBe('fora');

    publicados.length = 0;
    await comecar(s, 'aba-dois');
    expect(await situacaoDe(s)).toBe('disponivel');
    expect(publicados).toEqual([{ alvo: { papel: 'gestor', soUnidade: sbc }, evento: { tipo: 'situacao-sdr', usuarioId: s.id } }]);
    publicados.length = 0;
    await comecar(s, 'aba-dois'); // repetido: nada muda
    expect(publicados).toEqual([]);
    await aba2.fechar();
    expect(await situacaoDe(s)).toBe('fora');
  });

  it('outra aba (ou aparelho) sem clique não tira a que está atendendo', async () => {
    const s = await sdr('Ana');
    const computador = await abrirAba(s, 'computador');
    await comecar(s, 'computador');
    const celular = await abrirAba(s, 'celular');
    expect(await situacaoDe(s)).toBe('disponivel');
    await computador.fechar();
    expect(await situacaoDe(s)).toBe('fora');
    await celular.fechar();
  });

  it('aba ausente ou inválida não vale como aba que clicou', async () => {
    const s = await sdr('Ana');
    const sem = await abrirAba(s, null);
    for (const aba of [undefined, '', 7, 'x'.repeat(65), 'com espaço']) {
      expect((await comecar(s, aba)).statusCode).toBe(200);
      expect(await situacaoDe(s)).toBe('fora');
    }
    await sem.fechar();
  });

  it('sair esquece as abas que clicaram', async () => {
    const s = await sdr('Ana');
    await comecar(s, 'aba-um');
    await app.inject({ method: 'POST', url: '/api/sair', headers: { ...JSON_CT, cookie: s.cookie }, payload: {} });
    const nova = { id: s.id, cookie: `ligar_sessao=${await criarSessao(pool, s.id, agora)}` };
    const f = await abrirAba(nova, 'aba-um');
    await comecar(nova, 'outra');
    expect(await situacaoDe(nova)).toBe('fora');
    await f.fechar();
  });
});

describe('tempo pausado no painel', () => {
  const painel = async (consulta = '', cookie = gestor) => (await get(`/api/painel${consulta}`, cookie)).json();
  const porSdr = (p: any, s: Sdr) => p.porSdr.find((x: any) => x.id === s.id).segundosPausado;

  it('soma as pausas de hoje; a aberta conta até agora', async () => {
    const a = await sdr('Ana');
    const b = await sdr('Bia', sa);
    await pausa(a, '2026-11-25T14:50:00Z', '2026-11-25T15:20:00Z'); // 11:50–12:20 em SP
    await pausa(b, '2026-11-25T17:00:00Z', null); // desde 14:00; agora 14:30
    const p = await painel();
    expect(porSdr(p, a)).toBe(1800);
    expect(porSdr(p, b)).toBe(1800);
    expect(p.totais.segundosPausado).toBe(3600);
    expect(p.porUnidade.find((u: any) => u.id === sbc).segundosPausado).toBe(1800);
    expect(p.porUnidade.find((u: any) => u.id === sa).segundosPausado).toBe(1800);
  });

  it('pausa que cruza a meia-noite conta só a parte de cada dia', async () => {
    const a = await sdr('Ana');
    await pausa(a, '2026-11-25T02:40:00Z', '2026-11-25T03:10:00Z'); // 23:40 de 24 até 00:10 de 25 em SP
    expect(porSdr(await painel(), a)).toBe(600);
    expect(porSdr(await painel('?de=2026-11-24&ate=2026-11-24'), a)).toBe(1200);
    expect(porSdr(await painel('?de=2026-11-24&ate=2026-11-25'), a)).toBe(1800);
    expect((await painel('?de=2026-11-23&ate=2026-11-23')).totais.segundosPausado).toBe(0);
  });

  it('pausa ainda aberta, começada antes do período, vai só até o fim dele', async () => {
    const a = await sdr('Ana');
    await pausa(a, '2026-11-24T02:00:00Z', null); // 23:00 de 23/11 em SP
    expect(porSdr(await painel('?de=2026-11-24&ate=2026-11-24'), a)).toBe(86_400);
    expect(porSdr(await painel(), a)).toBe(14.5 * 3600);
    expect((await painel('?de=2026-11-26&ate=2026-11-26')).totais.segundosPausado).toBe(0);
  });

  it('filtros de SDR e unidade; SDR vê só o próprio', async () => {
    const a = await sdr('Ana');
    const b = await sdr('Bia', sa);
    await pausa(a, '2026-11-25T14:00:00Z', '2026-11-25T14:10:00Z');
    await pausa(b, '2026-11-25T14:00:00Z', '2026-11-25T14:20:00Z');
    expect((await painel(`?unidade=${sa}`)).totais.segundosPausado).toBe(1200);
    const filtrado = await painel(`?sdr=${a.id}`);
    expect(filtrado.totais.segundosPausado).toBe(600);
    // Sem nenhuma ligação, a unidade do SDR filtrado aparece pela pausa.
    expect(filtrado.porUnidade.map((u: any) => [u.id, u.segundosPausado])).toEqual([[sbc, 600]]);
    const proprio = await painel(`?sdr=${b.id}&unidade=${sa}`, a.cookie);
    expect(proprio.totais.segundosPausado).toBe(600);
    expect(proprio.porSdr.map((x: any) => x.id)).toEqual([a.id]);
  });

  it('SDR desativado que pausou no período continua na tabela', async () => {
    const a = await sdr('Ana', sbc, false);
    await pausa(a, '2026-11-25T14:00:00Z', '2026-11-25T14:10:00Z');
    expect(porSdr(await painel(), a)).toBe(600);
  });
});
