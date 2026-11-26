import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { AstraFalso, EmissorFalso, appDeTeste, criarUsuario } from './ajuda/falsos.js';
import { ate } from './ajuda/esperar.js';
import type { Pool } from '../server/db/pool.js';
import { criarSessao } from '../server/auth/sessao.js';
import { criarApp } from '../server/app.js';
import { criarEstado, tique, type DepsAgendador } from '../server/agendador.js';
import type { Temporizador } from '../server/atendimento/limite.js';

let app: FastifyInstance;
let pool: Pool;
let fechar: () => Promise<void>;
let agora = new Date('2026-11-25T15:00:00Z'); // quarta 12:00 em São Paulo
let sbc: number;
let outra: number;
let gestor: string;
let gestorId: number;
let seq = 0;
const publicados: { alvo: { usuarioId?: number; unidadeId?: number; papel?: string }; evento: { tipo: string; [k: string]: unknown } }[] = [];

type Agendado = { fn: () => void; ms: number; cancelado: boolean };
const agendados: Agendado[] = [];
const temporizador: Temporizador = (fn, ms) => {
  const t: Agendado = { fn, ms, cancelado: false };
  agendados.push(t);
  return () => { t.cancelado = true; };
};
const vivos = () => agendados.filter((t) => !t.cancelado);

const JSON_CT = { 'content-type': 'application/json' };
const relogio = () => new Date(agora);
const em = (iso: string) => { agora = new Date(iso); };
const MIN = 60_000;
const SALDO_CHEIO = { almoco: 3600, banheiro: 1500, almocoMin: 60, banheiroMin: 25 };

type Sdr = { id: number; cookie: string };

async function sdr(unidadeId = sbc): Promise<Sdr> {
  const id = await criarUsuario(pool, { login: `sdr-lim-${++seq}`, senha: 'x', unidadeId });
  return { id, cookie: `ligar_sessao=${await criarSessao(pool, id, agora)}` };
}

const get = (url: string, cookie: string) => app.inject({ method: 'GET', url, headers: { cookie } });
const post = (url: string, cookie: string, payload: object = {}) =>
  app.inject({ method: 'POST', url, headers: { ...JSON_CT, cookie }, payload });
const put = (url: string, cookie: string, payload: object) =>
  app.inject({ method: 'PUT', url, headers: { ...JSON_CT, cookie }, payload });
const visao = async (s: Sdr) => (await get('/api/atendimento', s.cookie)).json();
const pausar = (s: Sdr, motivo = 'banheiro') => post('/api/pausa', s.cookie, { motivo });
const voltar = (s: Sdr) => post('/api/pausa/voltar', s.cookie);
const liberar = (id: number, cookie = gestor) => post(`/api/painel/sdrs/${id}/liberar-pausa`, cookie);
const usarCodigo = (s: Sdr, codigo: unknown, motivo: unknown = 'banheiro') => post('/api/pausa/codigo', s.cookie, { codigo, motivo });
const errado = (c: string) => String((Number(c) + 1) % 1_000_000).padStart(6, '0');

const pausasDe = async (id: number) => (await pool.query(
  'select id, motivo, inicio, fim, limite_em, encerrada_por, liberacao_id from pausas where usuario_id = $1 order by id', [id])).rows;

/** Pausa já feita (gravada direto), para gastar o saldo. */
async function pausaFeita(id: number, motivo: string, de: string, ate: string): Promise<void> {
  await pool.query('insert into pausas (usuario_id, motivo, inicio, fim, limite_em) values ($1,$2,$3,$4,$4)', [id, motivo, de, ate]);
}

beforeAll(async () => {
  ({ app, pool, fechar } = await appDeTeste({ relogio, temporizador }));
  sbc = (await pool.query(`select id from unidades where slug = 'sbc'`)).rows[0].id;
  outra = (await pool.query(`select id from unidades where slug = 'santo-andre'`)).rows[0].id;
  gestorId = await criarUsuario(pool, { login: 'lim-chefe', senha: 'x', papel: 'gestor' });
  gestor = `ligar_sessao=${await criarSessao(pool, gestorId, agora)}`;
  const original = app.tempoReal.publicar;
  app.tempoReal.publicar = (alvo, evento) => {
    publicados.push({ alvo, evento });
    original(alvo, evento);
  };
});
afterAll(async () => { await fechar(); });
beforeEach(() => { em('2026-11-25T15:00:00Z'); publicados.length = 0; agendados.length = 0; });

