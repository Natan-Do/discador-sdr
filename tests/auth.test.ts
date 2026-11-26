import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { appDeTeste, criarUsuario } from './ajuda/falsos.js';
import type { Pool } from '../server/db/pool.js';
import { conferirSenha, gerarSenha, hashSenha, ALFABETO_SENHA } from '../server/auth/senha.js';
import { exigirGestor, ipLocal, origemLocal } from '../server/auth/guarda.js';
import { networkInterfaces } from 'node:os';

let app: FastifyInstance;
let pool: Pool;
let fechar: () => Promise<void>;
let agora = new Date('2026-11-23T12:00:00Z');

const JSON_CT = { 'content-type': 'application/json' };

beforeAll(async () => {
  ({ app, pool, fechar } = await appDeTeste({ relogio: () => new Date(agora) }));
  app.get('/interno/teste', async () => ({ ok: true }));
  app.get('/api/so-gestor', async (req) => { exigirGestor(req); return { ok: true }; });
  await criarUsuario(pool, { login: 'ana', senha: 'senha-da-ana', nome: 'Ana', papel: 'sdr' });
  await criarUsuario(pool, { login: 'chefe', senha: 'senha-do-chefe', nome: 'Chefe', papel: 'gestor' });
  await criarUsuario(pool, { login: 'inativo', senha: 'senha-inativa', papel: 'sdr', ativo: false });
  await criarUsuario(pool, { login: 'bia', senha: 'senha-da-bia', papel: 'sdr' });
  await criarUsuario(pool, { login: 'caio', senha: 'senha-do-caio', papel: 'sdr' });
  await criarUsuario(pool, { login: 'duda', senha: 'senha-da-duda', papel: 'sdr' });
});
afterAll(async () => { await fechar(); });

const entrar = (login: string, senha: string, extra: { ip?: string } = {}) =>
  app.inject({ method: 'POST', url: '/api/entrar', headers: JSON_CT, payload: { login, senha }, remoteAddress: extra.ip });

function cookieDe(r: { cookies: Array<{ name: string; value: string }> }): string {
  const c = r.cookies.find((x) => x.name === 'ligar_sessao');
  if (!c) throw new Error('sem cookie');
  return `ligar_sessao=${c.value}`;
}

const eu = (cookie?: string) =>
  app.inject({ method: 'GET', url: '/api/eu', headers: cookie ? { cookie } : {} });

describe('senha', () => {
  it('hash e conferência com scrypt e sal aleatório', async () => {
    const h1 = await hashSenha('abc12345');
    const h2 = await hashSenha('abc12345');
    expect(h1).toMatch(/^scrypt\$[^$]+\$[^$]+$/);
    expect(h1).not.toBe(h2);
    expect(await conferirSenha('abc12345', h1)).toBe(true);
    expect(await conferirSenha('abc12346', h1)).toBe(false);
    expect(await conferirSenha('abc12345', 'lixo')).toBe(false);
  });

  it('gera senha de 16 caracteres sem ambíguos', () => {
    const vistas = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const s = gerarSenha();
      expect(s).toHaveLength(16);
      expect(s).toMatch(/^[A-Za-z0-9]+$/);
      expect(s).not.toMatch(/[0O1lIo]/);
      for (const ch of s) expect(ALFABETO_SENHA).toContain(ch);
      vistas.add(s);
    }
    expect(vistas.size).toBe(50);
  });
});

