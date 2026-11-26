import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { AstraFalso, EmissorFalso, appDeTeste, criarUsuario } from './ajuda/falsos.js';
import { ate } from './ajuda/esperar.js';
import type { Pool } from '../server/db/pool.js';
import { criarSessao } from '../server/auth/sessao.js';
import { criarEstado, tique, type DepsAgendador } from '../server/agendador.js';

let app: FastifyInstance;
let pool: Pool;
let fechar: () => Promise<void>;
let porta: number;
let agora = new Date('2026-11-25T15:00:00Z'); // quarta 12:00 em São Paulo
let sbc: number;
let gestor: string;
let gestorId: number;
let seq = 0;
const publicados: { alvo: { usuarioId?: number; unidadeId?: number; papel?: string }; evento: { tipo: string; [k: string]: unknown } }[] = [];

const JSON_CT = { 'content-type': 'application/json' };
/** Saldo de pausa do dia sem nada gasto (60 min de almoço, 25 de banheiro). */
const CHEIO = { almoco: 3600, banheiro: 1500, almocoMin: 60, banheiroMin: 25 };
const relogio = () => new Date(agora);
const em = (iso: string) => { agora = new Date(iso); };

type Sdr = { id: number; cookie: string };

async function sdr(): Promise<Sdr> {
  const id = await criarUsuario(pool, { login: `sdr-atd-${++seq}`, senha: 'x', unidadeId: sbc });
  return { id, cookie: `ligar_sessao=${await criarSessao(pool, id, agora)}` };
}

const get = (cookie: string) => app.inject({ method: 'GET', url: '/api/atendimento', headers: { cookie } });
const post = (url: string, cookie: string, payload: object = {}) =>
  app.inject({ method: 'POST', url, headers: { ...JSON_CT, cookie }, payload });
const comecar = (s: Sdr) => post('/api/atendimento/comecar', s.cookie);
const pausar = (s: Sdr, motivo: unknown = 'almoco') => post('/api/pausa', s.cookie, { motivo });
const voltar = (s: Sdr) => post('/api/pausa/voltar', s.cookie);

const pausasDe = async (id: number) =>
  (await pool.query('select motivo, inicio, fim from pausas where usuario_id = $1 order by id', [id])).rows;

/** Eventos de atendimento publicados sobre o usuário (para as abas dele e para o gestor). */
const eventosDe = (id: number) => publicados.filter(
  (p) => (p.evento.tipo === 'atendimento' && p.alvo.usuarioId === id)
    || (p.evento.tipo === 'situacao-sdr' && p.evento.usuarioId === id));

async function ligacaoSemResultado(s: Sdr, encerrada: boolean): Promise<void> {
  const t = `55119${String(70000000 + ++seq)}`;
  const leadId = (await pool.query(
    `insert into leads (unidade_id, telefone, telefone_chave, origem) values ($1,$2,$3,'avulso') returning id`,
    [sbc, t, t.slice(0, 4) + t.slice(-8)])).rows[0].id;
  await pool.query(
    `insert into ligacoes (lead_id, unidade_id, sdr_id, direcao, iniciada_em, encerrada_em) values ($1,$2,$3,'saida',$4,$5)`,
    [leadId, sbc, s.id, agora, encerrada ? agora : null]);
}

/** Abre o fluxo SSE do usuário e só devolve quando o servidor o registrou. */
async function abrirFluxo(s: Sdr): Promise<{ destruir(): void; fechar(): Promise<void> }> {
  const req = await new Promise<http.ClientRequest>((ok, falha) => {
    const r = http.get({ host: '127.0.0.1', port: porta, path: '/api/eventos', headers: { cookie: s.cookie } }, (res) => {
      res.resume();
      ok(r);
    });
    r.on('error', falha);
  });
  await ate(() => app.tempoReal.usuariosConectados().has(s.id));
  return {
    destruir: () => { req.destroy(); },
    /** Fecha e espera o usuário sair dos conectados (só para o último fluxo dele). */
    async fechar() {
      req.destroy();
      await ate(() => !app.tempoReal.usuariosConectados().has(s.id));
    },
  };
}

beforeAll(async () => {
  ({ app, pool, fechar } = await appDeTeste({ relogio }));
  sbc = (await pool.query(`select id from unidades where slug = 'sbc'`)).rows[0].id;
  gestorId = await criarUsuario(pool, { login: 'atd-chefe', senha: 'x', papel: 'gestor' });
  gestor = `ligar_sessao=${await criarSessao(pool, gestorId, agora)}`;
  const original = app.tempoReal.publicar;
  app.tempoReal.publicar = (alvo, evento) => {
    publicados.push({ alvo, evento });
    original(alvo, evento);
  };
  await app.listen({ port: 0, host: '127.0.0.1' });
  porta = (app.server.address() as AddressInfo).port;
});
afterAll(async () => { await fechar(); });
beforeEach(() => { em('2026-11-25T15:00:00Z'); publicados.length = 0; });