describe('saldo de pausa do dia', () => {
  it('começa com 60 min de almoço e 25 min de banheiro', async () => {
    const s = await sdr();
    expect(await visao(s)).toEqual({ iniciado: false, pausa: null, saldo: SALDO_CHEIO });
  });

  it('pausa de banheiro vai até o saldo; voltar desconta só o tempo usado', async () => {
    const s = await sdr();
    const r = await pausar(s);
    expect(r.statusCode).toBe(200);
    expect(r.json().pausa).toMatchObject({
      motivo: 'banheiro', motivoTexto: 'Banheiro', inicio: '2026-11-25T15:00:00.000Z', limiteEm: '2026-11-25T15:25:00.000Z',
      segundosRestantes: 1500, liberada: false,
    });
    em('2026-11-25T15:05:00Z');
    expect((await visao(s)).pausa.segundosRestantes).toBe(1200);
    await voltar(s);
    expect((await pausasDe(s.id))[0]).toMatchObject({ fim: new Date('2026-11-25T15:05:00Z'), encerrada_por: 'voltar' });
    expect((await visao(s)).saldo).toMatchObject({ banheiro: 1200, almoco: 3600 });

    em('2026-11-25T16:00:00Z');
    expect((await pausar(s)).json().pausa.limiteEm).toBe('2026-11-25T16:20:00.000Z');
  });

  it('o banheiro soma várias pausas; o almoço tem saldo próprio', async () => {
    const s = await sdr();
    await pausaFeita(s.id, 'banheiro', '2026-11-25T11:00:00Z', '2026-11-25T11:05:00Z');
    await pausaFeita(s.id, 'banheiro', '2026-11-25T12:00:00Z', '2026-11-25T12:07:00Z');
    await pausaFeita(s.id, 'almoco', '2026-11-25T13:00:00Z', '2026-11-25T13:40:00Z');
    expect((await visao(s)).saldo).toMatchObject({ banheiro: 780, almoco: 1200 });
    expect((await pausar(s, 'almoco')).json().pausa.limiteEm).toBe('2026-11-25T15:20:00.000Z');
  });

  it('só Almoço e Banheiro podem ser escolhidos; pausas antigas de outros motivos não contam', async () => {
    const s = await sdr();
    await pausaFeita(s.id, 'reuniao', '2026-11-25T11:00:00Z', '2026-11-25T11:30:00Z');
    for (const motivo of ['reuniao', 'presencial']) {
      const r = await pausar(s, motivo);
      expect(r.statusCode).toBe(400);
      expect(r.json()).toEqual({ erro: 'Escolha o motivo da pausa' });
    }
    expect((await visao(s)).saldo).toEqual(SALDO_CHEIO);
  });

  it('banheiro esgotado: 409 e o almoço continua disponível (e o contrário)', async () => {
    const s = await sdr();
    await pausaFeita(s.id, 'banheiro', '2026-11-25T11:00:00Z', '2026-11-25T11:25:00Z');
    const r = await pausar(s, 'banheiro');
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ erro: 'Sem pausa de banheiro disponível hoje' });
    expect(await pausasDe(s.id)).toHaveLength(1);
    await pausaFeita(s.id, 'almoco', '2026-11-25T12:00:00Z', '2026-11-25T13:00:00Z');
    expect((await pausar(s, 'almoco')).json()).toEqual({ erro: 'Sem pausa de almoço disponível hoje' });
    const t = await sdr();
    await pausaFeita(t.id, 'almoco', '2026-11-25T12:00:00Z', '2026-11-25T13:00:00Z');
    expect((await pausar(t, 'banheiro')).statusCode).toBe(200);
  });

  it('menos de 1 minuto de saldo não abre pausa (acabaria numa ligação automática sem ninguém)', async () => {
    const s = await sdr();
    await pausaFeita(s.id, 'banheiro', '2026-11-25T11:00:00Z', '2026-11-25T11:24:01Z'); // restam 59 s
    const r = await pausar(s, 'banheiro');
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ erro: 'Sem pausa de banheiro disponível hoje' });
    expect(await pausasDe(s.id)).toHaveLength(1);
    const t = await sdr();
    await pausaFeita(t.id, 'banheiro', '2026-11-25T11:00:00Z', '2026-11-25T11:24:00Z'); // resta 1 min
    expect((await pausar(t, 'banheiro')).json().pausa.limiteEm).toBe('2026-11-25T15:01:00.000Z');
  });

  it('pausas antigas sem limite (de antes do saldo) não gastam o saldo novo', async () => {
    const s = await sdr();
    await pool.query(
      `insert into pausas (usuario_id, motivo, inicio, fim) values ($1,'almoco','2026-11-25T11:00:00Z','2026-11-25T11:30:00Z'),
                                                               ($1,'banheiro','2026-11-25T12:00:00Z','2026-11-25T12:10:00Z')`, [s.id]);
    expect((await visao(s)).saldo).toEqual(SALDO_CHEIO);
    expect((await pausar(s, 'almoco')).json().pausa.limiteEm).toBe('2026-11-25T16:00:00.000Z');
  });

  it('o dia é o de São Paulo: o saldo volta à meia-noite de lá (03:00 UTC)', async () => {
    const s = await sdr();
    await pausaFeita(s.id, 'banheiro', '2026-11-25T15:00:00Z', '2026-11-25T15:25:00Z');
    await pausaFeita(s.id, 'almoco', '2026-11-25T16:00:00Z', '2026-11-25T17:00:00Z');
    em('2026-11-26T02:59:59Z'); // 23:59:59 do dia 25
    expect((await visao(s)).saldo).toMatchObject({ banheiro: 0, almoco: 0 });
    em('2026-11-26T03:00:00Z'); // 00:00 do dia 26
    expect((await visao(s)).saldo).toEqual(SALDO_CHEIO);
  });

  it('pausa que atravessa a meia-noite conta só no dia em que começou', async () => {
    const s = await sdr();
    await pausaFeita(s.id, 'banheiro', '2026-11-25T20:00:00Z', '2026-11-25T20:15:00Z');
    em('2026-11-26T02:55:00Z'); // 23:55 do dia 25: restam 10 min
    expect((await pausar(s)).json().pausa.limiteEm).toBe('2026-11-26T03:05:00.000Z');
    em('2026-11-26T03:02:00Z');
    await voltar(s);
    // Dia 26: nada usado ainda.
    expect((await visao(s)).saldo.banheiro).toBe(1500);
    // Dia 25: 15 + 7 min.
    em('2026-11-26T02:59:00Z');
    expect((await visao(s)).saldo.banheiro).toBe(180);
  });

  it('sair do sistema e voltar não devolve tempo', async () => {
    const s = await sdr();
    await pausar(s);
    em('2026-11-25T15:08:00Z');
    expect((await post('/api/sair', s.cookie)).statusCode).toBe(200);
    expect((await pausasDe(s.id))[0]).toMatchObject({ fim: new Date('2026-11-25T15:08:00Z'), encerrada_por: 'saida' });
    const nova = { ...s, cookie: `ligar_sessao=${await criarSessao(pool, s.id, agora)}` };
    expect((await visao(nova)).saldo.banheiro).toBe(1020);
  });

  it('Sair enquanto outra aba grava uma pausa: espera a trava do usuário e encerra a pausa', async () => {
    const s = await sdr();
    const c = await pool.connect();
    try {
      // A outra aba no meio de POST /api/pausa: usuário travado, pausa inserida, ainda sem commit.
      await c.query('begin');
      await c.query('select id from usuarios where id = $1 for no key update', [s.id]);
      await c.query(`insert into pausas (usuario_id, motivo, inicio, limite_em) values ($1, 'banheiro', $2, $3)`,
        [s.id, agora, new Date(agora.getTime() + 25 * MIN)]);
      const saida = post('/api/sair', s.cookie);
      // Sem a trava, Sair termina antes do commit e a pausa fica aberta; com ela, espera na linha do usuário.
      const esperando = ate(async () => ((await pool.query(
        `select 1 from pg_locks where locktype = 'tuple' and relation = 'usuarios'::regclass`)).rowCount ?? 0) > 0)
        .catch(() => undefined);
      await Promise.race([saida, esperando]);
      await c.query('commit');
      expect((await saida).statusCode).toBe(200);
    } finally {
      c.release();
    }
    expect((await pausasDe(s.id))[0]).toMatchObject({ fim: new Date('2026-11-25T15:00:00Z'), encerrada_por: 'saida' });
  });

  it('voltar depois do limite (antes do servidor encerrar) grava o fim no limite', async () => {
    const s = await sdr();
    await pausar(s);
    em('2026-11-25T15:40:00Z');
    await voltar(s);
    expect((await pausasDe(s.id))[0]).toMatchObject({ fim: new Date('2026-11-25T15:25:00Z'), encerrada_por: 'limite' });
    expect((await visao(s)).saldo.banheiro).toBe(0);
  });
});