describe('login e sessão', () => {
  it('login certo → 200 + cookie seguro', async () => {
    const r = await entrar('ana', 'senha-da-ana');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ nome: 'Ana', papel: 'sdr' });
    const set = String(r.headers['set-cookie']);
    expect(set).toMatch(/^ligar_sessao=[A-Za-z0-9_-]{43};/);
    expect(set).toMatch(/HttpOnly/i);
    expect(set).toMatch(/Secure/i);
    expect(set).toMatch(/SameSite=Lax/i);
    expect(set).toMatch(/Path=\//);
    expect(set).toMatch(/Max-Age=2592000/);
    // No banco fica só o hash do token.
    const token = r.cookies.find((c) => c.name === 'ligar_sessao')!.value;
    const { rows } = await pool.query('select token_hash from sessoes');
    expect(rows.some((x) => x.token_hash === token)).toBe(false);
    expect(rows.every((x) => /^[0-9a-f]{64}$/.test(x.token_hash))).toBe(true);
  });

  it('login não diferencia caixa', async () => {
    expect((await entrar('ANA', 'senha-da-ana')).statusCode).toBe(200);
  });

  it('senha errada e login inexistente → 401 com a mesma mensagem', async () => {
    const a = await entrar('ana', 'errada', { ip: '10.0.0.1' });
    const b = await entrar('ninguem', 'errada', { ip: '10.0.0.1' });
    expect(a.statusCode).toBe(401);
    expect(b.statusCode).toBe(401);
    expect(a.json()).toEqual({ erro: 'Login ou senha inválidos' });
    expect(b.json()).toEqual(a.json());
  });

  it('corpo inválido → 400', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/entrar', headers: JSON_CT, payload: { login: 'ana' } });
    expect(r.statusCode).toBe(400);
  });

  it('6ª tentativa após 5 falhas → 429, mesmo com a senha certa; vale por login+IP', async () => {
    for (let i = 0; i < 5; i++) expect((await entrar('bia', 'errada', { ip: '10.0.0.2' })).statusCode).toBe(401);
    const r = await entrar('bia', 'senha-da-bia', { ip: '10.0.0.2' });
    expect(r.statusCode).toBe(429);
    expect(r.cookies.find((c) => c.name === 'ligar_sessao')).toBeUndefined();
    // Outro IP, mesmo login: não bloqueado.
    expect((await entrar('bia', 'senha-da-bia', { ip: '10.0.0.3' })).statusCode).toBe(200);
    // Mesmo IP, login em outra caixa: mesma chave.
    expect((await entrar('BIA', 'senha-da-bia', { ip: '10.0.0.2' })).statusCode).toBe(429);
    // Passados 15 minutos, libera.
    const antes = agora;
    agora = new Date(agora.getTime() + 15 * 60 * 1000 + 1000);
    try {
      expect((await entrar('bia', 'senha-da-bia', { ip: '10.0.0.2' })).statusCode).toBe(200);
    } finally {
      agora = antes;
    }
  });

  it('login certo zera a contagem de falhas', async () => {
    for (let i = 0; i < 4; i++) expect((await entrar('caio', 'errada', { ip: '10.0.0.4' })).statusCode).toBe(401);
    expect((await entrar('caio', 'senha-do-caio', { ip: '10.0.0.4' })).statusCode).toBe(200);
    for (let i = 0; i < 4; i++) expect((await entrar('caio', 'errada', { ip: '10.0.0.4' })).statusCode).toBe(401);
    expect((await entrar('caio', 'senha-do-caio', { ip: '10.0.0.4' })).statusCode).toBe(200);
  });

  it('tentativas paralelas não furam o limite', async () => {
    await criarUsuario(pool, { login: 'hugo', senha: 'senha-do-hugo' });
    const rs = await Promise.all(Array.from({ length: 10 }, () => entrar('hugo', 'errada', { ip: '10.0.0.9' })));
    const codigos = rs.map((r) => r.statusCode);
    expect(codigos.filter((c) => c === 401).length).toBeLessThanOrEqual(5);
    expect(codigos.filter((c) => c === 429).length).toBeGreaterThanOrEqual(5);
    expect(codigos.every((c) => c === 401 || c === 429)).toBe(true);
    expect((await entrar('hugo', 'senha-do-hugo', { ip: '10.0.0.9' })).statusCode).toBe(429);
  });

  it('o limite usa o IP real atrás do proxy (X-Forwarded-For de 172.16/12)', async () => {
    const via = (xff: string, senha: string) => app.inject({
      method: 'POST', url: '/api/entrar', headers: { ...JSON_CT, 'x-forwarded-for': xff },
      payload: { login: 'duda', senha }, remoteAddress: '172.18.0.1' });
    for (let i = 0; i < 5; i++) expect((await via('198.51.100.7', 'errada')).statusCode).toBe(401);
    expect((await via('198.51.100.7', 'senha-da-duda')).statusCode).toBe(429);
    expect((await via('198.51.100.8', 'senha-da-duda')).statusCode).toBe(200);
  });

  it('usuário inativo não entra', async () => {
    const r = await entrar('inativo', 'senha-inativa');
    expect(r.statusCode).toBe(401);
    expect(r.json()).toEqual({ erro: 'Login ou senha inválidos' });
  });

  it('/api/eu sem cookie → 401; com cookie → dados do usuário', async () => {
    expect((await eu()).statusCode).toBe(401);
    expect((await eu('ligar_sessao=inventado')).statusCode).toBe(401);
    const c = cookieDe(await entrar('ana', 'senha-da-ana'));
    const r = await eu(c);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ nome: 'Ana', papel: 'sdr', login: 'ana' });
    expect(r.json().unidadeId).toEqual(expect.any(Number));
  });

  it('/api/eu traz a unidade e o estado do WhatsApp (gestor: unidade null)', async () => {
    const c = cookieDe(await entrar('ana', 'senha-da-ana'));
    const u = (await eu(c)).json();
    expect(u.unidade).toEqual({ id: u.unidadeId, nome: expect.any(String), waConectado: false });
    await pool.query('update unidades set wa_conectado = true where id = $1', [u.unidadeId]);
    expect((await eu(c)).json().unidade.waConectado).toBe(true);
    await pool.query('update unidades set wa_conectado = null where id = $1', [u.unidadeId]);
    expect((await eu(c)).json().unidade.waConectado).toBe(false);
    const g = (await eu(cookieDe(await entrar('chefe', 'senha-do-chefe')))).json();
    expect(g.unidade).toBeNull();
  });

  it('sessão sem uso expira em 30 dias (o uso com 15 dias ou mais restantes não a estende)', async () => {
    const c = cookieDe(await entrar('ana', 'senha-da-ana'));
    const antes = agora;
    try {
      agora = new Date(antes.getTime() + 14 * 24 * 3600 * 1000);
      expect((await eu(c)).statusCode).toBe(200);
      agora = new Date(antes.getTime() + 30 * 24 * 3600 * 1000 + 1000);
      expect((await eu(c)).statusCode).toBe(401);
    } finally {
      agora = antes;
    }
  });

  it('usuário desativado perde a sessão existente', async () => {
    const id = await criarUsuario(pool, { login: 'efe', senha: 'senha-do-efe' });
    const c = cookieDe(await entrar('efe', 'senha-do-efe'));
    expect((await eu(c)).statusCode).toBe(200);
    await pool.query('update usuarios set ativo = false where id = $1', [id]);
    expect((await eu(c)).statusCode).toBe(401);
  });

  it('/api/sair invalida o token', async () => {
    const c = cookieDe(await entrar('ana', 'senha-da-ana'));
    const r = await app.inject({ method: 'POST', url: '/api/sair', headers: { ...JSON_CT, cookie: c }, payload: {} });
    expect(r.statusCode).toBe(200);
    expect(String(r.headers['set-cookie'])).toMatch(/ligar_sessao=;/);
    expect((await eu(c)).statusCode).toBe(401);
  });

  it('troca de senha exige a atual e nova ≥ 8', async () => {
    await criarUsuario(pool, { login: 'gil', senha: 'senha-do-gil' });
    const c = cookieDe(await entrar('gil', 'senha-do-gil'));
    const c2 = cookieDe(await entrar('gil', 'senha-do-gil'));
    const trocar = (atual: string, nova: string) => app.inject({
      method: 'POST', url: '/api/eu/senha', headers: { ...JSON_CT, cookie: c }, payload: { atual, nova } });
    expect((await trocar('errada', 'nova-senha-123')).statusCode).toBe(400);
    expect((await trocar('senha-do-gil', 'curta')).statusCode).toBe(400);
    expect((await trocar('senha-do-gil', 'nova-senha-123')).statusCode).toBe(200);
    expect((await entrar('gil', 'senha-do-gil')).statusCode).toBe(401);
    expect((await entrar('gil', 'nova-senha-123')).statusCode).toBe(200);
    // A sessão atual continua; as outras caem.
    expect((await eu(c)).statusCode).toBe(200);
    expect((await eu(c2)).statusCode).toBe(401);
  });
});