describe('começar atendimento', () => {
  it('antes do clique não está iniciado; depois do clique está', async () => {
    const s = await sdr();
    expect((await get(s.cookie)).json()).toEqual({ iniciado: false, pausa: null, saldo: CHEIO });
    const r = await comecar(s);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ iniciado: true, pausa: null, saldo: CHEIO });
    expect((await get(s.cookie)).json()).toEqual({ iniciado: true, pausa: null, saldo: CHEIO });
    expect(app.atendimento.iniciadoEm(s.id)).toEqual(new Date('2026-11-25T15:00:00Z'));
    expect(app.atendimento.iniciados()).toContain(s.id);
  });

  it('clicar de novo mantém o horário do primeiro começo e não publica outra vez', async () => {
    const s = await sdr();
    await comecar(s);
    em('2026-11-25T15:10:00Z');
    publicados.length = 0;
    expect((await comecar(s)).json()).toEqual({ iniciado: true, pausa: null, saldo: CHEIO });
    expect(app.atendimento.iniciadoEm(s.id)).toEqual(new Date('2026-11-25T15:00:00Z'));
    expect(eventosDe(s.id)).toEqual([]);
  });

  it('o gestor recebe 403 em todas as rotas', async () => {
    const respostas = [
      await get(gestor), await post('/api/atendimento/comecar', gestor),
      await post('/api/pausa', gestor, { motivo: 'almoco' }), await post('/api/pausa/voltar', gestor),
    ];
    for (const r of respostas) {
      expect(r.statusCode).toBe(403);
      expect(r.json()).toEqual({ erro: 'Só para SDR' });
    }
    expect(app.atendimento.iniciados()).not.toContain(gestorId);
    expect(await pausasDe(gestorId)).toEqual([]);
  });

  it('sem sessão → 401', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/atendimento' })).statusCode).toBe(401);
  });

  it('avisa as abas do SDR e o gestor', async () => {
    const s = await sdr();
    await comecar(s);
    expect(eventosDe(s.id)).toEqual([
      { alvo: { usuarioId: s.id }, evento: { tipo: 'atendimento', iniciado: true, pausa: null, saldo: CHEIO } },
      { alvo: { papel: 'gestor', soUnidade: sbc }, evento: { tipo: 'situacao-sdr', usuarioId: s.id } },
    ]);
  });
});

