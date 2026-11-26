import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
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
let sdrSbc: number;
let sdr2Sbc: number;
let sdrSa: number;
let gestor: number;
const cookies: Record<string, string> = {};

const JSON_CT = { 'content-type': 'application/json' };

async function lead(unidadeId: number, tel: string, extra: Record<string, unknown> = {}): Promise<number> {
  const campos = { unidade_id: unidadeId, telefone: tel, telefone_chave: tel.slice(0, 4) + tel.slice(-8), nome: `Pessoa ${tel.slice(-4)}`,
    origem: 'formulario', entrada_em: '2026-11-23T10:00:00Z', ultima_mensagem_em: '2026-11-23T10:00:00Z', ...extra };
  const ks = Object.keys(campos);
  const { rows } = await pool.query(
    `insert into leads (${ks.join(',')}) values (${ks.map((_, i) => `$${i + 1}`).join(',')}) returning id`, Object.values(campos));
  return rows[0].id;
}

const get = (url: string, quem: string) => app.inject({ method: 'GET', url, headers: { cookie: cookies[quem] } });

beforeAll(async () => {
  ({ app, pool, fechar } = await appDeTeste({ relogio: () => new Date(agora) }));
  const u = (await pool.query('select id, slug from unidades')).rows;
  sbc = u.find((x) => x.slug === 'sbc').id;
  sa = u.find((x) => x.slug === 'santo-andre').id;
  sdrSbc = await criarUsuario(pool, { login: 'sdr-sbc', senha: 'x', unidadeId: sbc });
  sdr2Sbc = await criarUsuario(pool, { login: 'sdr2-sbc', senha: 'x', unidadeId: sbc });
  sdrSa = await criarUsuario(pool, { login: 'sdr-sa', senha: 'x', unidadeId: sa });
  gestor = await criarUsuario(pool, { login: 'chefe', senha: 'x', papel: 'gestor' });
  const gestorSbc = await criarUsuario(pool, { login: 'chefe-sbc', senha: 'x', papel: 'gestor', unidadeId: sbc });
  for (const [k, id] of [['sdrSbc', sdrSbc], ['sdr2Sbc', sdr2Sbc], ['sdrSa', sdrSa], ['gestor', gestor], ['gestorSbc', gestorSbc]] as const) {
    cookies[k] = `ligar_sessao=${await criarSessao(pool, id, agora)}`;
  }
});
afterAll(async () => { await fechar(); });