describe('guarda', () => {
  let c: string;
  beforeAll(async () => { c = cookieDe(await entrar('ana', 'senha-da-ana')); });

  it('POST sem JSON → 403', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/sair', headers: { cookie: c, 'content-type': 'text/plain' }, payload: 'x' });
    expect(r.statusCode).toBe(403);
    const r2 = await app.inject({ method: 'POST', url: '/api/entrar', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'login=ana&senha=senha-da-ana' });
    expect(r2.statusCode).toBe(403);
    expect((await eu(c)).statusCode).toBe(200);
  });

  it('POST com sec-fetch-site: cross-site → 403', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/sair', headers: { ...JSON_CT, cookie: c, 'sec-fetch-site': 'cross-site' }, payload: {} });
    expect(r.statusCode).toBe(403);
    const r2 = await app.inject({ method: 'POST', url: '/api/entrar', headers: { ...JSON_CT, 'sec-fetch-site': 'same-site' }, payload: { login: 'ana', senha: 'senha-da-ana' } });
    expect(r2.statusCode).toBe(403);
    expect((await eu(c)).statusCode).toBe(200);
  });

  it('sec-fetch-site same-origin/none passam', async () => {
    for (const s of ['same-origin', 'none']) {
      const r = await app.inject({ method: 'POST', url: '/api/entrar', headers: { ...JSON_CT, 'sec-fetch-site': s }, payload: { login: 'ana', senha: 'senha-da-ana' } });
      expect(r.statusCode).toBe(200);
    }
  });

  it('Origin de outro host → 403; mesmo host passa', async () => {
    const h = { ...JSON_CT, host: 'discador.exemplo.com.br' };
    const ruim = await app.inject({ method: 'POST', url: '/api/entrar', headers: { ...h, origin: 'https://mal.exemplo.com' }, payload: { login: 'ana', senha: 'senha-da-ana' } });
    expect(ruim.statusCode).toBe(403);
    const nulo = await app.inject({ method: 'POST', url: '/api/entrar', headers: { ...h, origin: 'null' }, payload: { login: 'ana', senha: 'senha-da-ana' } });
    expect(nulo.statusCode).toBe(403);
    const bom = await app.inject({ method: 'POST', url: '/api/entrar', headers: { ...h, origin: 'https://discador.exemplo.com.br' }, payload: { login: 'ana', senha: 'senha-da-ana' } });
    expect(bom.statusCode).toBe(200);
  });

  it('exigirGestor → 403 para SDR, 200 para gestor', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/so-gestor', headers: { cookie: c } })).statusCode).toBe(403);
    const g = cookieDe(await entrar('chefe', 'senha-do-chefe'));
    expect((await app.inject({ method: 'GET', url: '/api/so-gestor', headers: { cookie: g } })).statusCode).toBe(200);
  });

  it('rota /api desconhecida sem sessão → 401', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/nao-existe' })).statusCode).toBe(401);
  });

  it('/interno só aceita IP local', async () => {
    const get = (remoteAddress: string, headers: Record<string, string> = {}) =>
      app.inject({ method: 'GET', url: '/interno/teste', remoteAddress, headers });
    expect((await get('127.0.0.1')).statusCode).toBe(200);
    expect((await get('172.18.0.1')).statusCode).toBe(200);
    expect((await get('203.0.113.9')).statusCode).toBe(403);
    expect((await get('172.32.0.1')).statusCode).toBe(403);
    // Vindo pelo Caddy: o cliente real está no X-Forwarded-For → recusado.
    expect((await get('172.18.0.5', { 'x-forwarded-for': '203.0.113.9' })).statusCode).toBe(403);
    // Um cliente externo não consegue se passar por local forjando XFF.
    expect((await get('203.0.113.9', { 'x-forwarded-for': '127.0.0.1' })).statusCode).toBe(403);
  });

  it('/interno aceita conexão cuja origem é um endereço desta máquina (motor em rede do host chega pelo IP público)', async () => {
    const get = (remoteAddress: string, headers: Record<string, string> = {}) =>
      app.inject({ method: 'GET', url: '/interno/teste', remoteAddress, headers });
    // Um IPv4 de interface que não seja loopback nem da rede Docker (no servidor: o IP público).
    const proprio = Object.values(networkInterfaces()).flat()
      .find((i) => i && i.family === 'IPv4' && !ipLocal(i.address))?.address;
    expect(proprio, 'a máquina de teste precisa de um IPv4 fora de loopback/172.16.0.0/12').toBeTruthy();
    expect((await get(proprio!)).statusCode).toBe(200);
    expect((await get(`::ffff:${proprio}`)).statusCode).toBe(200);
    // Endereço público que não é nosso: recusado.
    expect((await get('198.51.100.77')).statusCode).toBe(403);
    // Pelo Caddy, com o cliente público no XFF: recusado (mesmo que o XFF finja ser o nosso IP).
    expect((await get('172.18.0.5', { 'x-forwarded-for': '203.0.113.9' })).statusCode).toBe(403);
    expect((await get('203.0.113.9', { 'x-forwarded-for': proprio! })).statusCode).toBe(403);
  });

  it('origemLocal: interface própria só vale quando o IP resolvido é o do próprio socket (sem proxy no meio)', () => {
    const nossos = new Set(['203.0.113.10', '172.18.0.1']);
    expect(origemLocal('203.0.113.10', '203.0.113.10', nossos)).toBe(true);
    expect(origemLocal('::ffff:203.0.113.10', '::ffff:203.0.113.10', nossos)).toBe(true);
    expect(origemLocal('198.51.100.7', '198.51.100.7', nossos)).toBe(false);
    // Caddy em rede do host (socket = 172.18.0.1, nosso) repassando um cliente público: recusado.
    expect(origemLocal('203.0.113.9', '172.18.0.1', nossos)).toBe(false);
    expect(origemLocal('127.0.0.1', '127.0.0.1', new Set())).toBe(true);
  });

  it('interface própria com X-Forwarded-For (proxy em rede do host, não confiável) → recusado', async () => {
    const nossos = new Set(['203.0.113.10']);
    expect(origemLocal('203.0.113.10', '203.0.113.10', nossos, true)).toBe(false);
    expect(origemLocal('203.0.113.10', '203.0.113.10', nossos, false)).toBe(true);
    const proprio = Object.values(networkInterfaces()).flat()
      .find((i) => i && i.family === 'IPv4' && !ipLocal(i.address))?.address;
    const r = await app.inject({ method: 'GET', url: '/interno/teste', remoteAddress: proprio!, headers: { 'x-forwarded-for': '203.0.113.9' } });
    expect(r.statusCode).toBe(403);
  });
});
