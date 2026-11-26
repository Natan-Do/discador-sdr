import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { appDeTeste, criarUsuario } from './ajuda/falsos.js';

const JSON_CT = { 'content-type': 'application/json' };
const INDICE = '<!doctype html><html lang="pt-BR"><body><div id="raiz"></div><script type="module" src="/assets/x.js"></script></body></html>';

let app: FastifyInstance;
let fechar: () => Promise<void>;
let semBuild: { app: FastifyInstance; fechar: () => Promise<void> };
let dir: string;
let cookie: string;

beforeAll(async () => {
  // Build falso numa pasta temporária (o build de verdade é coberto por web-build.test.ts).
  dir = mkdtempSync(join(tmpdir(), 'ligar-web-'));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'index.html'), INDICE);
  writeFileSync(join(dir, 'assets', 'x.js'), 'console.log(1);');
  const criado = await appDeTeste({ web: dir });
  ({ app, fechar } = criado);
  await criarUsuario(criado.pool, { login: 'web', senha: 'senha-do-web' });
  const r = await app.inject({ method: 'POST', url: '/api/entrar', headers: JSON_CT, payload: { login: 'web', senha: 'senha-do-web' } });
  const c = r.cookies.find((x) => x.name === 'ligar_sessao');
  cookie = `ligar_sessao=${c!.value}`;
  semBuild = await appDeTeste({ web: join(dir, 'nao-existe') });
});
afterAll(async () => {
  await fechar();
  await semBuild.fechar();
  rmSync(dir, { recursive: true, force: true });
});

describe('front servido pelo servidor', () => {
  it('/ devolve o index.html sem cache', async () => {
    const r = await app.inject({ method: 'GET', url: '/' });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toMatch(/text\/html/);
    expect(r.headers['cache-control']).toBe('no-cache');
    expect(r.body).toBe(INDICE);
  });

  it('rota do front desconhecida cai no index.html (fallback SPA)', async () => {
    const r = await app.inject({ method: 'GET', url: '/qualquer/coisa?x=1' });
    expect(r.statusCode).toBe(200);
    expect(r.headers['cache-control']).toBe('no-cache');
    expect(r.body).toBe(INDICE);
  });

  it('/assets/* com cache imutável', async () => {
    const r = await app.inject({ method: 'GET', url: '/assets/x.js' });
    expect(r.statusCode).toBe(200);
    expect(r.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(r.body).toBe('console.log(1);');
  });

  it('asset inexistente é 404, nunca o index.html', async () => {
    const r = await app.inject({ method: 'GET', url: '/assets/nao-existe.js' });
    expect(r.statusCode).toBe(404);
    expect(r.body).not.toContain('<html');
  });

  it('/api desconhecida é 404 em JSON (logado) e 401 em JSON (sem sessão), nunca o index.html', async () => {
    const logado = await app.inject({ method: 'GET', url: '/api/nao-existe', headers: { cookie } });
    expect(logado.statusCode).toBe(404);
    expect(logado.headers['content-type']).toMatch(/application\/json/);
    expect(logado.json()).toEqual({ erro: 'Não encontrado' });

    const anonimo = await app.inject({ method: 'GET', url: '/api/nao-existe' });
    expect(anonimo.statusCode).toBe(401);
    expect(anonimo.headers['content-type']).toMatch(/application\/json/);
  });

  it('/interno desconhecido não cai no index.html', async () => {
    const r = await app.inject({ method: 'GET', url: '/interno/nao-existe' });
    expect(r.statusCode).toBe(404);
    expect(r.body).not.toContain('<html');
  });

  it('variantes codificadas, maiúsculas ou com barra dupla de /api, /interno e /assets nunca recebem o index.html', async () => {
    for (const url of ['/%61pi/x', '/API/x', '//api/x', '///Api//x', '/%2Fapi/x', '/a%70i', '/%49NTERNO/x', '//assets/x.js']) {
      const r = await app.inject({ method: 'GET', url, headers: { cookie } });
      expect(r.statusCode, url).toBe(404);
      expect(r.headers['content-type'], url).toMatch(/application\/json/);
      expect(r.body, url).not.toContain('<html');
    }
  });

  it('% malformado responde erro em JSON, sem derrubar nada', async () => {
    for (const url of ['/%E0%A4%A', '/x/%zz', '/%']) {
      const r = await app.inject({ method: 'GET', url });
      expect([400, 404], url).toContain(r.statusCode);
      expect(r.headers['content-type'], url).toMatch(/application\/json/);
      expect(r.body, url).not.toContain('<html');
    }
  });

  it('caminho comum que só começa parecido com api continua no front', async () => {
    const r = await app.inject({ method: 'GET', url: '/apis-e-mais' });
    expect(r.statusCode).toBe(200);
    expect(r.body).toBe(INDICE);
  });

  it('POST fora de /api não cai no index.html', async () => {
    const r = await app.inject({ method: 'POST', url: '/qualquer', headers: JSON_CT, payload: {} });
    expect(r.statusCode).toBe(404);
    expect(r.body).not.toContain('<html');
  });

  it('sem build, / é 404 em JSON', async () => {
    const r = await semBuild.app.inject({ method: 'GET', url: '/' });
    expect(r.statusCode).toBe(404);
    expect(r.json()).toEqual({ erro: 'Não encontrado' });
  });
});