describe('GET /api/fila', () => {
  let a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number;
  beforeAll(async () => {
    a = await lead(sbc, '5511911112001', { ultima_mensagem_em: '2026-11-23T11:00:00Z' });
    b = await lead(sbc, '5511911112002', { ultima_mensagem_em: '2026-11-23T12:00:00Z' });
    c = await lead(sbc, '5511911112003', { estado: 'em_contato', tentativas: 3, proximo_contato: '2026-11-23T14:00:00Z' });
    d = await lead(sbc, '5511911112004', { estado: 'aguardando_retorno', tentativas: 1, proximo_contato: '2026-11-23T14:30:00Z', retorno_agendado: true });
    e = await lead(sbc, '5511911112005', { estado: 'marcou' });
    f = await lead(sbc, '5511911112006', { estado: 'em_contato', tentativas: 1, proximo_contato: '2026-11-23T18:00:00Z' });
    g = await lead(sbc, '5511911112007', { travado_por: sdr2Sbc });
    h = await lead(sa, '5511911112008');
  });

  it('SDR vê só a fila da sua unidade, na ordem do ordenarFila', async () => {
    const r = await get('/api/fila', 'sdrSbc');
    expect(r.statusCode).toBe(200);
    const ids = r.json().itens.map((i: { id: number }) => i.id);
    expect(ids).toEqual([d, b, a, c]);
    expect(ids).not.toContain(h);
    expect(ids).not.toContain(e);
    expect(ids).not.toContain(f);
    expect(ids).not.toContain(g);
  });

  it('item traz telefone formatado, selo a partir de 3 tentativas', async () => {
    const itens = (await get('/api/fila', 'sdrSbc')).json().itens;
    const ic = itens.find((i: { id: number }) => i.id === c);
    expect(ic).toMatchObject({ telefoneFormatado: '(11) 91111-2003', estado: 'em_contato', tentativas: 3, selo: true, origem: 'formulario' });
    expect(ic.proximoContato).toBe('2026-11-23T14:00:00.000Z');
    expect(ic.entradaEm).toBe('2026-11-23T10:00:00.000Z');
    expect(itens.find((i: { id: number }) => i.id === d).selo).toBe(false);
  });

  it('SDR que travou vê o próprio lead travado', async () => {
    const ids = (await get('/api/fila', 'sdr2Sbc')).json().itens.map((i: { id: number }) => i.id);
    expect(ids).toContain(g);
  });

  it('SDR não troca de unidade com ?unidade=; gestor troca', async () => {
    const r = (await get(`/api/fila?unidade=${sa}`, 'sdrSbc')).json().itens.map((i: { id: number }) => i.id);
    expect(r).not.toContain(h);
    expect(r).toContain(a);
    const rg = (await get(`/api/fila?unidade=${sa}`, 'gestor')).json().itens.map((i: { id: number }) => i.id);
    expect(rg).toEqual([h]);
  });

  it('gestor sem ?unidade= → 400; unidade inexistente → 404', async () => {
    expect((await get('/api/fila', 'gestor')).statusCode).toBe(400);
    expect((await get('/api/fila?unidade=9999', 'gestor')).statusCode).toBe(404);
  });

  it('sem sessão → 401', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/fila' })).statusCode).toBe(401);
  });
});

describe('GET /api/fila: quando a ligação automática chega a cada lead', () => {
  let un: number;
  let sdrUn: string;
  let primeiro: number, segundo: number, depois: number, soManual: number, semTelefone: number, desligado: number, travado: number;
  beforeAll(async () => {
    un = (await pool.query(
      `insert into unidades (nome, slug, horario, webhook_segredo)
       select 'Unidade fila auto', 'fila-auto', horario, 'segredo' from unidades where slug = 'sbc' returning id`)).rows[0].id;
    const sdr = await criarUsuario(pool, { login: 'sdr-fila-auto', senha: 'x', unidadeId: un });
    sdrUn = 'sdrFilaAuto';
    cookies[sdrUn] = `ligar_sessao=${await criarSessao(pool, sdr, agora)}`;
    // agora = 15:00Z (12:00 em SP, segunda, unidade aberta)
    segundo = await lead(un, '5511922223001', { ultima_mensagem_em: '2026-11-23T14:00:00Z' }); // novo, liberado 14:05
    primeiro = await lead(un, '5511922223002', {
      estado: 'aguardando_retorno', tentativas: 1, proximo_contato: '2026-11-23T14:30:00Z', retorno_agendado: true });
    depois = await lead(un, '5511922223003', { ultima_mensagem_em: '2026-11-23T14:58:00Z' }); // novo, liberado 15:03
    soManual = await lead(un, '5511922223004', { estado: 'em_contato', tentativas: 4, nao_atendidas: 4, proximo_contato: '2026-11-23T14:00:00Z' });
    semTelefone = (await pool.query(
      `insert into leads (unidade_id, lid, nome, origem, entrada_em, ultima_mensagem_em)
       values ($1, 'lid-fila-auto', 'Sem telefone', 'formulario', '2026-11-23T10:00:00Z', '2026-11-23T10:00:00Z') returning id`, [un])).rows[0].id;
    desligado = await lead(un, '5511922223005', { ultima_mensagem_em: '2026-11-23T13:00:00Z', auto_desligado: true });
    travado = await lead(un, '5511922223006', { travado_por: sdr });
  });

  it('cada item diz o tipo, quando fica liberado e a posição entre os já liberados; fora da automática → null', async () => {
    const r = await get('/api/fila', sdrUn);
    expect(r.statusCode).toBe(200);
    const porId = new Map(r.json().itens.map((i: { id: number }) => [i.id, i]));
    expect((porId.get(primeiro) as { automatica: unknown }).automatica).toEqual({ tipo: 'retorno', liberadoEm: '2026-11-23T14:30:00.000Z', ordem: 1 });
    expect((porId.get(segundo) as { automatica: unknown }).automatica).toEqual({ tipo: 'novo', liberadoEm: '2026-11-23T14:05:00.000Z', ordem: 2 });
    expect((porId.get(depois) as { automatica: unknown }).automatica).toEqual({ tipo: 'novo', liberadoEm: '2026-11-23T15:03:00.000Z', ordem: null });
    for (const id of [soManual, semTelefone, desligado, travado]) {
      expect((porId.get(id) as { automatica: unknown }).automatica).toBeNull();
    }
  });

  it('o gestor vê o mesmo na fila da unidade', async () => {
    const itens = (await get(`/api/fila?unidade=${un}`, 'gestor')).json().itens;
    expect(itens.find((i: { id: number }) => i.id === primeiro).automatica.ordem).toBe(1);
  });
});

