import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bancoDeTeste } from './ajuda/banco.js';
import { migrar } from '../server/db/migracoes.js';

let b: Awaited<ReturnType<typeof bancoDeTeste>>;
beforeAll(async () => { b = await bancoDeTeste(); });
afterAll(async () => { await b.fechar(); });

const n = async (sql: string) => Number((await b.pool.query(sql)).rows[0].count);
const codigo = async (p: Promise<unknown>) => p.then(() => null, (e: { code?: string }) => e.code);

describe('migrações', () => {
  it('semeia unidades, motivos e config', async () => {
    expect(await n('select count(*) from unidades')).toBe(4);
    expect(await n('select count(*) from motivos')).toBeGreaterThanOrEqual(15);
    expect(await n("select count(*) from config where chave in ('nova_tentativa_1_min','nova_tentativa_2_min','nova_tentativa_3_min','selo_tentativas','alerta_lead_parado_min','planilha','pausa_almoco_min','pausa_banheiro_min')")).toBe(8);
    expect(await n("select count(*) from config where chave = 'reagendar_min'")).toBe(0);
    const u = (await b.pool.query("select horario, webhook_segredo from unidades where slug='sbc'")).rows[0];
    expect(u.horario['1']).toEqual({ abre: '08:00', fecha: '20:00' });
    expect(u.horario['0']).toBeUndefined();
    expect(u.webhook_segredo.length).toBeGreaterThan(20);
  });

  it('migrar é idempotente', async () => {
    await migrar(b.pool);
    await migrar(b.pool);
    expect(await n('select count(*) from unidades')).toBe(4);
  });

  it('um só resultado pendente por SDR', async () => {
    const { rows: [un] } = await b.pool.query('select id from unidades limit 1');
    const { rows: [us] } = await b.pool.query(
      "insert into usuarios (nome, login, senha_hash, papel, unidade_id) values ('A','a','x','sdr',$1) returning id", [un.id]);
    const { rows: [l] } = await b.pool.query(
      "insert into leads (unidade_id, telefone_chave, origem) values ($1,'5511999990000','avulso') returning id", [un.id]);
    const ins = (call: string) => b.pool.query(
      "insert into ligacoes (lead_id, unidade_id, sdr_id, direcao, call_id) values ($1,$2,$3,'saida',$4)", [l.id, un.id, us.id, call]);
    await ins('c1');
    expect(await codigo(ins('c2'))).toBe('23505');
  });

  it('lead exige telefone_chave ou lid', async () => {
    const { rows: [un] } = await b.pool.query('select id from unidades limit 1');
    expect(await codigo(b.pool.query("insert into leads (unidade_id, origem) values ($1,'avulso')", [un.id]))).toBe('23514');
  });

  it('SDR exige unidade', async () => {
    expect(await codigo(b.pool.query("insert into usuarios (nome, login, senha_hash, papel) values ('B','b','x','sdr')"))).toBe('23514');
  });
});