describe('fim da pausa pelo limite', () => {
  it('o servidor agenda o fim e encerra no horário, avisando o SDR e o gestor', async () => {
    const s = await sdr();
    await post('/api/atendimento/comecar', s.cookie);
    await pausar(s);
    expect(vivos().map((t) => t.ms)).toEqual([25 * MIN]);
    em('2026-11-25T15:25:00Z');
    publicados.length = 0;
    vivos()[0].fn();
    await ate(async () => (await pausasDe(s.id))[0].fim !== null);
    expect((await pausasDe(s.id))[0]).toMatchObject({ fim: new Date('2026-11-25T15:25:00Z'), encerrada_por: 'limite' });
    await ate(() => publicados.length >= 2);
    expect(publicados).toContainEqual({
      alvo: { usuarioId: s.id },
      evento: { tipo: 'atendimento', iniciado: true, pausa: null, saldo: { ...SALDO_CHEIO, banheiro: 0 } },
    });
    expect(publicados).toContainEqual({ alvo: { papel: 'gestor', soUnidade: sbc }, evento: { tipo: 'situacao-sdr', usuarioId: s.id } });
  });

  it('temporizador adiantado não encerra antes: reagenda para o que falta', async () => {
    const s = await sdr();
    await pausar(s);
    em('2026-11-25T15:24:58Z');
    vivos()[0].fn();
    await ate(() => vivos().length === 2);
    expect((await pausasDe(s.id))[0].fim).toBeNull();
    expect(vivos()[1].ms).toBe(2000);
  });

  it('passado o limite, a pausa já não bloqueia a ligação automática (mesmo antes de ser gravada)', async () => {
    const s = await sdr();
    await post('/api/atendimento/comecar', s.cookie);
    await pausar(s);
    em('2026-11-25T15:24:59Z');
    expect((await get('/api/automatica', s.cookie)).json().bloqueio).toBe('pausado');
    em('2026-11-25T15:25:00Z');
    expect((await get('/api/automatica', s.cookie)).json().bloqueio).not.toBe('pausado');
    expect((await visao(s)).pausa).toBeNull();
    expect((await pausasDe(s.id))[0].fim).toBeNull(); // ainda não gravada: o temporizador não disparou
  });

  it('o tique do agendador encerra as vencidas no limite, mesmo atrasado', async () => {
    const s = await sdr();
    await pausar(s, 'almoco');
    const deps: DepsAgendador = {
      pool, astra: new AstraFalso(), eventos: new EmissorFalso(), planilha: async () => null, relogio,
      segredos: { cifra: 'x' }, tempoReal: app.tempoReal, atendimento: app.atendimento, estado: criarEstado(),
    };
    em('2026-11-25T16:25:00Z');
    await tique(deps);
    expect((await pausasDe(s.id))[0]).toMatchObject({ fim: new Date('2026-11-25T16:00:00Z'), encerrada_por: 'limite' });
  });

  it('serviço reiniciado: reagenda as abertas e encerra no limite as que venceram enquanto estava parado', async () => {
    const a = await sdr(), b = await sdr();
    await pausar(a); // até 15:25
    em('2026-11-25T15:10:00Z');
    await pausar(b, 'almoco'); // até 16:10
    em('2026-11-25T15:30:00Z');
    const outros: Agendado[] = [];
    const app2 = await criarApp({
      pool, astra: new AstraFalso(), eventos: new EmissorFalso(), planilha: async () => null, relogio,
      segredos: { cifra: 'x' }, web: join(tmpdir(), `ligar-sem-front-${randomBytes(4).toString('hex')}`),
      temporizador: (fn, ms) => { const t = { fn, ms, cancelado: false }; outros.push(t); return () => { t.cancelado = true; }; },
    });
    try {
      expect((await pausasDe(a.id))[0]).toMatchObject({ fim: new Date('2026-11-25T15:25:00Z'), encerrada_por: 'limite' });
      expect((await pausasDe(b.id))[0].fim).toBeNull();
      expect(outros.filter((t) => !t.cancelado).map((t) => t.ms)).toContain(40 * MIN);
    } finally {
      await app2.close();
    }
  });
});