describe('lead', () => {
  let l: number;
  let outro: number;
  beforeAll(async () => {
    l = await lead(sbc, '5511911113001', { nome: 'Maria' });
    outro = await lead(sa, '5511911113002');
    await pool.query(`insert into lead_historico (lead_id, quando, tipo, texto) values ($1, '2026-11-23T10:00:00Z', 'entrada', 'Entrou pelo formulário')`, [l]);
  });

  it('GET /api/leads/:id com histórico', async () => {
    const r = await get(`/api/leads/${l}`, 'sdrSbc');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      id: l, unidadeId: sbc, unidadeNome: 'São Bernardo do Campo', nome: 'Maria', telefone: '5511911113001',
      telefoneFormatado: '(11) 91111-3001', estado: 'novo', origem: 'formulario',
      historico: [{ tipo: 'entrada', texto: 'Entrou pelo formulário' }],
    });
  });

  it('lead de outra unidade → 404; id inválido → 404; gestor vê qualquer um', async () => {
    expect((await get(`/api/leads/${outro}`, 'sdrSbc')).statusCode).toBe(404);
    expect((await get('/api/leads/abc', 'sdrSbc')).statusCode).toBe(404);
    expect((await get('/api/leads/999999', 'sdrSbc')).statusCode).toBe(404);
    expect((await get(`/api/leads/${outro}`, 'gestor')).statusCode).toBe(200);
  });

  it('PATCH nome registra no histórico; outra unidade → 404; nome vazio → 400', async () => {
    const patch = (id: number, quem: string, nome: unknown) =>
      app.inject({ method: 'PATCH', url: `/api/leads/${id}`, headers: { ...JSON_CT, cookie: cookies[quem] }, payload: { nome } });
    expect((await patch(l, 'sdrSbc', '  Maria Souza ')).statusCode).toBe(200);
    const r = (await get(`/api/leads/${l}`, 'sdrSbc')).json();
    expect(r.nome).toBe('Maria Souza');
    expect(r.historico.at(-1)).toMatchObject({ tipo: 'nome_editado', usuarioId: sdrSbc });
    expect((await patch(outro, 'sdrSbc', 'X')).statusCode).toBe(404);
    expect((await patch(l, 'sdrSbc', '   ')).statusCode).toBe(400);
  });

  it('transferir: só gestor; muda a unidade e registra', async () => {
    const tr = (quem: string, unidadeId: unknown) =>
      app.inject({ method: 'POST', url: `/api/leads/${l}/transferir`, headers: { ...JSON_CT, cookie: cookies[quem] }, payload: { unidadeId } });
    expect((await tr('sdrSbc', sa)).statusCode).toBe(403);
    expect((await tr('gestor', 9999)).statusCode).toBe(400);
    await pool.query('update leads set travado_por = $1 where id = $2', [sdrSbc, l]);
    expect((await tr('gestor', sa)).statusCode).toBe(409);
    expect((await pool.query('select unidade_id from leads where id = $1', [l])).rows[0].unidade_id).toBe(sbc);
    expect((await pool.query(`select count(*)::int n from lead_historico where lead_id = $1 and tipo = 'transferido'`, [l])).rows[0].n).toBe(0);
    await pool.query('update leads set travado_por = null where id = $1', [l]);
    expect((await tr('gestor', sa)).statusCode).toBe(200);
    expect((await get(`/api/leads/${l}`, 'sdrSbc')).statusCode).toBe(404);
    const r = (await get(`/api/leads/${l}`, 'sdrSa')).json();
    expect(r.unidadeId).toBe(sa);
    expect(r.historico.at(-1)).toMatchObject({ tipo: 'transferido', usuarioId: gestor });
  });
});

