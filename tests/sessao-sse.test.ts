import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { appDeTeste, criarUsuario } from './ajuda/falsos.js';
import { ate } from './ajuda/esperar.js';
import type { Pool } from '../server/db/pool.js';
import { criarSessao, hashToken } from '../server/auth/sessao.js';

let app: FastifyInstance;
let pool: Pool;
let fechar: () => Promise<void>;
let porta: number;
let agora = new Date('2026-11-23T15:00:00Z');
let sbc: number;
let sa: number;
let gestor: string;
let seq = 0;

const JSON_CT = { 'content-type': 'application/json' };

type Fluxo = { req: http.ClientRequest; fechado: () => boolean; fim: Promise<void> };

function abrir(cookie: string): Promise<Fluxo> {
  return new Promise((ok, falha) => {
    const req = http.get({ host: '127.0.0.1', port: porta, path: '/api/eventos', headers: { cookie } }, (res) => {
      let fechado = false;
      const fim = new Promise<void>((r) => {
        const marcar = () => { fechado = true; r(); };
        res.on('end', marcar);
        res.on('close', marcar);
      });
      res.resume();
      ok({ req, fechado: () => fechado, fim });
    });
    req.on('error', falha);
  });
}

async function sdr(unidadeId: number): Promise<{ id: number; token: string; cookie: string }> {
  const id = await criarUsuario(pool, { login: `sse-${++seq}`, senha: 'x', unidadeId });
  const token = await criarSessao(pool, id, agora);
  return { id, token, cookie: `ligar_sessao=${token}` };
}

const put = (url: string, payload: unknown, cookie = gestor) =>
  app.inject({ method: 'PUT', url, headers: { ...JSON_CT, cookie }, payload: payload as object });
const post = (url: string, payload: unknown, cookie: string) =>
  app.inject({ method: 'POST', url, headers: { ...JSON_CT, cookie }, payload: payload as object });

beforeAll(async () => {
  ({ app, pool, fechar } = await appDeTeste({ relogio: () => new Date(agora) }, { keepaliveMs: 100 }));
  const u = (await pool.query('select id, slug from unidades')).rows;
  sbc = u.find((x) => x.slug === 'sbc').id;
  sa = u.find((x) => x.slug === 'santo-andre').id;
  const g = await criarUsuario(pool, { login: 'sse-chefe', senha: 'x', papel: 'gestor' });
  gestor = `ligar_sessao=${await criarSessao(pool, g, agora)}`;
  await app.listen({ port: 0, host: '127.0.0.1' });
  porta = (app.server.address() as AddressInfo).port;
});
afterAll(async () => { await fechar(); });

describe('SSE acompanha a identidade da sessão', () => {
  it('desativar o usuário fecha o SSE aberto dele (e só o dele)', async () => {
    const a = await sdr(sbc), b = await sdr(sbc);
    const fa = await abrir(a.cookie), fb = await abrir(b.cookie);
    await ate(() => app.tempoReal.conexoes() >= 2);
    expect((await put(`/api/gestor/usuarios/${a.id}`, { ativo: false })).statusCode).toBe(200);
    await fa.fim;
    expect(fb.fechado()).toBe(false);
    fb.req.destroy();
  });

  it('trocar a unidade de um SDR fecha o SSE dele', async () => {
    const a = await sdr(sbc);
    const fa = await abrir(a.cookie);
    await ate(() => app.tempoReal.conexoes() >= 1);
    expect((await put(`/api/gestor/usuarios/${a.id}`, { unidadeId: sa })).statusCode).toBe(200);
    await fa.fim;
  });

  it('nova senha pelo gestor fecha o SSE do usuário', async () => {
    const a = await sdr(sbc);
    const fa = await abrir(a.cookie);
    await ate(() => app.tempoReal.conexoes() >= 1);
    expect((await post(`/api/gestor/usuarios/${a.id}/senha`, {}, gestor)).statusCode).toBe(200);
    await fa.fim;
  });

  it('sair fecha só o SSE daquela sessão; trocar a senha fecha os das outras sessões', async () => {
    const a = await sdr(sbc);
    const token2 = await criarSessao(pool, a.id, agora);
    const token3 = await criarSessao(pool, a.id, agora);
    const f1 = await abrir(a.cookie);
    const f2 = await abrir(`ligar_sessao=${token2}`);
    const f3 = await abrir(`ligar_sessao=${token3}`);
    await ate(() => app.tempoReal.conexoes() >= 3);
    expect((await post('/api/sair', {}, `ligar_sessao=${token2}`)).statusCode).toBe(200);
    await f2.fim;
    expect(f1.fechado()).toBe(false);
    expect(f3.fechado()).toBe(false);
    // Troca de senha a partir da sessão 1: a 3 cai, a 1 continua.
    await pool.query(`update usuarios set senha_hash = $2 where id = $1`, [a.id, (await import('../server/auth/senha.js').then((m) => m.hashSenha('senha-antiga')))]);
    const r = await post('/api/eu/senha', { atual: 'senha-antiga', nova: 'senha-nova-123' }, a.cookie);
    expect(r.statusCode).toBe(200);
    await f3.fim;
    expect(f1.fechado()).toBe(false);
    f1.req.destroy();
  });

  it('o keepalive revalida a sessão: sessão apagada no banco (ou papel/unidade mudados por fora) encerra o fluxo', async () => {
    const a = await sdr(sbc), b = await sdr(sbc), c = await sdr(sbc);
    const fa = await abrir(a.cookie), fb = await abrir(b.cookie), fc = await abrir(c.cookie);
    await ate(() => app.tempoReal.conexoes() >= 3);
    await pool.query('delete from sessoes where token_hash = $1', [hashToken(a.token)]);
    await pool.query('update usuarios set unidade_id = $2 where id = $1', [b.id, sa]);
    await fa.fim;
    await fb.fim;
    await new Promise((r) => setTimeout(r, 250)); // mais de dois keepalives
    expect(fc.fechado()).toBe(false);
    fc.req.destroy();
  });
});

describe('sessão deslizante', () => {
  it('com menos de 15 dias restantes, o uso estende a sessão para mais 30 dias e renova o cookie', async () => {
    const a = await sdr(sbc);
    const expira = async () => (await pool.query('select expira_em from sessoes where token_hash = $1', [hashToken(a.token)])).rows[0].expira_em as Date;
    const inicio = agora;
    try {
      agora = new Date(inicio.getTime() + 10 * 86_400_000); // 20 dias restantes
      let r = await app.inject({ method: 'GET', url: '/api/eu', headers: { cookie: a.cookie } });
      expect(r.statusCode).toBe(200);
      expect(r.cookies.find((c) => c.name === 'ligar_sessao')).toBeUndefined();
      expect((await expira()).getTime()).toBe(inicio.getTime() + 30 * 86_400_000);

      agora = new Date(inicio.getTime() + 16 * 86_400_000); // 14 dias restantes
      r = await app.inject({ method: 'GET', url: '/api/eu', headers: { cookie: a.cookie } });
      expect(r.statusCode).toBe(200);
      const c = r.cookies.find((x) => x.name === 'ligar_sessao');
      expect(c?.value).toBe(a.token);
      expect(c?.maxAge).toBe(30 * 86_400);
      expect(c?.httpOnly).toBe(true);
      expect((await expira()).getTime()).toBe(agora.getTime() + 30 * 86_400_000);
    } finally {
      agora = inicio;
    }
  });
});