describe('liberação pelo gestor', () => {
  async function semSaldo(): Promise<Sdr> {
    const s = await sdr();
    await pausaFeita(s.id, 'banheiro', '2026-11-25T11:00:00Z', '2026-11-25T11:25:00Z');
    await pausaFeita(s.id, 'almoco', '2026-11-25T12:00:00Z', '2026-11-25T13:00:00Z');
    return s;
  }

  it('gestor gera um código de 6 dígitos, válido por 10 min, guardado só como hash', async () => {
    const s = await semSaldo();
    const r = await liberar(s.id);
    expect(r.statusCode).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    const { codigo, expiraEm, sdr: alvo } = r.json();
    expect(codigo).toMatch(/^\d{6}$/);
    expect(expiraEm).toBe('2026-11-25T15:10:00.000Z');
    expect(alvo).toEqual({ id: s.id, nome: `sdr-lim-${seq}` });
    const { rows } = await pool.query('select * from pausa_liberacoes where usuario_id = $1', [s.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ gestor_id: gestorId, usado_em: null, tentativas: 0 });
    expect(JSON.stringify(rows[0])).not.toContain(codigo);
  });

  it('com o código, o SDR ganha mais uma pausa de até 25 min, que não gasta o saldo; uso único', async () => {
    const s = await semSaldo();
    const { codigo } = (await liberar(s.id)).json();
    em('2026-11-25T15:03:00Z');
    const r = await usarCodigo(s, codigo, 'almoco');
    expect(r.statusCode).toBe(200);
    expect(r.json().pausa).toMatchObject({ motivo: 'almoco', limiteEm: '2026-11-25T15:28:00.000Z', liberada: true });
    const lib = (await pool.query('select * from pausa_liberacoes where usuario_id = $1', [s.id])).rows[0];
    expect(lib.usado_em).toEqual(new Date('2026-11-25T15:03:00Z'));
    expect((await pausasDe(s.id))[2].liberacao_id).toBe(lib.id);
    em('2026-11-25T15:10:00Z');
    await voltar(s);
    expect((await visao(s)).saldo).toMatchObject({ banheiro: 0, almoco: 0 });
    const de_novo = await usarCodigo(s, codigo);
    expect(de_novo.statusCode).toBe(422);
    expect(de_novo.json()).toEqual({ erro: 'Código inválido ou vencido. Peça um novo ao gestor.' });
    expect(await pausasDe(s.id)).toHaveLength(3);
  });

  it('vale por 10 minutos', async () => {
    const s = await semSaldo();
    const { codigo } = (await liberar(s.id)).json();
    em('2026-11-25T15:10:00Z');
    expect((await usarCodigo(s, codigo)).statusCode).toBe(422);
    expect(await pausasDe(s.id)).toHaveLength(2);
  });

  it('só vale para o SDR para quem foi gerado', async () => {
    const s = await semSaldo(), outro = await semSaldo();
    const { codigo } = (await liberar(s.id)).json();
    expect((await usarCodigo(outro, codigo)).statusCode).toBe(422);
    expect((await usarCodigo(s, codigo)).statusCode).toBe(200);
  });

  it('tentativas erradas são limitadas: na 5ª o código deixa de valer', async () => {
    const s = await semSaldo();
    const { codigo } = (await liberar(s.id)).json();
    const r1 = await usarCodigo(s, errado(codigo));
    expect(r1.statusCode).toBe(422);
    expect(r1.json()).toEqual({ erro: 'Código incorreto. Restam 4 tentativas.' });
    for (let i = 0; i < 3; i++) await usarCodigo(s, errado(codigo));
    const r5 = await usarCodigo(s, errado(codigo));
    expect(r5.json()).toEqual({ erro: 'Código incorreto. Tentativas esgotadas: peça um novo código ao gestor.' });
    expect((await usarCodigo(s, codigo)).json()).toEqual({ erro: 'Código inválido ou vencido. Peça um novo ao gestor.' });
    expect(await pausasDe(s.id)).toHaveLength(2);
  });

  it('um código novo anula o anterior', async () => {
    const s = await semSaldo();
    const primeiro = (await liberar(s.id)).json().codigo;
    const segundo = (await liberar(s.id)).json().codigo;
    if (primeiro !== segundo) expect((await usarCodigo(s, primeiro)).statusCode).toBe(422);
    expect((await usarCodigo(s, segundo)).statusCode).toBe(200);
  });

  it('formato e motivo inválidos → 400, sem gastar tentativa', async () => {
    const s = await semSaldo();
    const { codigo } = (await liberar(s.id)).json();
    expect((await usarCodigo(s, '12345')).json()).toEqual({ erro: 'Digite os 6 números do código' });
    expect((await usarCodigo(s, 123456)).statusCode).toBe(400);
    expect((await usarCodigo(s, codigo, 'reuniao')).json()).toEqual({ erro: 'Escolha o motivo da pausa' });
    expect((await pool.query('select tentativas from pausa_liberacoes where usuario_id = $1', [s.id])).rows[0].tentativas).toBe(0);
  });

  it('com ligação sem resultado ou já em pausa → 409 e o código continua valendo', async () => {
    const s = await sdr();
    await pausaFeita(s.id, 'banheiro', '2026-11-25T11:00:00Z', '2026-11-25T11:25:00Z');
    const { codigo } = (await liberar(s.id)).json();
    await pausar(s, 'almoco');
    const r = await usarCodigo(s, codigo);
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ erro: 'Você já está em pausa' });
    await voltar(s);
    const t = `55119${String(80000000 + ++seq)}`;
    const leadId = (await pool.query(
      `insert into leads (unidade_id, telefone, telefone_chave, origem) values ($1,$2,$3,'avulso') returning id`,
      [sbc, t, t.slice(0, 4) + t.slice(-8)])).rows[0].id;
    const lig = (await pool.query(
      `insert into ligacoes (lead_id, unidade_id, sdr_id, direcao, iniciada_em) values ($1,$2,$3,'saida',$4) returning id`,
      [leadId, sbc, s.id, agora])).rows[0].id;
    expect((await usarCodigo(s, codigo)).json()).toEqual({ erro: 'Termine a ligação e o resultado antes de pausar' });
    await pool.query('update ligacoes set encerrada_em = $2, resultado_em = $2 where id = $1', [lig, agora]);
    expect((await usarCodigo(s, codigo)).statusCode).toBe(200);
  });

  it('duas abas usando o mesmo código ao mesmo tempo: uma pausa só', async () => {
    const s = await semSaldo();
    const { codigo } = (await liberar(s.id)).json();
    const rs = await Promise.all([usarCodigo(s, codigo), usarCodigo(s, codigo, 'almoco')]);
    const status = rs.map((r) => r.statusCode).sort();
    expect(status[0]).toBe(200);
    expect([409, 422]).toContain(status[1]);
    expect((await pausasDe(s.id)).filter((p) => p.liberacao_id !== null)).toHaveLength(1);
    expect((await pool.query('select count(*)::int as n from pausa_liberacoes where usuario_id = $1 and usado_em is not null', [s.id])).rows[0].n).toBe(1);
  });

  it('código e pausa comum ao mesmo tempo: uma pausa só', async () => {
    const s = await sdr();
    const { codigo } = (await liberar(s.id)).json();
    const rs = await Promise.all([usarCodigo(s, codigo), pausar(s, 'almoco')]);
    expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect((await pausasDe(s.id)).filter((p) => p.fim === null)).toHaveLength(1);
  });

  it('só o gestor gera; alvo precisa ser SDR ativo', async () => {
    const s = await sdr();
    expect((await liberar(s.id, s.cookie)).statusCode).toBe(403);
    expect((await liberar(gestorId)).statusCode).toBe(404);
    expect((await liberar(999999)).statusCode).toBe(404);
    const inativo = await criarUsuario(pool, { login: `sdr-lim-${++seq}`, senha: 'x', unidadeId: sbc, ativo: false });
    expect((await liberar(inativo)).statusCode).toBe(404);
  });

  it('gestor preso a uma unidade não libera SDR de outra', async () => {
    const g = await criarUsuario(pool, { login: `lim-chefe-${++seq}`, senha: 'x', papel: 'gestor', unidadeId: sbc });
    const cookie = `ligar_sessao=${await criarSessao(pool, g, agora)}`;
    const deOutra = await sdr(outra);
    expect((await liberar(deOutra.id, cookie)).statusCode).toBe(404);
    expect((await liberar((await sdr()).id, cookie)).statusCode).toBe(200);
  });
});