describe('pausa', () => {
  const ALMOCO = {
    id: expect.any(Number), motivo: 'almoco', motivoTexto: 'Almoço', inicio: '2026-11-25T15:00:00.000Z',
    limiteEm: '2026-11-25T16:00:00.000Z', segundosRestantes: 3600, liberada: false,
  };

  it('grava a pausa aberta, devolve o motivo e avisa as abas e o gestor', async () => {
    const s = await sdr();
    await comecar(s);
    publicados.length = 0;
    const r = await pausar(s);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ iniciado: true, pausa: ALMOCO, saldo: CHEIO });
    expect(await pausasDe(s.id)).toEqual([{ motivo: 'almoco', inicio: new Date('2026-11-25T15:00:00Z'), fim: null }]);
    expect((await get(s.cookie)).json()).toEqual({ iniciado: true, pausa: ALMOCO, saldo: CHEIO });
    expect(eventosDe(s.id)).toEqual([
      { alvo: { usuarioId: s.id }, evento: { tipo: 'atendimento', iniciado: true, pausa: ALMOCO, saldo: CHEIO } },
      { alvo: { papel: 'gestor', soUnidade: sbc }, evento: { tipo: 'situacao-sdr', usuarioId: s.id } },
    ]);
  });

  it.each([
    ['almoco', 'Almoço'], ['banheiro', 'Banheiro'],
  ])('motivo %s → "%s"', async (motivo, texto) => {
    const s = await sdr();
    expect((await pausar(s, motivo)).json().pausa.motivoTexto).toBe(texto);
  });

  it('já em pausa → 409, sem segunda linha', async () => {
    const s = await sdr();
    await pausar(s);
    const r = await pausar(s, 'banheiro');
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ erro: 'Você já está em pausa' });
    expect(await pausasDe(s.id)).toHaveLength(1);
  });

  it('duas abas pausando ao mesmo tempo → um 200 e um 409', async () => {
    const s = await sdr();
    const rs = await Promise.all([pausar(s), pausar(s, 'banheiro')]);
    expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(await pausasDe(s.id)).toHaveLength(1);
  });

  it.each([['cafe'], [undefined], [''], ['toString'], [1], [['almoco']]])('motivo inválido (%j) → 400', async (motivo) => {
    const s = await sdr();
    const r = await post('/api/pausa', s.cookie, { motivo });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toEqual({ erro: 'Escolha o motivo da pausa' });
    expect(await pausasDe(s.id)).toEqual([]);
  });

  it.each([['em andamento', false], ['encerrada sem resultado', true]])('com ligação %s → 409', async (_nome, encerrada) => {
    const s = await sdr();
    await ligacaoSemResultado(s, encerrada);
    const r = await pausar(s);
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ erro: 'Termine a ligação e o resultado antes de pausar' });
    expect(await pausasDe(s.id)).toEqual([]);
  });

  it('voltar encerra a pausa no horário do relógio; de novo → 200 sem mudar nada', async () => {
    const s = await sdr();
    await comecar(s);
    await pausar(s);
    em('2026-11-25T15:12:00Z');
    publicados.length = 0;
    const r = await voltar(s);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ iniciado: true, pausa: null, saldo: { ...CHEIO, almoco: 2880 } });
    expect((await pausasDe(s.id))[0].fim).toEqual(new Date('2026-11-25T15:12:00Z'));
    expect(eventosDe(s.id)).toEqual([
      { alvo: { usuarioId: s.id }, evento: { tipo: 'atendimento', iniciado: true, pausa: null, saldo: { ...CHEIO, almoco: 2880 } } },
      { alvo: { papel: 'gestor', soUnidade: sbc }, evento: { tipo: 'situacao-sdr', usuarioId: s.id } },
    ]);

    em('2026-11-25T15:20:00Z');
    publicados.length = 0;
    const r2 = await voltar(s);
    expect(r2.statusCode).toBe(200);
    expect(r2.json()).toEqual({ iniciado: true, pausa: null, saldo: { ...CHEIO, almoco: 2880 } });
    expect((await pausasDe(s.id))[0].fim).toEqual(new Date('2026-11-25T15:12:00Z'));
    expect(eventosDe(s.id)).toEqual([]);
  });

  it('depois de voltar dá para pausar de novo', async () => {
    const s = await sdr();
    await pausar(s);
    await voltar(s);
    expect((await pausar(s, 'banheiro')).statusCode).toBe(200);
    expect(await pausasDe(s.id)).toHaveLength(2);
  });
});

describe('sair', () => {
  it('encerra a pausa e o atendimento; a sessão seguinte começa do zero', async () => {
    const s = await sdr();
    await comecar(s);
    await pausar(s);
    em('2026-11-25T15:30:00Z');
    publicados.length = 0;
    expect((await post('/api/sair', s.cookie)).statusCode).toBe(200);
    expect((await pausasDe(s.id))[0].fim).toEqual(new Date('2026-11-25T15:30:00Z'));
    expect(app.atendimento.iniciadoEm(s.id)).toBeNull();
    expect(eventosDe(s.id)).toEqual([
      { alvo: { usuarioId: s.id }, evento: { tipo: 'atendimento', iniciado: false, pausa: null, saldo: { ...CHEIO, almoco: 1800 } } },
      { alvo: { papel: 'gestor', soUnidade: sbc }, evento: { tipo: 'situacao-sdr', usuarioId: s.id } },
    ]);
    const nova = `ligar_sessao=${await criarSessao(pool, s.id, agora)}`;
    expect((await get(nova)).json()).toEqual({ iniciado: false, pausa: null, saldo: { ...CHEIO, almoco: 1800 } });
  });

  it('não mexe no atendimento de outro SDR; gestor sai sem evento', async () => {
    const a = await sdr(), b = await sdr();
    await comecar(b);
    await pausar(b);
    publicados.length = 0;
    await post('/api/sair', a.cookie);
    const g = await criarUsuario(pool, { login: `atd-chefe-${++seq}`, senha: 'x', papel: 'gestor' });
    expect((await post('/api/sair', `ligar_sessao=${await criarSessao(pool, g, agora)}`)).statusCode).toBe(200);
    expect(publicados).toEqual([]);
    expect(app.atendimento.iniciadoEm(b.id)).not.toBeNull();
    expect((await pausasDe(b.id))[0].fim).toBeNull();
  });
});

