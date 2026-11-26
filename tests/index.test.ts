import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validarAmbiente } from '../server/index.js';
import { bancoDeTeste } from './ajuda/banco.js';
import { cifrar, planilhaEmCache } from '../server/planilha/google.js';
import type { Pool } from '../server/db/pool.js';

const COMPLETO = {
  DATABASE_URL: 'postgres://u:segredo-do-banco@127.0.0.1:5432/ligar',
  ASTRA_URL: 'http://127.0.0.1:8095',
  ASTRA_KEY: 'chave-secreta-do-motor',
  SEGREDO_CIFRA: 'segredo-da-cifra-bem-longo',
};

describe('validarAmbiente', () => {
  it('completo: usa os padrões de HOST (172.18.0.1), PORTA (3020) e WEBHOOK_BASE', () => {
    const r = validarAmbiente(COMPLETO);
    expect(r).toEqual({
      ok: true,
      config: {
        databaseUrl: COMPLETO.DATABASE_URL, astraUrl: COMPLETO.ASTRA_URL, astraKey: COMPLETO.ASTRA_KEY, segredoCifra: COMPLETO.SEGREDO_CIFRA,
        host: '172.18.0.1', porta: 3020, webDir: undefined, webhookBase: 'http://172.18.0.1:3020',
      },
    });
    const r2 = validarAmbiente({ ...COMPLETO, HOST: '127.0.0.1', PORTA: '4000', WEB_DIR: '/srv/ligar/web', WEBHOOK_BASE: 'http://10.0.0.2:4000' });
    expect(r2.ok && r2.config).toMatchObject({ host: '127.0.0.1', porta: 4000, webDir: '/srv/ligar/web', webhookBase: 'http://10.0.0.2:4000' });
  });

  it('lista todas as variáveis que faltam, sem nunca mostrar valores', () => {
    const r = validarAmbiente({ ASTRA_KEY: 'chave-secreta-do-motor', ASTRA_URL: '  ' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.erros).toEqual([
      'DATABASE_URL não definida',
      'ASTRA_URL não definida',
      'SEGREDO_CIFRA não definida',
    ]);
    expect(r.erros.join(' ')).not.toContain('chave-secreta');
  });

  it('valores inválidos: PORTA, ASTRA_URL e WEBHOOK_BASE (sem ecoar o valor)', () => {
    const r = validarAmbiente({ ...COMPLETO, PORTA: '99999', ASTRA_URL: 'nao-e-url-segredo', WEBHOOK_BASE: 'ftp://x' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.erros).toEqual([
      'ASTRA_URL inválida (use http:// ou https://)',
      'PORTA inválida (use um número de 1 a 65535)',
      'WEBHOOK_BASE inválida (use http:// ou https://)',
    ]);
    expect(r.erros.join(' ')).not.toContain('segredo');
  });
});

describe('planilhaEmCache', () => {
  let b: { pool: Pool; fechar(): Promise<void> };
  const segredo = 'cifra-de-teste';
  const credencial = JSON.stringify({ client_email: 'robo@x.iam.gserviceaccount.com', private_key: '-----BEGIN PRIVATE KEY-----\nX\n-----END PRIVATE KEY-----\n' });
  const gravar = (id: string | null) => b.pool.query(`update config set valor = $1::jsonb where chave = 'planilha'`,
    [JSON.stringify({ id, aba: 'Leads', credencial_cifrada: id ? cifrar(credencial, segredo) : null })]);
  beforeAll(async () => { b = await bancoDeTeste(); });
  afterAll(async () => { await b.fechar(); });

  it('reaproveita a mesma porta (e o token) enquanto a configuração não muda; nova configuração ou invalidar → nova porta', async () => {
    const cache = planilhaEmCache(b.pool, segredo);
    expect(await cache.obter()).toBeNull();
    await gravar('planilha-1');
    const p1 = await cache.obter();
    expect(p1).not.toBeNull();
    expect(await cache.obter()).toBe(p1);
    await gravar('planilha-1'); // o gestor salvou de novo (nova cifra): troca
    const p2 = await cache.obter();
    expect(p2).not.toBe(p1);
    expect(await cache.obter()).toBe(p2);
    cache.invalidar();
    expect(await cache.obter()).not.toBe(p2);
    await gravar(null);
    expect(await cache.obter()).toBeNull();
  });
});