describe('painel e configuração', () => {
  it('a situação dos SDRs mostra o saldo do dia e quanto falta da pausa', async () => {
    await pool.query(`update usuarios set ativo = false where papel = 'sdr'`);
    const s = await sdr();
    await pausaFeita(s.id, 'banheiro', '2026-11-25T11:00:00Z', '2026-11-25T11:05:00Z');
    await pausar(s);
    em('2026-11-25T15:04:00Z');
    const lista = (await get(`/api/painel/sdrs?unidade=${sbc}`, gestor)).json();
    expect(lista).toHaveLength(1);
    expect(lista[0]).toMatchObject({
      id: s.id, situacao: 'pausado', saldoPausa: { banheiro: 960, almoco: 3600 },
      pausa: { motivoTexto: 'Banheiro', segundos: 240, restante: 960 },
    });
  });

  it('o tempo pausado do painel para no limite, mesmo com a pausa ainda não gravada como encerrada', async () => {
    await pool.query(`update usuarios set ativo = false where papel = 'sdr'`);
    const s = await sdr();
    await pausar(s);
    em('2026-11-25T16:00:00Z');
    const p = (await get(`/api/painel?sdr=${s.id}`, gestor)).json();
    expect(p.totais.segundosPausado).toBe(1500);
  });

  it('os limites são configuráveis pelo gestor', async () => {
    const r = await put('/api/gestor/config', gestor, { pausa_banheiro_min: 30, pausa_almoco_min: 45 });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ pausa_banheiro_min: 30, pausa_almoco_min: 45 });
    try {
      const s = await sdr();
      expect((await visao(s)).saldo).toEqual({ almoco: 2700, banheiro: 1800, almocoMin: 45, banheiroMin: 30 });
      expect((await pausar(s, 'almoco')).json().pausa.limiteEm).toBe('2026-11-25T15:45:00.000Z');
      expect((await put('/api/gestor/config', gestor, { pausa_banheiro_min: 0 })).statusCode).toBe(400);
    } finally {
      await put('/api/gestor/config', gestor, { pausa_banheiro_min: 25, pausa_almoco_min: 60 });
    }
  });
});
