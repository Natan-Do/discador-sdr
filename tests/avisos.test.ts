import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { appDeTeste, criarUsuario } from './ajuda/falsos.js';
import type { Pool } from '../server/db/pool.js';
import { criarSessao } from '../server/auth/sessao.js';

let app: FastifyInstance;
let pool: Pool;
let fechar: () => Promise<void>;
const agora = new Date('2026-11-23T15:00:00Z');
let sbc: number;
let sa: number;
const c: Record<string, string> = {};
const id: Record<string, number> = {};
const aviso: Record<string, number> = {};
const JSON_CT = { 'content-type': 'application/json' };

const listar = async (quem: string) => {
  const r = await app.inject({ method: 'GET', url: '/api/avisos', headers: { cookie: c[quem] } });
  expect(r.statusCode).toBe(200);
  return (r.json() as { id: number; texto: string; criadoEm: string }[]);
};
const textos = async (quem: string) => (await listar(quem)).map((a) => a.texto).sort();
const lidos = (quem: string, ids: unknown) =>
  app.inject({ method: 'POST', url: '/api/avisos/lidos', headers: { ...JSON_CT, cookie: c[quem] }, payload: { ids } as object });

async function novoAviso(nome: string, campos: { unidade_id?: number | null; usuario_id?: number | null; papel?: string | null }, criado = agora) {
  aviso[nome] = (await pool.query(
    'insert into avisos (unidade_id, usuario_id, papel, texto, criado_em) values ($1,$2,$3,$4,$5) returning id',
    [campos.unidade_id ?? null, campos.usuario_id ?? null, campos.papel ?? null, nome, criado])).rows[0].id;
}

beforeAll(async () => {
  ({ app, pool, fechar } = await appDeTeste({ relogio: () => new Date(agora) }));
  const u = (await pool.query('select id, slug from unidades')).rows;
  sbc = u.find((x) => x.slug === 'sbc').id;
  sa = u.find((x) => x.slug === 'santo-andre').id;
  const usuarios: [string, Parameters<typeof criarUsuario>[1]][] = [
    ['gestor', { login: 'av-gestor', senha: 'x', papel: 'gestor' }],
    ['gestor2', { login: 'av-gestor2', senha: 'x', papel: 'gestor', unidadeId: sbc }],
    ['sbc1', { login: 'av-sbc1', senha: 'x', unidadeId: sbc }],
    ['sbc2', { login: 'av-sbc2', senha: 'x', unidadeId: sbc }],
    ['sa1', { login: 'av-sa1', senha: 'x', unidadeId: sa }],
  ];
  for (const [k, dados] of usuarios) {
    id[k] = await criarUsuario(pool, dados);
    c[k] = `ligar_sessao=${await criarSessao(pool, id[k], agora)}`;
  }
  // Como o sistema grava: par gestor + SDRs da unidade dona (entrada/lead parado) e só gestor (número caiu).
  await novoAviso('outra unidade sbc (gestor)', { papel: 'gestor' });
  await novoAviso('outra unidade sbc (sdr)', { papel: 'sdr', unidade_id: sbc });
  await novoAviso('número caiu', { papel: 'gestor' });
  await novoAviso('lead parado sa (sdr)', { papel: 'sdr', unidade_id: sa });
  await novoAviso('só para o sbc1', { usuario_id: id.sbc1 });
  await novoAviso('velho demais (sdr)', { papel: 'sdr', unidade_id: sbc }, new Date(agora.getTime() - 31 * 86_400_000));
});
afterAll(async () => { await fechar(); });

describe('GET /api/avisos', () => {
  it('cada um vê só os seus: gestor os de gestor; SDR os da própria unidade e os endereçados a ele', async () => {
    expect(await textos('gestor')).toEqual(['número caiu', 'outra unidade sbc (gestor)']);
    expect(await textos('gestor2')).toEqual(['número caiu', 'outra unidade sbc (gestor)']);
    expect(await textos('sbc1')).toEqual(['outra unidade sbc (sdr)', 'só para o sbc1']);
    expect(await textos('sbc2')).toEqual(['outra unidade sbc (sdr)']);
    expect(await textos('sa1')).toEqual(['lead parado sa (sdr)']);
    const l = await listar('sbc1');
    expect(l[0]).toEqual({ id: expect.any(Number), texto: expect.any(String), criadoEm: agora.toISOString() });
  });

  it('sem sessão → 401', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/avisos' })).statusCode).toBe(401);
  });
});

describe('POST /api/avisos/lidos', () => {
  it('marca por usuário: o aviso compartilhado continua não lido para o colega', async () => {
    const r = await lidos('sbc1', [aviso['outra unidade sbc (sdr)']]);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true, marcados: 1 });
    expect(await textos('sbc1')).toEqual(['só para o sbc1']);
    expect(await textos('sbc2')).toEqual(['outra unidade sbc (sdr)']);
    // De novo: idempotente.
    expect((await lidos('sbc1', [aviso['outra unidade sbc (sdr)']])).json()).toEqual({ ok: true, marcados: 0 });
    // Gestor marcando o seu não afeta o outro gestor.
    await lidos('gestor', [aviso['número caiu']]);
    expect(await textos('gestor')).toEqual(['outra unidade sbc (gestor)']);
    expect(await textos('gestor2')).toEqual(['número caiu', 'outra unidade sbc (gestor)']);
  });

  it('ids de avisos que o usuário não vê são ignorados (nada é gravado)', async () => {
    const r = await lidos('sa1', [aviso['outra unidade sbc (sdr)'], aviso['número caiu'], aviso['só para o sbc1'], 999999]);
    expect(r.json()).toEqual({ ok: true, marcados: 0 });
    expect((await pool.query('select count(*)::int n from avisos_lidos where usuario_id = $1', [id.sa1])).rows[0].n).toBe(0);
  });

  it('corpo inválido → 400', async () => {
    for (const ids of [undefined, 'x', [1.5], ['1'], [-1], new Array(501).fill(1)]) {
      expect((await lidos('sbc1', ids)).statusCode, JSON.stringify(ids)?.slice(0, 20)).toBe(400);
    }
  });
});