describe('GET /api/eventos (SSE)', () => {
  it('entrega eventos só a quem o alvo casa, em text/event-stream', async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const porta = (app.server.address() as AddressInfo).port;

    function abrir(quem: string): Promise<{ res: http.IncomingMessage; dados: string[]; req: http.ClientRequest }> {
      return new Promise((ok, falha) => {
        const req = http.get({ host: '127.0.0.1', port: porta, path: '/api/eventos', headers: { cookie: cookies[quem] } }, (res) => {
          const dados: string[] = [];
          res.setEncoding('utf8');
          res.on('data', (c: string) => dados.push(c));
          ok({ res, dados, req });
        });
        req.on('error', falha);
      });
    }

    const [cSbc, cSa, cGestor, cGestorSbc] = await Promise.all([abrir('sdrSbc'), abrir('sdrSa'), abrir('gestor'), abrir('gestorSbc')]);
    expect(cSbc.res.statusCode).toBe(200);
    expect(cSbc.res.headers['content-type']).toMatch(/^text\/event-stream/);
    // Espera as quatro conexões registradas.
    for (let i = 0; i < 50 && app.tempoReal.conexoes() < 4; i++) await new Promise((r) => setTimeout(r, 10));
    expect(app.tempoReal.conexoes()).toBe(4);

    app.tempoReal.publicar({ unidadeId: sbc }, { tipo: 'fila', unidadeId: sbc });
    app.tempoReal.publicar({ papel: 'gestor' }, { tipo: 'aviso', texto: 'oi' });
    app.tempoReal.publicar({ usuarioId: sdrSa }, { tipo: 'wa', n: 1 });
    await new Promise((r) => setTimeout(r, 100));

    const eventosDe = (c: { dados: string[] }) =>
      c.dados.join('').split('\n\n').filter((b) => b.startsWith('data: ')).map((b) => JSON.parse(b.slice(6)).tipo);
    expect(eventosDe(cSbc)).toEqual(['fila']);
    expect(eventosDe(cSa)).toEqual(['wa']);
    expect(eventosDe(cGestor)).toEqual(['aviso']);
    // Gestor com unidade não recebe alvo só por unidade.
    expect(eventosDe(cGestorSbc)).toEqual(['aviso']);

    cSbc.req.destroy();
    for (let i = 0; i < 50 && app.tempoReal.conexoes() > 3; i++) await new Promise((r) => setTimeout(r, 10));
    expect(app.tempoReal.conexoes()).toBe(3);
    cSa.req.destroy();
    cGestor.req.destroy();
    cGestorSbc.req.destroy();
  });

  it('sem sessão → 401', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/eventos' })).statusCode).toBe(401);
  });
});