describe('usuariosConectados', () => {
  it('lista quem tem ao menos um fluxo aberto', async () => {
    const s = await sdr();
    expect(app.tempoReal.usuariosConectados().has(s.id)).toBe(false);
    const f1 = await abrirFluxo(s);
    const conexoes = app.tempoReal.conexoes();
    const f2 = await abrirFluxo(s);
    await ate(() => app.tempoReal.conexoes() === conexoes + 1);
    f1.destruir(); // a segunda aba segue aberta
    await ate(() => app.tempoReal.conexoes() === conexoes);
    expect(app.tempoReal.usuariosConectados().has(s.id)).toBe(true);
    await f2.fechar();
  });
});

describe('agendador: SDR ausente', () => {
  const depsAgendador = (): DepsAgendador => ({
    pool, astra: new AstraFalso(), eventos: new EmissorFalso(), planilha: async () => null, relogio,
    segredos: { cifra: 'x' }, tempoReal: app.tempoReal, atendimento: app.atendimento, estado: criarEstado(),
  });
  const tiqueEm = async (deps: DepsAgendador, iso: string) => { em(iso); await tique(deps); };

  /** Pausa antiga, sem limite (de antes do limite de pausa). */
  const pausaSemLimite = (s: Sdr) => pool.query(`insert into pausas (usuario_id, motivo, inicio) values ($1, 'reuniao', $2)`, [s.id, agora]);

  it('fora durante a pausa com limite: pausa e atendimento ficam até o limite; depois, 2 tiques encerram', async () => {
    const s = await sdr();
    await comecar(s);
    await pausar(s); // almoço: até 13:00 (16:00Z)
    const deps = depsAgendador();

    for (const iso of ['2026-11-25T15:01:00Z', '2026-11-25T15:02:00Z', '2026-11-25T15:30:00Z']) await tiqueEm(deps, iso);
    expect((await pausasDe(s.id))[0].fim).toBeNull();
    expect(app.atendimento.iniciadoEm(s.id)).not.toBeNull();

    await tiqueEm(deps, '2026-11-25T16:01:00Z'); // a pausa acabou (fim = limite): ausente 1
    expect((await pausasDe(s.id))[0].fim).toEqual(new Date('2026-11-25T16:00:00Z'));
    expect(app.atendimento.iniciadoEm(s.id)).not.toBeNull();
    publicados.length = 0;
    await tiqueEm(deps, '2026-11-25T16:02:00Z');
    expect(app.atendimento.iniciadoEm(s.id)).toBeNull();
    expect(eventosDe(s.id)).toContainEqual({ alvo: { papel: 'gestor', soUnidade: sbc }, evento: { tipo: 'situacao-sdr', usuarioId: s.id } });
  });

  it('pausa antiga sem limite e sem conexão: o 1º tique mantém, o 2º encerra pausa e atendimento', async () => {
    const s = await sdr();
    await comecar(s);
    await pausaSemLimite(s);
    const deps = depsAgendador();

    await tiqueEm(deps, '2026-11-25T15:01:00Z');
    expect((await pausasDe(s.id))[0].fim).toBeNull();
    expect(app.atendimento.iniciadoEm(s.id)).not.toBeNull();

    publicados.length = 0;
    await tiqueEm(deps, '2026-11-25T15:02:00Z');
    expect((await pausasDe(s.id))[0].fim).toEqual(new Date('2026-11-25T15:02:00Z'));
    expect(app.atendimento.iniciadoEm(s.id)).toBeNull();
    expect(eventosDe(s.id)).toContainEqual({ alvo: { papel: 'gestor', soUnidade: sbc }, evento: { tipo: 'situacao-sdr', usuarioId: s.id } });
  });

  it('só com atendimento iniciado (sem pausa) também encerra no 2º tique', async () => {
    const s = await sdr();
    await comecar(s);
    const deps = depsAgendador();
    await tiqueEm(deps, '2026-11-25T15:01:00Z');
    expect(app.atendimento.iniciadoEm(s.id)).not.toBeNull();
    await tiqueEm(deps, '2026-11-25T15:02:00Z');
    expect(app.atendimento.iniciadoEm(s.id)).toBeNull();
  });

  it('só com pausa aberta sem limite (o serviço reiniciou e perdeu o atendimento) encerra a pausa no 2º tique', async () => {
    const s = await sdr();
    await pausaSemLimite(s);
    const deps = depsAgendador();
    await tiqueEm(deps, '2026-11-25T15:01:00Z');
    expect((await pausasDe(s.id))[0].fim).toBeNull();
    await tiqueEm(deps, '2026-11-25T15:02:00Z');
    expect((await pausasDe(s.id))[0].fim).toEqual(new Date('2026-11-25T15:02:00Z'));
  });

  it('quem está conectado não é encerrado', async () => {
    const s = await sdr();
    await comecar(s);
    await pausar(s);
    const f = await abrirFluxo(s);
    const deps = depsAgendador();
    for (const m of [1, 2, 3]) await tiqueEm(deps, `2026-11-25T15:0${m}:00Z`);
    expect((await pausasDe(s.id))[0].fim).toBeNull();
    expect(app.atendimento.iniciadoEm(s.id)).not.toBeNull();
    await f.fechar();
  });

  it('recarregar a página não encerra: reconectar zera a contagem de ausências', async () => {
    const s = await sdr();
    await comecar(s);
    await pausaSemLimite(s);
    const deps = depsAgendador();
    await tiqueEm(deps, '2026-11-25T15:01:00Z'); // ausente 1
    const f = await abrirFluxo(s);
    await tiqueEm(deps, '2026-11-25T15:02:00Z'); // voltou
    await f.fechar();
    await tiqueEm(deps, '2026-11-25T15:03:00Z'); // ausente 1 de novo
    expect((await pausasDe(s.id))[0].fim).toBeNull();
    expect(app.atendimento.iniciadoEm(s.id)).not.toBeNull();
    await tiqueEm(deps, '2026-11-25T15:04:00Z');
    expect((await pausasDe(s.id))[0].fim).toEqual(new Date('2026-11-25T15:04:00Z'));
  });

  it('quem reconecta enquanto outro é encerrado não é encerrado na mesma passada', async () => {
    await pool.query('update pausas set fim = inicio where fim is null'); // sobras dos testes anteriores
    const a = await sdr(), b = await sdr();
    await pausaSemLimite(a);
    await pausaSemLimite(b);
    let conectados = new Set<number>();
    const encerrados: number[] = [];
    const deps: DepsAgendador = {
      ...depsAgendador(),
      atendimento: undefined,
      tempoReal: {
        ...app.tempoReal,
        usuariosConectados: () => new Set(conectados),
        publicar: (alvo) => {
          if (alvo.usuarioId === undefined) return;
          // Enquanto o primeiro é encerrado, o outro abre o fluxo de novo.
          encerrados.push(alvo.usuarioId);
          conectados = new Set([a.id, b.id].filter((id) => id !== encerrados[0]));
        },
      },
    };
    await tiqueEm(deps, '2026-11-25T15:01:00Z');
    await tiqueEm(deps, '2026-11-25T15:02:00Z');
    expect(encerrados).toHaveLength(1);
    const abertas = await Promise.all([a, b].map(async (s) => (await pausasDe(s.id))[0].fim === null));
    expect(abertas.filter(Boolean)).toHaveLength(1);

    // A ausência de quem voltou recomeça do zero.
    conectados = new Set();
    await tiqueEm(deps, '2026-11-25T15:03:00Z');
    expect(encerrados).toHaveLength(1);
    await tiqueEm(deps, '2026-11-25T15:04:00Z');
    expect(encerrados).toHaveLength(2);
  });

  it('ausência antiga não conta para um atendimento novo', async () => {
    const s = await sdr();
    await comecar(s);
    const deps = depsAgendador();
    await tiqueEm(deps, '2026-11-25T15:01:00Z'); // ausente 1
    app.atendimento.encerrar(s.id);
    await tiqueEm(deps, '2026-11-25T15:02:00Z'); // nada aberto: sai da contagem
    await comecar(s);
    await tiqueEm(deps, '2026-11-25T15:03:00Z');
    expect(app.atendimento.iniciadoEm(s.id)).not.toBeNull();
  });
});

describe('app com agendador', () => {
  it('o agendador do app encerra o atendimento de quem saiu sem clicar em Sair', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const astra = new AstraFalso();
    const outro = await appDeTeste({ astra, relogio }, { agendador: true });
    try {
      const id = await criarUsuario(outro.pool, { login: 'atd-ligado', senha: 'x' });
      outro.app.atendimento.iniciar(id, relogio());
      for (const n of [1, 2]) {
        await vi.advanceTimersByTimeAsync(60_000);
        // `listarSessoes` é chamada depois da etapa dos ausentes: sinal de que a passada chegou lá.
        await ate(() => astra.de('listarSessoes').length === n);
        await new Promise((r) => setTimeout(r, 100));
      }
      await ate(() => outro.app.atendimento.iniciadoEm(id) === null);
    } finally {
      await outro.fechar();
      vi.useRealTimers();
    }
  });
});
